import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, test } from 'orca/testing'
import { chatId, line, payloadOf } from './context.fixture.ts'
import { createTree, updateNode } from './core/tree.ts'
import { ANSWER, pick, rejects, T, untouched, world } from './review.fixture.ts'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** Prepare, then cancel while the CLI is sending. */
async function cancelWhileSending(w: any, reply = '已取消的回复 CANCELLED_RESULT 采用红色车道。') {
  const usual = w.orca.reply
  w.orca.reply = () => reply
  const { request } = await w.plan('prepare', { botId: 'bot-x' })
  w.orca.before = async (args: string[]) => { if (args[1] === 'send') await w.plan('cancel', { request }) }
  const r = await w.plan('send', { request })
  w.orca.before = undefined
  w.orca.reply = usual
  assert.ok(r.cancelled)
  await sleep(3)
  return r
}
const stage = async (w: any, answer = ANSWER, source = 1) => {
  w.hooks.model = async () => answer
  await w.set([pick(source)])
  const run = await w.run()
  assert.equal((await w.distill()).status, 200)
  return run
}
/** Write the tree directly, on old and new versions of the backend alike. */
async function seed(w: any, change: (tree: any) => any) {
  const backend = w.backend()
  const put = async (s: any) => {
    const state = await s.loadState()
    await s.saveState([change(state.trees[0])], state.prefs)
  }
  await (backend.edit ? backend.edit(put) : put(backend))
}
/** Run `change` once, at the k-th step the plugin takes outside its own memory. */
function atStep(w: any, k: number, change?: () => unknown) {
  const read = w.orca.cli.readChatRecord
  let step = 0
  let busy = false
  const tick = async () => {
    if (busy) return
    if (step++ === k && change) {
      busy = true
      // Counted in turns of the event loop, not in milliseconds: on a loaded machine a request
      // can take longer than any fixed wait, and would then land after what it should precede.
      const turns = async (n: number, until: () => boolean) => { for (let i = 0; i < n && !until(); i++) await new Promise((r) => setImmediate(r)) }
      const before = w.queued()
      let done = false
      let free = false
      const work = Promise.resolve(change()).finally(() => { done = true; busy = false })
      // Resolves within a few turns unless the step itself holds the write lock.
      void w.backend().edit(async () => { free = true })
      await turns(100, () => free)
      if (free) await work
      // The lock is held here. The change has to be next in line before the step goes on.
      else await turns(1_000_000, () => done || w.queued() > before + 1 || !['trees/delete', 'nodes/update'].some((p) => w.posting?.has(p)))
    }
  }
  w.orca.before = tick
  w.hooks.settings = tick
  w.orca.cli.readChatRecord = async (id: string) => { await tick(); return read(id) }
  return {
    steps: () => step,
    stop: () => { w.orca.before = undefined; w.hooks.settings = async () => {}; w.orca.cli.readChatRecord = read }
  }
}

describe('取消的续派', () => {
  test('各种回显形式：清来源、重启、同步、手动提炼都不使用该轮材料和回复', async () => {
    for (const form of ['回显', '信件', '无用户行', '保留选择'])
      await world(true, async (w) => {
        await w.set([pick()])
        await cancelWhileSending(w)
        const mail = w.old.lines.at(-2)
        if (form === '信件') Object.assign(mail, { mail: ['msg_1'], text: '[Agent mail] x' })
        if (form === '无用户行') w.old.lines.splice(-2, 1)
        if (form !== '保留选择') await w.set([])
        await w.sync()
        await w.restart()
        await w.sync()
        assert.equal((await w.distill()).status, 409, form)
        assert.equal(w.prompts.length, 0, form)
        assert.equal(w.orca.sent.length, 1)
        await untouched(w)
        assert.ok(!(await w.node()).lastSaid.includes('CANCELLED_RESULT'), form)
      })
  })

  test('回执丢失且插件重启：该轮仍作废', () => world(true, async (w) => {
    await w.set([pick()])
    const { request } = await w.plan('prepare', { botId: 'bot-x' })
    w.orca.before = (args: string[]) => {
      if (args[1] !== 'send') return
      w.old.lines.push(line('user', 'IN_ALPHA', Date.now()), line('assistant', '迟到的 LOST_RESULT 采用红色车道。', Date.now() + 1))
      throw new Error('回执丢失')
    }
    await w.plan('send', { request }).catch(() => undefined)
    w.orca.before = undefined
    await w.set([])
    await w.restart()
    await w.sync()
    assert.equal((await w.distill()).status, 409)
    assert.equal(w.prompts.length, 0)
    await untouched(w)
  }))

  test('没有发出就取消：旧窗不受影响', () => world(true, async (w) => {
    await w.set([pick()])
    const { request } = await w.plan('prepare', { botId: 'bot-x' })
    w.orca.before = async (args: string[]) => { if (args[1] === 'chats') await w.plan('cancel', { request }) }
    await w.plan('send', { request }).catch(() => undefined)
    w.orca.before = undefined
    assert.equal(w.orca.sent.length, 0)
    await w.set([])
    assert.equal((await w.distill()).status, 200)
    assert.ok(w.prompts[0].includes('OUT_OLD_A'))
  }))

  test('取消后重新派发可用，且只见新一轮：无来源续派与选材续派', async () => {
    for (const sourced of [false, true])
      await world(true, async (w) => {
        await w.set([pick()])
        await cancelWhileSending(w)
        w.orca.reply = () => '新一轮 FRESH_RESULT 采用绿色车道。'
        if (sourced) {
          await w.set([pick(2)])
          assert.ok((await w.run()).dispatched)
        } else {
          await w.set([])
          const { results } = await w.legacy({ followUpInstruction: '按新要求继续' })
          assert.ok(results[0].ok, results[0].error)
        }
        await w.restart()
        const done = await w.distill()
        assert.equal(done.status, 200, done.error)
        assert.equal(w.prompts.length, 1)
        assert.ok(w.prompts[0].includes('FRESH_RESULT'))
        assert.ok(!/CANCELLED_RESULT|IN_ALPHA|OUT_OLD/.test(w.prompts[0]))
        if (sourced) assert.equal((await w.accept()).status, 200)
        assert.equal((await w.node()).conclusion, ANSWER)
      })
  })

  test('取消的一轮尚未作答，它的回复落进新一轮：停止，不猜', async () => {
    for (const sourced of [false, true])
      await world(true, async (w) => {
        await w.set([pick()])
        await cancelWhileSending(w)
        const late = w.old.lines.pop()
        await w.set(sourced ? [pick(2)] : [])
        if (sourced) await w.run()
        else assert.ok((await w.legacy({ followUpInstruction: '继续' })).results[0].ok)
        w.old.lines.splice(-1, 0, { ...late, at: Date.now() })
        const res = await w.distill()
        assert.equal(res.status, 409)
        assert.match(res.error, /无法(确认|区分)/)
        assert.equal(w.prompts.length, 0)
      })
  })

  test('更早一轮的回复不会延伸到被取消的一轮', () => world(true, async (w) => {
    await w.set([pick()])
    await w.run()
    await cancelWhileSending(w)
    w.old.lines.splice(-2, 1)
    assert.equal((await w.distill()).status, 200)
    assert.ok(w.prompts[0].includes('先小范围验证') && !w.prompts[0].includes('CANCELLED_RESULT'))
  }))

  test('放弃已派发的一轮：横幅清除，清来源后同步和提炼都不用它', () => world(true, async (w) => {
    const { request } = await stage(w)
    await w.plan('cancel', { request })
    const node = await w.node()
    assert.equal(node.distillMeta?.pendingAutoConclusion, undefined)
    assert.equal(node.lastSaid, undefined)
    await w.set([])
    await w.sync()
    assert.equal((await w.distill()).status, 409)
    assert.equal(w.prompts.length, 1)
    assert.equal((await w.node()).lastSaid, undefined)
  }))
})

describe('采纳绑定所见候选', () => {
  test('甲的标识不能采纳乙：换轮、同轮重炼、无来源候选', async () => {
    for (const mode of ['换轮', '同轮', '无来源'])
      await world(true, async (w) => {
        if (mode === '无来源') {
          await w.post('nodes/update', { patch: { conclusion: '手写定论。' } })
          const put = (text: string) => seed(w, (t) => updateNode(t, w.branch, { distillMeta: { pendingAutoConclusion: text, lastAutoText: '旧' } }))
          await put('候选甲 FIRSTVIEW')
          await w.look()
          await put('候选乙 SECONDVIEW')
        } else {
          await stage(w, '候选甲采用绿色车道 FIRSTVIEW。')
        }
        const first = { ...w.seen }
        if (mode === '换轮') await stage(w, '候选乙采用红色车道 SECONDVIEW。', 2)
        if (mode === '同轮') { w.hooks.model = async () => '候选乙采用红色车道 SECONDVIEW。'; await w.distill() }
        const before = (await w.node()).conclusion
        const res = await w.accept(first)
        assert.equal(res.status, 409, mode)
        assert.match(res.error, /不是同一条/)
        // 旧页面也不能替用户忽略乙。
        assert.equal((await w.post('nodes/pending-conclusion', { ...first, action: 'dismiss' })).status, 409)
        await w.restart()
        const node = await w.node()
        assert.equal(node.conclusion, before)
        assert.match(node.distillMeta.pendingAutoConclusion, /SECONDVIEW/)
        await w.look()
        assert.equal((await w.accept()).status, 200)
        assert.match((await w.node()).conclusion, /SECONDVIEW/)
      })
  })

  test('缺任一标识或正文基准不符都拒绝，不由服务端补齐', () => world(true, async (w) => {
    await stage(w)
    for (const field of ['runId', 'candidateId', 'base']) {
      const res = await w.accept({ [field]: undefined })
      assert.equal(res.status, 409)
      assert.match(res.error, /缺少候选标识/)
    }
    assert.match((await w.accept({ base: '别的正文' })).error, /正文在你查看之后/)
    assert.equal((await w.node()).conclusion, '')
    assert.equal((await w.accept()).status, 200)
  }))

  test('主线：旧请求不能采纳新候选，缺请求号或版本也拒绝', () => world(false, async (w) => {
    await w.set([pick()], false, w.root)
    const first = await w.run(w.root)
    const second = await w.run(w.root)
    const selected = [{ index: 0, confirmed: true, text: second.candidate[0].text }]
    for (const extra of [{ request: first.request }, { request: undefined }, { request: second.request, revision: undefined }])
      assert.ok(await rejects(w.plan('adopt', { selected, ...extra }, w.root)))
    assert.equal((await w.plan('read', {}, w.root)).doc.markdown, '')
    assert.ok((await w.plan('adopt', { selected, request: second.request }, w.root)).doc.markdown)
  }))
})

describe('写入互斥', () => {
  const adopted = async (w: any, label: string) => {
    await w.restart()
    const node = await w.node()
    assert.equal(node.conclusion, ANSWER, label)
    assert.equal(node.evidenceIds?.length, 1, label)
    assert.equal(node.distillMeta?.pendingAutoConclusion, undefined, label)
    assert.equal((await w.ctx()).evidence.length, 1, label)
  }

  test('采纳进行中发起的每一种写入都不冲掉采纳', async () => {
    const writes: Record<string, (w: any, old: any) => Promise<unknown>> = {
      改标题: (w) => w.post('nodes/update', { nodeId: w.sibling, patch: { title: '新标题' } }),
      改偏好: (w) => w.post('prefs', { viewMode: 'outline' }),
      新建树: (w) => w.post('trees/create', { title: '另一棵', rootBotName: '研究助手' }),
      示例: (w) => w.post('trees/demo'),
      改树名: (w) => w.post('trees/rename', { title: '新树名' }),
      加节点: (w) => w.post('nodes/add', { parentId: w.root, title: '新节点', sources: [pick(2)] }),
      批量加: (w) => w.post('nodes/add-batch', { parentId: w.root, items: [{ title: '甲' }, { title: '乙' }] }),
      恢复状态: (w) => w.post('nodes/reset-status', { nodeId: w.sibling }),
      否决: (w) => w.post('nodes/reject', { nodeId: w.sibling, rejectReason: '不用' }),
      定案: (w) => w.post('nodes/decide', { nodeId: w.sibling }),
      换父: (w) => w.post('nodes/reparent', { nodeId: w.sibling, newParentId: w.root }),
      删节点: (w) => w.post('nodes/delete', { nodeId: w.sibling }),
      忽略兄弟: (w) => w.post('nodes/pending-conclusion', { nodeId: w.sibling, action: 'dismiss' }),
      整树接口: (w, old) => w.post('state', { trees: old.trees, prefs: old.prefs }),
      侧栏整树: (w, old) => w.rpc('mindtree.saveState', { trees: old.trees, prefs: old.prefs }),
      侧栏改名: (w) => w.rpc('mindtree.editTrees', { rename: { treeId: w.tree.id, title: '侧栏新名' } }),
      侧栏新建: (w) => w.rpc('mindtree.editTrees', { create: [createTree({ title: '侧栏新树', rootBotName: '研究助手' })] }),
      改选兄弟: (w) => w.set([pick(2)], false, w.sibling)
    }
    for (const [name, write] of Object.entries(writes))
      await world(false, async (w) => {
        await stage(w)
        const old = await w.backend().loadState()
        let other: Promise<any> | undefined
        w.orca.before = async () => {
          if (other) return
          other = write(w, old)
          await sleep(15)
        }
        assert.equal((await w.accept()).status, 200, name)
        const res = await other
        assert.ok(res.status === undefined || res.status === 200, name + ' ' + res.error)
        w.orca.before = undefined
        await adopted(w, name)
      })
  })

  test('慢操作读完旧树后才采纳：刷新、合回、关窗定案、自愈、打开大视图都不回写旧树', async () => {
    const slow: Record<string, [string, (w: any) => Promise<unknown>]> = {
      刷新: ['automations', (w) => w.post('refresh', { all: true })],
      合回: ['orchestration', (w) => w.post('merge', { nodeIds: [w.sibling], summaryText: '汇总' })],
      兄弟定案并关窗: ['bot', (w) => w.post('nodes/decide', { nodeId: w.sibling, closeChildChat: true })],
      兄弟提炼: ['automations', (w) => w.post('distill', { nodeId: w.sibling })],
      兄弟自愈: ['automations', (w) => w.post('chats/open', { nodeId: w.sibling, botName: '执行助手', chatId: 'msg_bad' })],
      打开大视图: ['worktree', (w) => w.rpc('mindtree.openMainView', { treeId: w.tree.id })]
    }
    for (const [name, [cmd, run]] of Object.entries(slow))
      await world(false, async (w) => {
        await seed(w, (t) => updateNode(t, w.sibling, {
          botName: '执行助手', botId: 'bot-x', chatId: name === '兄弟自愈' ? 'msg_bad' : chatId(5), chatTitle: '旧支窗', title: '旧支窗'
        }))
        if (name === '兄弟自愈') w.old.title = '[脉络·定方案] 旧支窗'
        await stage(w)
        let hit = false
        w.orca.before = async (args: string[]) => {
          if (hit || args[0] !== cmd) return
          hit = true
          assert.equal((await w.accept()).status, 200, name)
        }
        await run(w).catch(() => undefined)
        w.orca.before = undefined
        assert.ok(hit, name)
        await adopted(w, name)
      })
  })

  test('旧快照整树保存：保留新内容，省略不算删除，基于旧文的改写明确失败', () => world(false, async (w) => {
    await stage(w)
    const old = await w.backend().loadState()
    assert.equal((await w.accept()).status, 200)
    const added = await w.post('nodes/add', { parentId: w.root, title: '后加的节点' })
    await w.backend().saveState(old.trees, old.prefs)
    // 省略脉络不是删除，也不能装作成功。
    assert.match(await rejects(w.backend().saveState([], old.prefs)), /不能靠省略/)
    assert.ok(await w.node(added.node.id))
    const edited = updateNode(old.trees[0], w.branch, { conclusion: '旧页上的改写' }, Date.now() + 5)
    assert.match(await rejects(w.backend().saveState([edited], old.prefs)), /别处更新/)
    assert.match(await rejects(w.rpc('mindtree.saveState', { trees: [edited], prefs: old.prefs })), /别处更新/)
    await adopted(w, '旧快照')
    const live = await w.backend().loadState()
    const fresh = updateNode(live.trees[0], w.branch, { conclusion: '基于最新的改写' }, Date.now() + 9)
    await w.backend().saveState([fresh], live.prefs)
    assert.equal((await w.node()).conclusion, '基于最新的改写')
  }))

  test('过期的正文编辑明确失败，说明依据的编辑才能改已采纳正文', () => world(false, async (w) => {
    const edit = (conclusion: string, base?: string) =>
      w.post('nodes/update', { patch: { conclusion }, ...(base === undefined ? {} : { base: { conclusion: base } }) })
    assert.equal((await edit('甲写的', '')).status, 200)
    const late = await edit('乙从旧页写的', '')
    assert.deepEqual([late.status, late.code], [409, 'CONFLICT'])
    assert.equal((await w.post('nodes/decide', { conclusion: '乙定的', base: { conclusion: '' } })).status, 409)
    assert.equal((await w.node()).conclusion, '甲写的')
    assert.equal((await edit('', '甲写的')).status, 200)
    await stage(w)
    assert.equal((await w.accept()).status, 200)
    assert.equal((await edit('没说明依据')).status, 409)
    assert.equal((await edit('改写', ANSWER)).status, 200)
    assert.ok((await w.ctx()).modified)
  }))

  test('手动提炼途中手改：结果不覆盖', () => world(true, async (w) => {
    w.hooks.model = async () => {
      await w.post('nodes/update', { patch: { conclusion: '途中手改' }, base: { conclusion: '' } })
      return ANSWER
    }
    assert.equal((await w.distill()).status, 409)
    assert.equal((await w.node()).conclusion, '途中手改')
  }))
})

describe('最后一次检查', () => {
  const edit = (field: string) => (w: any) => w.post('nodes/update', { patch: { [field]: '改动 EDITED' }, base: { [field]: field === 'conclusion' ? '' : undefined } })
  const local: Record<string, (w: any, request: string) => unknown> = {
    取消: (w, request) => w.plan('cancel', { request }),
    改选: (w) => w.set([pick(2)]),
    清空来源选择: (w) => w.set([]),
    手改正文: edit('conclusion'),
    改题: edit('title'),
    改指令: edit('prompt'),
    删树: (w) => w.post('trees/delete')
  }
  test('提炼的每个异步间隙：取消、改选、清空、手改、改题、改指令、删树后模型 0 次', async () => {
    let steps = 0
    await world(false, async (w) => {
      await w.set([pick(), pick(2)])
      await w.run()
      const probe = atStep(w, -1)
      w.hooks.model = async () => { steps = probe.steps(); return ANSWER }
      assert.equal((await w.distill()).status, 200)
      probe.stop()
    })
    assert.ok(steps > 10)
    for (const [name, change] of Object.entries(local))
      for (let k = 0; k < steps; k++)
        await world(false, async (w) => {
          await w.set([pick(), pick(2)])
          const { request } = await w.run()
          const at = atStep(w, k, () => change(w, request))
          const res = await w.distill()
          at.stop()
          assert.notEqual(res.status, 200, name + k)
          assert.equal(w.prompts.length, 0, name + ' 第 ' + k + ' 步')
          if (name !== '删树') assert.equal((await w.node()).distillMeta?.pendingAutoConclusion, undefined)
          if (name === '手改正文') assert.match((await w.node()).conclusion, /EDITED/)
        })
  })

  test('派发与分段发送的每个异步间隙：同样的变化后 0 次发送', async () => {
    for (const node of ['branch', 'root']) {
      let steps = 0
      const count = await world(false, async (w) => {
        await w.set([pick(), pick(2)], false, w[node])
        const { request } = await w.plan('prepare', { botId: 'bot-x' }, w[node])
        const probe = atStep(w, -1)
        const tick = w.orca.before
        w.orca.before = async (args: string[]) => { if (args[1] === 'send') steps ||= probe.steps(); await tick() }
        await w.plan('send', { request }, w[node])
        probe.stop()
      })
      assert.equal(count, undefined)
      assert.ok(steps > 8)
      const changes = node === 'branch' ? Object.keys(local) : ['取消', '改选', '删树']
      for (const name of changes)
        for (let k = 0; k < steps; k++)
          await world(false, async (w) => {
            await w.set([pick(), pick(2)], false, w[node])
            const { request } = await w.plan('prepare', { botId: 'bot-x' }, w[node])
            const at = atStep(w, k, () =>
              name === '取消' ? w.plan('cancel', { request }, w[node])
              : name === '改选' ? w.set([pick(2)], false, w[node])
              : local[name](w, request))
            assert.ok(await rejects(w.plan('send', { request }, w[node])), name + k)
            at.stop()
            assert.equal(w.orca.sent.length, 0, node + ' ' + name + ' 第 ' + k + ' 步')
          })
    }
  })

  test('最后一次检查到调用之间按微任务逐格取消：取消之后不再有模型调用或发送', async () => {
    for (const mode of ['提炼', '派发']) {
      let steps = 0
      let caught = 0
      // 先数出最后一次异步读取是第几步，再从那一步之后逐格推迟取消。
      for (let ticks = -1; ticks < 60; ticks++)
        await world(false, async (w) => {
          await w.set([pick(), pick(2)])
          const { request } = mode === '提炼' ? await w.run() : await w.plan('prepare', { botId: 'bot-x' })
          let cancelled = false
          const late = () => {
            void (async () => {
              for (let i = 0; i < ticks; i++) await null
              cancelled = true
              await w.plan('cancel', { request })
            })()
          }
          const at = atStep(w, ticks < 0 ? -1 : steps - 1, late)
          const reached = () => {
            if (ticks < 0) steps ||= at.steps()
            else assert.ok(!cancelled, mode + ' 推迟 ' + ticks + ' 格')
          }
          const tick = w.orca.before
          w.orca.before = async (args: string[]) => { if (args[1] === 'send') reached(); await tick(args) }
          let failure: unknown
          w.hooks.model = async () => { try { reached() } catch (e) { failure = e } return ANSWER }
          if (mode === '提炼') await w.distill()
          else await w.plan('send', { request }).catch((e: Error) => { if (e.name === 'AssertionError') failure = e })
          at.stop()
          if (failure) throw failure
          if (ticks >= 0 && cancelled && !(mode === '提炼' ? w.prompts : w.orca.sent).length) caught++
        })
      assert.ok(steps > 0 && caught > 0, mode)
    }
  })

  test('依次读取多窗时，前一窗或本轮回复在后一窗读取中变化：模型 0 次', async () => {
    const changes: Record<string, (w: any) => void> = {
      首窗清空: (w) => { w.a.lines = [] },
      首窗改写: (w) => { w.a.lines[0].text = '改写' },
      首窗缺口: (w) => { w.a.lines[0].nontext = 1 },
      回复清空: (w) => { w.child().lines = [] },
      回复改写: (w) => { w.child().lines.at(-1).text = '改写' },
      回复截断: (w) => { w.child().lines.at(-1).truncated = true }
    }
    for (const [name, change] of Object.entries(changes))
      await world(false, async (w) => {
        await w.set([pick(), pick(2)])
        await w.run()
        const child = w.child().id
        const read = w.orca.cli.readChatRecord
        let replied = false
        let done = false
        w.orca.cli.readChatRecord = async (id: string) => {
          replied ||= id === child
          if (replied && !done && id === w.b.id) { done = true; change(w) }
          return read(id)
        }
        assert.equal((await w.distill()).status, 409, name)
        assert.ok(done)
        assert.equal(w.prompts.length, 0, name)
      })
  })

  test('旧提炼与旧派发的每个异步间隙：选了来源后模型和发送都是 0 次', async () => {
    for (const mode of ['提炼', '续派', '首派']) {
      const go = (w: any) => mode === '提炼' ? w.distill() : w.legacy(mode === '续派' ? { followUpInstruction: '继续' } : undefined)
      let steps = 0
      await world(mode !== '首派', async (w) => {
        const probe = atStep(w, -1)
        const tick = w.orca.before
        w.orca.before = async (args: string[]) => { if (args[1] === 'send') steps ||= probe.steps(); await tick() }
        w.hooks.model = async () => { steps ||= probe.steps(); return ANSWER }
        await go(w)
        probe.stop()
      })
      assert.ok(steps > 0)
      for (let k = 0; k < steps; k++)
        await world(mode !== '首派', async (w) => {
          const at = atStep(w, k, () => w.set([pick()]))
          await go(w)
          at.stop()
          assert.equal(w.prompts.length + w.orca.sent.length, 0, mode + ' 第 ' + k + ' 步')
        })
    }
  })

  test('派发后改正文、改题、改指令，或模型运行中手改：旧任务作废，手改保留', async () => {
    for (const field of ['conclusion', 'title', 'prompt', 'during'])
      await world(false, async (w) => {
        await w.set([pick()])
        await w.run()
        const change = () => edit(field === 'during' ? 'conclusion' : field)(w)
        if (field === 'during') w.hooks.model = async () => { await change(); return ANSWER }
        else await change()
        assert.equal((await w.distill()).status, 409, field)
        assert.notEqual((await w.accept()).status, 200)
        await w.restart()
        const node = await w.node()
        assert.equal(node.distillMeta?.pendingAutoConclusion, undefined)
        assert.equal(node.conclusion, field === 'conclusion' || field === 'during' ? '改动 EDITED' : '')
        assert.match((await w.ctx()).waiting.outdated, /已修改/)
      })
  })

  test('采纳后的一轮不再重复提炼', () => world(false, async (w) => {
    await stage(w)
    await w.accept()
    w.child().lines.push(line('assistant', '同一轮的补充说明，内容较长。', Date.now()))
    await w.sync()
    assert.equal((await w.distill()).status, 409)
    assert.equal(w.prompts.length, 1)
    assert.notEqual((await w.node()).distillMeta?.status, 'error')
  }))
})

describe('本轮回复的缺口', () => {
  const flaws: Record<string, [RegExp, (l: any, lines: any[]) => void]> = {
    截断: [/截断/, (l) => { l.truncated = true }],
    附件: [/非文字/, (l) => { l.nontext = 1 }],
    不可读: [/无法读取/, (l, lines) => { lines.push({ ...line('assistant', '', Date.now()), unreadable: true }) }]
  }
  test('进入模型请求、候选和依据，未同意不能采纳，采纳后缺口变化不可核验而正文保留', async () => {
    for (const [name, [label, flaw]] of Object.entries(flaws))
      await world(false, async (w) => {
        await w.set([pick()])
        await w.run()
        const { lines } = w.child()
        flaw(lines.at(-1), lines)
        await w.sync()
        assert.equal(w.prompts.length, 1, name)
        assert.match(payloadOf(w.prompts[0]).gaps.join(), label)
        assert.match((await w.node()).distillMeta.pendingGaps.join(), label)
        const refused = await w.accept()
        assert.deepEqual([refused.status, refused.code], [409, 'GAPS'])
        assert.match(refused.error, label)
        assert.equal((await w.accept({ acceptGaps: true })).status, 200)
        await w.restart()
        const [run] = (await w.ctx()).evidence
        assert.match(run.windows.at(-1).ranges[0].gaps.join(), label)
        assert.ok((await w.plan('audit', { id: run.id })).audit.every((x: any) => x.ok))
        lines[1].nontext += 1
        const { audit } = await w.plan('audit', { id: run.id })
        assert.deepEqual(audit.map((x: any) => x.ok), [true, false])
        assert.match(audit[1].error, /缺口/)
        assert.equal((await w.node()).conclusion, ANSWER)
      })
  })

  test('候选生成后缺口变化：旧同意不算数', async () => {
    for (const flaw of ['truncated', 'nontext'])
      await world(false, async (w) => {
        await stage(w)
        w.child().lines.at(-1)[flaw] = flaw === 'nontext' ? 1 : true
        assert.equal((await w.accept({ acceptGaps: true })).status, 409)
        assert.equal((await w.node()).conclusion, '')
      })
  })
})

describe('空候选与续派说明', () => {
  test('没有候选时采纳返回无变化，不写入', () => world(false, async (w) => {
    const before = JSON.stringify(w.host.data().storage)
    const res = await w.accept()
    assert.equal(res.changed, false)
    assert.match(res.message, /未变化/)
    assert.equal(JSON.stringify(w.host.data().storage), before)
  }))

  test('续派确认框如实说明会读取原窗', () => world(true, async (w) => {
    await w.set([pick()])
    const { source } = await w.run()
    assert.ok(!source.includes('插件不读取'))
    assert.match(source, /本机会读取原窗来定位本轮回复，发送时不额外附带旧对话/)
  }))
})

if (existsSync('/usr/bin/sqlite3'))
  test('多窗历史在同一次读取事务中返回，次序与缺失都正确', async () => {
    const { readChatRecords } = await import('./history.ts')
    const dir = await mkdtemp(join(tmpdir(), 'mindtree-joint-'))
    const db = join(dir, 'test.db')
    try {
      const row = (n: number, text: string) => `('${chatId(n)}',1,1,0,0,0,0,1,0,'message','user','${JSON.stringify({
        observedAt: T, body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text }] }
      })}',1,'i${n}',0)`
      execFileSync('/usr/bin/sqlite3', ['-init', '/dev/null', db], { input: `
        CREATE TABLE journal_chat_state(session_id,epoch,history_origin_json);
        CREATE TABLE journal_removed_turns(session_id,epoch,turn_id);
        CREATE TABLE journal_items(session_id,epoch,sequence,sequence_index,ordinal,hidden,context_clear,root,subagent_row,kind,message_role,payload_json,turn_id,item_id,revision);
        CREATE TABLE journal_text_tail(session_id,epoch,item_id,seq,text);
        CREATE TABLE agent_session_store_meta(key);
        INSERT INTO journal_chat_state VALUES ('${chatId(1)}',1,NULL),('${chatId(2)}',1,NULL),('${chatId(3)}',1,NULL);
        INSERT INTO journal_items VALUES ${row(1, '甲\n[1]')},${row(2, '乙')};` })
      const records = await readChatRecords([chatId(2), chatId(3), chatId(1)], db)
      assert.deepEqual(records.map((r) => r.lines.map((l) => l.text)), [['乙'], [], ['甲\n[1]']])
      assert.match(await rejects(readChatRecords([chatId(1), chatId(9)], db)), /未找到/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
