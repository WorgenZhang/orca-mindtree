import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { chatId, createSyntheticOrca, line, payloadOf, syntheticReply } from './context.fixture.ts'
import { wallToUtc, type ContextSource } from './core/context.ts'
import { addChildNode, createTree, updateNode } from './core/tree.ts'
import type { MindTree } from './core/types.ts'
import { startMainViewServer, type MainViewBackend } from './server.ts'
import { registerWorkerHandlers, type RegisteredWorkerHandle } from './worker.ts'

const ZONE = 'Asia/Shanghai'
/** 北京时间 → UTC 毫秒，独立于被测代码。 */
const bj = (text: string) => Date.parse(text.replace(' ', 'T') + '+08:00')
const NOW = bj('2026-12-28 12:00:00')
const range = (chat: number, botId: string, startWall: string, endWall: string) => ({
  botId, chatId: chatId(chat), mode: 'range', startWall, endWall, zone: ZONE
})
const all = (chat: number, botId: string) => ({ botId, chatId: chatId(chat), mode: 'all', zone: ZONE })
const count = (text: string, needle: string) => text.split(needle).length - 1

type Orca = ReturnType<typeof createSyntheticOrca>
async function setup(orca: Orca, storage: Record<string, unknown> = {}) {
  let tree = createTree({ title: '合成主线', rootBotName: '研究助手', rootChatId: chatId(900), now: 1000 })
  const added = addChildNode(tree, tree.rootId, { role: 'decision', title: '合成支线', prompt: '比较两个方案', now: 1001 })
  tree = added.tree
  orca.addChat(900, 'bot-a', '主线原窗', [line('user', '主线原窗消息', bj('2026-12-20 09:00:00'))])
  const clock = { now: NOW }
  const host = mockHost({
    storage: { 'mindtree.state.v1': { version: 1, trees: [tree], prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false } }, ...storage } as never,
    settings: { enableLocalAiAssist: false }
  })
  let handle!: RegisteredWorkerHandle
  let backend!: MainViewBackend
  let base = ''
  let token = ''
  const mount = async () => {
    const worker = await mountWorker(
      {
        default(api: OrcaWorkerApi) {
          handle = registerWorkerHandlers(api, {
            cli: orca.cli, now: () => clock.now, backgroundSync: { enabled: false },
            startServer: async (b) => {
              backend = b
              const server = await startMainViewServer(b)
              base = server.baseUrl
              token = server.token
              return server
            }
          })
        },
        async deactivate() { await handle.dispose() }
      },
      { host }
    )
    await handle.ensureServerRunning()
    return worker
  }
  let worker = await mount()
  const load = async () => (await backend.loadState()).trees.find((t) => t.id === tree.id)!
  let revision = 0
  // What the page showed at the start of a run, repeated by its later requests.
  const shownBy = new Map<unknown, object>()
  const plan = async (node: string, action: string, extra: Record<string, unknown> = {}) => {
    let shown: object = {}
    if (action === 'prepare' && !extra.summaryOnly) {
      const { selection } = ((await backend.plan!({ treeId: tree.id, rootId: tree.rootId, nodeId: node, action: 'context' })) as any).context
      if (selection.sources.length) shown = { selectionRevision: selection.revision, selectionPrint: selection.print }
    } else if (action === 'send' || action === 'retry') shown = shownBy.get(extra.request) ?? {}
    const result = (await backend.plan!({ treeId: tree.id, rootId: tree.rootId, nodeId: node, revision, action, ...shown, ...extra })) as any
    if (action === 'prepare') shownBy.set(result.request, shown)
    if (result.doc) revision = result.doc.revision
    return result
  }
  const post = async (path: string, body: unknown) => {
    const res = await fetch(base + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify(body)
    })
    return { status: res.status, ...((await res.json()) as any) }
  }
  const select = async (node: string, sources: unknown[], extra: Record<string, unknown> = {}) => {
    const { context } = await plan(node, 'context')
    return (await plan(node, 'sources', { sources, selectionRevision: context.selection.revision, ...extra })).selection
  }
  const run = async (node: string, botId = 'bot-x', extra: Record<string, unknown> = {}) => {
    const { request } = await plan(node, 'prepare', { botId, ...extra })
    let last = await plan(node, 'send', { request })
    while (!last.candidate && !last.dispatched) last = await plan(node, 'result', { request })
    return { request, ...last }
  }
  return {
    orca, tree, root: tree.rootId, branch: added.node.id, clock, host, load, plan, post, select, run,
    backend: () => backend, rpc: (name: string, input: unknown) => worker.request(name as string, input as never) as Promise<any>, sync: async () => { await handle.syncAllNow(); await handle.waitForIdleDistills() },
    async edit(change: (t: MindTree) => MindTree) {
      const state = await backend.loadState()
      await backend.saveState(state.trees.map((t) => (t.id === tree.id ? change(t) : t)), state.prefs)
    },
    async restart() { await worker.deactivate(); worker = await mount() },
    stop: () => worker.deactivate(),
    stored: () => JSON.stringify(host.data().storage)
  }
}
type World = Awaited<ReturnType<typeof setup>>
const using = async (orca: Orca, body: (w: World) => Promise<void>) => {
  const w = await setup(orca)
  try { await body(w) } finally { await w.stop() }
}
const STALE = /变化|失效|过期|清空|补录|无法完整读取|失联|同名|不可用|移除|删除|原 Bot|请求已发出|无需重试|发送结果未知|找不到/
async function refused(attempt: Promise<unknown>, label: string) {
  const message = await attempt.then(() => '未拒绝', (error) => (error instanceof TypeError ? '程序错误 ' : '') + error.message)
  assert.ok(STALE.test(message) && !message.startsWith('程序错误'), label + '：' + message)
}
const adoptAll = (w: World, request: string, candidate: { text: string }[]) =>
  w.plan(w.root, 'adopt', { request, selected: candidate.map((c, index) => ({ index, confirmed: true, text: c.text })) })
/** 页面此刻看到的候选。须在出现候选时记下，不能在采纳时再取。 */
const look = async (w: World, id: string) => {
  const node = (await w.load()).nodes[id]
  const { pendingRunId = '', pendingId, pendingGaps } = node.distillMeta ?? {}
  return { runId: pendingRunId, candidateId: pendingId, base: node.conclusion, acceptGaps: !pendingGaps?.length }
}
/** 从所有请求的原始片段中还原每条消息。 */
function delivered(orca: Orca) {
  const texts = new Map<string, string>()
  const order: string[] = []
  for (const { body } of orca.sent) {
    for (const l of (payloadOf(body).lines ?? []) as { id: string; part: number; text: string }[]) {
      if (l.part === 1) { assert.ok(!texts.has(l.id), '重复发送 ' + l.id); order.push(l.id) }
      texts.set(l.id, (texts.get(l.id) ?? '') + l.text)
    }
  }
  return order.map((id) => texts.get(id)!)
}

/** 两个 Bot 的同名窗口，边界消息精确到毫秒。IN 须各命中一次，OUT 须为零。 */
function boundaryWorld() {
  const orca = createSyntheticOrca()
  const long = 'IN-长消息开头' + '🧪长文'.repeat(9000) + 'IN-长消息结尾'
  orca.addChat(1, 'bot-a', '讨论窗', [
    line('user', 'OUT-首区间前一毫秒', bj('2026-12-24 08:59:59.999')),
    line('user', 'IN-首区间起点', bj('2026-12-24 09:00:00')),
    line('assistant', 'IN-重叠区', bj('2026-12-24 09:30:00')),
    line('user', 'IN-含结束分钟', bj('2026-12-24 10:00:59.999')),
    line('user', 'OUT-结束下一分钟', bj('2026-12-24 10:01:00')),
    line('user', '相同文字', bj('2026-12-25 23:59:00')),
    line('user', '相同文字', bj('2026-12-26 00:00:00')),
    line('assistant', long, bj('2026-12-26 00:30:00')),
    line('user', 'OUT-第二区间后', bj('2026-12-26 01:01:00'))
  ])
  orca.addChat(2, 'bot-b', '讨论窗', [
    line('user', 'OUT-评审窗早', bj('2026-12-24 09:10:00')),
    line('assistant', 'IN-同时刻评审', bj('2026-12-25 23:59:00')),
    line('user', 'OUT-评审窗晚', bj('2026-12-26 09:10:00'))
  ])
  orca.addChat(3, 'bot-a', '讨论窗', [line('user', 'OUT-同名未选窗', bj('2026-12-24 09:20:00'))])
  const sources = [
    range(1, 'bot-a', '2026-12-24T09:00', '2026-12-24T10:00'),
    range(1, 'bot-a', '2026-12-24T09:20', '2026-12-24T09:40'),
    range(1, 'bot-a', '2026-12-25T23:58', '2026-12-26T01:00'),
    range(2, 'bot-b', '2026-12-25T23:59', '2026-12-25T23:59')
  ]
  const expected = [
    'IN-首区间起点', 'IN-重叠区', 'IN-含结束分钟', '相同文字', 'IN-同时刻评审', '相同文字', long
  ]
  return { orca, sources, expected }
}
/** 每条约 1.1 万字符，三条恰好两段。 */
function twoSegments(orca: Orca) {
  const body = (tag: string) => tag + '甲'.repeat(11000)
  orca.addChat(1, 'bot-a', '长窗', [
    line('user', body('段一首'), bj('2026-12-24 09:00:00')),
    line('assistant', body('段一尾'), bj('2026-12-24 09:01:00')),
    line('user', body('段二'), bj('2026-12-24 09:02:00'))
  ])
  return [range(1, 'bot-a', '2026-12-24T09:00', '2026-12-24T10:00')]
}

describe('实际请求的材料集合', () => {
  test('两个 Bot、同名窗、多区间、重叠、跨天与边界：主线逐条对照独立清单', async () => {
    const { orca, sources, expected } = boundaryWorld()
    await using(orca, async (w) => {
      await w.select(w.root, sources)
      assert.equal(orca.reads.length, 0)
      const { candidate } = await w.run(w.root)
      assert.equal(candidate[0].target, 'FIRST')
      assert.deepEqual(delivered(orca), expected)
      const wire = orca.sent.map((s) => s.subject + s.body).join('\n')
      assert.equal(count(wire, 'OUT-'), 0)
      assert.equal(count(wire, '主线原窗消息'), 0)
      for (const text of ['IN-首区间起点', 'IN-重叠区', 'IN-含结束分钟', 'IN-同时刻评审', 'IN-长消息开头', 'IN-长消息结尾'])
        assert.equal(count(wire, text), 1, text)
      assert.ok(orca.sent.every((s) => s.bot === '执行助手' && s.chat === 'new'))
      assert.ok(!wire.includes('讨论窗'))
    })
  })

  test('同一清单用于支线派发与续派：只含所选消息，旧入口被拒，旧背景不混入', async () => {
    for (const followUp of [false, true]) {
      const { orca, sources, expected } = boundaryWorld()
      await using(orca, async (w) => {
        if (followUp) orca.addChat(50, 'bot-x', '支线原聊窗', [line('assistant', 'OUT-支线窗旧回复', bj('2026-12-23 09:00:00'))])
        await w.edit((t) => {
          let next = updateNode(t, t.rootId, { lastSaid: 'OUT-父窗最新回复', conclusion: 'OUT-旧核心记录' })
          if (followUp)
            next = updateNode(next, w.branch, { botName: '执行助手', botId: 'bot-x', chatId: chatId(50), lastSaid: 'OUT-支线最新回复', status: 'waiting' })
          return next
        })
        await w.select(w.branch, sources)
        for (const refs of [undefined, [w.root]]) {
          const legacy = await w.backend().dispatchNodes(w.tree.id, [w.branch], '执行助手', refs)
          assert.equal(legacy.results[0].ok, false)
          assert.match(legacy.results[0].error!, /参考上下文/)
        }
        assert.equal(orca.sent.length, 0)
        const done = await w.run(w.branch, 'bot-x', { instruction: '本轮只看所选材料' })
        assert.ok(done.dispatched)
        assert.deepEqual(delivered(orca), expected)
        const wire = orca.sent.map((s) => s.subject + s.body).join('\n')
        assert.equal(count(wire, 'OUT-'), 0)
        assert.ok(!wire.includes('orca agent read'))
        const final = orca.sent.at(-1)!
        assert.equal(final.chat, followUp ? chatId(50) : 'new')
        assert.equal(final.type, 'handoff')
        assert.equal(final.body.includes('本轮只看所选材料'), followUp)
        const node = (await w.load()).nodes[w.branch]
        assert.equal(node.status, 'chatting')
        assert.equal(node.botId, 'bot-x')
      })
    }
  })

  test('父正文默认不带，勾选才带，且锁定当时版本；执行 Bot 切换不改来源', async () => {
    const orca = createSyntheticOrca()
    orca.addChat(1, 'bot-a', '窗', [line('user', '材料一', bj('2026-12-24 09:00:00'))])
    await using(orca, async (w) => {
      await w.plan(w.root, 'save', { markdown: '# 父正文标记' })
      const saved = await w.select(w.branch, [all(1, 'bot-a')])
      let p = await w.plan(w.branch, 'prepare', { botId: 'bot-x' })
      await w.plan(w.branch, 'cancel', { request: p.request })
      await w.run(w.branch, 'bot-b')
      assert.equal(orca.sent[0].bot, '评审助手')
      assert.ok(!orca.sent[0].body.includes('父正文标记'))
      assert.deepEqual((await w.plan(w.branch, 'context')).context.selection, saved)
      await w.select(w.branch, saved.sources.map((s: ContextSource) => ({ id: s.id })), { includeParent: true })
      p = await w.plan(w.branch, 'prepare', { botId: 'bot-b' })
      await w.plan(w.root, 'save', { markdown: '# 父正文改版' })
      await assert.rejects(w.plan(w.branch, 'send', { request: p.request }), /变化/)
      assert.equal(orca.sent.length, 1)
      await w.run(w.branch, 'bot-b')
      assert.equal(count(orca.sent[1].body, '父正文改版'), 1)
      await assert.rejects(w.plan(w.branch, 'prepare', { botId: 'bot-x' }), /原 Bot/)
      const bound = (await w.load())
      assert.equal(bound.rootChatId, w.tree.rootChatId)
    })
  })

  test('增量：引用须为本次原始消息的原话，越界编号与捏造引文被拒', async () => {
    const orca = createSyntheticOrca()
    orca.addChat(1, 'bot-a', '窗', [
      line('user', '我决定采用方案乙。', bj('2026-12-24 09:00:00')),
      line('assistant', '建议先做一次小样本验证。', bj('2026-12-24 09:01:00')),
      line('user', 'OUT-范围外的话', bj('2026-12-25 09:01:00'))
    ])
    await using(orca, async (w) => {
      await w.plan(w.root, 'save', { markdown: '# 已有正文' })
      await w.select(w.root, [range(1, 'bot-a', '2026-12-24T09:00', '2026-12-24T09:01')])
      const item = { target: 'NEW', status: '决策', text: '采用方案乙。', ref: 'S1-U1', quote: '采用方案乙' }
      for (const bad of [{ ref: 'S1-U3', quote: 'OUT-范围外的话' }, { quote: '采用方案丙' }, { ref: 'U1' }]) {
        orca.reply = (body) => JSON.stringify({ request: payloadOf(body).request, items: [{ ...item, ...bad }] })
        await assert.rejects(w.run(w.root), /证据无效/)
      }
      orca.reply = (body) => JSON.stringify({ request: payloadOf(body).request, items: [item] })
      const before = orca.sent.length
      const { request, candidate } = await w.run(w.root)
      assert.equal(orca.sent.length, before + 1)
      const wire = orca.sent.at(-1)!.body
      assert.equal(payloadOf(wire).mode, 'changes')
      assert.ok(wire.includes('# 已有正文') && !wire.includes('OUT-'))
      const { doc } = await adoptAll(w, request, candidate)
      assert.equal(doc.markdown, '# 已有正文\n\n【决策】采用方案乙。')
    })
  })

  test('首次正文引用了不存在的消息编号时不采用', async () => {
    const orca = createSyntheticOrca()
    orca.addChat(1, 'bot-a', '窗', [line('user', '材料', bj('2026-12-24 09:00:00'))])
    await using(orca, async (w) => {
      await w.select(w.root, [all(1, 'bot-a')])
      orca.reply = (body) => JSON.stringify({ request: payloadOf(body).request, markdown: '# 方案\n\n依据 S1-U9。' })
      await assert.rejects(w.run(w.root), /没有的编号（S1-U9）/)
    })
  })

  test('无来源节点：派发、参考会话、续派和主线原有流程不变', async () => {
    const orca = createSyntheticOrca()
    await using(orca, async (w) => {
      const first = await w.backend().dispatchNodes(w.tree.id, [w.branch], '执行助手', [w.root])
      assert.ok(first.results[0].ok)
      assert.ok(orca.sent[0].body.includes('orca agent read orca_session_id:' + chatId(900)))
      const again = await w.backend().dispatchNodes(w.tree.id, [w.branch], '执行助手', undefined, { followUpInstruction: '继续' })
      assert.ok(again.results[0].ok && again.results[0].isFollowUp)
      const { origin } = await w.plan(w.root, 'origin')
      const { candidate } = await w.run(w.root, 'bot-x', { historyHash: origin.hash })
      assert.equal(candidate[0].target, 'FIRST')
      assert.ok(orca.sent.at(-1)!.body.includes('主线原窗消息'))
      await assert.rejects(w.plan(w.branch, 'prepare', { botId: 'bot-x' }), /先添加/)
      assert.equal((await w.load()).nodes[w.branch].contextRunId, undefined)
    })
  })
})

describe('完整历史、分段与缺口', () => {
  test('两段加汇总恰好 3 次：首次、增量、支线派发、续派', async () => {
    for (const mode of ['first', 'changes', 'dispatch', 'followup']) {
      const orca = createSyntheticOrca()
      const sources = twoSegments(orca)
      await using(orca, async (w) => {
        const node = mode === 'first' || mode === 'changes' ? w.root : w.branch
        if (mode === 'changes') await w.plan(w.root, 'save', { markdown: '# 正文' })
        if (mode === 'followup') {
          orca.addChat(50, 'bot-x', '支线原聊窗', [line('assistant', '旧', 1)])
          await w.edit((t) => updateNode(t, w.branch, { botName: '执行助手', botId: 'bot-x', chatId: chatId(50) }))
        }
        await w.select(node, sources)
        await w.run(node)
        assert.equal(orca.sent.length, 3, mode)
        const [a, b, c] = orca.sent.map((s) => payloadOf(s.body))
        assert.deepEqual([a.mode, a.index, a.total, b.mode, b.index, b.total], ['notes', 1, 2, 'notes', 2, 2])
        assert.ok(!c.lines && c.notes.length === 2)
        assert.equal(delivered(orca).length, 3)
      })
    }
  })

  test('超过 100 条仍含最早证据，附件和清空等缺口须明确同意，空集合零请求', async () => {
    const orca = createSyntheticOrca()
    const start = bj('2026-12-24 09:00:00')
    const lines = Array.from({ length: 250 }, (_, i) => line(i % 2 ? 'assistant' : 'user', '第' + i + '条', start + i * 1000))
    lines[10].nontext = 1
    lines.push(line('user', '──── From: 内部信件', start + 260_000))
    orca.addChat(1, 'bot-a', '长窗', lines, { cleared: true, clearedAt: start - 1000 })
    await using(orca, async (w) => {
      await w.select(w.root, [all(1, 'bot-a')])
      const { cards, total } = (await w.plan(w.root, 'inspect')).inspection
      assert.equal(total, 250)
      assert.equal(cards[0].internal, 1)
      assert.equal(cards[0].completeness, 'gaps')
      assert.deepEqual([cards[0].first, cards[0].last], [start, start + 249_000])
      assert.deepEqual(cards[0].gaps, ['原窗曾清空，清空前的记录缺失', '1 处附件或非文字内容未纳入'])
      assert.equal(orca.sent.length, 0)
      await assert.rejects(w.plan(w.root, 'prepare', { botId: 'bot-x' }), /缺口/)
      await w.run(w.root, 'bot-x', { allowPartial: true })
      assert.deepEqual(delivered(orca), lines.slice(0, 250).map((l) => l.text))
      assert.equal(payloadOf(orca.sent[0].body).gaps.length, 2)
      // 清空和附件都在区间外时不算缺口。
      await w.select(w.root, [range(1, 'bot-a', '2026-12-24T09:01', '2026-12-24T09:02')])
      assert.equal((await w.plan(w.root, 'inspect')).inspection.cards[0].completeness, 'full')
      await w.select(w.root, [range(1, 'bot-a', '2026-12-01T09:00', '2026-12-01T10:00')])
      const empty = (await w.plan(w.root, 'inspect')).inspection
      assert.deepEqual([empty.total, empty.cards[0].count, empty.cards[0].first], [0, 0, undefined])
      const before = orca.sent.length
      await assert.rejects(w.plan(w.root, 'prepare', { botId: 'bot-x', allowPartial: true }), /没有有效消息/)
      assert.equal(orca.sent.length, before)
    })
  })

  test('迁入历史标完整性未知，不可访问单独标明，无编号且重复的消息判为不确定', async () => {
    const orca = createSyntheticOrca()
    const at = bj('2026-12-24 09:00:00')
    orca.addChat(1, 'bot-a', '迁入', [line('user', '甲', at)], { imported: true })
    orca.addChat(2, 'bot-b', '坏窗', [line('user', '乙', at)], { unreadable: true })
    const bare = { role: 'user' as const, text: '同文', at, nontext: 0 }
    orca.addChat(3, 'bot-a', '无编号', [bare, { ...bare }])
    await using(orca, async (w) => {
      await w.select(w.root, [all(1, 'bot-a'), all(2, 'bot-b')])
      const { cards } = (await w.plan(w.root, 'inspect')).inspection
      assert.equal(cards[0].completeness, 'unknown')
      assert.equal(cards[1].ok, false)
      await assert.rejects(w.plan(w.root, 'prepare', { botId: 'bot-x', allowPartial: true }), /无法完整读取/)
      await w.select(w.root, [all(3, 'bot-a')])
      await assert.rejects(w.plan(w.root, 'prepare', { botId: 'bot-x' }), /唯一定位/)
      assert.equal(orca.sent.length, 0)
    })
  })
})

describe('失效阻断', () => {
  type Mode = [string, (w: World, request: string, node: string) => unknown]
  const chat = (w: World) => w.orca.chats.find((c) => c.id === chatId(1))!
  const modes: Mode[] = [
    ['清空', (w) => { chat(w).lines = []; chat(w).cleared = true }],
    ['删除一条', (w) => chat(w).lines.splice(0, 1)],
    ['改写原 ID', (w) => { chat(w).lines[1].text += '改' }],
    ['删除后重写', (w) => { chat(w).lines[0] = { ...chat(w).lines[0], id: 'rewritten' } }],
    ['同时刻补录', (w) => chat(w).lines.push(line('user', '补录', chat(w).lines[0].at!))],
    ['读失败', (w) => { chat(w).unreadable = true }],
    ['来源同名 Bot 替换', (w) => { w.orca.bots = w.orca.bots.map((b) => (b.id === 'bot-a' ? { ...b, id: 'bot-new' } : b)) }],
    ['执行同名 Bot 替换', (w) => { w.orca.bots = w.orca.bots.map((b) => (b.id === 'bot-x' ? { ...b, id: 'bot-new' } : b)) }],
    ['重绑节点', (w, _, node) => w.edit((t) => updateNode(t, node, { chatId: chatId(1), botName: '研究助手' }))],
    ['改范围', (w, _, node) => w.select(node, [all(1, 'bot-a')])],
    ['取消', (w, request, node) => w.plan(node, 'cancel', { request })],
    ['删树', (w) => w.post('/api/trees/delete', { treeId: w.tree.id })]
  ]
  for (const branch of [false, true])
    for (const after of [1, 2])
      test((branch ? '支线' : '主线') + '第 ' + after + ' 次发送后失效：恰好停在 ' + after + ' 次，零写回', async () => {
        for (const [name, change] of modes) {
          const orca = createSyntheticOrca()
          const sources = twoSegments(orca)
          await using(orca, async (w) => {
            const node = branch ? w.branch : w.root
            await w.select(node, sources)
            const { request } = await w.plan(node, 'prepare', { botId: 'bot-x' })
            await w.plan(node, 'send', { request })
            if (after === 2) await w.plan(node, 'result', { request })
            assert.equal(orca.sent.length, after)
            await change(w, request, node)
            await refused(w.plan(node, 'result', { request }), name)
            for (const action of ['result', 'retry', 'send'])
              await refused(w.plan(node, action, { request }), name + ' ' + action)
            assert.equal(orca.sent.length, after, name)
            const tree = await w.load()
            if (!tree) return assert.equal(name, '删树')
            assert.equal(tree.nodes[w.branch].dispatchedAt, undefined)
            assert.equal((await w.plan(w.root, 'read')).doc.markdown, '')
            assert.equal((await w.plan(node, 'context')).context.evidence.length, 0)
          })
        }
      })

  test('首发准备期间（CLI 已开始、消息未发）失效为 0 次', async () => {
    for (const branch of [false, true])
      for (const [name, change] of modes) {
        const orca = createSyntheticOrca()
        orca.addChat(1, 'bot-a', '窗', [
          line('user', '甲', bj('2026-12-24 09:00:00')), line('assistant', '乙', bj('2026-12-24 09:01:00'))
        ])
        await using(orca, async (w) => {
          const node = branch ? w.branch : w.root
          await w.select(node, [range(1, 'bot-a', '2026-12-24T09:00', '2026-12-24T10:00')])
          const { request } = await w.plan(node, 'prepare', { botId: 'bot-x' })
          // 发送前 CLI 会先列出执行 Bot 的聊窗，此刻来源才变化。
          let armed = true
          orca.before = async (args) => {
            if (!armed || args[1] !== 'chats' || !args.includes('执行助手')) return
            armed = false
            await change(w, request, node)
          }
          await refused(w.plan(node, 'send', { request }), name)
          assert.ok(!armed, name)
          assert.equal(orca.sent.length, 0, name)
        })
      }
  })

  test('区间外变动和新追加不影响本次，新增只提示', async () => {
    const orca = createSyntheticOrca()
    const sources = twoSegments(orca)
    const early = line('user', '区间外', bj('2026-12-20 09:00:00'))
    orca.chats[0].lines.unshift(early)
    await using(orca, async (w) => {
      await w.select(w.root, [...sources, { ...all(900, 'bot-a') }])
      const { request } = await w.plan(w.root, 'prepare', { botId: 'bot-x' })
      await w.plan(w.root, 'send', { request })
      early.text = '区间外已改写'
      orca.chats.find((c) => c.id === chatId(900))!.lines.push(line('user', '后来追加', NOW + 5000))
      await w.plan(w.root, 'result', { request })
      const last = await w.plan(w.root, 'result', { request })
      const { candidate } = last.candidate ? last : await w.plan(w.root, 'result', { request })
      assert.equal(orca.sent.length, 3)
      assert.ok(!orca.sent.some((s) => s.body.includes('后来追加') || s.body.includes('区间外')))
      await adoptAll(w, request, candidate)
      const { evidence } = (await w.plan(w.root, 'context')).context
      const { audit } = await w.plan(w.root, 'audit', { id: evidence[0].id })
      assert.deepEqual(audit, [{ tag: 'S1', ok: true, updates: 0 }, { tag: 'S2', ok: true, updates: 1 }])
    })
  })

  test('失败可重试当前段，旧回复按编号作废；结果未知时不允许重发', async () => {
    const orca = createSyntheticOrca()
    const sources = twoSegments(orca)
    await using(orca, async (w) => {
      await w.select(w.root, sources)
      const { request } = await w.plan(w.root, 'prepare', { botId: 'bot-x' })
      orca.outcome = 'failure'
      await w.plan(w.root, 'send', { request })
      await assert.rejects(w.plan(w.root, 'result', { request }), /未成功/)
      orca.outcome = 'success'
      await w.plan(w.root, 'retry', { request })
      assert.equal(orca.sent.length, 2)
      const [a, b] = orca.sent.map((s) => payloadOf(s.body))
      assert.deepEqual(a.lines, b.lines)
      assert.notEqual(a.request, b.request)
      await assert.rejects(w.plan(w.root, 'retry', { request }), /无需重试/)
      await w.plan(w.root, 'result', { request })
      const done = await w.plan(w.root, 'result', { request })
      const { candidate } = done.candidate ? done : await w.plan(w.root, 'result', { request })
      assert.equal(orca.sent.length, 4)
      assert.ok(candidate)
    })
    const lost = createSyntheticOrca()
    lost.addChat(1, 'bot-a', '窗', [line('user', '甲', bj('2026-12-24 09:00:00'))])
    await using(lost, async (w) => {
      await w.select(w.root, [all(1, 'bot-a')])
      const { request } = await w.plan(w.root, 'prepare', { botId: 'bot-x' })
      lost.before = (args) => { if (args[1] === 'send') throw new Error('回执丢失') }
      await assert.rejects(w.plan(w.root, 'send', { request }), /回执丢失/)
      lost.before = undefined
      await assert.rejects(w.plan(w.root, 'retry', { request }), /结果未知/)
    })
  })

  test('完成后采纳前：手改、来源变化、改范围都不写回', async () => {
    for (const mode of ['手改', '来源变化', '改范围']) {
      const orca = createSyntheticOrca()
      orca.addChat(1, 'bot-a', '窗', [line('user', '甲', bj('2026-12-24 09:00:00'))])
      await using(orca, async (w) => {
        const change = async (node: string) => {
          if (mode === '来源变化') chat(w).lines[0].text = '改写'
          if (mode === '改范围') await w.select(node, [range(1, 'bot-a', '2026-12-24T08:00', '2026-12-24T10:00')])
          if (mode === '手改')
            await (node === w.root
              ? w.plan(node, 'save', { markdown: '手写正文' })
              : w.post('/api/nodes/update', { treeId: w.tree.id, nodeId: node, patch: { conclusion: '手写定论' } }))
        }
        await w.select(w.root, [all(1, 'bot-a')])
        const root = await w.run(w.root)
        await change(w.root)
        await refused(adoptAll(w, root.request, root.candidate), mode)
        assert.equal((await w.plan(w.root, 'read')).doc.markdown, mode === '手改' ? '手写正文' : '')

        chat(w).lines[0].text = '甲'
        await w.select(w.branch, [all(1, 'bot-a')])
        await w.run(w.branch)
        await w.sync()
        let node = (await w.load()).nodes[w.branch]
        assert.ok(node.distillMeta?.pendingAutoConclusion?.includes('方案甲'), '派发结果先进候选区')
        assert.equal(node.conclusion, '')
        const seen = await look(w, w.branch)
        await change(w.branch)
        const res = await w.post('/api/nodes/pending-conclusion', { treeId: w.tree.id, nodeId: w.branch, action: 'accept', ...seen })
        assert.equal(res.status, 409, mode)
        node = (await w.load()).nodes[w.branch]
        assert.equal(node.conclusion, mode === '手改' ? '手写定论' : '')
        assert.equal(node.evidenceIds, undefined)
      })
    }
  })
})

describe('来源记录与持久化', () => {
  test('采纳后记录实际来源，重启后区间不漂移，存储不含聊天原文，来源失效有标志且正文不丢', async () => {
    const orca = createSyntheticOrca()
    const secret = '仅在聊天中出现的原文'
    orca.addChat(1, 'bot-a', '窗', [
      line('user', secret, bj('2026-12-24 09:08:00')), line('assistant', secret + '二', bj('2026-12-24 09:52:00'))
    ])
    await using(orca, async (w) => {
      const selection = await w.select(w.root, [range(1, 'bot-a', '2026-12-24T09:00', '2026-12-24T10:00')])
      const { request, candidate } = await w.run(w.root)
      assert.equal((await w.plan(w.root, 'context')).context.evidence.length, 0)
      await adoptAll(w, request, candidate)
      await w.select(w.branch, [all(1, 'bot-a')])
      await w.run(w.branch)
      await w.sync()
      assert.ok((await w.plan(w.branch, 'context')).context.waiting)
      const accepted = await w.post('/api/nodes/pending-conclusion', { treeId: w.tree.id, nodeId: w.branch, action: 'accept', ...(await look(w, w.branch)) })
      assert.equal(accepted.status, 200, accepted.error)
      assert.ok(!w.stored().includes(secret))
      await w.restart()
      w.clock.now += 86_400_000
      const { context } = await w.plan(w.root, 'context')
      assert.deepEqual(context.selection, selection)
      assert.equal(context.selection.sources[0].start, bj('2026-12-24 09:00:00'))
      assert.equal(context.selection.sources[0].end, bj('2026-12-24 10:01:00'))
      const [run] = context.evidence
      assert.deepEqual([run.kind, run.total, run.bot.id, run.segments, run.prev], ['first', 2, 'bot-x', 1, undefined])
      const [r] = run.windows[0].ranges
      assert.deepEqual([r.first, r.last, r.count], [bj('2026-12-24 09:08:00'), bj('2026-12-24 09:52:00'), 2])
      const branch = (await w.plan(w.branch, 'context')).context
      assert.equal(branch.evidence[0].kind, 'dispatch')
      assert.equal(branch.waiting, null)
      chat1(orca).lines.shift()
      for (const [node, id] of [[w.root, run.id], [w.branch, branch.evidence[0].id]]) {
        const { audit } = await w.plan(node, 'audit', { id })
        assert.equal(audit[0].ok, false)
        assert.match(audit[0].error, /清空、删除/)
      }
      assert.match((await w.plan(w.root, 'read')).doc.markdown, /合成方案/)
      assert.match((await w.load()).nodes[w.branch].conclusion, /方案甲/)
    })
  })

  test('增量保留前后批次，手改有标志，移除来源不影响既有依据', async () => {
    const orca = createSyntheticOrca()
    orca.addChat(1, 'bot-a', '窗', [line('user', '甲', bj('2026-12-24 09:00:00'))])
    orca.addChat(2, 'bot-b', '窗', [line('assistant', '建议增加一项验证。', bj('2026-12-25 09:00:00'))])
    await using(orca, async (w) => {
      await w.select(w.root, [all(1, 'bot-a')])
      const first = await w.run(w.root)
      await adoptAll(w, first.request, [{ text: first.candidate[0].text + '\n\n采纳时补写' }])
      await w.select(w.root, [all(2, 'bot-b')])
      const second = await w.run(w.root)
      await adoptAll(w, second.request, second.candidate)
      let { context } = await w.plan(w.root, 'context')
      assert.deepEqual(context.evidence.map((e: any) => [e.kind, e.windows[0].botId]), [['first', 'bot-a'], ['changes', 'bot-b']])
      assert.deepEqual(context.evidence.map((e: any) => Boolean(e.edited)), [true, false])
      assert.equal(context.evidence[1].prev, context.evidence[0].id)
      assert.deepEqual(context.evidence[1].base, context.evidence[0].result)
      assert.equal(context.modified, false)
      const { doc } = await w.plan(w.root, 'read')
      await w.plan(w.root, 'save', { markdown: doc.markdown + '\n\n手写补充' })
      await w.select(w.root, [])
      ;({ context } = await w.plan(w.root, 'context'))
      assert.ok(context.modified)
      assert.equal(context.evidence.length, 2)
      assert.equal(context.selection.sources.length, 0)
    })
  })

  test('旧数据只标未记录，删除节点或树清理来源，旧快照回写不复活', async () => {
    const orca = createSyntheticOrca()
    orca.addChat(1, 'bot-a', '窗', [line('user', '甲', bj('2026-12-24 09:00:00'))])
    await using(orca, async (w) => {
      await w.edit((t) => updateNode(t, w.branch, { conclusion: '旧定论' }))
      let { context } = await w.plan(w.branch, 'context')
      assert.ok(context.unrecorded && !context.evidence.length)
      await w.plan(w.root, 'save', { markdown: '旧正文' })
      assert.ok((await w.plan(w.root, 'context')).context.unrecorded)
      await w.select(w.branch, [all(1, 'bot-a')])
      await w.select(w.root, [all(1, 'bot-a')])
      ;({ context } = await w.plan(w.branch, 'context'))
      assert.ok(context.unrecorded && !context.evidence.length, '不得按当前选择倒推')
      const stale = await w.backend().loadState()
      assert.equal((await w.post('/api/nodes/delete', { treeId: w.tree.id, nodeId: w.branch })).status, 200)
      await w.backend().saveState(stale.trees, stale.prefs)
      // 节点本身也不再回来，所以没有来源可查。
      assert.equal((await w.load()).nodes[w.branch], undefined)
      await assert.rejects(w.plan(w.branch, 'context'), /节点已删除/)
      assert.equal((await w.plan(w.root, 'context')).context.selection.sources.length, 1)
      await w.post('/api/trees/delete', { treeId: w.tree.id })
      await w.backend().saveState(stale.trees, stale.prefs)
      assert.equal(await w.load(), undefined)
      assert.ok(!w.stored().includes('mindtree.context.'))
      assert.equal(orca.sent.length, 0)
    })
  })

  test('派发途中删树：已发请求不能撤回，但树和记录不复活', async () => {
    const orca = createSyntheticOrca()
    orca.addChat(1, 'bot-a', '窗', [line('user', '甲', bj('2026-12-24 09:00:00'))])
    await using(orca, async (w) => {
      await w.select(w.branch, [all(1, 'bot-a')])
      const { request } = await w.plan(w.branch, 'prepare', { botId: 'bot-x' })
      orca.before = async (args) => {
        if (args[1] !== 'send') return
        orca.before = undefined
        await w.post('/api/trees/delete', { treeId: w.tree.id })
      }
      await w.plan(w.branch, 'send', { request }).catch(() => undefined)
      assert.equal(orca.sent.length, 1)
      assert.equal(await w.load(), undefined)
      assert.ok(!w.stored().includes('mindtree.context.'))
    })
  })

  test('新建主线与支线时附带来源，来源无效则不创建；打开节点不读历史', async () => {
    const orca = createSyntheticOrca()
    orca.addChat(1, 'bot-a', '窗', [line('user', '甲', bj('2026-12-24 09:00:00'))])
    await using(orca, async (w) => {
      const wrong = await w.post('/api/nodes/add', { treeId: w.tree.id, parentId: w.root, title: '错', sources: [all(1, 'bot-b')] })
      assert.equal(wrong.ok, false)
      assert.match(wrong.error, /找不到该聊窗/)
      assert.equal(Object.keys((await w.load()).nodes).length, 2)
      const added = await w.post('/api/nodes/add', { treeId: w.tree.id, parentId: w.root, title: '新支线', sources: [all(1, 'bot-a')] })
      const { context } = await w.plan(added.node.id, 'context')
      assert.equal(context.selection.sources[0].botId, 'bot-a')
      const created = await w.post('/api/trees/create', { title: '新主线', rootBotName: '研究助手', sources: [all(1, 'bot-a')] })
      const root = (await w.backend().plan!({
        treeId: created.tree.id, rootId: created.tree.rootId, action: 'context'
      })) as any
      assert.equal(root.context.selection.sources.length, 1)
      assert.equal(created.tree.rootChatId, undefined)
      const batch = await w.post('/api/nodes/add-batch', {
        treeId: w.tree.id, parentId: w.root, items: [{ title: '甲' }, { title: '乙' }], sources: [all(1, 'bot-a')]
      })
      const ids = batch.nodes.map((n: any) => n.id)
      const legacy = await w.backend().dispatchNodes(w.tree.id, [...ids, w.branch], '执行助手')
      assert.deepEqual(legacy.results.map((r: any) => r.ok), [false, false, true])
      assert.equal(orca.sent.length, 1)
      orca.sent.length = 0
      await w.plan(w.root, 'open', { botId: 'bot-a', chatId: chatId(1) })
      await assert.rejects(w.plan(w.root, 'open', { botId: 'bot-b', chatId: chatId(1) }), /找不到该聊窗/)
      const { sources } = await w.rpc('mindtree.draftSources', { action: 'draft', sources: [all(1, 'bot-a')] })
      assert.equal(sources[0].chatTitle, '窗')
      await assert.rejects(w.rpc('mindtree.draftSources', { action: 'send' }))
      const side = createTree({ title: '侧栏主线', rootBotName: '研究助手' })
      await assert.rejects(w.rpc('mindtree.attachSources', { tree: side, sources: [all(1, 'bot-b')] }))
      await w.rpc('mindtree.attachSources', { tree: side, sources: [all(1, 'bot-a')] })
      const state = await w.backend().loadState()
      await w.rpc('mindtree.saveState', { trees: [side, ...state.trees], prefs: state.prefs })
      const made = (await w.backend().plan!({ treeId: side.id, rootId: side.rootId, action: 'context' })) as any
      assert.equal(made.context.selection.sources.length, 1)
      assert.equal(orca.reads.length, 0)
      assert.equal(orca.sent.length, 0)
    })
  })

  test('来源改名后仍按 ID 识别，重名 Bot 判为无法确认，旧修订号不能覆盖新选择', async () => {
    const orca = createSyntheticOrca()
    orca.addChat(1, 'bot-a', '窗', [line('user', '甲', bj('2026-12-24 09:00:00'))])
    await using(orca, async (w) => {
      await w.select(w.root, [all(1, 'bot-a')])
      orca.bots = orca.bots.map((b) => (b.id === 'bot-a' ? { ...b, name: '研究助手二' } : b))
      assert.equal((await w.plan(w.root, 'inspect')).inspection.cards[0].botName, '研究助手二')
      orca.bots.push({ id: 'bot-dup', name: '研究助手二', agent: 'claude', paused: false })
      assert.match((await w.plan(w.root, 'inspect')).inspection.cards[0].error, /同名/)
      await assert.rejects(w.plan(w.root, 'sources', { sources: [], selectionRevision: 0 }), /别处修改/)
    })
  })
})

test('时间解析：倒置、无效、夏令时缺失与重复、含结束分钟', async () => {
  const orca = createSyntheticOrca()
  orca.addChat(1, 'bot-a', '窗', [line('user', '甲', 1)])
  await using(orca, async (w) => {
    const draft = (startWall: string, endWall: string, extra = {}) =>
      w.plan(w.root, 'draft', { sources: [{ ...range(1, 'bot-a', startWall, endWall), ...extra }] })
    await assert.rejects(draft('2026-12-24T10:00', '2026-12-24T09:00'), /早于/)
    await assert.rejects(draft('2026-02-30T10:00', '2026-03-01T09:00'), /无效/)
    const ny = { zone: 'America/New_York' }
    await assert.rejects(draft('2026-03-08T02:30', '2026-03-08T04:00', ny), /不存在/)
    await assert.rejects(draft('2026-11-01T01:30', '2026-11-01T03:00', ny), /出现两次/)
    const pick = async (startFold: string) => (await draft('2026-11-01T01:30', '2026-11-01T03:00', { ...ny, startFold })).sources[0].start
    assert.equal(await pick('first'), Date.parse('2026-11-01T05:30:00Z'))
    assert.equal(await pick('second'), Date.parse('2026-11-01T06:30:00Z'))
  })
  assert.deepEqual(wallToUtc('2026-12-24T09:00', ZONE), [bj('2026-12-24 09:00:00')])
  assert.equal(syntheticReply('普通派发').startsWith('结论'), true)
})
const chat1 = (orca: Orca) => orca.chats.find((c) => c.id === chatId(1))!
