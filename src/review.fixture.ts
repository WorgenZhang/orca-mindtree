// Synthetic chats with a recording CLI and a stand-in model.
import { assert, mockHost, mountWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createAiAssist } from './ai.ts'
import { chatId, createSyntheticOrca, line } from './context.fixture.ts'
import { addChildNode, createTree } from './core/tree.ts'
import type { MindTree } from './core/types.ts'
import { startMainViewServer, type MainViewBackend } from './server.ts'
import { registerWorkerHandlers, type RegisteredWorkerHandle } from './worker.ts'

export const T = Date.parse('2026-12-24T12:00:00Z')
export const PARENT_TEXT = '父正文 OUT_PARENT 只在选择时使用。'
export const SIBLING_TEXT = '兄弟正文 OUT_LOCK 立即采用。'
export const ANSWER = '最终采用绿色车道并在周五进行验证。'
export const pick = (n = 1) => ({ botId: n === 2 ? 'bot-b' : 'bot-a', chatId: chatId(n), mode: 'all', zone: 'UTC' })
export function deferred<T>() {
  let resolve!: (value: T) => void
  return { promise: new Promise<T>((r) => { resolve = r }), resolve }
}
export const rejects = async (work: Promise<unknown>) => work.then(() => '', (e) => String(e.message))

export async function world(bound: boolean, body: (w: any) => Promise<void>) {
  const orca = createSyntheticOrca()
  const a = orca.addChat(1, 'bot-a', '同名', [line('user', 'IN_ALPHA', T)])
  const b = orca.addChat(2, 'bot-b', '同名', [line('user', 'IN_BRAVO 请下周实测', T)])
  orca.addChat(4, 'bot-a', '主线窗', [line('assistant', 'OUT_DEFAULT', T)])
  const old = orca.addChat(5, 'bot-x', '旧支窗', [
    line('user', '旧用户材料 OUT_OLD_U 不应继续使用。', T), line('assistant', '旧回复 OUT_OLD_A 要用之前的方法验证。', T + 1)
  ])
  let tree: MindTree = createTree({ title: '审查树', rootBotName: '研究助手', rootChatId: chatId(4) })
  const root = tree.rootId
  const add = (parent: string, title: string) => {
    const made = addChildNode(tree, parent, { title, role: 'decision', prompt: '比较方案' })
    tree = made.tree
    return made.node.id
  }
  const parent = add(root, '父议题')
  const branch = add(parent, '子议题')
  const sibling = add(parent, '已定兄弟')
  Object.assign(tree.nodes[parent], { conclusion: PARENT_TEXT, lastSaid: 'OUT_PARENT_CHAT' })
  Object.assign(tree.nodes[sibling], { status: 'decided', conclusion: SIBLING_TEXT })
  if (bound)
    Object.assign(tree.nodes[branch], { botId: 'bot-x', botName: '执行助手', chatId: old.id, status: 'waiting', lastSaid: old.lines[1].text })
  const prompts: string[] = []
  const hooks = { model: async (_prompt: string): Promise<string> => ANSWER, settings: async (): Promise<void> => {} }
  const host = mockHost({
    storage: { 'mindtree.state.v1': JSON.parse(JSON.stringify({ version: 1, trees: [tree], prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false } })) },
    settings: { enableLocalAiAssist: true },
    results: {
      'settings.get': async () => {
        await hooks.settings()
        return { settings: { enableLocalAiAssist: true, closeChildChatOnDecide: false } }
      }
    }
  })
  const ai = createAiAssist({ invokeModel: async (prompt) => { prompts.push(prompt); return hooks.model(prompt) } })
  let handle!: RegisteredWorkerHandle
  let storage!: OrcaWorkerApi['storage']
  let backend!: MainViewBackend
  let server!: Awaited<ReturnType<typeof startMainViewServer>>
  const mount = async () => {
    const worker = await mountWorker({
      default(api: OrcaWorkerApi) {
        storage = api.storage
        handle = registerWorkerHandlers(api, {
          cli: orca.cli, ai, backgroundSync: { enabled: false },
          startServer: async (value) => { backend = value; return (server = await startMainViewServer(value)) }
        })
      },
      async deactivate() { await handle.dispose() }
    }, { host })
    await handle.ensureServerRunning()
    return worker
  }
  let worker = await mount()
  let revision = 0
  // The choice a page shows when the user starts a run. It goes with every later request of it.
  const shownBy = new Map<string, object>()
  const plan = async (action: string, extra: any = {}, nodeId = branch) => {
    let shown: object = {}
    if (action === 'prepare' && !('selectionPrint' in extra) && !extra.summaryOnly) {
      const { selection } = ((await backend.plan!({ action: 'context', treeId: tree.id, rootId: root, nodeId })) as any).context
      if (selection.sources.length) shown = { selectionRevision: selection.revision, selectionPrint: selection.print }
    } else if (action === 'send' || action === 'retry') shown = shownBy.get(extra.request) ?? {}
    const r = (await backend.plan!({ action, treeId: tree.id, rootId: root, nodeId, revision, ...shown, ...extra })) as any
    if (action === 'prepare') shownBy.set(r.request, shown)
    if (r.doc) revision = r.doc.revision
    return r
  }
  const ctx = async (node = branch) => (await plan('context', {}, node)).context
  const post = async (path: string, extra: object = {}) => {
    const res = await fetch(server.baseUrl + '/api/' + path, {
      method: 'POST', headers: { Authorization: 'Bearer ' + server.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ treeId: tree.id, nodeId: branch, ...extra })
    })
    return { status: res.status, ...((await res.json()) as any) }
  }
  const w: any = {
    orca, a, b, old, tree, root, parent, branch, sibling, prompts, hooks, plan, ctx, post,
    set: async (sources: unknown[], includeParent = false, node = branch) =>
      plan('sources', { sources, includeParent, selectionRevision: (await ctx(node)).selection.revision }, node),
    run: async (node = branch, extra: object = {}) => {
      const { request, source } = await plan('prepare', { botId: 'bot-x', ...extra }, node)
      let r = await plan('send', { request }, node)
      for (let i = 0; i < 20 && !r.dispatched && !r.candidate && !r.cancelled; i++) r = await plan('result', { request }, node)
      return { ...r, request, source }
    },
    node: async (id = branch) => (await backend.loadState()).trees.find((t) => t.id === tree.id)?.nodes[id] as any,
    legacy: (extra?: object) => backend.dispatchNodes(tree.id, [branch], '执行助手', [root], extra),
    rpc: (name: string, input: unknown) => worker.request(name as string, input as never) as Promise<any>,
    // The page redraws after these two. `accept` acts on what it showed then, never on
    // whatever is current at the click.
    distill: async () => { const r = await post('distill'); await w.look(); return r },
    sync: async () => { await handle.syncAllNow(); await handle.waitForIdleDistills(); await w.look() },
    host, backend: () => backend, get storage() { return storage },
    seen: {} as Record<string, unknown>,
    look: async () => {
      const node = (await backend.loadState()).trees.find((t) => t.id === tree.id)?.nodes[branch]
      const meta = node?.distillMeta
      w.seen = { runId: meta?.pendingRunId ?? '', candidateId: meta?.pendingId, base: node?.conclusion }
      return w.seen
    },
    accept: (extra: object = {}) => post('nodes/pending-conclusion', { action: 'accept', ...w.seen, ...extra }),
    restart: async () => { await worker.deactivate(); worker = await mount() },
    child: () => orca.chats.at(-1)!
  }
  try { await body(w) } finally { await worker.deactivate() }
}
/** No candidate and no text on the branch. */
export const untouched = async (w: any) => {
  const node = await w.node()
  assert.equal(node.conclusion, '')
  assert.equal(node.distillMeta?.pendingAutoConclusion, undefined)
}
export const long = (w: any) => { w.a.lines = [0, 1, 2].map((i) => line('user', i + '绿'.repeat(10000), T + i)) }
