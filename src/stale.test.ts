import { assert, describe, test } from 'orca/testing'
import { MAX_GONE, advance, firstSync, mergeClient, present } from './core/sync.ts'
import { addChildNode, createTree, deleteNodeSubtree, renameTree, reparentNode, updateNode } from './core/tree.ts'
import type { MindTree, UserPrefs } from './core/types.ts'
import { ANSWER, deferred, pick, rejects, world } from './review.fixture.ts'

const VIA = ['state', 'saveState'] as const
type Via = (typeof VIA)[number]
/** Both entries, answered alike: status, code and message. */
async function save(w: any, via: Via, trees: MindTree[], prefs: unknown, extra: object = {}) {
  if (via === 'state') return w.post('state', { treeId: undefined, nodeId: undefined, trees, prefs, ...extra })
  try {
    return { status: 200, ...(await w.rpc('mindtree.saveState', { trees, prefs, ...extra })) }
  } catch (e) {
    return { status: 409, code: (e as { code?: string }).code, error: (e as Error).message }
  }
}
const strip = <T>(value: T): T => JSON.parse(JSON.stringify(value, (k, v) => (k === 'stamp' || k === 'base' ? undefined : v)))
const load = (w: any) => w.backend().loadState()
const live = async (w: any): Promise<MindTree | undefined> => (await load(w)).trees.find((t: MindTree) => t.id === w.tree.id)
const raw = (w: any) => JSON.stringify(w.host.data().storage)
/** Every adopted text has its evidence and every record its node. */
function consistent(w: any) {
  const storage = w.host.data().storage as Record<string, any>
  const nodes = new Map<string, any>(storage['mindtree.state.v1'].trees.flatMap((t: MindTree) => Object.entries(t.nodes)))
  const runs = Object.entries(storage).filter(([k]) => k.startsWith('mindtree.context.')).flatMap(([, s]) => Object.values(s.runs)) as any[]
  for (const run of runs) assert.ok(nodes.has(run.nodeId), '孤立依据')
  for (const node of nodes.values())
    for (const id of node.evidenceIds ?? []) assert.ok(runs.some((r) => r.id === id), '正文缺依据')
  for (const tree of storage['mindtree.state.v1'].trees)
    for (const [id, node] of Object.entries<any>(tree.nodes)) {
      if (id !== tree.rootId) assert.equal(tree.nodes[node.parentId]?.childrenOrder.filter((c: string) => c === id).length, 1)
      for (const c of node.childrenOrder) assert.equal(tree.nodes[c]?.parentId, id)
    }
}
async function adopt(w: any, id = w.branch) {
  await w.set([pick()], false, id)
  await w.run(id)
  assert.equal((await w.post('distill', { nodeId: id })).status, 200)
  const node = await w.node(id)
  const m = node.distillMeta
  const r = await w.post('nodes/pending-conclusion', {
    nodeId: id, action: 'accept', runId: m.pendingRunId, candidateId: m.pendingId, base: node.conclusion
  })
  assert.equal(r.status, 200, r.error)
}
/** The adopted text is there and its evidence can be checked. */
async function proven(w: any, id: string, text = ANSWER) {
  assert.equal((await w.node(id)).conclusion, text)
  const { evidence } = await w.ctx(id)
  assert.equal(evidence.length, 1)
  const { audit } = await w.plan('audit', { id: evidence[0].id }, id)
  assert.ok(audit.length === 2 && audit.every((x: any) => x.ok))
}

type Gone = '节点已删' | '树已删' | '别处新增并采纳'
const edits: Record<string, (t: MindTree, w: any) => MindTree> = {
  原样: (t) => t,
  改名: (t) => renameTree(t, '旧页改名'),
  新增: (t) => addChildNode(t, t.rootId, { role: 'explore', title: '旧页新增', id: 'node_client_new' }).tree,
  改正文: (t, w) => updateNode(t, w.sibling, { conclusion: '旧页改写兄弟' }),
  改已删正文: (t, w) => updateNode(t, w.branch, { conclusion: '旧页改写已删' }),
  在已删下新增: (t, w) => addChildNode(t, w.branch, { role: 'explore', title: '挂在已删下', id: 'node_client_new' }).tree
}
/** What must happen: 合并 applies the client's own change, 拒绝 stores nothing. */
const expected = (gone: Gone, edit: string): string => {
  if (gone === '树已删') return edit === '原样' ? '合并' : 'DELETED'
  if (gone === '节点已删') return edit === '改已删正文' ? 'DELETED' : edit === '在已删下新增' ? 'DELETED' : '合并'
  return '合并'
}

describe('旧整树保存', () => {
  for (const via of VIA)
    test(via + '：旧快照 × 改动 × 是否重启，只合并自己的改动，其余明确拒绝且零写入', async () => {
      for (const gone of ['节点已删', '树已删', '别处新增并采纳'] as Gone[])
        for (const [edit, change] of Object.entries(edits))
          for (const restart of [false, true])
            for (const old of [false, true]) {
              if (gone === '别处新增并采纳' && edit.includes('已删')) continue
              await world(false, async (w) => {
                const label = [gone, edit, restart, old ? '无印记' : '有印记'].join(' ')
                let copy = await load(w)
                let id = w.branch
                if (gone === '别处新增并采纳') id = (await w.post('nodes/add', { parentId: w.root, title: '新支线' })).node.id
                await adopt(w, id)
                if (gone !== '别处新增并采纳') copy = await load(w)
                if (gone === '节点已删') await w.post('nodes/delete', { nodeId: id })
                if (gone === '树已删') await w.post('trees/delete')
                if (restart) await w.restart()
                const before = raw(w)
                const mine = change(old ? strip(copy.trees[0]) : copy.trees[0], w)
                const res = await save(w, via, [mine], old ? strip(copy.prefs) : copy.prefs)
                const want = old ? '拒绝' : expected(gone, edit)
                if (want === '合并') assert.equal(res.status, 200, label + ' ' + res.error)
                else {
                  assert.equal(res.status, 409, label)
                  if (old) assert.ok(['BASE_REQUIRED', 'DELETED'].includes(res.code), label + res.code)
                  else assert.equal(res.code, want, label)
                  assert.match(res.error, /未写入/)
                  assert.equal(raw(w), before, label + ' 写入了内容')
                }
                const after = raw(w)
                await w.restart()
                const now = await live(w)
                consistent(w)
                if (gone === '树已删') return assert.equal(now, undefined, label)
                if (gone === '节点已删') assert.equal(now!.nodes[id], undefined, label)
                else {
                  assert.ok(now!.nodes[now!.rootId].childrenOrder.includes(id), label)
                  await proven(w, id)
                }
                if (want !== '合并') return
                if (edit === '原样') assert.equal(after, before, label + ' 多余写入')
                if (edit === '改名') assert.equal(now!.title, '旧页改名')
                if (edit === '新增') assert.equal(now!.nodes.node_client_new.title, '旧页新增')
                if (edit === '改正文') assert.equal(now!.nodes[w.sibling].conclusion, '旧页改写兄弟')
              })
            }
    })

  test('正常保存照常成功：新建树、新建节点、改名、改正文、移动、删节点、删树、采纳后继续编辑', async () => {
    for (const via of VIA)
      await world(false, async (w) => {
        await adopt(w)
        const step = async (change: (t: MindTree) => MindTree) => {
          const s = await load(w)
          const res = await save(w, via, [change(s.trees[0]), ...s.trees.slice(1)], s.prefs)
          assert.equal(res.status, 200, via + ' ' + res.error)
          consistent(w)
          return (await live(w))!
        }
        const made = addChildNode((await live(w))!, w.root, { role: 'explore', title: '新节点' })
        assert.equal((await step(() => made.tree)).nodes[made.node.id].title, '新节点')
        assert.equal((await step((t) => renameTree(t, '新名'))).title, '新名')
        assert.equal((await step((t) => updateNode(t, made.node.id, { conclusion: '新正文' }))).nodes[made.node.id].conclusion, '新正文')
        const moved = await step((t) => reparentNode(t, made.node.id, w.sibling))
        assert.equal(moved.nodes[made.node.id].parentId, w.sibling)
        assert.ok(!moved.nodes[w.root].childrenOrder.includes(made.node.id))
        await proven(w, w.branch)
        assert.equal((await step((t) => updateNode(t, w.branch, { conclusion: '采纳后续写' }))).nodes[w.branch].conclusion, '采纳后续写')
        assert.ok((await w.ctx()).modified)
        assert.equal((await w.ctx()).evidence.length, 1)
        assert.equal((await step((t) => deleteNodeSubtree(t, w.branch))).nodes[w.branch], undefined)
        const second = createTree({ title: '第二棵', rootBotName: '研究助手' })
        const s = await load(w)
        assert.equal((await save(w, via, [second, ...s.trees], s.prefs)).status, 200)
        const t = await load(w)
        assert.equal(t.trees.length, 2)
        // 省略不是删除，明确说明才删。
        const rest = t.trees.filter((x: MindTree) => x.id !== second.id)
        assert.equal((await save(w, via, rest, t.prefs)).code, 'REMOVAL')
        const { id, rootId, createdAt } = second
        assert.equal((await save(w, via, rest, t.prefs, { removedTree: { id, rootId, createdAt } })).status, 200)
        await w.restart()
        assert.deepEqual((await load(w)).trees.map((x: MindTree) => x.id), [w.tree.id])
      })
  })

  test('同一客户端不重新载入也能连续保存，返回结果可以接着编辑', () => world(false, async (w) => {
    const s = await load(w)
    const one = renameTree(s.trees[0], '第一次')
    assert.equal((await save(w, 'saveState', [one], s.prefs)).status, 200)
    const two = updateNode(one, w.sibling, { conclusion: '第二次' })
    const res = await save(w, 'saveState', [two], s.prefs)
    assert.equal(res.status, 200, res.error)
    const three = updateNode(res.trees[0], w.sibling, { conclusion: '第三次' })
    assert.equal((await save(w, 'state', [three], res.prefs)).status, 200)
    const now = (await live(w))!
    assert.deepEqual([now.title, now.nodes[w.sibling].conclusion], ['第一次', '第三次'])
  }))

  test('两边改同一处、删掉别处刚更新的节点、挂到别处已删的节点、互相移动成环：都拒绝', async () => {
    const cases: Record<string, [(w: any) => Promise<any>, (t: MindTree, w: any) => MindTree]> = {
      同一标题: [(w) => w.post('nodes/update', { nodeId: w.sibling, patch: { title: '别处' } }), (t, w) => updateNode(t, w.sibling, { title: '这里' })],
      同一树名: [(w) => w.post('trees/rename', { title: '别处' }), (t) => renameTree(t, '这里')],
      删更新过的: [(w) => adopt(w), (t, w) => deleteNodeSubtree(t, w.branch)],
      删后有新子: [(w) => w.post('nodes/add', { parentId: w.branch, title: '新子' }), (t, w) => deleteNodeSubtree(t, w.branch)],
      移到已删: [(w) => w.post('nodes/delete', { nodeId: w.branch }), (t, w) => reparentNode(t, w.sibling, w.branch)],
      成环: [(w) => w.post('nodes/reparent', { nodeId: w.sibling, newParentId: w.branch }), (t, w) => reparentNode(t, w.branch, w.sibling)],
      锁定未见正文: [(w) => adopt(w), (t, w) => updateNode(t, w.branch, { status: 'decided' })],
      改依据: [async () => undefined, (t, w) => ({ ...t, nodes: { ...t.nodes, [w.branch]: { ...t.nodes[w.branch], evidenceIds: ['x'] } } })]
    }
    for (const [name, [other, mine]] of Object.entries(cases))
      for (const via of VIA)
        await world(false, async (w) => {
          const s = await load(w)
          await other(w)
          const before = raw(w)
          const res = await save(w, via, [mine(s.trees[0], w)], s.prefs)
          assert.equal(res.status, 409, name)
          assert.ok(['CONFLICT', 'DELETED', 'READ_ONLY'].includes(res.code), name + res.code)
          assert.equal(raw(w), before, name)
        })
  })

  test('一次保存里有一处冲突就整体不写；旧偏好不覆盖新偏好', () => world(false, async (w) => {
    const other = createTree({ title: '第二棵', rootBotName: '研究助手' })
    const s0 = await load(w)
    await save(w, 'state', [other, ...s0.trees], s0.prefs)
    const s = await load(w)
    await w.post('prefs', { viewMode: 'outline' })
    await w.post('trees/delete', { treeId: other.id })
    const before = raw(w)
    const res = await save(w, 'state', s.trees.map((t: MindTree) => renameTree(t, '都改名')), s.prefs)
    assert.equal(res.code, 'DELETED')
    assert.equal(raw(w), before)
    const ok = await save(w, 'state', s.trees.filter((t: MindTree) => t.id === w.tree.id).map((t: MindTree) => renameTree(t, '改名')), s.prefs)
    assert.equal(ok.status, 200)
    assert.equal((await load(w)).prefs.viewMode, 'outline')
  }))

  test('印记被改动、换到别的节点或来自别的存储都不算数', () => world(false, async (w) => {
    const s = await load(w)
    const t = s.trees[0]
    const copied = { ...t.nodes[w.sibling], id: 'node_copy', title: '复制来的' }
    const withCopy = {
      ...t, nodes: { ...t.nodes, node_copy: copied, [w.parent]: { ...t.nodes[w.parent], childrenOrder: [...t.nodes[w.parent].childrenOrder, 'node_copy'] } }
    }
    // 复制出的新节点算新增，不会冒充原节点。
    assert.equal((await save(w, 'state', [withCopy], s.prefs)).status, 200)
    assert.equal((await w.node('node_copy')).title, '复制来的')
    const forged = { ...t, title: '伪造', stamp: { ...t.stamp, n: 999 } }
    assert.equal((await save(w, 'state', [forged], s.prefs)).code, 'BASE_REQUIRED')
    assert.equal((await save(w, 'state', [renameTree(t, '改')], s.prefs, { base: '7.x' })).code, 'BASE_REQUIRED')
  }))

  test('删除记录会清理，清理后旧快照和重放的新增仍不能复活', () => {
    const prefs = { viewMode: 'mindmap', closeChildChatOnDecide: false } as UserPrefs
    const keep = createTree({ title: '保留', rootBotName: '甲' })
    let sync = firstSync('k', [])
    let trees: MindTree[] = []
    const step = (next: MindTree[]) => { ({ trees, sync } = advance(trees, next, sync)) }
    step([keep])
    const early = present({ trees, prefs }, sync)
    const lost = addChildNode(trees[0], keep.rootId, { role: 'explore', title: '被删', id: 'n_lost' }).tree
    step([lost])
    const withLost = present({ trees, prefs }, sync)
    step([deleteNodeSubtree(trees[0], 'n_lost')])
    for (let i = 0; i < MAX_GONE + 5; i++) {
      step([addChildNode(trees[0], keep.rootId, { role: 'explore', title: 'x', id: 'n' + i }).tree])
      step([deleteNodeSubtree(trees[0], 'n' + i)])
    }
    assert.ok(Object.keys(sync.gone).length <= MAX_GONE)
    assert.equal(sync.gone[keep.id + '/n_lost'], undefined)
    const apply = (list: MindTree[]) => mergeClient({ trees, prefs }, sync, { trees: list }, true)
    // 有印记：不复活。没有印记的同 ID 新增：旧基准已不足以证明，拒绝。
    assert.equal(apply(withLost.trees).trees[0].nodes.n_lost, undefined)
    assert.throws(() => apply([addChildNode(early.trees[0], keep.rootId, { role: 'explore', title: '被删', id: 'n_lost' }).tree]), /版本基准/)
    const fresh = present({ trees, prefs }, sync)
    const added = apply([addChildNode(fresh.trees[0], keep.rootId, { role: 'explore', title: '真新增', id: 'n_new' }).tree])
    assert.equal(added.trees[0].nodes.n_new.title, '真新增')
  })

  test('旧版插件写过存储后，之前签发的印记全部作废', () => world(false, async (w) => {
    const s = await load(w)
    await save(w, 'state', [renameTree(s.trees[0], '一')], s.prefs)
    const issued = await load(w)
    // 旧版保存时只写 version、trees、prefs。
    const storage = w.host.data().storage as any
    const { trees, prefs } = storage['mindtree.state.v1']
    await w.restart()
    await w.storage.set('mindtree.state.v1', { version: 1, trees, prefs })
    await w.restart()
    assert.equal((await save(w, 'state', [renameTree(issued.trees[0], '二')], issued.prefs)).code, 'BASE_REQUIRED')
    const again = await load(w)
    assert.equal((await save(w, 'state', [renameTree(again.trees[0], '三')], again.prefs)).status, 200)
  }))
})

describe('同类入口', () => {
  test('删除后以相同 ID 重放新增：侧栏新建、整树新建和附带来源都拒绝，不留孤立数据', () => world(false, async (w) => {
    const first = await load(w)
    const { base } = first
    const tree = createTree({ title: '侧栏新树', rootBotName: '研究助手' })
    const create = { create: [tree], sources: [pick()], base }
    await w.rpc('mindtree.editTrees', create)
    const made = await w.backend().plan({ treeId: tree.id, rootId: tree.rootId, action: 'context' })
    assert.equal(made.context.selection.sources.length, 1)
    // 丢失回执后的重试不重复新建。
    await w.rpc('mindtree.editTrees', create)
    assert.equal((await load(w)).trees.length, 2)
    await w.rpc('mindtree.editTrees', { remove: { id: tree.id, rootId: tree.rootId, createdAt: tree.createdAt } })
    await w.restart()
    const before = raw(w)
    for (const again of [create, { create: [tree] }]) assert.match(await rejects(w.rpc('mindtree.editTrees', again)), /已在别处删除/)
    assert.match(await rejects(w.rpc('mindtree.attachSources', { tree, sources: [pick()] })), /已被删除/)
    for (const via of VIA) assert.equal((await save(w, via, [tree, ...first.trees], first.prefs)).code, 'DELETED')
    assert.equal(raw(w), before)
    // 删除之后才载入的客户端明确新建同一棵树，是新的意图。
    const s = await load(w)
    assert.equal((await save(w, 'state', [tree, ...s.trees], s.prefs)).status, 200)
    assert.equal((await load(w)).trees.length, 2)
  }))

  test('改名带所见旧名：别处已改名则拒绝；已删的树改名明确失败', () => world(false, async (w) => {
    await w.post('trees/rename', { title: '别处的名字', from: '审查树' })
    assert.equal((await w.post('trees/rename', { title: '这里', from: '审查树' })).status, 409)
    assert.match(await rejects(w.rpc('mindtree.editTrees', { rename: { treeId: w.tree.id, title: '这里', from: '审查树' } })), /别处改为/)
    assert.equal((await live(w))!.title, '别处的名字')
    await w.post('trees/delete')
    assert.equal((await w.post('trees/rename', { title: '这里' })).code, 'DELETED')
  }))

  test('删除示例后重新导入可用，旧示例快照不能混入', () => world(false, async (w) => {
    await w.post('trees/demo')
    const old = await load(w)
    const demo = old.trees.find((t: MindTree) => t.id !== w.tree.id)
    await w.post('trees/delete', { treeId: demo.id })
    await new Promise((r) => setTimeout(r, 3))
    await w.post('trees/demo')
    const res = await save(w, 'state', old.trees.map((t: MindTree) => (t.id === demo.id ? renameTree(t, '旧示例改名') : t)), old.prefs)
    assert.equal(res.code, 'DELETED')
    assert.notEqual((await load(w)).trees.find((t: MindTree) => t.id === demo.id).title, '旧示例改名')
  }))

  test('不说明依据的正文改写不能覆盖已有正文，空正文仍可直接写', () => world(false, async (w) => {
    const put = (conclusion: string, base?: string) =>
      w.post('nodes/update', { patch: { conclusion }, ...(base === undefined ? {} : { base: { conclusion: base } }) })
    assert.equal((await put('甲写的')).status, 200)
    const late = await put('乙写的')
    assert.deepEqual([late.status, late.code], [409, 'CONFLICT'])
    assert.equal((await w.node()).conclusion, '甲写的')
    assert.equal((await put('乙接着写', '甲写的')).status, 200)
  }))
})

describe('忽略候选', () => {
  test('缺标识或不符都返回 409 且零写入；没有候选返回无变化；所见一致才忽略', async () => {
    for (const sourced of [true, false])
      await world(true, async (w) => {
        const nothing = await w.post('nodes/pending-conclusion', { action: 'dismiss' })
        assert.deepEqual([nothing.status, nothing.changed], [200, false])
        if (sourced) {
          await w.set([pick()])
          await w.run()
          await w.distill()
        } else {
          await w.backend().edit(async (s: any) => {
            const state = await s.loadState()
            const t = updateNode(state.trees[0], w.branch, { conclusion: '手写', distillMeta: { pendingAutoConclusion: '无来源候选', lastAutoText: '旧' } })
            await s.saveState([t], state.prefs)
          })
        }
        const seen = await w.look()
        assert.equal(seen.runId === '', !sourced)
        const before = raw(w)
        for (const bad of [
          {}, { runId: seen.runId }, { candidateId: seen.candidateId }, { ...seen, candidateId: '' },
          { ...seen, candidateId: 'x' }, { ...seen, runId: 'x' }
        ]) {
          const res = await w.post('nodes/pending-conclusion', { action: 'dismiss', ...bad })
          assert.equal(res.status, 409, JSON.stringify(bad))
          assert.equal(raw(w), before)
        }
        const res = await w.post('nodes/pending-conclusion', { action: 'dismiss', runId: seen.runId, candidateId: seen.candidateId })
        assert.deepEqual([res.status, res.changed], [200, true])
        assert.equal((await w.node()).distillMeta?.pendingAutoConclusion, undefined)
      })
  })
})

describe('同一轮并发提炼', () => {
  /** Start one distillation and hold its model call. */
  async function hold(w: any, answer: string) {
    const started = deferred<void>()
    const go = deferred<void>()
    w.hooks.model = async () => { started.resolve(); await go.promise; return answer }
    const result = w.post('distill')
    await started.promise
    return { go: () => go.resolve(), result }
  }

  test('先发起的后返回：不替换后发起且已展示的候选，重启后代次不倒退', () => world(true, async (w) => {
    await w.set([pick()])
    await w.run()
    const slow = await hold(w, '先发起的 SLOW_A 建议加大投入。')
    w.hooks.model = async () => '后发起的 FAST_B 建议缩小范围。'
    assert.equal((await w.distill()).status, 200)
    slow.go()
    const late = await slow.result
    assert.equal(late.status, 409)
    assert.match(late.error, /较晚开始的一次提炼/)
    assert.match((await w.node()).distillMeta.pendingAutoConclusion, /FAST_B/)
    const turns = () => {
      const s: any = Object.entries(w.host.data().storage).find(([k]) => k.startsWith('mindtree.context.'))![1]
      return s.turns[w.branch]
    }
    assert.deepEqual(turns(), { taken: 2, applied: 2 })
    await w.restart()
    w.hooks.model = async () => '重启后的 THIRD_C 建议维持现状。'
    assert.equal((await w.distill()).status, 200)
    assert.deepEqual(turns(), { taken: 3, applied: 3 })
    assert.equal((await w.accept()).status, 200)
    assert.match((await w.node()).conclusion, /THIRD_C/)
  }))

  test('较新的一次失败、结论为空或引用无效：较早的结果仍然有效', async () => {
    for (const bad of [async () => { throw new Error('模型不可用') }, async () => '依据 S99-U1 采用。'])
      await world(true, async (w) => {
        await w.set([pick()])
        await w.run()
        const slow = await hold(w, '先发起的 SLOW_A 建议加大投入。')
        // 自动提炼不走本地兜底，失败就是没有结果。
        w.hooks.model = bad
        await w.sync()
        slow.go()
        assert.equal((await slow.result).status, 200)
        assert.match((await w.node()).distillMeta.pendingAutoConclusion, /SLOW_A/)
      })
  })

  test('候选被忽略后，更早发起的迟回不会把它换回来；自动与手动同样计次', () => world(true, async (w) => {
    await w.set([pick()])
    await w.run()
    const slow = await hold(w, '手动先发起的 SLOW_A 建议加大投入。')
    w.hooks.model = async () => '自动后发起的 AUTO_B 建议缩小范围。'
    await w.sync()
    assert.match((await w.node()).distillMeta.pendingAutoConclusion, /AUTO_B/)
    const { runId, candidateId } = w.seen
    assert.equal((await w.post('nodes/pending-conclusion', { action: 'dismiss', runId, candidateId })).status, 200)
    slow.go()
    assert.equal((await slow.result).status, 409)
    assert.equal((await w.node()).distillMeta?.pendingAutoConclusion, undefined)
  }))

  test('无来源提炼同样按发起次序', () => world(true, async (w) => {
    const slow = await hold(w, '先发起的 SLOW_A 建议加大投入。')
    w.hooks.model = async () => '后发起的 FAST_B 建议缩小范围。'
    assert.equal((await w.distill()).status, 200)
    const shown = (await w.node()).conclusion
    assert.match(shown, /FAST_B/)
    slow.go()
    assert.equal((await slow.result).status, 409)
    assert.equal((await w.node()).conclusion, shown)
  }))
})
