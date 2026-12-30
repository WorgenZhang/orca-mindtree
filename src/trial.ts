// Isolated trial: the real worker, server and UI on synthetic chats, a recording
// sender and memory-only storage. Never touches Orca, its data or any Bot.
//   node src/trial.ts [port]
import type { OrcaWorkerApi } from 'orca/worker'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import { text } from 'node:stream/consumers'
import { createSyntheticOrca, line, payloadOf, syntheticReply } from './context.fixture.ts'
import { addChildNode, createTree } from './core/tree.ts'
import { startMainViewServer } from './server.ts'
import { registerWorkerHandlers } from './worker.ts'

const bj = (text: string) => Date.parse(text.replace(' ', 'T') + ':00+08:00')
const orca = createSyntheticOrca()
const long = (tag: string) => tag + '：' + '合成长文，用于验证分段。'.repeat(900)
orca.addChat(1, 'bot-a', '讨论窗 · 花园灌溉方案的第一次讨论以及后续补充材料整理', [
  line('user', '先看两块空地的灌溉方式。', bj('2026-12-24 09:08')),
  line('assistant', '建议先在小块空地试用滴灌。', bj('2026-12-24 09:20'), 1),
  line('user', '确认先试滴灌两周。', bj('2026-12-27 17:52'))
])
orca.addChat(2, 'bot-b', '讨论窗', [
  line('user', '评审一下灌溉预算。', bj('2026-12-25 10:00')),
  line('assistant', '预算不足时建议缩小试验面积。', bj('2026-12-25 10:05'))
])
orca.addChat(3, 'bot-a', '长讨论窗', [
  line('user', long('第一部分'), bj('2026-12-26 09:00')),
  line('assistant', long('第二部分'), bj('2026-12-26 09:10')),
  line('user', long('第三部分'), bj('2026-12-26 09:20'))
])
orca.addChat(4, 'bot-a', '多条消息窗', Array.from({ length: 120 }, (_, n) =>
  line(n % 2 ? 'assistant' : 'user', (n % 10 ? '第 ' : '水压记录 第 ') + (n + 1) + ' 条合成消息' + (n % 7 ? '' : '，' + '附带较长说明。'.repeat(20)), bj('2026-12-26 09:00') + n * 60_000)))
// Replies with paragraph evidence, for the pages that show it. Numbers follow the request.
const cited = (bad: boolean) => (body: string) => {
  const p = body.includes('{') ? payloadOf(body) : {}
  if (!p.lines || !p.mode) return syntheticReply(body)
  const id = (role: string, n = 0) => p.lines.filter((l: { id: string }) => l.id.includes('-' + role))[n]?.id
  if (p.mode === 'first')
    return JSON.stringify({ request: p.request, paragraphs: [
      { text: '# 花园灌溉方案', status: '标题', refs: [] },
      { text: '先在两块空地试用滴灌两周。', status: '决策', refs: [id('U', 2), id('A')], quote: '确认先试滴灌两周', quoteRef: id('U', 2) },
      { text: '预算不足时缩小试验面积。', status: '助手建议', refs: [id('A', 1)] },
      { text: '试验结束后全面改用滴灌。', status: '决策', refs: [id('A')] },
      { text: '水压尚未测量。', status: '待核实', refs: bad ? ['S1-U99'] : [] }
    ] })
  const l = p.lines.find((x: { id: string; text: string }) => x.id.includes('-U') && x.text.includes('确认')) ?? p.lines[0]
  return JSON.stringify({ request: p.request, items: [{ target: 'NEW', status: '决策', text: '先试滴灌两周。', ref: l.id, refs: bad ? [l.id, 'S1-U1'] : [l.id], quote: l.text.slice(0, 20) }] })
}
orca.addChat(900, 'bot-a', '主线原窗', [line('user', '讨论花园灌溉。', bj('2026-12-20 09:00'))])
let tree = createTree({ title: '花园灌溉方案', rootBotName: '研究助手', rootChatId: '00000000-0000-4000-8000-000000000900' })
tree = addChildNode(tree, tree.rootId, { role: 'decision', title: '滴灌还是喷灌', prompt: '比较成本与维护量' }).tree
tree = addChildNode(tree, tree.rootId, { role: 'explore', title: '旧数据支线' }).tree
const old = Object.values(tree.nodes).find((n) => n.title === '旧数据支线')!
old.conclusion = '早前手写的定论，没有来源记录。'

const store = new Map<string, string>([
  ['mindtree.state.v1', JSON.stringify({ version: 1, trees: [tree], prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false } })]
])
const none = { dispose() {} }
const rpc = new Map<string, (input: unknown) => unknown>()
// The sidebar panel with a stand-in for Orca's frame API.
const bridge = `<script>
  const none = { dispose() {} }
  const call = async (name, input) => {
    const res = await (await fetch('/rpc', { method: 'POST', body: JSON.stringify({ name, input }) })).json()
    if (res.error) throw new Error(res.error)
    return res.result
  }
  window.orca = {
    plugin: { request: call, on: () => none }, on: () => none,
    settings: { get: async () => false },
    storage: { get: (k) => call('storage.get', k), set: async () => {}, onDidChange: () => none }
  }
</script>`
async function sidebar(path: string): Promise<{ type: string; body: string } | undefined> {
  if (!/^\/side\/[\w./]+$/.test(path) || path.includes('..')) return
  const body = await readFile(new URL('.' + path.slice(5), import.meta.url), 'utf8')
  if (path.endsWith('.html')) return { type: 'text/html; charset=utf-8', body: body.replace('<head>', '<head>' + bridge) }
  if (path.endsWith('.css')) return { type: 'text/css', body }
  return { type: 'text/javascript', body: path.endsWith('.ts') ? stripTypeScriptTypes(body) : body }
}
const api = {
  storage: {
    get: async (k: string) => (store.has(k) ? JSON.parse(store.get(k)!) : null),
    set: async (k: string, v: unknown) => void store.set(k, JSON.stringify(v)),
    delete: async (k: string) => void store.delete(k),
    keys: async () => [...store.keys()],
    onDidChange: () => none
  },
  settings: { get: async (k: string) => k === 'closeChildChatOnDecide' ? false : k === 'enableLocalAiAssist' ? false : undefined },
  panels: {
    handle: (name: string, fn: (input: unknown) => unknown) => (rpc.set(name, fn), none),
    post() {}
  },
  commands: { register: () => none },
  log: (text: string) => console.error('[worker]', text)
} as unknown as OrcaWorkerApi
const handle = registerWorkerHandlers(api, {
  cli: orca.cli,
  backgroundSync: { enabled: true, chattingIntervalMs: 1000, waitingIntervalMs: 5000 },
  startServer: async (backend) => {
    const server = await startMainViewServer(backend)
    // Test controls on a second local port: read the send log, change a chat.
    const control = createServer(async (req, res) => {
      const url = new URL(req.url!, 'http://localhost')
      const file = await sidebar(url.pathname).catch(() => undefined)
      if (file) return void res.setHeader('Content-Type', file.type).end(file.body)
      if (url.pathname === '/rpc') {
        const { name, input } = JSON.parse(await text(req))
        try {
          const result =
            name === 'storage.get' ? await api.storage.get(input)
            : name === 'mindtree.openMainView' ? { ok: true, url: '', reused: true }
            : await rpc.get(name)!(input)
          return void res.end(JSON.stringify({ result: result ?? null }))
        } catch (error) {
          return void res.end(JSON.stringify({ error: String((error as Error).message) }))
        }
      }
      const chat = orca.chats.find((c) => c.id.endsWith(url.searchParams.get('chat') ?? '-'))
      if (url.pathname === '/clear' && chat) Object.assign(chat, { lines: [], cleared: true })
      if (url.pathname === '/outcome') orca.outcome = url.searchParams.get('is') ?? 'success'
      if (url.searchParams.has('settle')) for (const c of orca.chats) if (c.outcome === 'open') c.outcome = 'success'
      if (url.pathname === '/flaw') orca.flaw = url.searchParams.has('on') ? { truncated: true, nontext: 1 } : {}
      if (url.pathname === '/cited') orca.reply = url.searchParams.has('off') ? syntheticReply : cited(url.searchParams.has('bad'))
      if (url.pathname === '/edit' && chat) chat.lines[Number(url.searchParams.get('line'))].text = '合成改写后的内容。'
      if (url.pathname === '/unreadable' && chat) chat.unreadable = !url.searchParams.has('off')
      if (url.pathname === '/reset') orca.sent.length = 0
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ sent: orca.sent, storage: Object.fromEntries(store) }))
    })
    await new Promise<void>((done) => control.listen(Number(process.argv[2] ?? 0), '127.0.0.1', done))
    const address = control.address() as { port: number }
    console.log(JSON.stringify({ url: server.buildUrl({ treeId: tree.id }), control: 'http://127.0.0.1:' + address.port }))
    return server
  }
})
await handle.ensureServerRunning()
