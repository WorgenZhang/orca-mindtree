// History of texts: when a version is made, what it is called, how two are compared, what a
// restore may touch, and that no failed write leaves text and history apart.
import { assert, describe, test } from 'orca/testing'
import { payloadOf } from './context.fixture.ts'
import type { RecordLine } from './core/context.ts'
import { compareContents, differenceOf, pieces, type Content } from './core/versions.ts'
import { deltaText } from './mainview/history.js'
import type { ParagraphMark } from './core/paragraphs.ts'
import { deferred, pick, rejects, T, world } from './review.fixture.ts'

const at = (id: string, role: 'user' | 'assistant', text: string, minute: number): RecordLine => ({ id, role, text, at: T + minute * 60_000, nontext: 0 })
const P = (text: string, status: string, refs: string[], quote?: string, quoteRef?: string) => ({ text, status, refs, ...(quote ? { quote, quoteRef } : {}) })
const H = P('# 计划', '标题', [])
const first = (...rows: object[]) => (body: string) => JSON.stringify({ request: payloadOf(body).request, paragraphs: [H, ...rows] })
const items = (...rows: object[]) => (body: string) => JSON.stringify({ request: payloadOf(body).request, items: rows })
const NEW = (text: string, status: string, ref: string, quote: string) => ({ target: 'NEW', text, status, ref, quote, refs: [ref] })
const list = async (w: any, node = w.root, extra = {}) => (await w.plan('versions', extra, node)).versions
const kinds = async (w: any, node = w.root) => (await list(w, node)).items.map((m: any) => m.kind).reverse()
const save = (w: any, markdown: string, extra = {}) => w.plan('save', { markdown, ...extra }, w.root)
const text = async (w: any) => (await w.plan('read', {}, w.root)).doc.markdown
const type = async (w: any, conclusion: string, node = w.branch) => {
  const before = (await w.node(node)).conclusion
  const r = await w.post('nodes/update', { nodeId: node, patch: { conclusion }, base: { conclusion: before } })
  assert.equal(r.status, 200, r.error)
}
const settle = (w: any, node = w.branch) => w.plan('settle', {}, node)
const restore = async (w: any, version: string, node = w.root, extra = {}) => w.plan('restore', { version, now: (await list(w, node, extra)).now, ...extra }, node)
const compare = (w: any, from: string, to: string, node = w.root, extra = {}) => w.plan('compare', { from, to, ...extra }, node).then((r: any) => r.compare)
const adopt = (w: any, r: any, row: object = {}) => w.plan('adopt', { request: r.request, selected: [{ index: 0, confirmed: true, ...(r.candidate[0].paragraphs ? { parts: r.candidate[0].paragraphs.map(({ id }: any) => ({ id })) } : { text: r.candidate[0].text }), ...row }] }, w.root)
const seed = (w: any) => { w.a.lines = [at('a1', 'user', '讨论灌溉方式', 1), at('a2', 'assistant', '建议先测水压', 2)]; w.b.lines = [at('b1', 'user', '讨论灌溉方式', 1)] }
const snap = async (w: any) => JSON.stringify(await Promise.all((await w.storage.keys()).filter((k: string) => !k.includes('serverBinding')).sort().map(async (k: string) => [k, await w.storage.get(k)])))
const count = async (w: any, body: () => Promise<unknown>) => {
  let n = 0
  w.hooks.write = async () => { n++ }
  try { await body() } finally { w.hooks.write = async () => {} }
  return n
}
/** One adopted main text with a paragraph from window 1 and one from window 2. */
const adopted = async (w: any, rows = [P('采用滴灌方案，先试两周。', '待核实', ['S1-U1']), P('先测量东侧空地的水压。', '助手建议', ['S1-A2'])]) => {
  seed(w)
  await w.set([pick(1), pick(2)], false, w.root)
  w.orca.reply = first(...rows)
  const r = await w.run(w.root)
  await adopt(w, r)
}
const dispatched = async (w: any, answer = '最终采用绿色车道并在周五进行验证。') => {
  seed(w)
  if (!(await w.ctx()).selection.sources.length) await w.set([pick(1)])
  w.orca.reply = () => '讨论如下。' + answer
  await w.run()
  w.hooks.model = async () => answer
  assert.equal((await w.distill()).status, 200)
}

/** Text, pointer, index and contents agree. Returns the state of each chain that has one. */
async function consistent(w: any, label = '') {
  const keys: string[] = await w.storage.keys()
  const state: any = await w.storage.get('mindtree.state.v1')
  const known = new Set<string>()
  for (const key of keys.filter((k) => k.startsWith('mindtree.versions.'))) {
    const index: any = await w.storage.get(key)
    for (const [chain, c] of Object.entries(index.chains) as any)
      for (const m of c.items) {
        known.add(m.id)
        const v: any = await w.storage.get('mindtree.version.' + key.split('.')[2] + '.' + m.id)
        assert.ok(v, label + ' 索引列出的版本缺内容')
        assert.equal(v.chain, chain)
        assert.ok(m.parent === null || c.items.some((x: any) => x.id === m.parent) || c.cleared, label + ' 父版本缺失')
      }
  }
  for (const key of keys.filter((k) => k.startsWith('mindtree.version.'))) assert.ok(known.has(key.split('.')[3]), label + ' 有内容却不在历史里')
  const pointers = state.trees.flatMap((t: any) => Object.values(t.nodes).map((n: any) => n.versionId)).filter(Boolean)
  for (const key of keys.filter((k) => k.startsWith('mindtree.plan.'))) { const d: any = await w.storage.get(key); if (d.version) pointers.push(d.version) }
  for (const p of pointers) assert.ok(known.has(p), label + ' 指针悬空')
}

describe('版本的建立', () => {
  test('主线：人工、逐字采纳、改字采纳、只存摘要、重复保存，类别与父版本逐条相等', () =>
    world(false, async (w) => {
      await save(w, '# 计划\n\n手写的开头。')
      await save(w, '# 计划\n\n手写的开头。')
      await save(w, '# 计划\n\n手写的开头。', { summary: '一句摘要' })
      seed(w)
      await w.set([pick(1)], false, w.root)
      w.orca.reply = items(NEW('先测水压。', '助手建议', 'S1-A2', '建议先测水压'))
      await adopt(w, await w.run(w.root))
      w.orca.reply = items(NEW('再看预算。', '待核实', 'S2-U1', '讨论灌溉方式'))
      await adopt(w, await w.run(w.root), { text: '再看预算，周五定。' })
      await save(w, '# 计划\n\n手写的开头。')
      await save(w, '# 计划')
      await save(w, '# 计划\n\n手写的开头。')
      await w.restart()
      const h = await list(w)
      const rows = [...h.items].reverse()
      assert.deepEqual(rows.map((m: any) => [m.kind, m.via, m.bot?.name]), [
        ['manual', '保存正文', undefined], ['adopted', '采纳候选', '执行助手'], ['adopted-edited', '采纳候选', '执行助手'],
        ['manual', '保存正文', undefined], ['manual', '保存正文', undefined], ['manual', '保存正文', undefined]
      ])
      rows.forEach((m: any, i: number) => assert.deepEqual(m.parent, i ? { id: rows[i - 1].id } : 'none'))
      assert.equal(h.state, 'recorded')
      assert.equal(h.head, rows.at(-1).id)
      assert.deepEqual(rows[1].delta, { added: 1, removed: 0, changed: 0, sources: 0 })
      assert.ok(rows[1].batch && rows[2].batch && rows[1].batch !== rows[2].batch)
      await consistent(w)
    }))

  test('正文未变、依据变了：建新版并标明', () =>
    world(false, async (w) => {
      await adopted(w, [P('同一句话。', '待核实', ['S1-U1'])])
      await save(w, '')
      w.orca.reply = first(P('同一句话。', '待核实', ['S4-U1']))
      await adopt(w, await w.run(w.root))
      const [last, , before] = (await list(w)).items
      const c = await compare(w, before.id, last.id)
      assert.deepEqual(c.rows.map((r: any) => [r.state, r.sources?.map((s: any) => s.what)]), [['same', undefined], ['changed', ['window']]])
      assert.equal(c.delta.changed, 0)
      // 直接在同一正文上只换依据：恢复到前一版
      await restore(w, before.id)
      const [top] = (await list(w)).items
      assert.deepEqual([top.kind, top.sameText, top.delta.sources], ['restored', true, 1])
    }))

  test('支线：连续手改合成一版；失焦、锁定、派发、采纳和空闲各自定稿；定稿后不变', () =>
    world(false, async (w) => {
      for (const t of ['一', '一二', '一二三']) await type(w, t)
      let h = await list(w, w.branch)
      assert.deepEqual([h.state, h.items.length, h.effects.draft], ['draft', 0, true])
      assert.ok(h.current.draftSince)
      assert.equal((await settle(w)).settled, true)
      assert.equal((await settle(w)).settled, false)
      await type(w, '一二三四')
      assert.equal((await w.post('nodes/decide', { conclusion: '一二三四', base: { conclusion: '一二三四' } })).status, 200)
      await type(w, '锁定后又改')
      await w.post('nodes/reset-status')
      await dispatched(w)
      await type(w, '采纳前手改')
      assert.equal((await w.accept()).status, 409)
      await dispatched(w)
      assert.equal((await w.accept({ base: '采纳前手改' })).status, 200)
      h = await list(w, w.branch)
      const rows = [...h.items].reverse()
      const texts = await Promise.all(rows.map(async (m: any) => (await compare(w, m.id, m.id, w.branch)).rows.map((r: any) => r.after.text).join()))
      assert.deepEqual(rows.map((m: any, i: number) => [m.kind, texts[i]]), [
        ['manual', '一二三'], ['manual', '一二三四'], ['manual', '锁定后又改'], ['manual', '采纳前手改'], ['adopted', '最终采用绿色车道并在周五进行验证。']
      ])
      assert.ok(rows.at(-1).run && rows.at(-1).batch && rows.at(-1).bot.name === '执行助手')
      const kept = await w.storage.get((await w.storage.keys()).find((k: string) => k.endsWith(rows[0].id)))
      await type(w, '再改')
      await settle(w)
      assert.deepEqual(await w.storage.get((await w.storage.keys()).find((k: string) => k.endsWith(rows[0].id))), kept)
      await consistent(w)
    }))

  test('空闲一段时间自动定稿；重启后未定稿的手改也会补成版本，不丢内容', () =>
    world(false, async (w) => {
      await type(w, '重启前写的')
      w.hooks.idle = 30
      await w.restart()
      assert.equal((await w.node()).conclusion, '重启前写的')
      for (let i = 0; i < 200 && (await list(w, w.branch)).state === 'draft'; i++) await new Promise((r) => setTimeout(r, 5))
      assert.deepEqual([(await list(w, w.branch)).state, await kinds(w, w.branch)], ['recorded', ['manual']])
      await type(w, '重启前写的，再续')
      for (let i = 0; i < 200 && (await list(w, w.branch)).state === 'draft'; i++) await new Promise((r) => setTimeout(r, 5))
      assert.deepEqual(await kinds(w, w.branch), ['manual', 'manual'])
    }))

  test('空闲定稿失败：正文仍在，过一会儿自动再试', () =>
    world(false, async (w) => {
      w.hooks.idle = 30
      await w.restart()
      await type(w, '写了一半')
      let failed = 0
      w.hooks.write = async (key: string) => { if (key.startsWith('mindtree.version') && failed++ < 2) throw new Error('合成写入失败') }
      for (let i = 0; i < 400 && (await list(w, w.branch)).state === 'draft'; i++) await new Promise((r) => setTimeout(r, 5))
      assert.ok(failed > 2)
      assert.deepEqual([(await w.node()).conclusion, await kinds(w, w.branch)], ['写了一半', ['manual']])
      await consistent(w)
    }))

  test('改来改去又回到原样：不建版本；A→B→A 三版都留', () =>
    world(false, async (w) => {
      await type(w, 'A')
      await settle(w)
      await type(w, 'AB')
      await type(w, 'A')
      assert.deepEqual([(await list(w, w.branch)).state, (await settle(w)).settled], ['recorded', false])
      await type(w, 'B')
      await settle(w)
      await type(w, 'A')
      await settle(w)
      assert.deepEqual((await list(w, w.branch)).items.map((m: any) => m.chars), [1, 1, 1])
    }))
})

describe('写入入口清单', () => {
  const tree = async (w: any) => (await w.backend().loadState()).trees.find((t: any) => t.id === w.tree.id)
  // 每个会改正文的入口，以及它留下的类别。漏掉的入口会显示为 external。
  const ENTRIES: [string, (w: any) => Promise<any>, string[]][] = [
    ['编辑正文', async (w) => { await type(w, '手改'); await settle(w) }, ['manual']],
    ['锁定并带入正文', (w) => w.post('nodes/decide', { conclusion: '锁定时的正文' }), ['manual']],
    ['锁定空节点，以标题填充', (w) => w.post('nodes/decide', {}), ['manual']],
    ['整树保存 HTTP', async (w) => { const s = await w.backend().loadState(); s.trees[0].nodes[w.branch].conclusion = '整树改'; assert.equal((await w.post('state', { trees: s.trees, prefs: s.prefs, base: s.base })).status, 200); await settle(w) }, ['manual']],
    ['整树保存面板', async (w) => { const s = await w.rpc('mindtree.loadState', undefined); s.trees[0].nodes[w.branch].conclusion = '面板改'; await w.rpc('mindtree.saveState', { trees: s.trees, prefs: s.prefs, base: s.base }); await settle(w) }, ['manual']],
    ['整树保存时一并锁定', async (w) => { const s = await w.backend().loadState(); Object.assign(s.trees[0].nodes[w.branch], { conclusion: '一并锁定', status: 'decided' }); await w.rpc('mindtree.saveState', { trees: s.trees, prefs: s.prefs, base: s.base }) }, ['manual']],
    ['派发时带着未定稿的手改', async (w) => { await type(w, '派发前写的'); await w.legacy() }, ['manual']],
    ['采纳派发结果', async (w) => { await dispatched(w); await w.accept() }, ['adopted']],
    ['提炼定论直写', async (w) => { await w.legacy(); assert.equal((await w.post('distill')).status, 200) }, ['auto']],
    ['自动提炼直写', async (w) => { await w.legacy(); await w.sync() }, ['auto']],
    ['采纳无来源候选', async (w) => { await w.legacy(); await w.sync(); await type(w, '先手改'); w.orca.reply = () => '新的回复：最终采用红色车道并在周六进行验证。'; w.hooks.model = async () => '最终采用红色车道并在周六进行验证。'; await w.backend().dispatchNodes(w.tree.id, [w.branch], '执行助手', undefined, { followUpInstruction: '再看' }); await w.sync(); assert.equal((await w.accept()).status, 200) }, ['auto', 'manual', 'adopted']]
  ]
  for (const [name, run, want] of ENTRIES)
    test('支线入口：' + name, () => world(false, async (w) => {
      await run(w)
      assert.deepEqual(await kinds(w, w.branch), want)
      assert.equal((await list(w, w.branch)).state, 'recorded')
      await consistent(w)
    }))
  test('否决、恢复默认、移动、改题、合回主线不改正文，不建版本；未定稿的手改随状态变化定稿', () =>
    world(false, async (w) => {
      await type(w, '正文')
      await w.post('nodes/reject', { rejectReason: '不做' })
      assert.deepEqual(await kinds(w, w.branch), ['manual'])
      await w.post('nodes/reset-status')
      await w.post('nodes/reparent', { newParentId: w.root })
      await w.post('nodes/update', { patch: { title: '新题' }, base: { title: '子议题' } })
      await w.rpc('mindtree.mergeToMain', { treeId: w.tree.id, nodeIds: [w.branch], summaryText: '汇总' })
      assert.equal((await tree(w)).merges.length, 1)
      assert.deepEqual(await kinds(w, w.branch), ['manual'])
      assert.equal((await list(w)).items.length, 0)
    }))
  test('新建和导入带正文的节点：记为导入；示例与侧栏新建都有版本', () =>
    world(false, async (w) => {
      await w.post('trees/demo')
      const demo = (await w.backend().loadState()).trees.find((t: any) => t.id !== w.tree.id && Object.values(t.nodes).some((n: any) => n.conclusion))
      const node: any = Object.values(demo.nodes).find((n: any) => n.conclusion)
      const h = (await w.backend().plan({ action: 'versions', treeId: demo.id, rootId: demo.rootId, nodeId: node.id, ...(node.id === demo.rootId ? { chain: 'core' } : {}) })).versions
      assert.deepEqual([h.state, h.items.map((m: any) => [m.kind, m.via])], ['recorded', [['import', '示例导入']]])
      const made = structuredClone(demo)
      Object.assign(made, { id: 'side-tree', createdAt: made.createdAt + 1 })
      const strip = (o: any) => { for (const k of ['stamp', 'versionId', 'draft', 'evidenceIds']) delete o[k] }
      strip(made)
      Object.values(made.nodes).forEach(strip)
      await w.rpc('mindtree.editTrees', { create: [made] })
      const side = (await w.backend().plan({ action: 'versions', treeId: made.id, rootId: made.rootId, nodeId: node.id, ...(node.id === made.rootId ? { chain: 'core' } : {}) })).versions
      assert.deepEqual(side.items.map((m: any) => [m.kind, m.via]), [['import', '侧栏新建']])
      await consistent(w)
    }))
  test('没有说明来源的写入记为外部；调用方带来的版本字段不算数；残留的手改标记不冒充手改', () =>
    world(false, async (w) => {
      await type(w, '一')
      await settle(w)
      const own = (await w.node()).versionId
      const s = await w.backend().loadState()
      Object.assign(s.trees[0].nodes[w.branch], { conclusion: '直接写入', versionId: 'fake', restored: 'fake', draft: { since: 1, at: 1, print: 'x' } })
      const direct = (x: any) => w.backend().edit((locked: any) => locked.saveState(x.trees, x.prefs))
      await direct(s)
      const h = await list(w, w.branch)
      assert.deepEqual([h.items.map((m: any) => m.kind), h.items[0].parent], [['external', 'manual'], { id: own }])
      const node = await w.node()
      assert.deepEqual([node.versionId, node.restored, node.draft], [h.items[0].id, undefined, undefined])
      const again = await w.backend().loadState()
      again.trees[0].nodes[w.branch].versionId = 'fake'
      await direct(again)
      assert.equal((await w.node()).versionId, h.items[0].id)
      // 旧版插件改了正文，却原样留下手改标记
      await type(w, '手改中')
      const raw: any = structuredClone(await w.storage.get('mindtree.state.v1'))
      raw.trees[0].nodes[w.branch].conclusion = '旧版改的'
      await w.storage.set('mindtree.state.v1', raw)
      assert.equal((await list(w, w.branch)).state, 'external')
      await type(w, '再手改')
      await settle(w)
      assert.deepEqual(await kinds(w, w.branch), ['manual', 'external', 'external', 'manual'])
    }))

  test('客户端不能伪造、改写或删除版本记录', () =>
    world(false, async (w) => {
      await type(w, '真的')
      await settle(w)
      const before = await list(w, w.branch)
      for (const forge of [{ versionId: 'x' }, { draft: { since: 1, at: 1, print: 'x' } }, { restored: 'x' }]) {
        const s = await w.backend().loadState()
        Object.assign(s.trees[0].nodes[w.branch], forge)
        assert.match(await rejects(w.rpc('mindtree.saveState', { trees: s.trees, prefs: s.prefs, base: s.base })), /不能直接改写/)
        const fresh = { ...structuredClone(s.trees[0]), id: 't' + Object.keys(forge)[0] }
        delete fresh.stamp
        for (const n of Object.values(fresh.nodes) as any[]) { delete n.stamp; if (n.id !== w.branch) { delete n.versionId; delete n.draft } }
        assert.ok(await rejects(w.rpc('mindtree.editTrees', { create: [fresh] })))
      }
      assert.deepEqual(await list(w, w.branch), before)
    }))
})

describe('写入失败', () => {
  const OPS: [string, (w: any) => Promise<any>, (w: any) => Promise<unknown>, (w: any) => Promise<string>][] = [
    ['主线保存', async (w) => { await save(w, '# 旧') }, (w) => save(w, '# 新\n\n内容'), text],
    ['主线采纳', async (w) => { await save(w, '# 旧'); seed(w); await w.set([pick(1)], false, w.root); w.orca.reply = items(NEW('先测水压。', '助手建议', 'S1-A2', '建议先测水压')); w.r = await w.run(w.root) }, (w) => adopt(w, w.r), text],
    ['主线恢复', async (w) => { await adopted(w); await save(w, '# 后来'); w.v = (await list(w)).items[1].id }, (w) => restore(w, w.v), text],
    ['主线恢复到没有批次的版本', async (w) => { await save(w, '# 最早'); await save(w, ''); await adopted(w); w.v = (await list(w)).items.at(-1).id }, (w) => restore(w, w.v), text],
    ['支线手改', async (w) => { await type(w, '旧'); await settle(w) }, (w) => type(w, '新'), async (w) => (await w.node()).conclusion],
    ['支线定稿', async (w) => { await type(w, '旧'); await settle(w); await type(w, '旧加') }, (w) => settle(w), async (w) => (await w.node()).conclusion],
    ['支线锁定', async (w) => { await type(w, '旧') }, async (w) => { const r = await w.post('nodes/decide', { conclusion: '新', base: { conclusion: '旧' } }); if (r.status !== 200) throw new Error(r.error) }, async (w) => (await w.node()).conclusion],
    ['支线采纳', async (w) => { await type(w, '旧'); await dispatched(w) }, async (w) => { const r = await w.accept(); if (r.status !== 200) throw new Error(r.error) }, async (w) => (await w.node()).conclusion],
    ['支线恢复', async (w) => { await type(w, '旧'); await settle(w); await type(w, '未定稿'); w.v = (await list(w, w.branch)).items[0].id }, (w) => restore(w, w.v, w.branch), async (w) => (await w.node()).conclusion],
    ['清理', async (w) => { for (const t of ['# 1', '# 2', '# 3']) await save(w, t) }, async (w) => { const h = await list(w); return w.plan('clear', { mode: 'all', count: 2, now: h.now }, w.root) }, text],
    ['删除树', async (w) => { await type(w, '旧'); await settle(w) }, async (w) => { if (!(await w.node())) return; const r = await w.post('trees/delete'); if (r.status !== 200) throw new Error(r.error) }, async (w) => (await w.node())?.conclusion ?? '（已删除）'],
    ['删除节点', async (w) => { await type(w, '旧'); await settle(w) }, async (w) => { const r = await w.post('nodes/delete'); if (r.status !== 200) throw new Error(r.error) }, async (w) => (await w.node())?.conclusion ?? '（已删除）']
  ]
  for (const [name, prepare, act, read] of OPS)
    test(name + '：第 1、2、3……次写入失败后，正文、指针、历史仍一致，重启后可再做', async () => {
      let writes = 0
      let after = ''
      await world(false, async (w) => {
        await prepare(w)
        writes = await count(w, () => act(w))
        after = await read(w)
        await consistent(w, name)
      })
      assert.ok(writes >= 1, name)
      for (let k = 0; k < writes; k++)
        for (const lasting of [false, true])
          await world(false, async (w) => {
            await prepare(w)
            const before = await read(w)
            let n = 0
            w.hooks.write = async () => { if (n++ === k || (lasting && n > k)) throw new Error('合成写入失败') }
            await act(w).catch(() => undefined)
            w.hooks.write = async () => {}
            const label = name + ' 第 ' + (k + 1) + '/' + writes + (lasting ? ' 次起全部' : ' 次') + '失败'
            const mid = await read(w)
            assert.ok(mid === before || mid === after, label + '：正文成了别的内容 ' + mid)
            await w.restart()
            assert.equal(await read(w), mid, label)
            await consistent(w, label)
            for (const node of [w.root, w.branch]) {
              if (!(await w.node(node))) continue
              const h = await list(w, node)
              assert.ok(!['external', 'existing'].includes(h.state), label + '：' + h.state)
              for (const m of h.items) await compare(w, m.id, 'current', node)
            }
            if (mid === before && mid !== after) {
              if (name.includes('恢复')) w.v = (await list(w, name.includes('支线') ? w.branch : w.root)).items.find((m: any) => m.id === w.v).id
              // 主线候选只在内存里，重启后本来就没有。
              if (name !== '主线采纳') { await act(w); assert.equal(await read(w), after, label + '：重做') }
            }
          })
    })
})

describe('写入失败当场', () => {
  const contents = async (w: any) => (await w.storage.keys()).filter((k: string) => k.startsWith('mindtree.version.')).length
  test('正文没写成：不等重启就撤回已写的版本内容', () =>
    world(false, async (w) => {
      await save(w, '# 一')
      await type(w, '一')
      const before = await contents(w)
      const fail = (hit: (key: string, n: number) => boolean) => { let n = 0; w.hooks.write = async (key: string, what: string) => { if (what === 'set' && hit(key, n++)) throw new Error('合成写入失败') } }
      fail((key) => key.startsWith('mindtree.plan.'))
      assert.ok(await rejects(save(w, '# 二')))
      assert.equal(await contents(w), before)
      fail((key) => key === 'mindtree.state.v1')
      assert.ok(await rejects(settle(w)))
      assert.equal(await contents(w), before)
      // 两版要写（原有的未定稿正文、锁定时的正文），第二版写不进去
      fail((_, n) => n === 1)
      assert.notEqual((await w.post('nodes/decide', { conclusion: '二', base: { conclusion: '一' } })).status, 200)
      assert.equal(await contents(w), before)
      w.hooks.write = async () => {}
      await consistent(w)
    }))
  test('只有索引没写成：保存仍算成功，历史不缺', () =>
    world(false, async (w) => {
      await save(w, '# 一')
      w.hooks.write = async (key: string) => { if (key.startsWith('mindtree.versions.')) throw new Error('合成写入失败') }
      await save(w, '# 二')
      await save(w, '# 三')
      w.hooks.write = async () => {}
      assert.deepEqual([await text(w), (await list(w)).items.length], ['# 三', 3])
      await w.restart()
      await consistent(w)
    }))
})

describe('恢复', () => {
  test('追加为新版本，记录来源，中间版本都在；正文、逐段依据、批次一起回来；不发送、不调用模型', () =>
    world(false, async (w) => {
      await adopted(w)
      const paras = (await w.ctx(w.root)).paragraphs
      const first_ = (await list(w)).items[0]
      w.b.lines.push(at('b2', 'user', '补充一条', 5))
      w.orca.reply = items(NEW('补充内容。', '待核实', 'S4-U2', '补充一条'))
      await adopt(w, await w.run(w.root))
      await save(w, '# 全改了')
      const [sent, models, sel] = [w.orca.sent.length, w.prompts.length, (await w.ctx(w.root)).selection]
      const r = await restore(w, first_.id)
      assert.equal(r.restored.changed, true)
      const h = await list(w)
      assert.deepEqual(h.items.map((m: any) => m.kind), ['restored', 'manual', 'adopted', 'adopted'])
      assert.deepEqual([h.items[0].from, h.items[0].parent], [first_.id, { id: h.items[1].id }])
      await w.restart()
      const ctx = await w.ctx(w.root)
      assert.deepEqual(ctx.paragraphs, paras)
      assert.equal(ctx.evidence.length, 1)
      assert.deepEqual([w.orca.sent.length, w.prompts.length, ctx.selection], [sent, models, sel])
      assert.deepEqual(r.restored.paragraphs.map((p: any) => p.state), ['none', 'ok', 'ok'])
      // 恢复之后仍可与后来的版本对比，并能再恢复回去，两批依据都在
      await restore(w, h.items[2].id)
      assert.equal((await w.ctx(w.root)).evidence.length, 2)
      assert.ok((await text(w)).includes('补充内容'))
      // 新批次不会重复用掉旧编号
      await restore(w, first_.id)
      w.orca.reply = items(NEW('又一条。', '待核实', 'S6-U1', '讨论灌溉方式'))
      await adopt(w, await w.run(w.root))
      await consistent(w)
    }))

  test('与当前相同：无变化、零写入；重复点击和重放只生效一次', () =>
    world(false, async (w) => {
      await save(w, '# 一')
      await save(w, '# 二')
      const h = await list(w)
      assert.equal(await count(w, async () => assert.equal((await restore(w, h.items[0].id)).restored.changed, false)), 0)
      const ask = { version: h.items[1].id, now: h.now }
      const all = await Promise.allSettled([1, 2, 3].map(() => w.plan('restore', ask, w.root)))
      assert.deepEqual(all.map((a) => a.status).sort(), ['fulfilled', 'rejected', 'rejected'])
      assert.match(await rejects(w.plan('restore', ask, w.root)), /已变化，未执行/)
      assert.equal((await list(w)).items.length, 3)
    }))

  test('正文、依据、节点或候选在查看之后变化：拒绝，零写入；缺少当前标识也拒绝', () =>
    world(false, async (w) => {
      await type(w, '一')
      await settle(w)
      await type(w, '二')
      await settle(w)
      const [, old] = (await list(w, w.branch)).items
      const changes: [string, () => Promise<unknown>][] = [
        ['手改', () => type(w, '三')], ['定稿', () => settle(w)], ['改题', () => w.post('nodes/update', { patch: { title: '别的题' }, base: { title: '子议题' } })],
        ['锁定', () => w.post('nodes/decide', { conclusion: '三', base: { conclusion: '三' } })], ['解锁', () => w.post('nodes/reset-status')], ['派发并出候选', () => dispatched(w)]
      ]
      for (const [name, change] of changes) {
        const { now } = await list(w, w.branch)
        await change()
        const before = await snap(w)
        assert.match(await rejects(w.plan('restore', { version: old.id, now })), /已变化，未执行/, name)
        assert.equal(await snap(w), before, name)
      }
      assert.match(await rejects(w.plan('restore', { version: old.id })), /已变化/)
      assert.match(await rejects(w.plan('restore', { version: 'none', now: (await list(w, w.branch)).now })), /已清理或不属于/)
      // 别的节点的版本不能用
      await type(w, '兄弟', w.parent)
      await settle(w, w.parent)
      const other = (await list(w, w.parent)).items[0].id
      assert.match(await rejects(w.plan('restore', { version: other, now: (await list(w, w.branch)).now })), /不属于/)
      assert.match(await rejects(compare(w, other, 'current', w.branch)), /不属于/)
    }))

  test('未定稿手改先成为版本，不丢；锁定状态和来源选择不变', () =>
    world(false, async (w) => {
      await type(w, '一')
      await w.set([pick(1)])
      await w.post('nodes/decide', { conclusion: '一', base: { conclusion: '一' } })
      await type(w, '锁定后改了')
      const old = (await list(w, w.branch)).items[0]
      const r = await restore(w, old.id, w.branch)
      assert.equal(r.restored.changed, true)
      const node = await w.node()
      assert.deepEqual([node.conclusion, node.status, node.draft], ['一', 'decided', undefined])
      assert.deepEqual(await kinds(w, w.branch), ['manual', 'manual', 'restored'])
      assert.equal((await w.ctx()).selection.sources.length, 1)
    }))

  test('恢复前的执行、候选、提炼和迟回都作废，即使正文又与派发时相同', () =>
    world(false, async (w) => {
      await type(w, '派发时的正文')
      await settle(w)
      const base = (await list(w, w.branch)).items[0].id
      await dispatched(w)
      const seen = await w.look()
      await type(w, '中间改过')
      await settle(w)
      assert.equal((await list(w, w.branch)).effects.candidate, true)
      await restore(w, base, w.branch)
      const late = await w.accept(seen)
      assert.ok(late.status === 409 || late.changed === false)
      const node = await w.node()
      assert.deepEqual([node.conclusion, node.distillMeta?.pendingAutoConclusion, node.contextRunId], ['派发时的正文', undefined, undefined])
      const models = w.prompts.length
      assert.notEqual((await w.distill()).status, 200)
      await w.sync()
      assert.equal(w.prompts.length, models)
      assert.equal((await w.node()).conclusion, '派发时的正文')
    }))

  test('提炼已进入模型时恢复：迟回不写入（有来源和无来源）', async () => {
    for (const sourced of [true, false])
      await world(false, async (w) => {
        await type(w, '一')
        await settle(w)
        const v = (await list(w, w.branch)).items[0].id
        await type(w, '二')
        await settle(w)
        await type(w, '一')
        await settle(w)
        if (sourced) { seed(w); await w.set([pick(1)]); w.orca.reply = () => '按 S1-U1 讨论。'; await w.run() } else await w.legacy()
        const [inside, gate] = [deferred<void>(), deferred<void>()]
        w.hooks.model = async () => { inside.resolve(); await gate.promise; return '最终采用红色车道并在周六进行验证。' }
        const late = w.post('distill')
        await inside.promise
        await type(w, '三')
        await restore(w, v, w.branch)
        gate.resolve()
        assert.notEqual((await late).status, 200)
        const node = await w.node()
        assert.deepEqual([node.conclusion, node.distillMeta?.pendingAutoConclusion], ['一', undefined], String(sourced))
        assert.equal((await list(w, w.branch)).items[0].kind, 'restored')
      })
  })

  test('主线执行途中恢复：后续不再发送，旧候选不能采纳', () =>
    world(false, async (w) => {
      await save(w, '# 一')
      await save(w, '# 二')
      const old = (await list(w)).items[1].id
      w.a.lines = [0, 1, 2].map((n) => at('L' + n, 'user', n + '绿'.repeat(10000), n))
      await w.set([pick(1)], false, w.root)
      const { request } = await w.plan('prepare', { botId: 'bot-x' }, w.root)
      await w.plan('send', { request }, w.root)
      assert.equal((await list(w)).effects.running, true)
      await restore(w, old)
      const sent = w.orca.sent.length
      assert.ok(await rejects(w.plan('result', { request }, w.root)))
      assert.equal(w.orca.sent.length, sent)
      w.orca.reply = items(NEW('候选。', '待核实', 'S1-U1', '讨论灌溉方式'))
      seed(w)
      const r = await w.run(w.root)
      assert.equal((await list(w)).effects.candidate, true)
      await restore(w, (await list(w)).items[1].id)
      assert.ok(await rejects(adopt(w, r)))
      assert.equal(await text(w), '# 二')
    }))

  test('依据失效或读不到：正文照常恢复，逐段如实标注；旧决策不升级', () =>
    world(false, async (w) => {
      w.a.lines = [at('a1', 'user', '我决定采用滴灌', 1)]
      w.b.lines = [at('b1', 'user', '讨论预算', 1)]
      await w.set([pick(1), pick(2)], false, w.root)
      w.orca.reply = first(P('采用滴灌。', '决策', ['S1-U1'], '我决定采用滴灌', 'S1-U1'), P('看预算。', '待核实', ['S2-U1']))
      await adopt(w, await w.run(w.root))
      const key = (await w.storage.keys()).find((k: string) => k.startsWith('mindtree.plan.'))
      const d: any = await w.storage.get(key)
      for (const m of d.marks) delete m.said
      await w.storage.set(key, d)
      await save(w, '# 后来')
      const old = (await list(w)).items[1]
      assert.equal(old.kind, 'external')
      w.a.lines = []
      w.b.unreadable = true
      const r = await restore(w, old.id)
      assert.deepEqual(r.restored.paragraphs.map((p: any) => p.state), ['none', 'invalid', 'unreadable'])
      const p = (await w.ctx(w.root)).paragraphs[1]
      assert.deepEqual([p.status, p.old, await text(w)], ['决策', true, '# 计划\n\n采用滴灌。\n\n看预算。'])
      w.orca.before = () => { throw new Error('读取失败') }
      await save(w, '# 再改')
      const again = await restore(w, old.id)
      w.orca.before = undefined
      assert.ok(again.restored.changed && (again.restored.unchecked || again.restored.paragraphs.every((x: any) => x.state !== 'ok')))
    }))

  test('恢复已写入而核验出错：仍算恢复成功，并说明没有核验', () =>
    world(false, async (w) => {
      await save(w, '# 一')
      await save(w, '# 二')
      const v = (await list(w)).items[1].id
      w.hooks.write = async (key: string) => { if (key.startsWith('mindtree.versions.')) w.hooks.read = async (k: string) => { if (k.startsWith('mindtree.context.')) throw new Error('读不到') } }
      const r = await restore(w, v)
      w.hooks.write = async () => {}
      w.hooks.read = async () => {}
      assert.deepEqual([r.restored.changed, r.restored.paragraphs, await text(w)], [true, undefined, '# 一'])
      assert.match(r.restored.unchecked, /读不到/)
    }))

  test('两次查看之间正文被别处直接改写，或出现了候选：旧标识都不能用', () =>
    world(false, async (w) => {
      await type(w, '一')
      await settle(w)
      const v = (await list(w, w.branch)).items[0].id
      const write = async (conclusion: string) => {
        const s: any = structuredClone(await w.storage.get('mindtree.state.v1'))
        s.trees[0].nodes[w.branch].conclusion = conclusion
        await w.storage.set('mindtree.state.v1', s)
      }
      await write('旧版写的')
      let { now, state } = await list(w, w.branch)
      assert.equal(state, 'external')
      await write('旧版又写的')
      assert.match(await rejects(w.plan('restore', { version: v, now })), /已变化/)
      seed(w)
      await w.set([pick(1)])
      w.orca.reply = () => '讨论。'
      await w.run()
      ;({ now } = await list(w, w.branch))
      w.hooks.model = async () => '采用绿色车道。'
      assert.equal((await w.distill()).status, 200)
      assert.match(await rejects(w.plan('restore', { version: v, now })), /已变化/)
      assert.equal((await w.node()).conclusion, '旧版又写的')
    }))

  test('已删节点和树不能恢复，也不因恢复请求复活', () =>
    world(false, async (w) => {
      await save(w, '# 主线')
      await type(w, '一')
      await settle(w)
      const h = await list(w, w.branch)
      await w.post('nodes/delete')
      assert.match(await rejects(w.plan('restore', { version: h.items[0].id, now: h.now })), /已删除/)
      assert.equal(await w.node(), undefined)
      await w.post('trees/delete')
      assert.match(await rejects(w.plan('restore', { version: h.items[0].id, now: h.now })), /已移除/)
      assert.ok(!(await w.storage.keys()).some((k: string) => k.startsWith('mindtree.version')))
    }))
})

describe('对比', () => {
  const c = (n: string, text = 'h'): ParagraphMark => ({ kind: 'cited', status: '待核实', cites: [{ run: 'r' + n, ref: 'S1-U1', mark: ['m', 1, 'U', text] }] })
  const doc = (...rows: [string, ParagraphMark][]): Content => ({ text: rows.map(([t]) => t).join('\n\n'), marks: rows.map(([, m]) => m), batches: [] })
  const where = (x: any) => ({ chatId: x.run, name: '窗' + x.run })
  const brief = (a: Content, b: Content) => compareContents(a, b, where).map((r) => r.state + (r.moved ? '~' : '') + (r.sources ? ':' + r.sources.map((s) => s.what).join() : ''))
  const X = '两窗都有的同一句话。'
  test('同文不同源是来源变化；几条同文对应不上就如实说明，不串位', () => {
    assert.deepEqual(brief(doc([X, c('1')]), doc([X, c('2')])), ['changed:window'])
    assert.deepEqual(brief(doc([X, c('1')], [X, c('2')]), doc([X, c('2')], [X, c('1')])), ['same', 'changed~'])
    assert.deepEqual(brief(doc([X, c('1')], [X, c('2')]), doc([X, c('3')], [X, c('4')])), ['unclear', 'unclear', 'unclear', 'unclear'])
    assert.deepEqual(brief(doc([X, c('1')], [X, c('2')]), doc([X, c('2')])), ['removed', 'same'])
    assert.deepEqual(brief(doc([X, { ...c('1'), id: 'p1' }], [X, { ...c('2'), id: 'p2' }]), doc([X, { ...c('2'), id: 'p1' }], [X, { ...c('2'), id: 'p2' }])), ['changed:window', 'same'])
  })
  test('段内改动、增删、移动、状态变化', () => {
    const [A, B, D] = ['东侧空地先试滴灌两周。', '预算上限三千元。', '联系物业确认时间。']
    const m: ParagraphMark = { kind: 'manual' }
    const rows = compareContents(doc([A, m], [B, m]), doc([A.replace('两周', '三周'), m], [D, m], [B, m]), where)
    assert.deepEqual(rows.map((r) => r.state), ['changed', 'added', 'same'])
    assert.deepEqual(rows[0].pieces, [[0, '东侧空地先试滴灌'], [-1, '两'], [1, '三'], [0, '周。']])
    assert.deepEqual(brief(doc([A, m], [B, m], [D, m]), doc([D, m], [A, m], [B, m])), ['changed~', 'same', 'same'])
    assert.deepEqual(brief(doc([A, c('1')]), doc([A, { ...c('1'), kind: 'edited' }])), ['changed:kind'])
    assert.deepEqual(brief(doc([A, c('1')]), doc([A, { ...c('1'), status: '决策' }])), ['changed:status'])
  })
  test('段内差异能还原两边，改得太多就整段替换', () => {
    for (const [a, b] of [['abc 甲乙丙', 'abc 乙丁丙丙'], ['', '新'], ['旧', ''], ['重复重复重复', '重复重'], ['一'.repeat(3000), '二'.repeat(3000)], ['Plan A works', 'Plan B works well']]) {
      const p = pieces(a, b)
      assert.equal(p.filter(([k]) => k <= 0).map(([, t]) => t).join(''), a)
      assert.equal(p.filter(([k]) => k >= 0).map(([, t]) => t).join(''), b)
    }
  })
  test('只差空行、只换顺序、只换批次：如实说明，不说成没有差异', () =>
    world(false, async (w) => {
      const [A, B] = ['东侧空地先试滴灌两周。', '预算上限三千元。']
      const texts = [A + '\n\n' + B, A + '\n\n' + B + '\n', B + '\n\n' + A]
      for (const t of texts) await save(w, t)
      const [three, two, one] = (await list(w)).items
      assert.deepEqual([two.delta, deltaText(two.delta)], [{ added: 0, removed: 0, changed: 0, sources: 0, blank: true }, '只有空行或空白不同'])
      assert.deepEqual([three.delta.moved, deltaText(three.delta)], [1, '调整 1 段位置'])
      assert.equal((await compare(w, one.id, two.id)).delta.blank, true)
      assert.equal(deltaText((await compare(w, one.id, one.id)).delta), '没有差异')
      const row = { text: A, marks: [{ kind: 'manual' as const }], batches: ['x'] }
      const other = { ...row, batches: ['y'] }
      assert.equal(differenceOf(row, other, compareContents(row, other, () => undefined)).batch, true)
    }))
  test('任意两版与当前正文可比；只读：不读聊天、不发送、不写入', () =>
    world(false, async (w) => {
      await adopted(w)
      await save(w, '# 计划\n\n采用滴灌方案，先试三周。\n\n先测量东侧空地的水压。')
      await save(w, '# 计划\n\n先测量东侧空地的水压。')
      const h = await list(w)
      w.orca.reads.length = 0
      const n = await count(w, async () => {
        const [c3, c2, c1] = h.items.map((m: any) => m.id)
        const far = await compare(w, c1, c3)
        assert.deepEqual([far.delta, far.same], [{ added: 0, removed: 1, changed: 0, sources: 0 }, 2])
        const near = await compare(w, c1, c2)
        assert.deepEqual([near.rows[1].state, near.rows[1].sources.map((s: any) => s.what)], ['changed', ['kind']])
        assert.equal(near.rows[1].before.cites[0].chatId, w.a.id)
        assert.deepEqual((await compare(w, c3, 'current')).delta, { added: 0, removed: 0, changed: 0, sources: 0 })
        assert.deepEqual((await compare(w, c3, c1)).delta.added, 1)
      })
      assert.deepEqual([n, w.orca.reads.length, w.orca.sent.length], [0, 0, 1])
    }))
})

describe('清理与生命周期', () => {
  test('清空旧版本：当前正文与依据不变，父版本显示已清理，仍可对比、恢复、继续', () =>
    world(false, async (w) => {
      await adopted(w)
      const before = (await w.ctx(w.root)).paragraphs
      await save(w, '# 二')
      await save(w, '# 三')
      await restore(w, (await list(w)).items.at(-1).id)
      let h = await list(w)
      assert.ok(h.bytes > 0)
      assert.match(await rejects(w.plan('clear', { mode: 'all', count: 1, now: h.now }, w.root)), /数量/)
      assert.match(await rejects(w.plan('clear', { mode: 'all', count: 3, now: 'x' }, w.root)), /已变化/)
      // 保留第二版起
      assert.equal((await w.plan('clear', { mode: 'before', version: h.items[2].id, count: 1, now: h.now }, w.root)).cleared, 1)
      h = await list(w)
      assert.deepEqual([h.items.length, h.items.at(-1).parent, h.cleared.count], [3, 'cleared', 1])
      assert.equal((await w.plan('clear', { mode: 'all', count: 2, now: h.now }, w.root)).cleared, 2)
      await w.restart()
      h = await list(w)
      assert.deepEqual([h.items.length, h.items[0].parent, h.cleared.count, h.state], [1, 'cleared', 3, 'recorded'])
      assert.deepEqual((await w.ctx(w.root)).paragraphs, before)
      await save(w, '# 清理后')
      const v = (await list(w)).items[1].id
      assert.ok((await compare(w, v, 'current')).delta.removed)
      await restore(w, v)
      assert.deepEqual((await w.ctx(w.root)).paragraphs, before)
      assert.match(await rejects(w.plan('clear', { mode: 'other', count: 1, now: (await list(w)).now }, w.root)), /请选择/)
      await consistent(w)
    }))

  test('仍被版本引用的批次保留，没人引用的才清掉', () =>
    world(false, async (w) => {
      await dispatched(w)
      await w.accept()
      const one = (await w.node()).evidenceIds[0]
      await dispatched(w, '改为采用蓝色车道并在周日进行验证。')
      await w.accept()
      const h = await list(w, w.branch)
      await restore(w, h.items[1].id, w.branch)
      const runs = async () => Object.values(((await w.storage.get((await w.storage.keys()).find((k: string) => k.startsWith('mindtree.context.')))) as any).runs).filter((r: any) => r.adoptedAt).map((r: any) => r.id)
      assert.equal((await runs()).length, 2)
      assert.deepEqual((await w.node()).evidenceIds, [one])
      const now = await list(w, w.branch)
      await w.plan('clear', { mode: 'all', count: 2, now: now.now })
      assert.deepEqual(await runs(), [one])
      await type(w, '又改')
      await settle(w)
      const last = await list(w, w.branch)
      await w.plan('clear', { mode: 'before', version: last.items[0].id, count: 1, now: last.now })
      assert.deepEqual(await runs(), [one])
    }))

  test('恢复到采纳之前再清空历史：那次派发仍算已采纳，不能再写入一次', () =>
    world(false, async (w) => {
      await type(w, '采纳之前')
      await settle(w)
      const v = (await list(w, w.branch)).items[0].id
      await dispatched(w)
      const seen = w.seen
      assert.equal((await w.accept()).status, 200)
      await restore(w, v, w.branch)
      const h = await list(w, w.branch)
      await w.plan('clear', { mode: 'all', count: h.items.length - 1, now: h.now })
      const models = w.prompts.length
      assert.notEqual((await w.distill()).status, 200)
      assert.notEqual((await w.accept(seen)).status === 200 && (await w.node()).conclusion !== '采纳之前', true)
      assert.deepEqual([w.prompts.length, (await w.node()).conclusion], [models, '采纳之前'])
    }))

  test('删节点、子树和树：历史一起清理；移动保留；同 ID 重建不接旧历史；旧快照不复活', () =>
    world(false, async (w) => {
      for (const node of [w.parent, w.branch, w.sibling]) { await type(w, '正文' + node, node); await settle(w, node) }
      const old = await w.backend().loadState()
      await w.post('nodes/reparent', { newParentId: w.root })
      assert.equal((await list(w, w.branch)).items.length, 1)
      await w.post('nodes/reparent', { newParentId: w.parent })
      await w.post('nodes/delete', { nodeId: w.parent })
      await consistent(w)
      assert.ok(!(await w.storage.keys()).some((k: string) => k.startsWith('mindtree.version')))
      await w.rpc('mindtree.saveState', { trees: old.trees, prefs: old.prefs, base: old.base }).catch(() => undefined)
      assert.equal(await w.node(), undefined)
      // 以相同 ID 新建
      const s = await w.backend().loadState()
      const root = s.trees[0].nodes[w.root]
      s.trees[0].nodes[w.branch] = { ...structuredClone(root), id: w.branch, parentId: w.root, role: 'explore', title: '重建', conclusion: '', childrenOrder: [], createdAt: Date.now() + 5 }
      delete s.trees[0].nodes[w.branch].stamp
      root.childrenOrder = [w.branch]
      await w.rpc('mindtree.saveState', { trees: s.trees, prefs: s.prefs, base: s.base })
      assert.equal((await w.node())?.title, '重建')
      assert.deepEqual([(await list(w, w.branch)).items.length, (await list(w, w.branch)).state], [0, 'empty'])
    }))

  test('启动时清掉旧版插件删树、删节点留下的历史，读不到状态时什么都不删', () =>
    world(false, async (w) => {
      await type(w, '一')
      await settle(w)
      await save(w, '# 一')
      const keep = async () => (await w.storage.keys()).filter((k: string) => k.startsWith('mindtree.version')).length
      const state: any = await w.storage.get('mindtree.state.v1')
      const all = await keep()
      await w.storage.delete('mindtree.state.v1')
      await w.restart()
      assert.equal(await keep(), all)
      const cut = structuredClone(state)
      delete cut.trees[0].nodes[w.branch]
      cut.trees[0].nodes[w.parent].childrenOrder = [w.sibling]
      await w.storage.set('mindtree.state.v1', cut)
      await w.restart()
      await consistent(w)
      assert.equal(await keep(), 2)
      await w.storage.set('mindtree.state.v1', { ...cut, trees: [] })
      await w.restart()
      assert.equal(await keep(), 0)
    }))

  test('清理与保存、恢复并发：只有先到的那个依据旧标识的操作成功', () =>
    world(false, async (w) => {
      for (const t of ['# 1', '# 2', '# 3']) await save(w, t)
      const h = await list(w)
      const got = await Promise.allSettled([
        w.plan('clear', { mode: 'all', count: 2, now: h.now }, w.root), w.plan('restore', { version: h.items[1].id, now: h.now }, w.root), save(w, '# 4')
      ])
      assert.equal(got[0].status, 'fulfilled')
      assert.equal(got[1].status, 'rejected')
      await consistent(w)
      assert.equal((await list(w)).state, 'recorded')
    }))
})

describe('删除不留正文', () => {
  const SECRET = '被删正文甲乙丙'
  const NOTE = 'mindtree.gone.v1'
  const holding = async (w: any, what = SECRET) => {
    const out: string[] = []
    for (const k of await w.storage.keys()) if (JSON.stringify(await w.storage.get(k)).includes(what)) out.push(k.split('.').slice(0, 2).join('.'))
    return out
  }
  /** Do something while the index cannot be written: the content is there and in use, the index misses it. */
  const unlisted = async (w: any, body: () => Promise<unknown>) => {
    let missed = 0
    w.hooks.write = async (key: string) => { if (key.startsWith('mindtree.versions.')) { missed++; throw new Error('合成写入失败') } }
    try { await body() } finally { w.hooks.write = async () => {} }
    assert.ok(missed > 0, '索引确实没写成')
  }
  const put = async (w: any, value: string, node = w.branch) => { await type(w, value, node); await settle(w, node) }
  const live = async (w: any) => (await w.backend().loadState()).trees.find((t: any) => t.id === w.tree.id)
  const identity = (w: any) => ({ id: w.tree.id, rootId: w.root, createdAt: w.tree.createdAt })
  const whole = async (w: any) => { const s = await w.backend().loadState(); return { trees: s.trees.filter((t: any) => t.id !== w.tree.id), prefs: s.prefs, base: s.base, removedTree: identity(w) } }
  const ok = async (work: Promise<any>) => { const r = await work; assert.equal(r.status, 200, r.error) }
  const DELETE: [string, (w: any) => Promise<unknown>, boolean][] = [
    ['删节点', (w) => ok(w.post('nodes/delete')), false],
    ['删子树', (w) => ok(w.post('nodes/delete', { nodeId: w.parent })), false],
    ['删树', (w) => ok(w.post('trees/delete')), true],
    ['整树保存删树（HTTP）', async (w) => ok(w.post('state', await whole(w))), true],
    ['整树保存删树（面板）', async (w) => w.rpc('mindtree.saveState', await whole(w)), true],
    ['侧栏删树', async (w) => w.rpc('mindtree.editTrees', { remove: identity(w), base: (await w.backend().loadState()).base }), true]
  ]
  for (const [name, remove, tree] of DELETE)
    for (const indexed of [false, true])
      test(name + '：' + (indexed ? '已有索引，最新一版没列入' : '从未有过索引') + '，删完当场就没有被删正文', () =>
        world(false, async (w) => {
          if (indexed) { await put(w, SECRET + '一'); await save(w, '# 主线' + (tree ? SECRET : '')); await put(w, '旁支一' + (tree ? SECRET : ''), w.root) }
          await unlisted(w, async () => {
            await put(w, SECRET + '二')
            await put(w, '核心留下' + (tree ? SECRET : ''), w.root)
            await save(w, '# 主线留下' + (tree ? SECRET : ''))
          })
          await remove(w)
          assert.deepEqual(await holding(w), [])
          assert.deepEqual((await w.storage.keys()).filter((k: string) => k === NOTE), [])
          if (tree) assert.deepEqual((await w.storage.keys()).filter((k: string) => k.startsWith('mindtree.version')), [])
          else {
            // 别处没列入索引、仍在使用的版本一个不少
            const seen = async () => [await kinds(w), (await list(w, w.root, { chain: 'core' })).items.length, (await list(w)).state]
            const before = await seen()
            assert.deepEqual(before, [indexed ? ['manual', 'manual'] : ['manual'], indexed ? 2 : 1, 'recorded'])
            for (const m of (await list(w)).items) await compare(w, m.id, 'current')
            await w.restart()
            assert.deepEqual(await seen(), before)
            await consistent(w)
          }
        }))

  for (const [name, remove, tree] of DELETE)
    test(name + '：清理途中每一步失败，都留下标记，不重启也会在下次保存或稍后清完', () =>
      world(false, async (w) => { void tree
        w.hooks.idle = 15
        await w.restart()
        const other = structuredClone(await live(w))
        let steps = 0
        for (let k = 0; k < 40; k++) {
          // 每轮一棵新树，免得互相影响
          const made = structuredClone(other)
          const strip = (o: any) => { for (const f of ['stamp', 'versionId', 'draft', 'restored', 'evidenceIds']) delete o[f] }
          strip(made); Object.values(made.nodes).forEach(strip)
          Object.assign(made, { id: 't' + k, createdAt: made.createdAt + k + 1 })
          made.nodes[w.branch].conclusion = SECRET
          made.nodes[w.root].conclusion = '留下'
          await w.rpc('mindtree.editTrees', { create: [made], base: (await w.backend().loadState()).base })
          const at = { ...w, tree: made, post: (path: string, extra: any = {}) => w.post(path, { treeId: made.id, nodeId: w.branch, ...extra }) }
          Object.defineProperty(at, 'storage', { get: () => w.storage })
          let n = 0
          let hit = false
          let removed = false
          w.hooks.write = async (key: string, what: string) => {
            if (key === 'mindtree.state.v1' && what === 'set') { removed = true; return }
            if (removed && n++ >= k) { hit = true; throw new Error('合成删除失败') }
          }
          await remove(at)
          const still = await holding(w)
          if (hit) {
            steps++
            assert.ok((await w.storage.keys()).includes(NOTE), name + ' 第 ' + k + ' 步失败后没有标记')
          } else assert.deepEqual(still, [])
          w.hooks.write = async () => {}
          if (k % 2) { const s = await w.backend().loadState(); await w.backend().edit((l: any) => l.saveState(s.trees, s.prefs)) }
          else for (let i = 0; i < 400 && (await w.storage.keys()).includes(NOTE); i++) await new Promise((r) => setTimeout(r, 5))
          assert.deepEqual([await holding(w), (await w.storage.keys()).includes(NOTE)], [[], false], name + ' 第 ' + k + ' 步')
          if (!hit) break
        }
        assert.ok(steps >= 3, '至少注入到标记、内容、索引三步：' + steps)
        w.hooks.idle = 60_000
      }))

  test('标记写不进去：拒绝删除，什么都不变；删除没提交：标记撤掉，节点和历史照旧', () =>
    world(false, async (w) => {
      await put(w, SECRET)
      const before = await snap(w)
      for (const bad of [NOTE, 'mindtree.state.v1']) {
        w.hooks.write = async (key: string, what: string) => { if (key === bad && what === 'set') throw new Error('合成写入失败') }
        assert.notEqual((await w.post('nodes/delete')).status, 200)
        w.hooks.write = async () => {}
        assert.equal(await snap(w), before, bad)
      }
      // 标记也撤不掉：它只对真正删掉的东西有效
      w.hooks.write = async (key: string, what: string) => { if (key === 'mindtree.state.v1' || (key === NOTE && what === 'delete')) throw new Error('合成写入失败') }
      assert.notEqual((await w.post('nodes/delete')).status, 200)
      w.hooks.write = async () => {}
      assert.ok((await w.storage.keys()).includes(NOTE))
      await w.restart()
      assert.deepEqual([(await w.node()).conclusion, (await list(w, w.branch)).items.length, (await w.storage.keys()).includes(NOTE)], [SECRET, 1, false])
      await consistent(w)
    }))

  test('删除已经落盘却报错：标记按实际存下的内容处理，正文照样清掉', () =>
    world(false, async (w) => {
      await put(w, SECRET)
      const cut: any = structuredClone(await w.storage.get('mindtree.state.v1'))
      delete cut.trees[0].nodes[w.branch]
      cut.trees[0].nodes[w.parent].childrenOrder = cut.trees[0].nodes[w.parent].childrenOrder.filter((id: string) => id !== w.branch)
      w.hooks.write = async (key: string) => { if (key === 'mindtree.state.v1') { await w.storage.set(key, cut); throw new Error('已写入却报错') } }
      assert.notEqual((await w.post('nodes/delete')).status, 200)
      w.hooks.write = async () => {}
      assert.deepEqual([await w.node(), await holding(w)], [undefined, []])
    }))

  test('清理没完成时用相同标识重建：拒绝；清完后可以重建，不接旧历史、旧来源', () =>
    world(false, async (w) => {
      seed(w)
      await w.set([pick(1)])
      await unlisted(w, () => put(w, SECRET))
      w.hooks.write = async (key: string, what: string) => { if (what === 'delete' && key.startsWith('mindtree.version')) throw new Error('合成删除失败') }
      await ok(w.post('nodes/delete'))
      const again = async () => {
        const s = await w.backend().loadState()
        const t = s.trees.find((x: any) => x.id === w.tree.id)
        t.nodes[w.branch] = { id: w.branch, parentId: w.root, role: 'explore', status: 'open', title: '重建', prompt: '', conclusion: '', childrenOrder: [], createdAt: Date.now() + 5, updatedAt: Date.now() }
        t.nodes[w.root].childrenOrder = [...t.nodes[w.root].childrenOrder, w.branch]
        return w.post('state', { trees: s.trees, prefs: s.prefs, base: s.base })
      }
      const r = await again()
      assert.deepEqual([r.status, await w.node()], [409, undefined])
      assert.match(r.error, /还没有清理完/)
      w.hooks.write = async () => {}
      await ok(again())
      assert.equal((await w.node()).title, '重建')
      assert.deepEqual([(await list(w, w.branch)).items, (await w.ctx()).selection.sources, await holding(w)], [[], [], []])
    }))

  test('清空旧版本：没列入索引的旧版和无人引用的内容一起清掉；内容删除失败会自动再删', () =>
    world(false, async (w) => {
      w.hooks.idle = 15
      await w.restart()
      await put(w, '旁支')
      await save(w, '# 起点')
      await unlisted(w, async () => { await save(w, '# ' + SECRET); await save(w, '# 现在') })
      // 写到一半、撤回也失败的内容
      w.hooks.write = async (key: string, what: string) => { if (key.startsWith('mindtree.plan.') || (what === 'delete' && key.startsWith('mindtree.version.'))) throw new Error('合成写入失败') }
      assert.ok(await rejects(save(w, '# 没写成 ' + SECRET)))
      w.hooks.write = async () => {}
      assert.equal((await holding(w)).length, 2)
      let h = await list(w)
      assert.equal(h.items.length, 3)
      assert.equal((await w.plan('clear', { mode: 'all', count: 2, now: h.now }, w.root)).cleared, 2)
      assert.deepEqual(await holding(w), [], '当场清完，不靠稍后的清理')
      await save(w, '# ' + SECRET + '又一次')
      await save(w, '# 起点二')
      await save(w, '# 现在')
      h = await list(w)
      let failed = 0
      w.hooks.write = async (key: string, what: string) => { if (what === 'delete' && key.startsWith('mindtree.version.') && !failed++) throw new Error('合成删除失败') }
      assert.equal((await w.plan('clear', { mode: 'all', count: 3, now: h.now }, w.root)).cleared, 3)
      assert.equal(failed, 1)
      for (let i = 0; i < 400 && (await holding(w)).length; i++) await new Promise((r) => setTimeout(r, 5))
      w.hooks.write = async () => {}
      assert.deepEqual(await holding(w), [])
      assert.deepEqual([await text(w), (await list(w)).items.length, (await list(w, w.branch)).items.length], ['# 现在', 1, 1])
      await consistent(w)
    }))

  test('索引损坏时删节点和树：正文照样清掉', () =>
    world(false, async (w) => {
      await put(w, SECRET)
      await save(w, '# ' + SECRET + '主线')
      const key = (await w.storage.keys()).find((k: string) => k.startsWith('mindtree.versions.'))
      await w.storage.set(key, { v: 9 })
      await ok(w.post('nodes/delete'))
      assert.equal((await holding(w)).length, 2)
      await ok(w.post('trees/delete'))
      assert.deepEqual(await holding(w), [])
    }))

  test('读取失败时清理旧版本：中止，不把读不到的版本当成无人引用', () =>
    world(false, async (w) => {
      await unlisted(w, async () => { await save(w, '# 一'); await save(w, '# 二') })
      const h = await list(w)
      const head = h.items[0].id
      w.hooks.read = async (key: string) => { if (key.endsWith(head)) throw new Error('读不到') }
      assert.ok(await rejects(w.plan('clear', { mode: 'all', count: 1, now: h.now }, w.root)))
      await w.restart()
      w.hooks.read = async () => {}
      assert.deepEqual([(await list(w)).items.length, await text(w)], [2, '# 二'])
      await w.restart()
      await consistent(w)
    }))
})

describe('旧数据', () => {
  test('升级前的正文：只看不写；第一次改动时记为“升级前已有内容”，段落依据随之保留', () =>
    world(false, async (w) => {
      await adopted(w)
      await type(w, '旧支线正文')
      // 去掉本版字段，等同旧版留下的数据
      const strip = async () => {
        for (const k of await w.storage.keys()) if (k.startsWith('mindtree.version')) await w.storage.delete(k)
        const key = (await w.storage.keys()).find((k: string) => k.startsWith('mindtree.plan.'))
        const d: any = await w.storage.get(key)
        delete d.version
        await w.storage.set(key, d)
        const s: any = await w.storage.get('mindtree.state.v1')
        for (const n of Object.values(s.trees[0].nodes) as any[]) { delete n.versionId; delete n.draft }
        await w.storage.set('mindtree.state.v1', s)
      }
      await strip()
      await w.restart()
      const n = await count(w, async () => {
        const h = await list(w)
        assert.deepEqual([h.state, h.items.length, h.head], ['existing', 0, null])
        assert.equal((await list(w, w.branch)).state, 'existing')
        assert.equal((await compare(w, 'current', 'current')).same, 3)
      })
      assert.equal(n, 0)
      await save(w, (await text(w)) + '\n\n新加一段。')
      assert.deepEqual(await kinds(w), ['existing', 'manual'])
      const [now, before] = (await list(w)).items
      const c = await compare(w, before.id, now.id)
      assert.deepEqual([c.same, c.delta.added, c.rows[1].before.cites.length], [3, 1, 1])
      await type(w, '旧支线正文，改')
      await settle(w)
      assert.deepEqual(await kinds(w, w.branch), ['existing', 'manual'])
    }))

  test('旧版改过正文再升级：补成“外部或旧版写入”，不把旧版本当成当前内容', () =>
    world(false, async (w) => {
      await save(w, '# 一')
      await type(w, '支线一')
      await settle(w)
      const key = (await w.storage.keys()).find((k: string) => k.startsWith('mindtree.plan.'))
      await w.storage.set(key, { revision: 2, markdown: '# 旧版改的' })
      const s: any = await w.storage.get('mindtree.state.v1')
      s.trees[0].nodes[w.branch].conclusion = '旧版改的支线'
      await w.storage.set('mindtree.state.v1', s)
      await w.restart()
      for (const node of [w.root, w.branch]) assert.equal((await list(w, node)).state, 'external')
      const old = (await list(w)).items[0].id
      assert.equal((await compare(w, old, 'current')).delta.changed + (await compare(w, old, 'current')).delta.added, 1)
      await w.plan('read', {}, w.root)
      await restore(w, old)
      assert.deepEqual(await kinds(w), ['manual', 'external', 'restored'])
      await type(w, '本版再改')
      await settle(w)
      assert.deepEqual(await kinds(w, w.branch), ['manual', 'external', 'manual'])
    }))
})
