import { readFile } from 'node:fs/promises'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createOrcaCli, type OrcaCli } from './cli.ts'
import { createTree } from './core/tree.ts'
import { applyChanges, parsePlanReply, planMaterial, PLAN_MARKER, PLAN_SUBJECT } from './core/plan.ts'
import { distillConclusionHeuristic } from './core/heuristics.ts'
import { registerWorkerHandlers, type RegisteredWorkerHandle } from './worker.ts'
import type { MainViewBackend } from './server.ts'
import { createPlanService } from './plans.ts'

const advice = '建议周五先试种蓝花，再记录发芽天数。'
const example = '花园里有两块空地。\n' + advice
const tree = createTree({ title: '社区花园', rootBotName: '合成助手', rootChatId: 'main', rootLastSaid: example })
tree.nodes[tree.rootId].conclusion = '旧的手工核心记录'
const base = { treeId: tree.id, rootId: tree.rootId, revision: 0 }
const item = {
  target: 'NEW',
  status: '助手建议',
  text: '周五先试种蓝花，记录发芽天数。',
  ref: 'A1',
  quote: advice
}
function fixture() {
  let clock = 0
  let prompt = ''
  let source = example
  let status = 'success'
  let malformed = false
  let calls = 0
  const store = new Map()
  const storage = {
    async get(k: string) {
      return store.get(k) ?? null
    },
    async set(k: string, v: unknown) {
      store.set(k, v)
    },
    async delete(k: string) {
      store.delete(k)
    },
    async keys() {
      return [...store.keys()]
    }
  } as OrcaWorkerApi['storage']
  const cli: OrcaCli = {
    ...createOrcaCli({
      execFile: async () => {
        throw new Error('unexpected CLI')
      }
    }),
    async listBots() {
      return [
        { id: 'bot', name: '合成助手' },
        { id: 'pause', name: '停用', paused: true }
      ]
    },
    async listChats() {
      return [
        { id: 'main', title: '原聊窗', lastActivityAt: 0 },
        {
          id: 'new-id',
          title: PLAN_SUBJECT,
          lastActivityAt: 1,
          lastTurn: { state: status === 'open' ? 'open' : 'settled', outcome: status }
        }
      ]
    },
    async sendPlanChat(bot, subject, body, beforeSend) {
      await beforeSend()
      assert.equal(bot, '合成助手')
      assert.ok(subject.startsWith(PLAN_SUBJECT))
      prompt = body
      calls++
      return { chatId: 'new-id' }
    },
    async readPlanHistory(id) {
      assert.equal(id, 'main')
      return { excluded: 0, gaps: [], messages: [{ role: 'assistant', text: source }] }
    },
    async readChatHistory(id) {
      assert.ok(id === 'main' || id === 'new-id')
      const text =
        id === 'main'
          ? source
          : malformed
            ? '格式无效'
            : JSON.stringify({
                request: JSON.parse(prompt.split('\n').at(-1)!).request,
                markdown: '# 方案\n\n' + item.text,
                notes: '分段笔记',
                items: [item]
              })
      return { messages: [{ role: 'assistant', text }], limited: false }
    }
  }
  let current: typeof tree | undefined = structuredClone(tree)
  const service = createPlanService(
    storage,
    cli,
    async () => current,
    (fn) => fn(),
    () => clock
  )
  const run = async (action: string, extra: Record<string, unknown> = {}) => {
    const historyHash =
      action === 'prepare' && !extra.revision
        ? (await service.handle({ ...base, action: 'origin' })).origin?.hash
        : undefined
    return service.handle({ ...base, action, botId: 'bot', withChat: true, historyHash, ...extra })
  }
  return {
    run,
    cli,
    remove: async () => {
      current = undefined
      await service.remove(tree)
    },
    rebind: () => {
      current = structuredClone(tree)
      current.rootChatId = current.nodes[current.rootId].chatId = 'other'
    },
    prompt: () => prompt,
    calls: () => calls,
    setSource: (s: string) => {
      source = s
    },
    fail: () => {
      malformed = true
    },
    expire: () => {
      clock += 900001
    },
    status: (s: string) => {
      status = s
    }
  }
}

describe('主线方案正文', () => {
  test('花园示例只支持建议，拒绝助手拍板、捏造证据、串单、无依据与非结构化回复', () => {
    assert.match(distillConclusionHeuristic(advice, tree.title), /建议周五先试种蓝花/)
    const material = planMaterial(
      tree,
      { markdown: '', revision: 0 },
      { messages: [{ role: 'assistant', text: example }], limited: false }
    )
    const parse = (items: unknown[], request = 'R') =>
      parsePlanReply(JSON.stringify({ request, items }), 'R', material)
    assert.deepEqual(parse([item]), [{ ...item, before: '' }])
    for (const patch of [{ status: '决策' }, { quote: '同意' }, { ref: 'U1' }, { text: 'a\n\n## 用户拍板' }])
      assert.throws(() => parse([{ ...item, ...patch }]), /证据/)
    assert.throws(() => parse([item], 'old'), /证据/)
    assert.deepEqual(parse([]), [])
    assert.throws(() => parsePlanReply(advice, 'R', material), /证据/)
  })

  test('限制材料并标注截断、过滤工作消息、阻止递归，无正文时不借用旧摘要或最新回复', () => {
    const doc = { markdown: 'a'.repeat(6000) + '\n\n尾段', revision: 3 }
    const material = planMaterial(tree, doc, {
      limited: false,
      messages: [
        { role: 'user', text: 'b'.repeat(2000) },
        { role: 'user', text: '──── From: secret' }
      ]
    })
    assert.ok(material.limited)
    assert.equal(material.excluded, 1)
    assert.deepEqual(
      material.evidence.map((e) => e.text.length),
      [6000, 1800]
    )
    assert.throws(() => planMaterial(tree, { markdown: '', revision: 0 }), /请先写入/)
    assert.throws(
      () => planMaterial(tree, doc, { limited: false, messages: [{ role: 'assistant', text: PLAN_MARKER }] }),
      /递归/
    )
  })

  test('首次生成仅发送一次，候选不落盘，采用后阻止过期写入', async () => {
    const { run, calls, prompt } = fixture()
    const prepared = await run('prepare')
    assert.ok(!('prompt' in prepared))
    assert.equal(calls(), 0)
    const id = { request: prepared.request }
    await run('send', id)
    await assert.rejects(run('send', id), /已发出/)
    assert.equal(calls(), 1)
    assert.ok(prompt().includes(advice) && !prompt().includes('旧的手工'))
    const result = await run('result', id)
    assert.ok('candidate' in result)
    assert.deepEqual(await run('read'), { doc: { markdown: '', revision: 0 } })
    await assert.rejects(run('adopt', { ...id, markdown: '偷换候选' }), /校验/)
    const saved = await run('adopt', { ...id, selected: [{ index: 0, confirmed: true, text: item.text }] })
    assert.ok(saved.doc && saved.doc.markdown.includes('试种蓝花') && saved.doc.revision === 1)
    await assert.rejects(run('save', { markdown: '覆盖' }), /变化/)
  })

  test('拒绝停用 Bot、异常回复、超期、更新后的材料和旧预览', async () => {
    const f = fixture()
    await assert.rejects(f.run('prepare', { botId: 'pause' }), /暂停/)
    const p = await f.run('prepare')
    assert.ok('request' in p)
    const id = { request: p.request }
    await f.run('send', id)
    f.status('open')
    assert.deepEqual(await f.run('result', id), { pending: true })
    f.status('failure')
    await assert.rejects(f.run('result', id), /未成功/)
    f.status('success')
    const result = await f.run('result', id)
    assert.ok('candidate' in result)
    f.setSource('新材料')
    await assert.rejects(
      f.run('adopt', { ...id, selected: [{ index: 0, confirmed: true, text: item.text }] }),
      /已变化/
    )
    const bad = fixture()
    const badId = { request: (await bad.run('prepare')).request }
    await bad.run('send', badId)
    bad.fail()
    await assert.rejects(bad.run('result', badId), /格式/)
    f.expire()
    await assert.rejects(f.run('result', id), /失效/)
    const again = await f.run('prepare')
    assert.ok('request' in again)
    await f.run('prepare')
    await assert.rejects(f.run('send', { request: again.request }), /失效/)
  })

  test('核对原窗只返回范围，首次发送前核验历史，重绑后不得读新窗', async () => {
    const f = fixture()
    const meta = await f.run('origin')
    assert.equal(meta.origin?.count, 1)
    assert.ok(!JSON.stringify(meta).includes(advice))
    f.setSource('修改过的材料')
    await assert.rejects(f.run('prepare', { historyHash: meta.origin?.hash }), /历史已变化/)
    await assert.rejects(f.run('prepare', { historyHash: undefined }), /先读取/)
    const { request } = await f.run('prepare')
    f.rebind()
    await assert.rejects(f.run('send', { request }), /变化|原聊窗/)
    assert.equal(f.calls(), 0)
  })

  for (const stopAfter of [1, 2]) {
    test('第 ' + stopAfter + ' 段后原窗清除、变化、重绑、Bot 同名替换、取消或删除都阻断续发与汇总', async () => {
      for (const mode of ['clear', 'edit', 'rebind', 'swap', 'cancel', 'delete']) {
        const f = fixture()
        f.setSource('花'.repeat(30000))
        const { request } = await f.run('prepare')
        await f.run('send', { request })
        if (stopAfter === 2) await f.run('result', { request })
        if (mode === 'clear')
          f.cli.readPlanHistory = async () => {
            throw new Error('已清除')
          }
        if (mode === 'edit') f.setSource('花'.repeat(29999) + '草')
        if (mode === 'swap') f.cli.listBots = async () => [{ id: 'replacement', name: '合成助手' }]
        if (mode === 'cancel') await f.run('cancel', { request })
        if (mode === 'delete') await f.remove()
        if (mode === 'rebind') f.rebind()
        await assert.rejects(f.run('result', { request }), /清除|变化|原聊窗|暂停|失效|移除/)
        assert.equal(f.calls(), stopAfter)
      }
    })
  }

  test('增量须勾选近期原窗，摘要和增量均不读全量数据库', async () => {
    const f = fixture()
    f.cli.readPlanHistory = async () => {
      throw new Error('意外读取全量')
    }
    await f.run('save', { markdown: '花园计划' })
    await assert.rejects(f.run('prepare', { revision: 1, withChat: false }), /勾选/)
    const { request } = await f.run('prepare', { revision: 1 })
    await f.run('send', { revision: 1, request })
    const result = await f.run('result', { revision: 1, request })
    assert.equal(result.candidate?.[0].quote, advice)
    const saved = await f.run('adopt', {
      revision: 1,
      request,
      selected: [{ index: 0, confirmed: true, text: item.text }]
    })
    assert.equal(saved.doc?.markdown, '花园计划\n\n【助手建议】' + item.text)
    f.cli.readChatHistory = async () => {
      throw new Error('意外读取近期消息')
    }
    const summary = await f.run('prepare', { revision: 2, summaryOnly: true, withChat: false })
    await f.run('send', { revision: 2, request: summary.request })
    assert.equal(f.calls(), 2)
  })

  test('CLI 准备期间取消或同名 Bot 被替换，最后一次检查阻止发出', async () => {
    for (const mode of ['cancel', 'swap']) {
      const f = fixture()
      const { request } = await f.run('prepare')
      const send = f.cli.sendPlanChat!
      f.cli.sendPlanChat = async (...args) => {
        if (mode === 'cancel') await f.run('cancel', { request })
        else f.cli.listBots = async () => [{ id: 'replacement', name: '合成助手' }]
        return send(...args)
      }
      await assert.rejects(f.run('send', { request }), /变化/)
      assert.equal(f.calls(), 0)
    }
  })

  test('CLI 仅向新会话提问，校验回执，无唯一回执绝不猜最新会话', async () => {
    let sent = false
    const cli = createOrcaCli({
      async execFile(_, args) {
        if (args[0] === 'orchestration') {
          assert.equal(args[args.indexOf('--chat') + 1], 'new')
          assert.equal(args[args.indexOf('--type') + 1], 'question')
          assert.equal(await readFile(args[args.indexOf('--body-file') + 1], 'utf8'), '合成材料')
          sent = true
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { message: { id: 'msg_wrong', to_handle: 'orca_session_id:main' } }
            }),
            stderr: ''
          }
        }
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              chats: [{ id: 'main', title: '原聊窗' }, ...(sent ? [{ id: 'other', title: '其他会话' }] : [])]
            }
          }),
          stderr: ''
        }
      }
    })
    await assert.rejects(
      cli.sendPlanChat!('测试', PLAN_SUBJECT, '合成材料', async () => {}),
      /唯一确认/
    )
  })

  test('旧 v1 数据、并发保存、旧快照回写、Worker 重启及仅聊天的规则降级', async () => {
    const saved = { version: 1, trees: [tree], prefs: { viewMode: 'outline', closeChildChatOnDecide: false } }
    const host = mockHost({
      storage: { 'mindtree.state.v1': JSON.parse(JSON.stringify(saved)) },
      settings: { enableLocalAiAssist: false }
    })
    let backend!: MainViewBackend
    let handle!: RegisteredWorkerHandle
    const mount = () =>
      mountWorker(
        {
          default(orca: OrcaWorkerApi) {
            handle = registerWorkerHandlers(orca, {
              cli: fixture().cli,
              backgroundSync: { enabled: false },
              autoDistill: { enabled: false },
              startServer: async (b) => {
                backend = b
                throw new Error('synthetic only')
              }
            })
          },
          async deactivate() {
            await handle.dispose()
          }
        },
        { host }
      )
    let worker = await mount()
    const markdown = '# 手写正文\n\n- 保留换行  \n'
    try {
      await assert.rejects(handle.ensureServerRunning(), /synthetic/)
      const read = () => backend.plan!({ ...base, action: 'read' })
      assert.deepEqual(await read(), { doc: { revision: 0, markdown: '' } })
      const stale = await worker.request('mindtree.loadState')
      const results = await Promise.allSettled(
        [markdown, '并发旧提交'].map((text) => backend.plan!({ ...base, action: 'save', markdown: text }))
      )
      assert.deepEqual(
        results.map((r) => r.status),
        ['fulfilled', 'rejected']
      )
      await worker.request('mindtree.saveState', { trees: stale.trees, prefs: stale.prefs })
      await assert.rejects(backend.distillConclusion(tree.id, tree.rootId), /本地规则/)
      await worker.deactivate()
      worker = await mount()
      await assert.rejects(handle.ensureServerRunning(), /synthetic/)
      assert.deepEqual(await read(), { doc: { revision: 1, markdown } })
      // Every field as before. Loads add version stamps on top.
      const plain = JSON.parse(JSON.stringify((await worker.request('mindtree.loadState')).trees[0], (k, v) => (k === 'stamp' ? undefined : v)))
      assert.deepEqual(plain, tree)
      await assert.rejects(backend.plan!({ ...base, action: 'read', rootId: 'wrong' }), /主线/)
      await worker.request('mindtree.saveState', {
        trees: [],
        prefs: stale.prefs,
        removedTree: { id: tree.id, rootId: tree.rootId, createdAt: tree.createdAt }
      })
      await worker.request('mindtree.saveState', { trees: stale.trees, prefs: stale.prefs })
      // The deleted tree stays gone, and its text with it.
      assert.deepEqual((await worker.request('mindtree.loadState')).trees, [])
      await assert.rejects(read(), /主线已移除/)
    } finally {
      await worker.deactivate()
    }
  })
})

describe('逐段确认与独立卡片', () => {
  test('仅替换选中段，保留空行、尾空格和摘要，禁止越界、重复及未确认的请求', () => {
    const doc = { revision: 4, markdown: '# 方案  \n\n甲\n\n乙\n', summary: '旧摘要' }
    const material = planMaterial(tree, doc, {
      limited: false,
      messages: [
        { role: 'user', text: '确认采用丙。' },
        { role: 'assistant', text: advice }
      ]
    })
    const items = [
      { target: 'D2', status: '决策', ref: 'U1', quote: '确认采用丙。', text: '丙' },
      { ...item, ref: 'A2' }
    ]
    const raw = JSON.stringify({ request: 'R', items })
    const rows = parsePlanReply(raw, 'R', material)
    assert.throws(() => parsePlanReply(raw, 'R', { ...material, limited: true }), /证据/)
    const edit = { index: 0, text: '丙（编辑）', confirmed: true }
    assert.deepEqual(applyChanges(doc, rows, [edit]), {
      markdown: '# 方案  \n\n丙（编辑）\n\n乙\n',
      summary: '旧摘要'
    })
    for (const bad of [[], [edit, edit], [{ ...edit, index: 3 }], [{ ...edit, confirmed: false }]])
      assert.throws(() => applyChanges(doc, rows, bad), /勾选/)
    assert.ok(
      applyChanges(doc, rows, [{ ...edit, index: 1, text: item.text }]).markdown.endsWith(
        '【助手建议】' + item.text
      )
    )
  })
  test('摘要不读取标题、聊天、旧摘要或未确认的提案，采用后正文不变', async () => {
    const f = fixture()
    const doc = { markdown: '合成正文', summary: '旧卡片', revision: 1 }
    await f.run('save', { markdown: doc.markdown, summary: doc.summary })
    const fields = { summaryOnly: true, revision: 1 }
    await assert.rejects(f.run('prepare', fields), /仅可使用/)
    const preview = await f.run('prepare', { ...fields, withChat: false })
    await f.run('send', { revision: 1, request: preview.request })
    assert.ok(![tree.title, advice, doc.summary].some((x) => f.prompt().includes(x)))
    const material = planMaterial(tree, doc, undefined, true)
    const row = { target: 'CARD', status: '正文摘要', quote: doc.markdown, ref: 'D1', text: '新卡片' }
    const rows = parsePlanReply(JSON.stringify({ request: 'R', items: [row] }), 'R', material, doc.summary)
    assert.deepEqual(applyChanges(doc, rows, [{ index: 0, confirmed: true, text: row.text }]), {
      markdown: doc.markdown,
      summary: '新卡片'
    })
  })
  test('只接收对应新会话、原消息线程与当前邮箱的回信', async () => {
    const cli = createOrcaCli({
      async execFile(_, args) {
        const to_handle = args[args.indexOf('--terminal') + 1]
        assert.equal(to_handle, 'plugin:mindtree')
        const mail = { from_handle: 'orca_session_id:new-id', to_handle, thread_id: 'm', body: '正确' }
        const messages = [
          mail,
          { ...mail, thread_id: 'other' },
          { ...mail, from_handle: 'other' },
          { ...mail, to_handle: 'other' }
        ]
        return { stdout: JSON.stringify({ result: { messages } }), stderr: '' }
      }
    })
    assert.equal(await cli.readPlanAnswer!('new-id', 'm'), '正确')
    assert.equal(await cli.readPlanAnswer!('new-id', 'missing'), undefined)
  })
})

test('长历史顺序分段，首次无需勾选，候选采纳保留 Markdown，拒绝过期结果', async () => {
  const f = fixture()
  const source = '开头' + '🧪中间'.repeat(18000) + '尾部'
  f.setSource(source)
  const { request } = await f.run('prepare', { withChat: false })
  await f.run('send', { request })
  let content = ''
  for (let i = 0; i < 30; i++) {
    const payload = JSON.parse(f.prompt().split('\n').at(-1)!)
    if (payload.lines) content += payload.lines.map((l: { text: string }) => l.text).join('')
    const res = await f.run('result', { request })
    if (res.candidate) {
      assert.equal(res.candidate[0].target, 'FIRST')
      assert.equal(content, source)
      assert.equal(payload.mode, 'first')
      assert.ok(payload.notes.length > 1)
      const text = '# 方案\n\n' + '长文'.repeat(1500)
      const saved = await f.run('adopt', { request, selected: [{ index: 0, confirmed: true, text }] })
      assert.equal(saved.doc?.markdown, text)
      await assert.rejects(f.run('result', { request }), /变化/)
      return
    }
  }
  throw new Error('分段未结束')
})
