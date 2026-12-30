import type { Origin } from './core/versions.ts'
import crypto from 'node:crypto'
import { readFile } from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BrowserTabInfo, CloseChatResult } from './cli.ts'
import { computeSubtreeSourceVersion } from './core/distill.ts'
import { extractParentOptionsHeuristic } from './core/heuristics.ts'
import { computeMindMapLayout, type LayoutOptions, type TreeLayout } from './core/layout.ts'
import {
  buildDispatchPayload,
  buildFollowUpDispatchPayload,
  buildMergeItems,
  formatMergeSummary
} from './core/prompts.ts'
import { buildDemoTrees } from './core/sample.ts'
import {
  acceptPendingConclusion,
  addChildNode,
  applyManualDistillResult,
  createTree,
  decideNode,
  deleteNodeSubtree,
  dismissPendingConclusion,
  normalizeTreeRoles,
  rejectNode,
  renameTree,
  reparentNode,
  resetNodeStatus,
  updateNode,
  validateNodeCanFinalize
} from './core/tree.ts'
import type { ClientSave, TreeIdentity } from './core/sync.ts'
import { checkCandidate, type CandidateToken, type ContextSource } from './core/context.ts'
import {
  normalizeBranchRole,
  normalizeNodeRole,
  type BotChatInfo,
  type BotInfo,
  type ExtractParentOptionsResult,
  type MindNode,
  type MindTree,
  type MindTreeSettings,
  type SplitCandidate,
  type UserPrefs
} from './core/types.ts'
import type { DispatchNodeResult } from './protocol.ts'

export const MAINVIEW_LAYOUT_OPTIONS: LayoutOptions = {
  nodeWidth: 252,
  rootWidth: 268,
  hGap: 80,
  vGap: 28,
  padding: 40
}

export interface FullStatePayload {
  // Names this load. See core/sync.ts.
  base?: string
  planCards?: { identity: string; summary: string }[]
  trees: MindTree[]
  prefs: UserPrefs
  settings: MindTreeSettings
}

export interface FullStateWithLayouts extends FullStatePayload {
  layouts: Record<string, TreeLayout>
}

export interface NodeCloseChatResult extends CloseChatResult {
  chatId?: string
}

export type LockedState = Pick<MainViewBackend, 'loadState'> & {
  // `origin` says where changed texts come from, for their history.
  saveState(trees: MindTree[], prefs: UserPrefs, origin?: Origin): Promise<FullStatePayload>
  attachSources?(tree: MindTree, nodeIds: readonly string[], sources: ContextSource[]): Promise<void>
}

export interface MainViewBackend {
  plan?(input: Record<string, unknown>): Promise<unknown>
  /**
   * Run one read-modify-write with the write lock held. `loadState` and `saveState` of the
   * given object work inside it. Everything that writes the tree goes through here.
   */
  edit?<T>(change: (state: LockedState) => Promise<T>): Promise<T>
  // Verifies the recorded sources before a dispatch result replaces the text.
  acceptRun?(treeId: string, nodeId: string, seen: CandidateToken): Promise<MindTree>
  normalizeSources?(raw: unknown): Promise<ContextSource[]>
  loadState(): Promise<FullStatePayload>
  saveState(trees: MindTree[], prefs: UserPrefs, extra?: Omit<ClientSave, 'trees' | 'prefs'>): Promise<FullStatePayload>
  listBots(): Promise<BotInfo[]>
  listChats(botName: string, includeClosed?: boolean): Promise<BotChatInfo[]>
  openChat(
    botName: string,
    chatId: string,
    focus?: boolean,
    context?: { treeId?: string; nodeId?: string }
  ): Promise<{ chatId?: string; healed?: boolean; stateUpdated?: boolean } | void>
  closeChat(
    botName: string,
    chatId: string,
    context?: { treeId?: string; nodeId?: string }
  ): Promise<NodeCloseChatResult>
  splitBranches(
    treeId: string,
    sourceText?: string
  ): Promise<{ candidates: SplitCandidate[]; source: 'ai' | 'heuristic'; contextPreview: string }>
  extractParentOptions?(input: {
    treeId: string
    parentId: string
    customText?: string
    mode?: 'auto' | 'heuristic'
  }): Promise<ExtractParentOptionsResult>
  dispatchNodes(
    treeId: string,
    nodeIds: string[],
    targetBotName: string,
    referenceNodeIds?: string[],
    options?: { followUpInstruction?: string }
  ): Promise<{ tree: MindTree; results: DispatchNodeResult[] }>
  refreshChatting(treeId?: string): Promise<{
    tree?: MindTree
    trees?: MindTree[]
    changedNodeIds: string[]
    waitingNodeIds?: string[]
    queuedNodeIds?: string[]
    timedOutNodeIds?: string[]
    chattingNodeIds?: string[]
    autoClosedNodeIds?: string[]
  }>
  distillConclusion(
    treeId: string,
    nodeId: string
  ): Promise<{ conclusion: string; source: 'ai' | 'heuristic'; lastSaid: string; saved?: boolean }>
  mergeToMain(
    treeId: string,
    nodeIds: string[],
    summaryText: string
  ): Promise<{ tree: MindTree; chatId?: string; botName: string }>
  onClientCountChange?: (count: number) => void
  onHeartbeat?: (count: number) => void
  log?: (message: string) => void
}

export interface MainViewServer {
  readonly port: number
  readonly token: string
  readonly baseUrl: string
  readonly assetVersion: string
  buildUrl(options?: { treeId?: string; theme?: 'light' | 'dark' }): string
  getConnectedClientCount(): number
  broadcastState(payload: FullStatePayload): void
  broadcastFocusTree(payload: { treeId?: string; theme?: 'light' | 'dark' }): void
  close(): Promise<void>
}

export interface ReusableTabMatch {
  tab: BrowserTabInfo
  isLiveCurrentServer: boolean
  isSameWorkspace: boolean
}

const MINDTREE_URL_PATTERN = /^http:\/\/127\.0\.0\.1:\d+\/mindtree(?:[/?#]|$)/

function extractTreeIdFromTabUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url)
    const treeId = parsed.searchParams.get('tree')?.trim()
    return treeId || undefined
  } catch {
    return undefined
  }
}

/**
 * Selects an existing MindTree browser tab to reuse instead of opening duplicate tabs.
 * Preference order (deterministic):
 *   1. Same workspace as `activeWorktreeId` (preferred) -> otherwise cross-workspace fallback
 *   2. Live current worker server URL -> otherwise stale MindTree tab from a prior worker
 *   3. Tab whose `?tree=` matches `preferredTreeId`
 *   4. Currently active tab -> loaded tab -> higher tab index / latest entry
 */
export function selectReusableMindTreeTab(
  tabs: readonly BrowserTabInfo[],
  currentBaseUrl: string,
  activeWorktreeId?: string | null,
  preferredTreeId?: string | null
): ReusableTabMatch | null {
  const livePrefix = `${currentBaseUrl}/mindtree`
  const targetTreeId = preferredTreeId?.trim() || undefined

  const candidates: Array<{
    tab: BrowserTabInfo
    isLiveCurrentServer: boolean
    isSameWorkspace: boolean
    matchesTree: boolean
    order: number
  }> = []

  for (let i = 0; i < tabs.length; i += 1) {
    const tab = tabs[i]
    const isLive = tab.url.startsWith(livePrefix)
    const isMindTree =
      isLive || MINDTREE_URL_PATTERN.test(tab.url) || tab.title.includes('脉络 · MindTree')
    if (!isMindTree) continue

    const isSameWorkspace =
      !activeWorktreeId || !tab.worktreeId || tab.worktreeId === activeWorktreeId
    const matchesTree = Boolean(targetTreeId && extractTreeIdFromTabUrl(tab.url) === targetTreeId)

    candidates.push({
      tab,
      isLiveCurrentServer: isLive,
      isSameWorkspace,
      matchesTree,
      order: i
    })
  }

  if (candidates.length === 0) return null

  candidates.sort((a, b) => {
    if (a.isSameWorkspace !== b.isSameWorkspace) return a.isSameWorkspace ? -1 : 1
    if (a.isLiveCurrentServer !== b.isLiveCurrentServer) return a.isLiveCurrentServer ? -1 : 1
    if (a.matchesTree !== b.matchesTree) return a.matchesTree ? -1 : 1
    if (a.tab.active !== b.tab.active) return a.tab.active ? -1 : 1
    const aLoaded = a.tab.loaded !== false
    const bLoaded = b.tab.loaded !== false
    if (aLoaded !== bLoaded) return aLoaded ? -1 : 1
    if (a.tab.index !== b.tab.index) return b.tab.index - a.tab.index
    return b.order - a.order
  })

  const winner = candidates[0]
  return {
    tab: winner.tab,
    isLiveCurrentServer: winner.isLiveCurrentServer,
    isSameWorkspace: winner.isSameWorkspace
  }
}

export function attachLayouts(state: FullStatePayload): FullStateWithLayouts {
  const normalizedTrees = state.trees.map(normalizeTreeRoles)
  const layouts: Record<string, TreeLayout> = {}
  for (const tree of normalizedTrees) {
    layouts[tree.id] = computeMindMapLayout(tree, MAINVIEW_LAYOUT_OPTIONS)
  }
  return {
    ...state,
    trees: normalizedTrees,
    layouts
  }
}

function timingSafeMatch(candidate: string, expected: string): boolean {
  const a = Buffer.from(candidate, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const key = part.slice(0, eq).trim()
    const val = part.slice(eq + 1).trim()
    if (key) {
      try {
        out[key] = decodeURIComponent(val)
      } catch {
        out[key] = val
      }
    }
  }
  return out
}

function extractRequestToken(req: IncomingMessage, url: URL): string | null {
  const auth = req.headers.authorization
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const token = auth.slice('Bearer '.length).trim()
    if (token) return token
  }
  const queryToken = url.searchParams.get('token')
  if (queryToken && queryToken.trim()) {
    return queryToken.trim()
  }
  const cookies = parseCookies(req.headers.cookie)
  if (cookies.mt_token && cookies.mt_token.trim()) {
    return cookies.mt_token.trim()
  }
  return null
}

async function readJsonBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    size += buf.length
    if (size > maxBytes) {
      throw new Error('请求体过大')
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  const parsed = JSON.parse(raw) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('无效的 JSON 请求体')
  }
  return parsed as Record<string, unknown>
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  })
  res.end(payload)
}

function sendText(
  res: ServerResponse,
  statusCode: number,
  contentType: string,
  body: string,
  extraHeaders?: Record<string, string>
): void {
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(extraHeaders ?? {})
  })
  res.end(body)
}

const DEFAULT_ASSETS_DIR = fileURLToPath(new URL('./mainview', import.meta.url))

async function computeAssetVersion(assetsDir: string): Promise<string> {
  const hash = crypto.createHash('sha256')
  const assetFiles = ['index.html', 'styles.css', 'app.js', 'replyPreview.js', 'context.js', 'history.js']
  let hashedAny = false
  for (const fileName of assetFiles) {
    try {
      const content = await readFile(path.join(assetsDir, fileName))
      hash.update(fileName)
      hash.update('\0')
      hash.update(content)
      hash.update('\0')
      hashedAny = true
    } catch {
      // Ignore missing files in custom test fixtures
    }
  }
  if (!hashedAny) {
    return crypto.randomBytes(6).toString('hex')
  }
  return hash.digest('hex').slice(0, 12)
}

function stampHtmlWithAssetVersion(html: string, assetVersion: string): string {
  const encoded = encodeURIComponent(assetVersion)
  const metaTag = `<meta name="mt-asset-version" content="${assetVersion}" />`
  let stamped = html
    .replace('href="/assets/styles.css"', `href="/assets/styles.css?v=${encoded}"`)
    .replace('src="/assets/app.js"', `src="/assets/app.js?v=${encoded}"`)
  if (stamped.includes('</head>')) {
    stamped = stamped.replace('</head>', `    ${metaTag}\n  </head>`)
  } else {
    stamped = `${metaTag}\n${stamped}`
  }
  return stamped
}

const FIELD_LABELS = { title: '标题', prompt: '任务说明', conclusion: '正文', rejectReason: '否决原因' } as const
/**
 * An edit carries the text it was made on. If the stored text has moved on since, the
 * edit is refused. Existing text cannot be replaced without naming it.
 */
function staleFields(node: MindNode, patch: Partial<Record<keyof typeof FIELD_LABELS, unknown>>, base: unknown): string {
  const known = (base && typeof base === 'object' ? base : {}) as Record<string, unknown>
  for (const field of Object.keys(FIELD_LABELS) as (keyof typeof FIELD_LABELS)[]) {
    const next = patch[field]
    const now = node[field] ?? ''
    if (typeof next !== 'string' || next.trim() === now.trim()) continue
    // Without a base nothing shows which text was edited, so existing text is not replaced.
    if (typeof known[field] === 'string' ? known[field].trim() !== now.trim() : field === 'conclusion' && now.trim())
      return FIELD_LABELS[field] + '已在别处更新，你的修改未保存。请载入最新内容后再改。'
  }
  return ''
}

export interface MainViewServerOptions {
  assetsDir?: string
  token?: string
  preferredPort?: number
  assetVersion?: string
}

export async function startMainViewServer(
  backend: MainViewBackend,
  options?: MainViewServerOptions
): Promise<MainViewServer> {
  const token = options?.token?.trim() || crypto.randomBytes(32).toString('base64url')
  const assetsDir = options?.assetsDir ?? DEFAULT_ASSETS_DIR
  const assetVersion = options?.assetVersion?.trim() || (await computeAssetVersion(assetsDir))
  const sseClients = new Set<ServerResponse>()
  let serverPort = 0

  const edit = <T>(change: (state: LockedState) => Promise<T>): Promise<T> =>
    backend.edit ? backend.edit(change) : change({ ...backend, saveState: (trees, prefs) => backend.saveState(trees, prefs) })

  // Validated before anything is created, so a bad source never leaves a node behind.
  const creationSources = async (body: Record<string, unknown>): Promise<ContextSource[]> => {
    if (!Array.isArray(body.sources) || !body.sources.length) return []
    if (!backend.normalizeSources || !backend.edit) throw new Error('参考上下文不可用。')
    return backend.normalizeSources(body.sources)
  }

  const notifyClientCount = () => {
    backend.onClientCountChange?.(sseClients.size)
  }

  const writeSse = (event: string, data: unknown) => {
    if (sseClients.size === 0) return
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const res of Array.from(sseClients)) {
      try {
        res.write(frame)
      } catch {
        sseClients.delete(res)
        notifyClientCount()
      }
    }
  }

  const heartbeat = setInterval(() => {
    for (const res of Array.from(sseClients)) {
      try {
        res.write(': ping\n\n')
      } catch {
        sseClients.delete(res)
        notifyClientCount()
      }
    }
    if (sseClients.size > 0) {
      backend.onHeartbeat?.(sseClients.size)
    }
  }, 25_000)
  heartbeat.unref?.()

  async function readAsset(fileName: string): Promise<string> {
    const filePath = path.join(assetsDir, fileName)
    return readFile(filePath, 'utf8')
  }

  const server = http.createServer(async (req, res) => {
    try {
      const hostHeader = req.headers.host ?? ''
      const expectedHost = `127.0.0.1:${serverPort}`
      if (hostHeader && hostHeader !== expectedHost) {
        sendJson(res, 403, { ok: false, error: 'Forbidden host' })
        return
      }

      const originHeader = req.headers.origin
      if (originHeader && originHeader !== `http://${expectedHost}`) {
        sendJson(res, 403, { ok: false, error: 'Forbidden origin' })
        return
      }

      const url = new URL(req.url ?? '/', `http://${expectedHost}`)
      const method = (req.method ?? 'GET').toUpperCase()

      const reqToken = extractRequestToken(req, url)
      if (!reqToken || !timingSafeMatch(reqToken, token)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid or missing token' })
        return
      }

      // Static HTML / CSS / JS assets for the wide-screen Main View
      if (method === 'GET' && (url.pathname === '/mindtree' || url.pathname === '/')) {
        const html = stampHtmlWithAssetVersion(await readAsset('index.html'), assetVersion)
        sendText(res, 200, 'text/html; charset=utf-8', html, {
          'Set-Cookie': `mt_token=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`
        })
        return
      }
      if (method === 'GET' && url.pathname === '/assets/styles.css') {
        const css = await readAsset('styles.css')
        sendText(res, 200, 'text/css; charset=utf-8', css)
        return
      }
      if (method === 'GET' && url.pathname === '/assets/app.js') {
        const js = await readAsset('app.js')
        sendText(res, 200, 'application/javascript; charset=utf-8', js)
        return
      }
      if (method === 'GET' && url.pathname === '/assets/replyPreview.js') {
        const js = await readAsset('replyPreview.js')
        sendText(res, 200, 'application/javascript; charset=utf-8', js)
        return
      }

      if (method === 'GET' && url.pathname === '/assets/context.js') {
        const js = await readAsset('context.js')
        sendText(res, 200, 'application/javascript; charset=utf-8', js)
        return
      }

      if (method === 'GET' && url.pathname === '/assets/history.js') {
        const js = await readAsset('history.js')
        sendText(res, 200, 'application/javascript; charset=utf-8', js)
        return
      }

      // SSE bidirectional sync channel
      if (method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          Connection: 'keep-alive',
          'X-Content-Type-Options': 'nosniff'
        })
        res.flushHeaders?.()
        sseClients.add(res)
        notifyClientCount()
        res.write(
          `event: connected\ndata: ${JSON.stringify({ ok: true, connectedAt: Date.now(), assetVersion })}\n\n`
        )
        req.on('close', () => {
          if (sseClients.delete(res)) {
            notifyClientCount()
          }
        })
        return
      }

      // State & CRUD endpoints (all mutations go through core TS functions + persist via backend)
      if (method === 'GET' && url.pathname === '/api/state') {
        const state = await backend.loadState()
        sendJson(res, 200, { ok: true, assetVersion, ...attachLayouts(state) })
        return
      }

      if (method === 'POST' && url.pathname === '/api/plan' && backend.plan) {
        if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          sendJson(res, 415, { ok: false, error: '需要 JSON 请求。' })
          return
        }
        const input = await readJsonBody(req)
        try {
          sendJson(res, 200, { ok: true, result: await backend.plan(input) })
        } catch (error) {
          const code = (error as { code?: unknown }).code
          sendJson(res, 409, {
            ok: false,
            error: error instanceof Error ? error.message : '正文操作失败。',
            ...(typeof code === 'string' ? { code } : {})
          })
        }
        return
      }

      if (method === 'POST' && url.pathname === '/api/state') {
        const body = await readJsonBody(req)
        if (!Array.isArray(body.trees)) {
          sendJson(res, 400, { ok: false, code: 'INVALID', error: '缺少脉络数据，本次保存未写入。' })
          return
        }
        const prefs = (body.prefs && typeof body.prefs === 'object' ? body.prefs : {}) as UserPrefs
        const removed = body.removedTree && typeof body.removedTree === 'object' ? (body.removedTree as TreeIdentity) : undefined
        try {
          const saved = await backend.saveState(body.trees as MindTree[], prefs, { base: body.base, removed })
          sendJson(res, 200, { ok: true, ...attachLayouts(saved) })
        } catch (error) {
          const code = (error as { code?: unknown }).code
          if (typeof code !== 'string') throw error
          sendJson(res, 409, { ok: false, code, error: (error as Error).message })
        }
        return
      }

      if (method === 'POST' && url.pathname === '/api/prefs') {
        const body = await readJsonBody(req)
        await edit(async (backend) => {
          const current = await backend.loadState()
          const nextPrefs: UserPrefs = {
            ...current.prefs,
            ...(body.viewMode === 'outline' || body.viewMode === 'mindmap'
              ? { viewMode: body.viewMode }
              : {}),
            ...(typeof body.closeChildChatOnDecide === 'boolean'
              ? {
                  closeChildChatOnDecide: body.closeChildChatOnDecide,
                  autoCloseDefaultMigrated: true
                }
              : {}),
            ...(typeof body.activeTreeId === 'string' ? { activeTreeId: body.activeTreeId } : {})
          }
          const saved = await backend.saveState(current.trees, nextPrefs)
          sendJson(res, 200, { ok: true, ...attachLayouts(saved) })
        })
        return
      }

      if (method === 'POST' && url.pathname === '/api/trees/create') {
        const body = await readJsonBody(req)
        const rootBotName = typeof body.rootBotName === 'string' ? body.rootBotName.trim() : ''
        if (!rootBotName) {
          sendJson(res, 400, { ok: false, error: '请先选择主线 Bot' })
          return
        }
        const title = typeof body.title === 'string' ? body.title.trim() : '未命名脉络'
        const sources = await creationSources(body)
        await edit(async (backend) => {
          const current = await backend.loadState()
          const created = createTree({
            title,
            rootBotName,
            rootChatId: typeof body.rootChatId === 'string' ? body.rootChatId : undefined,
            rootChatTitle: typeof body.rootChatTitle === 'string' ? body.rootChatTitle : undefined,
            rootLastSaid: typeof body.rootLastSaid === 'string' ? body.rootLastSaid : undefined,
            rootLastActivityAt:
              typeof body.rootLastActivityAt === 'number' ? body.rootLastActivityAt : undefined
          })
          if (sources.length) await backend.attachSources!(created, [created.rootId], sources)
          const saved = await backend.saveState([created, ...current.trees], {
            ...current.prefs,
            activeTreeId: created.id
          }, { kind: 'import', via: '新建脉络' })
          sendJson(res, 200, { ok: true, tree: saved.trees.find((t) => t.id === created.id) ?? created, state: attachLayouts(saved) })
        })
        return
      }

      if (method === 'POST' && url.pathname === '/api/trees/demo') {
        await edit(async (backend) => {
          const current = await backend.loadState()
          const demos = buildDemoTrees()
          const existingIds = new Set(current.trees.map((t) => t.id))
          const uniqueDemos = demos.filter((d) => !existingIds.has(d.id))
          const mergedTrees = [...uniqueDemos, ...current.trees]
          const activeTreeId = uniqueDemos[0]?.id ?? demos[0].id
          const saved = await backend.saveState(mergedTrees, {
            ...current.prefs,
            activeTreeId
          }, { kind: 'import', via: '示例导入' })
          sendJson(res, 200, { ok: true, state: attachLayouts(saved) })
        })
        return
      }

      if (method === 'POST' && url.pathname === '/api/trees/rename') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const title = typeof body.title === 'string' ? body.title.trim() : ''
        if (!treeId || !title) {
          sendJson(res, 400, { ok: false, error: '缺少脉络 ID 或新名称' })
          return
        }
        await edit(async (backend) => {
          const current = await backend.loadState()
          const target = current.trees.find((t) => t.id === treeId)
          if (!target) {
            sendJson(res, 404, { ok: false, code: 'DELETED', error: '脉络已被删除，未重命名。' })
            return
          }
          if (typeof body.from === 'string' && body.from !== target.title && title !== target.title) {
            sendJson(res, 409, { ok: false, code: 'CONFLICT', error: '名称已在别处改为「' + target.title + '」，未重命名。请刷新后重试。' })
            return
          }
          const nextTrees = current.trees.map((t) => (t.id === treeId ? renameTree(t, title) : t))
          const saved = await backend.saveState(nextTrees, current.prefs)
          sendJson(res, 200, { ok: true, state: attachLayouts(saved) })
        })
        return
      }

      if (method === 'POST' && url.pathname === '/api/trees/delete') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const saved = await edit(async (backend) => {
          const current = await backend.loadState()
          const nextTrees = current.trees.filter((t) => t.id !== treeId)
          const nextPrefs: UserPrefs = { ...current.prefs }
          if (nextPrefs.activeTreeId === treeId) {
            nextPrefs.activeTreeId = nextTrees[0]?.id
          }
          return backend.saveState(nextTrees, nextPrefs)
        })
        sendJson(res, 200, { ok: true, state: attachLayouts(saved) })
        return
      }

      if (method === 'POST' && url.pathname === '/api/nodes/add') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const parentId = typeof body.parentId === 'string' ? body.parentId : ''
        const title = typeof body.title === 'string' ? body.title.trim() : ''
        const role = normalizeBranchRole(body.role)
        const prompt = typeof body.prompt === 'string' ? body.prompt : ''
        const sources = await creationSources(body)
        await edit(async (backend) => {
          const current = await backend.loadState()
          const idx = current.trees.findIndex((t) => t.id === treeId)
          if (idx < 0) {
            sendJson(res, 404, { ok: false, error: '找不到对应的决策树' })
            return
          }
          const added = addChildNode(normalizeTreeRoles(current.trees[idx]), parentId, { role, title, prompt })
          if (sources.length) await backend.attachSources!(added.tree, [added.node.id], sources)
          const nextTrees = [...current.trees]
          nextTrees[idx] = added.tree
          const saved = await backend.saveState(nextTrees, current.prefs)
          sendJson(res, 200, {
            ok: true,
            node: added.node,
            unlockedAncestorIds: added.unlockedAncestorIds,
            state: attachLayouts(saved)
          })
        })
        return
      }

      if (method === 'POST' && url.pathname === '/api/nodes/add-batch') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const parentId = typeof body.parentId === 'string' ? body.parentId : ''
        const items = Array.isArray(body.items) ? (body.items as Array<Record<string, unknown>>) : []
        const sources = await creationSources(body)
        await edit(async (backend) => {
          const current = await backend.loadState()
          const idx = current.trees.findIndex((t) => t.id === treeId)
          if (idx < 0) {
            sendJson(res, 404, { ok: false, error: '找不到对应的决策树' })
            return
          }
          let updatedTree = normalizeTreeRoles(current.trees[idx])
          const targetParentId = parentId || updatedTree.rootId
          if (!updatedTree.nodes[targetParentId]) {
            sendJson(res, 404, { ok: false, error: '找不到指定的父节点' })
            return
          }
          const createdNodes: MindNode[] = []
          const unlockedAncestorSet = new Set<string>()
          for (const item of items) {
            const title = typeof item.title === 'string' ? item.title.trim() : ''
            if (!title) continue
            const role = normalizeBranchRole(item.role)
            const prompt = typeof item.prompt === 'string' ? item.prompt : ''
            const optionSplit = Boolean(item.optionSplit)
            const added = addChildNode(updatedTree, targetParentId, {
              role,
              title,
              prompt,
              ...(optionSplit ? { optionSplit: true } : {})
            })
            updatedTree = added.tree
            createdNodes.push(added.node)
            for (const unlockedId of added.unlockedAncestorIds) {
              unlockedAncestorSet.add(unlockedId)
            }
          }
          if (sources.length && createdNodes.length)
            await backend.attachSources!(updatedTree, createdNodes.map((n) => n.id), sources)
          const nextTrees = [...current.trees]
          nextTrees[idx] = updatedTree
          const saved = await backend.saveState(nextTrees, current.prefs)
          sendJson(res, 200, {
            ok: true,
            nodes: createdNodes,
            unlockedAncestorIds: Array.from(unlockedAncestorSet),
            state: attachLayouts(saved)
          })
        })
        return
      }

      if (method === 'POST' && url.pathname === '/api/nodes/extract-options') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId.trim() : ''
        const parentId = typeof body.parentId === 'string' ? body.parentId.trim() : ''
        const customText = typeof body.customText === 'string' ? body.customText : undefined
        const mode = body.mode === 'heuristic' ? 'heuristic' : 'auto'
        if (!treeId || !parentId) {
          sendJson(res, 400, { ok: false, error: '缺少 treeId 或 parentId' })
          return
        }
        const current = await backend.loadState()
        const targetTree = current.trees.find((t) => t.id === treeId)
        if (!targetTree) {
          sendJson(res, 404, { ok: false, error: '找不到对应的决策树' })
          return
        }
        const parentNode = targetTree.nodes[parentId]
        if (!parentNode) {
          sendJson(res, 404, { ok: false, error: '找不到指定的父节点' })
          return
        }

        if (backend.extractParentOptions) {
          const result = await backend.extractParentOptions({
            treeId,
            parentId,
            customText,
            mode
          })
          sendJson(res, 200, { ok: true, ...result })
          return
        }

        const fallbackSource =
          customText?.trim() ||
          parentNode.lastSaid?.trim() ||
          parentNode.conclusion?.trim() ||
          ''
        const sourceType = customText?.trim()
          ? 'custom'
          : parentNode.lastSaid?.trim()
            ? 'cached_last_said'
            : parentNode.conclusion?.trim()
              ? 'conclusion'
              : 'empty'
        const options = fallbackSource ? extractParentOptionsHeuristic(fallbackSource) : []
        const warning =
          !fallbackSource
            ? '父节点还没有 AI 回复或核心记录，可等回复完成后再来，或在下方粘贴方案文本 / 手动补充选项。'
            : options.length === 0
              ? '未在父节点回复中识别到明确的并列选项，可展开下方原文粘贴片段重抽，或直接手动补充选项。'
              : options.length === 1
                ? '仅识别到 1 个候选选项，建议展开原文微调重抽，或手动补充其他对比选项。'
                : undefined
        sendJson(res, 200, {
          ok: true,
          options,
          sourceType,
          sourcePreview: fallbackSource.slice(0, 2400),
          usedEngine: 'heuristic',
          cached: false,
          ...(warning ? { warning } : {})
        })
        return
      }

      if (method === 'POST' && url.pathname === '/api/nodes/update') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const nodeId = typeof body.nodeId === 'string' ? body.nodeId : ''
        const patchRaw =
          body.patch && typeof body.patch === 'object' ? (body.patch as Record<string, unknown>) : {}
        await edit(async (backend) => {
          const current = await backend.loadState()
          const idx = current.trees.findIndex((t) => t.id === treeId)
          if (idx < 0) {
            sendJson(res, 404, { ok: false, error: '找不到对应的决策树' })
            return
          }
          const patch: Parameters<typeof updateNode>[2] = {}
          if (typeof patchRaw.title === 'string') patch.title = patchRaw.title
          if (
            patchRaw.role === 'root' ||
            patchRaw.role === 'explore' ||
            patchRaw.role === 'decision' ||
            patchRaw.role === 'implement' ||
            patchRaw.role === 'option'
          ) {
            patch.role = normalizeNodeRole(patchRaw.role)
          }
          if (typeof patchRaw.prompt === 'string') patch.prompt = patchRaw.prompt
          if (typeof patchRaw.conclusion === 'string') patch.conclusion = patchRaw.conclusion
          if (typeof patchRaw.rejectReason === 'string') patch.rejectReason = patchRaw.rejectReason
          if (typeof patchRaw.chatClosed === 'boolean') patch.chatClosed = patchRaw.chatClosed

          const target = current.trees[idx].nodes[nodeId]
          const stale = target && staleFields(target, patch, body.base)
          if (stale) {
            sendJson(res, 409, { ok: false, code: 'CONFLICT', error: stale })
            return
          }
          const nextTrees = [...current.trees]
          nextTrees[idx] = updateNode(normalizeTreeRoles(current.trees[idx]), nodeId, patch)
          // Saved while typing. It becomes a version when the user is done with it.
          const saved = await backend.saveState(nextTrees, current.prefs, { kind: 'manual', via: '编辑正文', draft: true })
          sendJson(res, 200, { ok: true, state: attachLayouts(saved) })
        })
        return
      }

      if (method === 'POST' && (url.pathname === '/api/nodes/decide' || url.pathname === '/api/nodes/reject')) {
        const deciding = url.pathname === '/api/nodes/decide'
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const nodeId = typeof body.nodeId === 'string' ? body.nodeId : ''
        const conclusion = typeof body.conclusion === 'string' ? body.conclusion : ''
        const rejectReason = typeof body.rejectReason === 'string' ? body.rejectReason : '暂不采用'
        const finalized = await edit(async (backend) => {
          const current = await backend.loadState()
          const targetTree = current.trees.find((t) => t.id === treeId)
          const node = targetTree?.nodes[nodeId]
          if (!targetTree || !node) {
            sendJson(res, 404, { ok: false, error: targetTree ? '找不到对应的节点' : '找不到对应的决策树' })
            return undefined
          }
          const finalizeCheck = validateNodeCanFinalize(targetTree, nodeId, deciding ? 'decide' : 'reject')
          if (!finalizeCheck.allowed) {
            sendJson(res, 400, {
              ok: false,
              code: 'INCOMPLETE_CHILDREN',
              error: finalizeCheck.message,
              incompleteNodeIds: finalizeCheck.incompleteDescendants.map((n) => n.id)
            })
            return undefined
          }
          const stale = deciding && conclusion.trim() ? staleFields(node, { conclusion }, body.base) : ''
          if (stale) {
            sendJson(res, 409, { ok: false, code: 'CONFLICT', error: stale })
            return undefined
          }
          try {
            const next = deciding
              ? decideNode(targetTree, nodeId, conclusion)
              : rejectNode(targetTree, nodeId, rejectReason)
            const saved = await backend.saveState(current.trees.map((t) => (t === targetTree ? next : t)), current.prefs, { kind: 'manual', via: deciding ? '锁定定案' : '否决' })
            const close =
              typeof body.closeChildChat === 'boolean' ? body.closeChildChat : Boolean(current.prefs.closeChildChatOnDecide)
            return { saved, node: next.nodes[nodeId], close: close && nodeId !== targetTree.rootId }
          } catch (err) {
            sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) })
            return undefined
          }
        })
        if (!finalized) return
        let { saved } = finalized
        let closeResult: NodeCloseChatResult | undefined
        const { node } = finalized
        if (finalized.close && node.chatId && node.botName) {
          if (node.chatClosed === true) closeResult = { closed: true, alreadyClosed: true }
          else {
            // Outside the lock: the CLI is slow, and closing may repair the chat link itself.
            try {
              closeResult = await backend.closeChat(node.botName, node.chatId, { treeId, nodeId })
            } catch (err) {
              closeResult = { closed: false, refused: false, reason: err instanceof Error ? err.message : String(err) }
            }
            const { chatId, closed } = closeResult
            if (chatId || closed)
              saved = await edit(async (backend) => {
                const current = await backend.loadState()
                const tree = current.trees.find((t) => t.id === treeId)
                const live = tree?.nodes[nodeId]
                // Rebound or dispatched again meanwhile: that chat was not the one closed.
                if (!tree || !live || (live.chatId !== node.chatId && live.chatId !== chatId) || live.dispatchCount !== node.dispatchCount)
                  return current
                const next = updateNode(tree, nodeId, { ...(chatId ? { chatId } : {}), ...(closed ? { chatClosed: true } : {}) })
                return backend.saveState(current.trees.map((t) => (t === tree ? next : t)), current.prefs)
              })
          }
        }
        sendJson(res, 200, { ok: true, closeResult, state: attachLayouts(saved) })
        return
      }

      if (method === 'POST' && url.pathname === '/api/nodes/reset-status') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId.trim() : ''
        const nodeId = typeof body.nodeId === 'string' ? body.nodeId.trim() : ''
        if (!treeId || !nodeId) {
          sendJson(res, 400, { ok: false, error: '缺少 treeId 或 nodeId' })
          return
        }
        await edit(async (backend) => {
          const current = await backend.loadState()
          const idx = current.trees.findIndex((t) => t.id === treeId)
          if (idx < 0) {
            sendJson(res, 404, { ok: false, error: '找不到对应的决策树' })
            return
          }
          const targetTree = current.trees[idx]
          if (!targetTree.nodes[nodeId]) {
            sendJson(res, 404, { ok: false, error: '找不到对应的节点' })
            return
          }
          let nextTree: MindTree
          try {
            nextTree = resetNodeStatus(targetTree, nodeId)
          } catch (err) {
            sendJson(res, 400, {
              ok: false,
              error: err instanceof Error ? err.message : String(err)
            })
            return
          }
          const nextTrees = [...current.trees]
          nextTrees[idx] = nextTree
          const saved = await backend.saveState(nextTrees, current.prefs)
          sendJson(res, 200, {
            ok: true,
            node: nextTree.nodes[nodeId],
            state: attachLayouts(saved)
          })
        })
        return
      }

      if (method === 'POST' && url.pathname === '/api/nodes/pending-conclusion') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId.trim() : ''
        const nodeId = typeof body.nodeId === 'string' ? body.nodeId.trim() : ''
        const action = body.action === 'accept' || body.action === 'dismiss' ? body.action : ''
        if (!treeId || !nodeId || !action) {
          sendJson(res, 400, { ok: false, error: '缺少 treeId、nodeId 或有效的 action（accept/dismiss）' })
          return
        }
        const sourced = await edit(async (backend) => {
          const current = await backend.loadState()
          const idx = current.trees.findIndex((t) => t.id === treeId)
          if (idx < 0) {
            sendJson(res, 404, { ok: false, error: '找不到对应的决策树' })
            return
          }
          const targetTree = current.trees[idx]
          if (!targetTree.nodes[nodeId]) {
            sendJson(res, 404, { ok: false, error: '找不到对应的节点' })
            return
          }
          const node = targetTree.nodes[nodeId]
          // One adopted run holds its own lock and checks its sources again.
          if (action === 'accept' && node.contextRunId) return 'run'
          if (!node.distillMeta?.pendingAutoConclusion?.trim()) {
            sendJson(res, 200, {
              ok: true, action, changed: false, message: '当前没有待处理的候选，内容未变化。',
              node, state: attachLayouts(current)
            })
            return
          }
          // Both buttons act on the candidate the user looked at, named by the request.
          try {
            checkCandidate(node, { ...body, ...(action === 'dismiss' ? { base: node.conclusion, acceptGaps: true } : {}) })
          } catch (error) {
            sendJson(res, 409, { ok: false, code: (error as { code?: string }).code, error: (error as Error).message })
            return
          }
          const nextTree =
            action === 'accept'
              ? acceptPendingConclusion(targetTree, nodeId)
              : dismissPendingConclusion(targetTree, nodeId)
          let saved = current
          if (nextTree !== targetTree) {
            const nextTrees = [...current.trees]
            nextTrees[idx] = nextTree
            // An unsourced candidate, but one the user looked at and took.
            saved = await backend.saveState(nextTrees, current.prefs, { kind: 'adopted', via: '采纳无来源候选' })
          }
          const latestTree = saved.trees.find((t) => t.id === treeId) ?? nextTree
          sendJson(res, 200, {
            ok: true,
            action,
            changed: nextTree !== targetTree,
            node: latestTree.nodes[nodeId],
            state: attachLayouts(saved)
          })
        })
        if (sourced !== 'run') return
        if (!backend.acceptRun) {
          sendJson(res, 409, { ok: false, error: '无法核验来源，未写入。' })
          return
        }
        try {
          const accepted = await backend.acceptRun(treeId, nodeId, body)
          const state = attachLayouts(await backend.loadState())
          sendJson(res, 200, { ok: true, action, changed: true, node: accepted.nodes[nodeId], state })
        } catch (error) {
          const code = (error as { code?: unknown }).code
          sendJson(res, 409, {
            ok: false, error: error instanceof Error ? error.message : String(error), ...(typeof code === 'string' ? { code } : {})
          })
        }
        return
      }

      if (method === 'POST' && url.pathname === '/api/nodes/delete') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const nodeId = typeof body.nodeId === 'string' ? body.nodeId : ''
        const done = await edit(async (backend) => {
          const current = await backend.loadState()
          const tree = current.trees.find((t) => t.id === treeId)
          if (!tree) return undefined
          const next = deleteNodeSubtree(tree, nodeId)
          const saved = await backend.saveState(current.trees.map((t) => (t === tree ? next : t)), current.prefs)
          return { saved }
        })
        if (!done) {
          sendJson(res, 404, { ok: false, error: '找不到对应的决策树' })
          return
        }
        sendJson(res, 200, { ok: true, state: attachLayouts(done.saved) })
        return
      }

      if (method === 'POST' && url.pathname === '/api/nodes/reparent') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId.trim() : ''
        const nodeId = typeof body.nodeId === 'string' ? body.nodeId.trim() : ''
        const newParentId = typeof body.newParentId === 'string' ? body.newParentId.trim() : ''
        if (!treeId || !nodeId || !newParentId) {
          sendJson(res, 400, { ok: false, error: '缺少 treeId、nodeId 或 newParentId' })
          return
        }
        await edit(async (backend) => {
          const current = await backend.loadState()
          const idx = current.trees.findIndex((t) => t.id === treeId)
          if (idx < 0) {
            sendJson(res, 404, { ok: false, error: '找不到对应的决策树' })
            return
          }
          let nextTree: MindTree
          try {
            nextTree = reparentNode(current.trees[idx], nodeId, newParentId)
          } catch (err) {
            sendJson(res, 400, {
              ok: false,
              error: err instanceof Error ? err.message : String(err)
            })
            return
          }
          if (nextTree === current.trees[idx]) {
            sendJson(res, 200, { ok: true, changed: false, state: attachLayouts(current) })
            return
          }
          const nextTrees = [...current.trees]
          nextTrees[idx] = nextTree
          const saved = await backend.saveState(nextTrees, current.prefs)
          sendJson(res, 200, { ok: true, changed: true, state: attachLayouts(saved) })
        })
        return
      }

      if (method === 'GET' && url.pathname === '/api/bots') {
        const bots = await backend.listBots()
        sendJson(res, 200, { ok: true, bots })
        return
      }

      if (method === 'GET' && url.pathname === '/api/chats') {
        const botName = url.searchParams.get('botName')?.trim() ?? ''
        if (!botName) {
          sendJson(res, 400, { ok: false, error: '缺少 botName 参数' })
          return
        }
        const includeClosed = url.searchParams.get('includeClosed') !== '0'
        const chats = await backend.listChats(botName, includeClosed)
        sendJson(res, 200, { ok: true, botName, chats })
        return
      }

      if (method === 'POST' && url.pathname === '/api/chats/open') {
        const body = await readJsonBody(req)
        const botName = typeof body.botName === 'string' ? body.botName.trim() : ''
        const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : ''
        const treeId = typeof body.treeId === 'string' ? body.treeId.trim() : undefined
        const nodeId = typeof body.nodeId === 'string' ? body.nodeId.trim() : undefined
        if (!botName || !chatId) {
          sendJson(res, 400, { ok: false, error: '缺少 botName 或 chatId' })
          return
        }
        const openResult = await backend.openChat(botName, chatId, body.focus !== false, {
          ...(treeId ? { treeId } : {}),
          ...(nodeId ? { nodeId } : {})
        })
        if (openResult && (openResult.healed || openResult.stateUpdated)) {
          const state = await backend.loadState()
          sendJson(res, 200, {
            ok: true,
            chatId: openResult.chatId,
            ...(openResult.healed ? { healed: true } : {}),
            state: attachLayouts(state)
          })
          return
        }
        sendJson(res, 200, { ok: true, ...(openResult?.chatId ? { chatId: openResult.chatId } : {}) })
        return
      }

      if (method === 'POST' && url.pathname === '/api/chats/close') {
        const body = await readJsonBody(req)
        const botName = typeof body.botName === 'string' ? body.botName.trim() : ''
        const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : ''
        const treeId = typeof body.treeId === 'string' ? body.treeId.trim() : undefined
        const nodeId = typeof body.nodeId === 'string' ? body.nodeId.trim() : undefined
        const result = await backend.closeChat(botName, chatId, {
          ...(treeId ? { treeId } : {}),
          ...(nodeId ? { nodeId } : {})
        })
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      if (method === 'POST' && url.pathname === '/api/split') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const sourceText = typeof body.sourceText === 'string' ? body.sourceText : undefined
        const result = await backend.splitBranches(treeId, sourceText)
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      if (method === 'POST' && url.pathname === '/api/dispatch/preview') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const nodeId = typeof body.nodeId === 'string' ? body.nodeId : ''
        const targetBotName =
          typeof body.targetBotName === 'string' ? body.targetBotName : undefined
        const referenceNodeIds = Array.isArray(body.referenceNodeIds)
          ? body.referenceNodeIds.filter((id): id is string => typeof id === 'string')
          : undefined
        const followUpInstruction =
          typeof body.followUpInstruction === 'string' ? body.followUpInstruction : undefined
        const explicitMode =
          body.mode === 'followup' || body.mode === 'initial' ? body.mode : undefined
        const current = await backend.loadState()
        const tree = current.trees.find((t) => t.id === treeId)
        if (!tree) {
          sendJson(res, 404, { ok: false, error: '找不到对应的决策树' })
          return
        }
        const isFollowUp =
          explicitMode === 'followup' ||
          (explicitMode !== 'initial' && followUpInstruction !== undefined)
        const payload = isFollowUp
          ? buildFollowUpDispatchPayload(tree, nodeId, {
              targetBotName,
              referenceNodeIds,
              followUpInstruction
            })
          : buildDispatchPayload(tree, nodeId, targetBotName, referenceNodeIds)
        sendJson(res, 200, { ok: true, mode: isFollowUp ? 'followup' : 'initial', ...payload })
        return
      }

      if (method === 'POST' && url.pathname === '/api/dispatch') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const nodeIds = Array.isArray(body.nodeIds)
          ? body.nodeIds.filter((id): id is string => typeof id === 'string')
          : []
        const targetBotName = typeof body.targetBotName === 'string' ? body.targetBotName : ''
        const referenceNodeIds = Array.isArray(body.referenceNodeIds)
          ? body.referenceNodeIds.filter((id): id is string => typeof id === 'string')
          : undefined
        const followUpInstruction =
          typeof body.followUpInstruction === 'string' ? body.followUpInstruction : undefined
        const result =
          followUpInstruction !== undefined
            ? await backend.dispatchNodes(treeId, nodeIds, targetBotName, referenceNodeIds, {
                followUpInstruction
              })
            : await backend.dispatchNodes(treeId, nodeIds, targetBotName, referenceNodeIds)
        const state = await backend.loadState()
        sendJson(res, 200, { ok: true, ...result, state: attachLayouts(state) })
        return
      }

      if (method === 'POST' && url.pathname === '/api/refresh') {
        const body = await readJsonBody(req)
        const treeId =
          body.all === true
            ? undefined
            : typeof body.treeId === 'string' && body.treeId.trim()
              ? body.treeId.trim()
              : undefined
        const result = await backend.refreshChatting(treeId)
        const state = await backend.loadState()
        sendJson(res, 200, { ok: true, ...result, state: attachLayouts(state) })
        return
      }

      if (method === 'POST' && url.pathname === '/api/distill') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const nodeId = typeof body.nodeId === 'string' ? body.nodeId : ''
        let result
        try {
          result = await backend.distillConclusion(treeId, nodeId)
        } catch (error) {
          if (typeof (error as { code?: unknown }).code !== 'string') throw error
          sendJson(res, 409, { ok: false, error: (error as Error).message })
          return
        }
        // The worker has stored it under the run it belongs to. Applying it again here
        // would attach it to whatever the node is doing by now.
        if (result.saved) {
          sendJson(res, 200, { ok: true, ...result, state: attachLayouts(await backend.loadState()) })
          return
        }
        await edit(async (backend) => {
          const current = await backend.loadState()
          const idx = current.trees.findIndex((t) => t.id === treeId)
          let saved = current
          if (idx >= 0 && current.trees[idx].nodes[nodeId]) {
            const existingNode = current.trees[idx].nodes[nodeId]
            const cleanConclusion = result.conclusion.trim()
            const alreadySynced =
              existingNode.conclusion.trim() === cleanConclusion &&
              existingNode.distillMeta?.lastAutoText?.trim() === cleanConclusion &&
              !existingNode.distillMeta?.pendingAutoConclusion
            if (cleanConclusion && !alreadySynced) {
              const nextTrees = [...current.trees]
              nextTrees[idx] = applyManualDistillResult(current.trees[idx], nodeId, {
                conclusion: cleanConclusion,
                subtreeSourceVersion: computeSubtreeSourceVersion(current.trees[idx], nodeId),
                lastSaid: result.lastSaid || existingNode.lastSaid
              })
              saved = await backend.saveState(nextTrees, current.prefs, { kind: 'auto', via: '提炼定论' })
            }
          }
          sendJson(res, 200, { ok: true, ...result, state: attachLayouts(saved) })
        })
        return
      }

      if (method === 'POST' && url.pathname === '/api/merge/preview') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const current = await backend.loadState()
        const tree = current.trees.find((t) => t.id === treeId)
        if (!tree) {
          sendJson(res, 404, { ok: false, error: '找不到对应的决策树' })
          return
        }
        const items = buildMergeItems(tree)
        const selectedNodeIds = Array.isArray(body.nodeIds)
          ? body.nodeIds.filter((id): id is string => typeof id === 'string')
          : items.filter((i) => i.defaultChecked).map((i) => i.nodeId)
        const summaryText = formatMergeSummary(tree, selectedNodeIds)
        sendJson(res, 200, { ok: true, items, selectedNodeIds, summaryText })
        return
      }

      if (method === 'POST' && url.pathname === '/api/merge') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const nodeIds = Array.isArray(body.nodeIds)
          ? body.nodeIds.filter((id): id is string => typeof id === 'string')
          : []
        const summaryText = typeof body.summaryText === 'string' ? body.summaryText : ''
        const result = await backend.mergeToMain(treeId, nodeIds, summaryText)
        const state = await backend.loadState()
        sendJson(res, 200, { ok: true, ...result, state: attachLayouts(state) })
        return
      }

      sendJson(res, 404, { ok: false, error: 'Not Found' })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      backend.log?.(`MainView HTTP 请求异常：${msg}`)
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: msg })
      }
    }
  })

  const listenOnPort = (port: number): Promise<number> =>
    new Promise<number>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.off('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        server.off('error', onError)
        const addr = server.address()
        if (!addr || typeof addr === 'string') {
          reject(new Error('无法获取本地服务监听端口'))
          return
        }
        resolve(addr.port)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, '127.0.0.1')
    })

  const preferred = options?.preferredPort
  const validPreferred =
    typeof preferred === 'number' && Number.isInteger(preferred) && preferred >= 1024 && preferred <= 65535
      ? preferred
      : 0

  if (validPreferred > 0) {
    try {
      serverPort = await listenOnPort(validPreferred)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'EADDRINUSE' || code === 'EACCES') {
        serverPort = await listenOnPort(0)
      } else {
        throw err
      }
    }
  } else {
    serverPort = await listenOnPort(0)
  }

  const baseUrl = `http://127.0.0.1:${serverPort}`

  return {
    port: serverPort,
    token,
    baseUrl,
    assetVersion,
    buildUrl(urlOpts?: { treeId?: string; theme?: 'light' | 'dark' }): string {
      const u = new URL('/mindtree', baseUrl)
      u.searchParams.set('token', token)
      u.searchParams.set('v', assetVersion)
      if (urlOpts?.treeId) u.searchParams.set('tree', urlOpts.treeId)
      if (urlOpts?.theme) u.searchParams.set('theme', urlOpts.theme)
      return u.toString()
    },
    getConnectedClientCount(): number {
      return sseClients.size
    },
    broadcastState(payload: FullStatePayload): void {
      writeSse('state', { ...attachLayouts(payload), assetVersion, updatedAt: Date.now() })
    },
    broadcastFocusTree(payload: { treeId?: string; theme?: 'light' | 'dark' }): void {
      writeSse('focusTree', payload)
    },
    async close(): Promise<void> {
      clearInterval(heartbeat)
      for (const client of Array.from(sseClients)) {
        try {
          client.end()
        } catch {
          // ignore
        }
      }
      sseClients.clear()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    }
  }
}
