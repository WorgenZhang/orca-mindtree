import type { JsonValue } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { createAiAssist } from './ai.ts'
import type { OrcaCli } from './cli.ts'
import { createTree, addChildNode, updateNode, decideNode } from './core/tree.ts'
import { registerWorkerHandlers, type RegisteredWorkerHandle } from './worker.ts'
import { startMainViewServer, type MainViewServer } from './server.ts'
import './protocol.ts'

function initialTree(bound = true) {
  let tree = createTree({ id: 'plan-integration', title: '主线集成', rootBotName: bound ? '主线Bot' : '', rootChatId: bound ? 'root-chat' : undefined, now: 1000 })
  tree = updateNode(tree, tree.rootId, { conclusion: '原自动汇总结论不丢失' }, 1100)
  tree = addChildNode(tree, tree.rootId, { id: 'choice', title: '认证定案', role: 'decision', now: 1200 }).tree
  tree = updateNode(tree, 'choice', { botName: '主线Bot', chatId: 'choice-chat' }, 1300)
  return decideNode(tree, 'choice', '采用短效令牌并保留撤销能力。', 1400)
}
function initialProjectTree() {
  let tree = initialTree()
  const projectSession = { worktreeId: 'repo::/project/workspace', worktreeSelector: 'path:/project/workspace', repoName: '项目仓库', workspaceName: '实施分支', surface: 'terminal' as const, terminalHandle: 'term-live' }
  tree = { ...tree, rootSessionKind: 'project', rootProjectSession: projectSession, rootBotName: '', rootChatId: 'project-root' }
  tree = updateNode(tree, tree.rootId, { chatId: 'project-root', botName: undefined, sessionKind: 'project', projectSession })
  return updateNode(tree, 'choice', { chatId: 'project-choice', botName: undefined, sessionKind: 'project', projectSession })
}
async function fixture(
  tree = initialTree(),
  options: { ai?: boolean; failRead?: boolean; failSend?: boolean; sleeping?: boolean; invokeModel?: (prompt: string) => Promise<string> } = {}
) {
  const calls = { read: [] as Array<{ chatId: string; limit?: number; maxChars?: number }>, new: [] as Array<{ botName: string; body: string }>, existing: [] as Array<{ botName: string; chatId: string; body: string }>, project: [] as Array<{ chatId: string; body: string; terminalHandle?: string }>, ai: [] as string[], lists: [] as string[] }
  const cli: OrcaCli = {
    async listBots() { calls.lists.push('bots'); return [{ id: 'bot', name: '主线Bot' }, { id: 'other', name: '其他Bot' }] },
    async listChats(botName) { calls.lists.push(botName); return [{ id: 'root-chat', title: '主线旧窗', closed: true, lastActivityAt: 1 }, { id: 'choice-chat', title: '树内会话', lastActivityAt: 3 }, { id: 'outside-chat', title: '<外部参考>', lastActivityAt: 5 }] },
    async listProjectSessions() { return ['project-root', 'project-choice', 'outside-project'].map((sessionId) => ({ sessionId, title: sessionId, state: 'idle', surface: 'terminal' as const, worktreeId: 'repo::/project/workspace', worktreeSelector: 'path:/project/workspace', isChildWorker: false, updatedAt: 100 })) },
    async inspectAgentSession(sessionId) { return { sessionId, found: true, places: [], activePlaces: options.sleeping ? [] : [{ kind: 'terminal', orcaSessionId: sessionId }], terminalHandle: 'term-live', sleeping: options.sleeping } },
    async sendToProjectSession(chatId, _subject, body, opts) { calls.project.push({ chatId, body, terminalHandle: opts?.terminalHandle }); return { raw: {}, recipient: opts?.terminalHandle || chatId } },
    async readChatHistory(chatId, opts) { calls.read.push({ chatId, ...opts }); if (options.failRead) throw new Error('模拟会话不可读'); return { messages: [{ role: 'assistant', text: `结论：${'采用标准接口并检查输入参数。'.repeat(1200)}` }], limited: true } },
    async sendToNewChat(botName, _subject, body) { calls.new.push({ botName, body }); return { chatId: 'created-main-chat', chatTitle: '新主线', raw: {} } },
    async sendToExistingChat(botName, chatId, _subject, body) { if (options.failSend) throw new Error('模拟发送失败'); calls.existing.push({ botName, chatId, body }); return { raw: {} } },
    async openChat() {}, async closeChat() { return { closed: true } },
    async getActiveWorktree() { return null }, async listBrowserTabs() { return [] },
    async createBrowserTab() { return {} }, async switchBrowserTab() {}, async navigateBrowserTab() {}
  }
  const host = mockHost({ settings: { enableLocalAiAssist: options.ai === true, closeChildChatOnDecide: false }, storage: { 'mindtree.state.v1': JSON.parse(JSON.stringify({ version: 1, trees: [tree], prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false } })) as JsonValue } })
  let handle: RegisteredWorkerHandle | undefined, server: MainViewServer | undefined
  const defaultInvokeModel = async (prompt: string) => {
    calls.ai.push(prompt)
    if (prompt.includes('JSON 数组')) {
      const blocks = [...prompt.matchAll(/sourceKey:\s*([^\n]+)\n来源:\s*([^\n]+)\n默认小标题:\s*([^\n]+)/g)]
      if (blocks.length > 0) {
        return JSON.stringify(
          blocks.map((match) => ({
            sourceKey: match[1].trim(),
            heading: match[3].trim(),
            content: `这个分支（${match[3].trim()}）定了采用标准方案并做完整边界检查。拍板要点是先保证主链路稳定，上线前补齐关键约束与回归验证。`
          }))
        )
      }
      return '[{"type":"add","heading":"验证","content":"增加边界验证。"}]'
    }
    return '采用短效令牌并完成边界验证。'
  }
  const worker = await mountWorker({
    default(orca: OrcaWorkerApi) {
      handle = registerWorkerHandlers(orca, {
        cli,
        ai: createAiAssist({
          invokeModel: options.invokeModel
            ? async (prompt) => { calls.ai.push(prompt); return options.invokeModel!(prompt) }
            : defaultInvokeModel
        }),
        backgroundSync: { enabled: false }, autoDistill: { enabled: false },
        startServer: async (backend) => { server = await startMainViewServer(backend); return server }
      })
    },
    async deactivate() { await handle?.dispose() }
  }, { host })
  await handle!.ensureServerRunning()
  const api = async (path: string, body?: unknown) => {
    const res = await fetch(`${server!.baseUrl}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${server!.token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    const data = res.headers.get('content-type')?.includes('application/json') ? await res.json() : { text: await res.text() }
    return { status: res.status, data: data as any }
  }
  return { worker, calls, api, server: server! }
}

describe('主线方案 HTTP × 真 Worker × 模拟官方 CLI 集成', () => {
  test('方案保存和普通节点写入共享 main 写队列，存档版本递增且不嵌套死锁', async () => {
    const f = await fixture()
    try {
      const before = (await f.api('/api/state')).data
      const results = await Promise.all([
        f.api('/api/main-plan/save', { treeId: 'plan-integration', body: '并发方案', summary: '', expectedRevision: 0 }),
        f.api('/api/nodes/update', { treeId: 'plan-integration', nodeId: 'choice', patch: { title: '并发新标题' }, expectedRevision: before.revision, baseFields: { title: '认证定案' } })
      ])
      assert.ok(results.every((result) => result.status === 200))
      const after = (await f.api('/api/state')).data
      assert.equal(after.revision, before.revision + 2)
      assert.equal(after.trees[0].mainPlan.revision, 1)
      assert.equal(after.trees[0].mainPlan.body, '并发方案')
      assert.equal(after.trees[0].nodes.choice.title, '并发新标题')
      const stale = await f.worker.request('mindtree.saveState', { trees: before.trees, prefs: before.prefs, expectedRevision: before.revision })
      assert.equal(stale.ok, false)
      if (!stale.ok) assert.equal(stale.code, 'WRITE_CONFLICT')
      const saved = await f.api('/api/main-plan/save', { treeId: 'plan-integration', body: '方案二版', summary: '', expectedRevision: 1 })
      assert.equal(saved.status, 200, '不因无关全局存档版本变化制造方案冲突')
      assert.equal(saved.data.state.revision, after.revision + 1)
    } finally { await f.worker.deactivate() }
  })
  test('项目主线及项目参考节点使用官方会话指针和项目发送，绝不转成 Bot', async () => {
    const f = await fixture(initialProjectTree(), { ai: true })
    try {
      const generated = await f.api('/api/main-plan/suggestions', { treeId: 'plan-integration', body: '', sources: [{ nodeId: 'choice', readChat: true }] })
      assert.equal(generated.status, 200)
      assert.equal(f.calls.read[0].chatId, 'project-choice')
      assert.equal(f.calls.read[0].limit, 60)
      const outside = await f.api('/api/main-plan/external-chats?treeId=plan-integration&sessionKind=project')
      assert.deepEqual(outside.data.chats.map((chat: { id: string }) => chat.id), ['outside-project'])
      const selection = { treeId: 'plan-integration', nodeIds: ['choice'], chatNodeIds: ['choice'], externalChats: [{ chatId: 'project-choice' }, { chatId: 'outside-project' }], instruction: '按主线方案推进' }
      const preview = await f.api('/api/main-plan/execution/preview', selection)
      assert.equal(preview.status, 200)
      assert.equal(preview.data.sessionKind, 'project')
      assert.equal(preview.data.botName, '')
      assert.equal(preview.data.chatId, 'project-root')
      assert.equal(preview.data.stats.chats, 2)
      assert.ok(preview.data.body.includes('orca agent read orca_session_id:project-choice --limit 60 --json'))
      const before = (await f.api('/api/state')).data.revision
      const sent = await f.api('/api/main-plan/execution/send', { ...selection, expectedBody: preview.data.body })
      assert.equal(sent.status, 200)
      assert.equal(f.calls.project.length, 1)
      assert.equal(f.calls.project[0].chatId, 'project-root')
      assert.equal(f.calls.project[0].terminalHandle, 'term-live')
      assert.equal(f.calls.new.length + f.calls.existing.length, 0)
      assert.equal(sent.data.tree.rootSessionKind, 'project')
      assert.equal(sent.data.tree.rootProjectSession.workspaceName, '实施分支')
      assert.equal(sent.data.tree.merges[0].sessionKind, 'project')
      assert.equal(sent.data.state.revision, before + 1, '执行记录经过统一存档版本机制')
    } finally { await f.worker.deactivate() }
  })
  test('休眠项目主线拒绝发送，不建立 Bot 聊窗且不写执行记录', async () => {
    const f = await fixture(initialProjectTree(), { sleeping: true })
    try {
      const selection = { treeId: 'plan-integration', instruction: '推进' }
      const preview = await f.api('/api/main-plan/execution/preview', selection)
      const sent = await f.api('/api/main-plan/execution/send', { ...selection, expectedBody: preview.data.body })
      assert.equal(sent.status, 400)
      assert.ok(sent.data.error.includes('休眠'))
      assert.equal(f.calls.project.length + f.calls.new.length + f.calls.existing.length, 0)
      assert.equal((await f.api('/api/state')).data.trees[0].merges.length, 0)
    } finally { await f.worker.deactivate() }
  })
  test('保存方案保留原结论，连续版本递增，409 冲突与并行保存只允许一个成功', async () => {
    const f = await fixture()
    try {
      const first = await f.api('/api/main-plan/save', { treeId: 'plan-integration', body: '# 手写方案', summary: '', expectedRevision: 0 })
      assert.equal(first.status, 200)
      assert.equal(first.data.tree.mainPlan.revision, 1)
      assert.equal(first.data.tree.nodes[first.data.tree.rootId].conclusion, '原自动汇总结论不丢失')
      const conflict = await f.api('/api/main-plan/save', { treeId: 'plan-integration', body: '陈旧覆盖', summary: '', expectedRevision: 0 })
      assert.equal(conflict.status, 409)
      assert.equal(conflict.data.code, 'MAIN_PLAN_CONFLICT')
      assert.equal(conflict.data.currentRevision, 1)
      const results = await Promise.all(['A', 'B'].map((body) => f.api('/api/main-plan/save', { treeId: 'plan-integration', body, summary: '摘要', expectedRevision: 1 })))
      assert.deepEqual(results.map((result) => result.status).sort(), [200, 409])
      const final = await f.api('/api/state')
      assert.equal(final.data.trees[0].mainPlan.revision, 2)
      const missingRevision = await f.api('/api/main-plan/save', { treeId: 'plan-integration', body: '无版本', summary: '' })
      assert.equal(missingRevision.status, 400)
    } finally { await f.worker.deactivate() }
  })
  test('旧 panel 全状态写入、普通节点编辑和提炼不会擦掉单独保存的方案', async () => {
    const f = await fixture()
    try {
      const old = await f.worker.request('mindtree.loadState')
      await f.api('/api/main-plan/save', { treeId: 'plan-integration', body: '必须保留', summary: '新摘要', expectedRevision: 0 })
      await f.worker.request('mindtree.saveState', { trees: old.trees, prefs: old.prefs })
      const current = await f.worker.request('mindtree.loadState')
      assert.equal(current.trees[0].mainPlan?.body, '必须保留')
      await f.api('/api/nodes/update', { treeId: 'plan-integration', nodeId: 'choice', patch: { title: '新标题' } })
      const latest = await f.api('/api/state')
      assert.equal(latest.data.trees[0].mainPlan.revision, 1)
    } finally { await f.worker.deactivate() }
  })
  test('素材生成按勾选分支+树外聊窗严格 1 对 1 总结，汇聚任务说明/子孙定论/近期对话并只调单次后台 AI', async () => {
    let richTree = initialTree()
    richTree = updateNode(richTree, 'choice', { prompt: '评估短效令牌与刷新机制的安全边界' }, 1450)
    richTree = addChildNode(richTree, 'choice', { id: 'sub-choice', title: '刷新失败兜底', role: 'explore', now: 1460 }).tree
    richTree = decideNode(richTree, 'sub-choice', '静默刷新失败时平滑跳转重新登录，不丢草稿。', 1470)
    const f = await fixture(richTree, { ai: true })
    try {
      const result = await f.api('/api/main-plan/suggestions', {
        treeId: 'plan-integration',
        body: '手写方案原文',
        sources: [{ nodeId: 'choice', readChat: true }],
        externalChats: [{ chatId: 'orca_session_id:choice-chat' }, { chatId: 'outside-chat', title: '外部性能排查' }]
      })
      assert.equal(result.status, 200)
      assert.equal(result.data.source, 'ai')
      // choice-chat duplicates node:choice so strictly 2 unique 1-to-1 summaries: node:choice + chat:outside-chat
      assert.equal(result.data.suggestions.length, 2)
      assert.deepEqual(
        result.data.suggestions.map((entry: { sourceKey: string }) => entry.sourceKey),
        ['node:choice', 'chat:outside-chat']
      )
      assert.equal(result.data.suggestions[0].sourceLabel, '分支 · 认证定案')
      assert.equal(result.data.suggestions[1].sourceKind, 'external_chat')
      assert.equal(result.data.suggestions[1].sourceLabel, '树外聊窗 · 外部性能排查')
      assert.equal(f.calls.ai.length, 1)
      assert.ok(f.calls.ai[0].includes('手写方案原文'))
      assert.ok(f.calls.ai[0].includes('评估短效令牌与刷新机制的安全边界'))
      assert.ok(f.calls.ai[0].includes('刷新失败兜底'))
      assert.equal(f.calls.read.length, 2)
      assert.ok(f.calls.read.every((call) => call.limit === 60 && call.maxChars === 6000))
      assert.ok(result.data.historyChars <= 12000)
      assert.ok(result.data.sourceChars <= 32000)
      assert.equal(f.calls.new.length + f.calls.existing.length, 0)
      const summary = await f.api('/api/main-plan/summary', { body: '# 正文\n完成边界验证。' })
      assert.equal(summary.status, 200)
      assert.equal(summary.data.source, 'ai')
      assert.equal(f.calls.ai.length, 2)
    } finally { await f.worker.deactivate() }
  })
  test('AI 漏掉某个勾选分支时，端到端仅用本地素材补齐漏项并保留其他分支的 AI 总结', async () => {
    let twoBranchTree = initialTree()
    twoBranchTree = addChildNode(twoBranchTree, twoBranchTree.rootId, { id: 'rollout', title: '灰度节奏', role: 'decision', now: 1500 }).tree
    twoBranchTree = decideNode(twoBranchTree, 'rollout', '首批 10% 灰度观察两小时无异常再全量。', 1550)
    const f = await fixture(twoBranchTree, {
      ai: true,
      invokeModel: async () => JSON.stringify([
        {
          sourceKey: 'node:choice',
          heading: '认证定案',
          content: '认证分支定了用短效令牌并保留随时撤销能力，兼顾安全性与账号风控。'
        }
      ])
    })
    try {
      const result = await f.api('/api/main-plan/suggestions', {
        treeId: 'plan-integration',
        body: '',
        sources: [{ nodeId: 'choice', readChat: false }, { nodeId: 'rollout', readChat: false }],
        externalChats: []
      })
      assert.equal(result.status, 200)
      assert.equal(result.data.source, 'ai')
      assert.equal(result.data.suggestions.length, 2)
      assert.equal(result.data.suggestions[0].sourceKey, 'node:choice')
      assert.equal(result.data.suggestions[0].fallback, undefined)
      assert.ok(result.data.suggestions[0].content.includes('兼顾安全性'))
      assert.equal(result.data.suggestions[1].sourceKey, 'node:rollout')
      assert.equal(result.data.suggestions[1].fallback, true)
      assert.ok(result.data.suggestions[1].content.includes('10% 灰度'))
      assert.ok(result.data.warnings.some((warning: string) => warning.includes('灰度节奏')))
    } finally { await f.worker.deactivate() }
  })
  test('AI 禁用或会话不可读时清晰提示并本地降级，不建临时 Bot 聊窗', async () => {
    const f = await fixture(initialTree(), { failRead: true })
    try {
      const result = await f.api('/api/main-plan/suggestions', { treeId: 'plan-integration', body: '', sources: [{ nodeId: 'choice', readChat: true }], externalChats: [] })
      assert.equal(result.status, 200)
      assert.equal(result.data.source, 'heuristic')
      assert.equal(result.data.suggestions[0].sourceKey, 'node:choice')
      assert.equal(result.data.suggestions[0].content, '采用短效令牌并保留撤销能力。')
      assert.ok(result.data.warnings.some((warning: string) => warning.includes('模拟会话不可读')))
      assert.equal(f.calls.ai.length, 0)
      assert.equal(f.calls.new.length, 0)
      const adopt = await f.api('/api/main-plan/adopt', { body: '## 认证定案\n手写原文', suggestions: result.data.suggestions, selectedIds: ['suggestion-1'] })
      assert.equal(adopt.status, 200)
      assert.ok(adopt.data.body.includes('手写原文'))
      assert.ok(adopt.data.body.includes('采用短效令牌'))
      assert.equal((await f.api('/api/state')).data.trees[0].mainPlan, undefined, '采纳仅更新草稿，不隐式保存')
    } finally { await f.worker.deactivate() }
  })
  test('会话总预算最多 24k 且按会话均分，树外列表调用官方封装并过滤当前树、按近期排序', async () => {
    const f = await fixture(initialTree(), { ai: true })
    try {
      const list = await f.api('/api/main-plan/external-chats?treeId=plan-integration&botName=主线Bot')
      assert.equal(list.status, 200)
      assert.deepEqual(list.data.chats.map((chat: { id: string }) => chat.id), ['outside-chat'])
      assert.ok(!('lastSaid' in list.data.chats[0]))
      assert.equal((await f.api('/api/main-plan/external-chats')).data.bots.length, 2)
      const result = await f.api('/api/main-plan/suggestions', { treeId: 'plan-integration', body: '', sources: [], externalChats: Array.from({ length: 8 }, (_, i) => ({ chatId: `outside-${i}`, title: `外部会话${i}` })) })
      assert.equal(result.status, 200)
      assert.equal(result.data.suggestions.length, 8)
      assert.ok(result.data.historyChars <= 24000)
      assert.equal(f.calls.read.length, 8)
      assert.ok(result.data.warnings.some((warning: string) => warning.includes('总字符预算')))
    } finally { await f.worker.deactivate() }
  })
  test('执行预览与发送正文完全一致，复用已绑定主线，记录执行次数并拒绝预览后素材变化', async () => {
    const f = await fixture()
    try {
      await f.api('/api/main-plan/save', { treeId: 'plan-integration', body: '# 主线方案\n实施蓝图', summary: '', expectedRevision: 0 })
      const selection = { treeId: 'plan-integration', expectedRevision: 1, nodeIds: ['choice'], chatNodeIds: ['choice'], externalChats: [{ chatId: 'outside-chat' }], instruction: '完成验证' }
      const preview = await f.api('/api/main-plan/execution/preview', selection)
      assert.equal(preview.status, 200)
      assert.equal(preview.data.stats.chats, 2)
      assert.ok(!preview.data.body.includes('原自动汇总结论不丢失'))
      const sent = await f.api('/api/main-plan/execution/send', { ...selection, expectedBody: preview.data.body })
      assert.equal(sent.status, 200)
      assert.equal(f.calls.existing[0].chatId, 'root-chat')
      assert.equal(f.calls.existing[0].body, preview.data.body)
      assert.equal(f.calls.new.length, 0)
      assert.equal(f.calls.read.length, 0, '发回只附官方指针，不预读取全文')
      assert.equal(sent.data.tree.merges[0].kind, 'main-execution')
      assert.equal(sent.data.tree.merges[0].planRevision, 1)
      const changed = await f.api('/api/main-plan/execution/send', { ...selection, instruction: '改变指令', expectedBody: preview.data.body })
      assert.equal(changed.status, 400)
      assert.equal(f.calls.existing.length, 1)
      const normalRoot = await f.api('/api/dispatch', { treeId: 'plan-integration', nodeIds: [sent.data.tree.rootId], targetBotName: '主线Bot' })
      assert.equal(normalRoot.status, 200)
      assert.equal(normalRoot.data.results.length, 0)
      assert.equal(f.calls.existing.length, 1, '主线普通续派被过滤，未发送')
      assert.equal(f.calls.new.length, 0)
    } finally { await f.worker.deactivate() }
  })
  test('未绑定时选 Bot 自动新建主线聊窗并回绑 root 字段，再发送续用同窗', async () => {
    const f = await fixture(initialTree(false))
    try {
      const selection = { treeId: 'plan-integration', targetBotName: '其他Bot', instruction: '完成实施' }
      const preview = await f.api('/api/main-plan/execution/preview', selection)
      const first = await f.api('/api/main-plan/execution/send', { ...selection, expectedBody: preview.data.body })
      assert.equal(first.status, 200)
      assert.equal(first.data.tree.rootBotName, '其他Bot')
      assert.equal(first.data.tree.rootChatId, 'created-main-chat')
      assert.equal(first.data.tree.nodes[first.data.tree.rootId].chatId, 'created-main-chat')
      const secondPreview = await f.api('/api/main-plan/execution/preview', selection)
      const second = await f.api('/api/main-plan/execution/send', { ...selection, expectedBody: secondPreview.data.body })
      assert.equal(second.status, 200)
      assert.equal(f.calls.new.length, 1)
      assert.equal(f.calls.existing[0].chatId, 'created-main-chat')
      assert.equal(second.data.tree.merges.length, 2)
    } finally { await f.worker.deactivate() }
  })
  test('发送失败不写 merges，非法素材、摘要、空执行包均明确拒绝', async () => {
    const f = await fixture(initialTree(), { failSend: true })
    try {
      const selection = { treeId: 'plan-integration', instruction: '推进' }
      const preview = await f.api('/api/main-plan/execution/preview', selection)
      const failed = await f.api('/api/main-plan/execution/send', { ...selection, expectedBody: preview.data.body })
      assert.equal(failed.status, 500)
      assert.ok(failed.data.error.includes('模拟发送失败'))
      assert.equal((await f.api('/api/state')).data.trees[0].merges.length, 0)
      assert.equal((await f.api('/api/main-plan/execution/preview', { treeId: 'plan-integration' })).status, 400)
      assert.equal((await f.api('/api/main-plan/summary', { body: '' })).status, 400)
      assert.equal((await f.api('/api/main-plan/suggestions', { treeId: 'plan-integration', body: '', sources: [{ nodeId: '不存在' }] })).status, 400)
      assert.equal((await f.api('/api/main-plan/execution/preview', { treeId: 'plan-integration', externalChats: [{ chatId: 'msg_no' }] })).status, 400)
      assert.equal((await f.api('/assets/mainPlan.js')).status, 200)
    } finally { await f.worker.deactivate() }
  })
})
