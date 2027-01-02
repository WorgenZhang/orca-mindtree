import crypto from 'node:crypto'
import { readFile } from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BrowserTabInfo, CloseChatResult } from './cli.ts'
import {
  adoptPlanSuggestions, buildMainExecutionPayload, MainPlanConflict, MainPlanInputError, parsePlanSuggestions,
  type MainExecutionInput, type MainPlanSaveInput, type PlanChatReference, type PlanSourceSelection, type PlanSuggestion
} from './core/mainPlan.ts'
import {
  buildConflictErrorMessage,
  checkNodeMutationConflict,
  checkStateRevisionConflict,
  checkTreeTitleConflict,
  createSerialWriteQueue,
  isWriteConflictError,
  normalizeRevision,
  parseNodeFieldBaseline,
  parseOptionalRevision
} from './core/concurrency.ts'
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
import {
  formatProjectSessionLocation,
  isProjectEnvironment,
  nodeEnvironment,
  type ProjectSessionPage,
  getNodeSessionKind,
  isValidChatId,
  normalizeBranchRole,
  normalizeChatId,
  normalizeNodeRole,
  type BotChatInfo,
  type BotInfo,
  type DispatchTarget,
  type ExtractParentOptionsResult,
  type MindNode,
  type MindTree,
  type MindTreeSettings,
  type ProjectSessionInfo,
  type ProjectSessionRef,
  type SaveStateOptions,
  type SessionKind,
  type SplitCandidate,
  type UserPrefs,
  type WriteConflictInfo
} from './core/types.ts'
import type { DispatchNodeResult, OpenChatMode } from './protocol.ts'

export const MAINVIEW_LAYOUT_OPTIONS: LayoutOptions = {
  nodeWidth: 252,
  rootWidth: 268,
  hGap: 80,
  vGap: 28,
  padding: 40
}

export interface FullStatePayload {
  revision?: number
  trees: MindTree[]
  prefs: UserPrefs
  settings: MindTreeSettings
}

export interface FullStateWithLayouts extends FullStatePayload {
  revision: number
  layouts: Record<string, TreeLayout>
}

export interface NodeCloseChatResult extends CloseChatResult {
  chatId?: string
}

export interface OpenChatBackendResult {
  chatId?: string
  healed?: boolean
  stateUpdated?: boolean
  mode?: OpenChatMode
  title?: string
  workspaceName?: string
  message?: string
}

export interface MainViewWriteTx {
  loadState(): Promise<FullStatePayload>
  saveState(trees: MindTree[], prefs: UserPrefs, options?: SaveStateOptions): Promise<FullStatePayload>
}

export interface MainViewBackend {
  saveMainPlan?(input: MainPlanSaveInput): Promise<{ tree: MindTree }>
  generateMainPlanSuggestions?(input: { treeId: string; body: string; sources: PlanSourceSelection[]; externalChats: PlanChatReference[] }): Promise<{ suggestions: PlanSuggestion[]; source: 'ai' | 'heuristic'; warnings?: string[]; sourceChars?: number; historyChars?: number }>
  summarizeMainPlan?(body: string): Promise<{ summary: string; source: 'ai' | 'heuristic'; warning?: string }>
  sendMainExecution?(input: MainExecutionInput & { expectedBody: string }): Promise<{ tree: MindTree; chatId?: string; botName: string }>
  loadState(): Promise<FullStatePayload>
  saveState(trees: MindTree[], prefs: UserPrefs, options?: SaveStateOptions): Promise<FullStatePayload>
  runWrite?<T>(fn: (tx: MainViewWriteTx) => Promise<T>): Promise<T>
  listBots(): Promise<BotInfo[]>
  listProjectSessions?(): Promise<ProjectSessionInfo[]>
  listProjectSessionPage?(scope?: string): Promise<ProjectSessionPage>
  listChats(botName: string, includeClosed?: boolean): Promise<BotChatInfo[]>
  openChat(
    botName: string,
    chatId: string,
    focus?: boolean,
    context?: { treeId?: string; nodeId?: string; sessionKind?: SessionKind }
  ): Promise<OpenChatBackendResult | void>
  rebindNodeSession?(input: {
    treeId: string
    nodeId: string
    sessionId: string
    projectSession: ProjectSessionRef
    chatTitle?: string
    lastSaid?: string
    lastActivityAt?: number
  }): Promise<{ tree: MindTree }>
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
    options?: { followUpInstruction?: string; target?: DispatchTarget }
  ): Promise<{ tree: MindTree; results: DispatchNodeResult[] }>
  refreshChatting(
    treeId?: string,
    options?: { includeRemoteRootTreeId?: string }
  ): Promise<{
    tree?: MindTree
    trees?: MindTree[]
    changedNodeIds: string[]
    waitingNodeIds?: string[]
    queuedNodeIds?: string[]
    timedOutNodeIds?: string[]
    chattingNodeIds?: string[]
    unavailableDevices?: string[]
    unavailableEnvironmentIds?: string[]
    autoClosedNodeIds?: string[]
  }>
  distillConclusion(
    treeId: string,
    nodeId: string
  ): Promise<{ conclusion: string; source: 'ai' | 'heuristic'; lastSaid: string }>
  mergeToMain(
    treeId: string,
    nodeIds: string[],
    summaryText: string
  ): Promise<{
    tree: MindTree
    chatId?: string
    botName: string
    sessionKind?: SessionKind
    targetLabel?: string
  }>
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
    revision: normalizeRevision(state.revision),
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

function parseProjectSessionRefInput(raw: unknown): ProjectSessionRef | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const worktreeId = typeof obj.worktreeId === 'string' ? obj.worktreeId.trim() : ''
  if (!worktreeId) return null
  const pickStr = (key: string): string | undefined => {
    const val = obj[key]
    return typeof val === 'string' && val.trim() ? val.trim() : undefined
  }
  if (obj.environment !== undefined && !isProjectEnvironment(obj.environment)) return null
  const rawSurface = pickStr('surface')
  const surface = rawSurface === 'terminal' || rawSurface === 'chat' ? rawSurface : undefined
  return {
    worktreeId,
    ...(pickStr('worktreeSelector') ? { worktreeSelector: pickStr('worktreeSelector') } : {}),
    ...(pickStr('repoName') ? { repoName: pickStr('repoName') } : {}),
    ...(pickStr('workspaceName') ? { workspaceName: pickStr('workspaceName') } : {}),
    ...(pickStr('agentType') ? { agentType: pickStr('agentType') } : {}),
    ...(surface ? { surface } : {}),
    ...(obj.environment ? { environment: { id: obj.environment.id, name: obj.environment.name } } : {}),
    ...(obj.environment && pickStr('runtimeState') ? { runtimeState: pickStr('runtimeState') } : {}),
    ...(pickStr('hostId') ? { hostId: pickStr('hostId') } : {}),
    ...(pickStr('terminalHandle') ? { terminalHandle: pickStr('terminalHandle') } : {})
  }
}

function parseDispatchTargetInput(raw: unknown): DispatchTarget | null | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (obj.kind === 'bot') {
    const botName = typeof obj.botName === 'string' ? obj.botName.trim() : ''
    if (!botName) return null
    return { kind: 'bot', botName }
  }
  if (obj.kind === 'project') {
    if (!isValidChatId(obj.sessionId)) return null
    const projectSession = parseProjectSessionRefInput(obj.projectSession)
    if (!projectSession) return null
    const chatTitle =
      typeof obj.chatTitle === 'string' && obj.chatTitle.trim() ? obj.chatTitle.trim() : undefined
    return {
      kind: 'project',
      sessionId: normalizeChatId(obj.sessionId),
      projectSession,
      ...(chatTitle ? { chatTitle } : {})
    }
  }
  return null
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
  const assetFiles = ['index.html', 'styles.css', 'app.js', 'replyPreview.js', 'mainPlan.js', 'projectPicker.js']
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
  const fallbackWriteQueue = createSerialWriteQueue()
  let serverPort = 0

  function runSerializedWrite<T>(fn: (tx: MainViewWriteTx) => Promise<T>): Promise<T> {
    if (backend.runWrite) {
      return backend.runWrite(fn)
    }
    return fallbackWriteQueue.run(() =>
      fn({
        loadState: () => backend.loadState(),
        saveState: (trees, prefs, opts) => backend.saveState(trees, prefs, opts)
      })
    )
  }

  function sendConflict(
    res: ServerResponse,
    conflict: WriteConflictInfo,
    latestState: FullStatePayload
  ): void {
    sendJson(res, 409, {
      ok: false,
      code: 'WRITE_CONFLICT',
      error: buildConflictErrorMessage(conflict),
      conflict,
      state: attachLayouts(latestState)
    })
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

      if (method === 'GET' && url.pathname === '/assets/projectPicker.js') {
        sendText(res, 200, 'application/javascript; charset=utf-8', await readAsset('projectPicker.js'))
        return
      }

      if (method === 'GET' && url.pathname === '/assets/mainPlan.js') {
        sendText(res, 200, 'application/javascript; charset=utf-8', await readAsset('mainPlan.js'))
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

      if (method === 'POST' && url.pathname === '/api/state') {
        const body = await readJsonBody(req)
        const trees = Array.isArray(body.trees) ? (body.trees as MindTree[]) : []
        const prefs = (body.prefs && typeof body.prefs === 'object' ? body.prefs : {}) as UserPrefs
        const expectedRevision = parseOptionalRevision(body.expectedRevision)
        const force = body.force === true
        const outcome = await runSerializedWrite(async (tx) => {
          const current = await tx.loadState()
          const conflict = checkStateRevisionConflict({
            expectedRevision,
            currentRevision: normalizeRevision(current.revision),
            force
          })
          if (conflict) {
            return { conflict, latestState: current }
          }
          const saved = await tx.saveState(trees, prefs, { expectedRevision, force })
          return { saved }
        })
        if ('conflict' in outcome && outcome.conflict) {
          sendConflict(res, outcome.conflict, outcome.latestState)
          return
        }
        sendJson(res, 200, { ok: true, ...attachLayouts(outcome.saved) })
        return
      }

      if (method === 'POST' && url.pathname === '/api/prefs') {
        const body = await readJsonBody(req)
        const saved = await runSerializedWrite(async (tx) => {
          const current = await tx.loadState()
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
          return tx.saveState(current.trees, nextPrefs)
        })
        sendJson(res, 200, { ok: true, ...attachLayouts(saved) })
        return
      }

      if (method === 'POST' && url.pathname === '/api/trees/create') {
        const body = await readJsonBody(req)
        const rootSessionKind: SessionKind =
          body.rootSessionKind === 'project' ? 'project' : 'bot'
        const title = typeof body.title === 'string' ? body.title.trim() : '未命名脉络'

        if (rootSessionKind === 'project') {
          if (!isValidChatId(body.rootChatId)) {
            sendJson(res, 400, { ok: false, error: '请先选择一个已有项目会话' })
            return
          }
          const rootProjectSession = parseProjectSessionRefInput(body.rootProjectSession)
          if (!rootProjectSession) {
            sendJson(res, 400, { ok: false, error: '缺少有效的项目会话工作区信息' })
            return
          }
          const rootChatId = normalizeChatId(body.rootChatId)
          const { created, saved } = await runSerializedWrite(async (tx) => {
            const current = await tx.loadState()
            const nextCreated = createTree({
              title,
              rootBotName: '',
              rootSessionKind: 'project',
              rootProjectSession,
              rootChatId,
              rootChatTitle: typeof body.rootChatTitle === 'string' ? body.rootChatTitle : undefined,
              rootLastSaid: typeof body.rootLastSaid === 'string' ? body.rootLastSaid : undefined,
              rootLastActivityAt:
                typeof body.rootLastActivityAt === 'number' ? body.rootLastActivityAt : undefined
            })
            const nextSaved = await tx.saveState([nextCreated, ...current.trees], {
              ...current.prefs,
              activeTreeId: nextCreated.id
            })
            return { created: nextCreated, saved: nextSaved }
          })
          sendJson(res, 200, { ok: true, tree: created, state: attachLayouts(saved) })
          return
        }

        const rootBotName = typeof body.rootBotName === 'string' ? body.rootBotName.trim() : ''
        if (!rootBotName) {
          sendJson(res, 400, { ok: false, error: '请先选择主线 Bot' })
          return
        }
        const { created, saved } = await runSerializedWrite(async (tx) => {
          const current = await tx.loadState()
          const nextCreated = createTree({
            title,
            rootBotName,
            rootChatId: typeof body.rootChatId === 'string' ? body.rootChatId : undefined,
            rootChatTitle: typeof body.rootChatTitle === 'string' ? body.rootChatTitle : undefined,
            rootLastSaid: typeof body.rootLastSaid === 'string' ? body.rootLastSaid : undefined,
            rootLastActivityAt:
              typeof body.rootLastActivityAt === 'number' ? body.rootLastActivityAt : undefined
          })
          const nextSaved = await tx.saveState([nextCreated, ...current.trees], {
            ...current.prefs,
            activeTreeId: nextCreated.id
          })
          return { created: nextCreated, saved: nextSaved }
        })
        sendJson(res, 200, { ok: true, tree: created, state: attachLayouts(saved) })
        return
      }

      if (method === 'POST' && url.pathname === '/api/trees/demo') {
        const saved = await runSerializedWrite(async (tx) => {
          const current = await tx.loadState()
          const demos = buildDemoTrees()
          const existingIds = new Set(current.trees.map((t) => t.id))
          const uniqueDemos = demos.filter((d) => !existingIds.has(d.id))
          const mergedTrees = [...uniqueDemos, ...current.trees]
          const activeTreeId = uniqueDemos[0]?.id ?? demos[0].id
          return tx.saveState(mergedTrees, {
            ...current.prefs,
            activeTreeId
          })
        })
        sendJson(res, 200, { ok: true, state: attachLayouts(saved) })
        return
      }

      if (method === 'POST' && url.pathname === '/api/trees/rename') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const title = typeof body.title === 'string' ? body.title.trim() : ''
        const expectedRevision = parseOptionalRevision(body.expectedRevision)
        const baseTitle = typeof body.baseTitle === 'string' ? body.baseTitle : undefined
        const force = body.force === true
        if (!treeId || !title) {
          sendJson(res, 400, { ok: false, error: '缺少脉络 ID 或新名称' })
          return
        }
        const outcome = await runSerializedWrite(async (tx) => {
          const current = await tx.loadState()
          const idx = current.trees.findIndex((t) => t.id === treeId)
          const conflict = checkTreeTitleConflict({
            tree: idx >= 0 ? current.trees[idx] : undefined,
            treeId,
            currentRevision: normalizeRevision(current.revision),
            expectedRevision,
            baseTitle,
            desiredTitle: title,
            force
          })
          if (conflict) {
            return { conflict, latestState: current }
          }
          if (idx < 0) {
            return { notFound: true as const }
          }
          const nextTrees = current.trees.map((t) => (t.id === treeId ? renameTree(t, title) : t))
          const saved = await tx.saveState(nextTrees, current.prefs)
          return { saved }
        })
        if ('conflict' in outcome && outcome.conflict) {
          sendConflict(res, outcome.conflict, outcome.latestState)
          return
        }
        if ('notFound' in outcome && outcome.notFound) {
          sendJson(res, 404, { ok: false, error: '找不到对应的决策树' })
          return
        }
        sendJson(res, 200, { ok: true, state: attachLayouts(outcome.saved) })
        return
      }

      if (method === 'POST' && url.pathname === '/api/trees/delete') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const expectedRevision = parseOptionalRevision(body.expectedRevision)
        const baseTitle = typeof body.baseTitle === 'string' ? body.baseTitle : undefined
        const force = body.force === true
        const outcome = await runSerializedWrite(async (tx) => {
          const current = await tx.loadState()
          const existing = current.trees.find((t) => t.id === treeId)
          if (!existing) {
            return { saved: current }
          }
          const conflict = checkTreeTitleConflict({
            tree: existing,
            treeId,
            currentRevision: normalizeRevision(current.revision),
            expectedRevision,
            baseTitle,
            force,
            allowMissingTree: true
          })
          if (conflict) {
            return { conflict, latestState: current }
          }
          const nextTrees = current.trees.filter((t) => t.id !== treeId)
          const nextPrefs: UserPrefs = { ...current.prefs }
          if (nextPrefs.activeTreeId === treeId) {
            nextPrefs.activeTreeId = nextTrees[0]?.id
          }
          const saved = await tx.saveState(nextTrees, nextPrefs)
          return { saved }
        })
        if ('conflict' in outcome && outcome.conflict) {
          sendConflict(res, outcome.conflict, outcome.latestState)
          return
        }
        sendJson(res, 200, { ok: true, state: attachLayouts(outcome.saved) })
        return
      }

      if (method === 'POST' && url.pathname === '/api/nodes/add') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const parentId = typeof body.parentId === 'string' ? body.parentId : ''
        const title = typeof body.title === 'string' ? body.title.trim() : ''
        const role = normalizeBranchRole(body.role)
        const prompt = typeof body.prompt === 'string' ? body.prompt : ''
        const outcome = await runSerializedWrite(async (tx) => {
          const current = await tx.loadState()
          const idx = current.trees.findIndex((t) => t.id === treeId)
          if (idx < 0) {
            return { errorStatus: 404 as const, error: '找不到对应的决策树' }
          }
          const normalizedTree = normalizeTreeRoles(current.trees[idx])
          if (!normalizedTree.nodes[parentId]) {
            return { errorStatus: 404 as const, error: '找不到指定的父节点' }
          }
          const added = addChildNode(normalizedTree, parentId, { role, title, prompt })
          const nextTrees = [...current.trees]
          nextTrees[idx] = added.tree
          const saved = await tx.saveState(nextTrees, current.prefs)
          return { added, saved }
        })
        if ('errorStatus' in outcome && outcome.errorStatus) {
          sendJson(res, outcome.errorStatus, { ok: false, error: outcome.error })
          return
        }
        sendJson(res, 200, {
          ok: true,
          node: outcome.added.node,
          unlockedAncestorIds: outcome.added.unlockedAncestorIds,
          state: attachLayouts(outcome.saved)
        })
        return
      }

      if (method === 'POST' && url.pathname === '/api/nodes/add-batch') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const parentId = typeof body.parentId === 'string' ? body.parentId : ''
        const items = Array.isArray(body.items) ? (body.items as Array<Record<string, unknown>>) : []
        const outcome = await runSerializedWrite(async (tx) => {
          const current = await tx.loadState()
          const idx = current.trees.findIndex((t) => t.id === treeId)
          if (idx < 0) {
            return { errorStatus: 404 as const, error: '找不到对应的决策树' }
          }
          let updatedTree = normalizeTreeRoles(current.trees[idx])
          const targetParentId = parentId || updatedTree.rootId
          if (!updatedTree.nodes[targetParentId]) {
            return { errorStatus: 404 as const, error: '找不到指定的父节点' }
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
          const nextTrees = [...current.trees]
          nextTrees[idx] = updatedTree
          const saved = await tx.saveState(nextTrees, current.prefs)
          return {
            createdNodes,
            unlockedAncestorIds: Array.from(unlockedAncestorSet),
            saved
          }
        })
        if ('errorStatus' in outcome && outcome.errorStatus) {
          sendJson(res, outcome.errorStatus, { ok: false, error: outcome.error })
          return
        }
        sendJson(res, 200, {
          ok: true,
          nodes: outcome.createdNodes,
          unlockedAncestorIds: outcome.unlockedAncestorIds,
          state: attachLayouts(outcome.saved)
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
        const expectedRevision = parseOptionalRevision(body.expectedRevision)
        const baseFields = parseNodeFieldBaseline(body.baseFields)
        const force = body.force === true

        const patch: Parameters<typeof updateNode>[2] = {}
        const patchFieldKeys: Array<
          'title' | 'role' | 'prompt' | 'conclusion' | 'rejectReason' | 'chatClosed'
        > = []
        if (typeof patchRaw.title === 'string') {
          patch.title = patchRaw.title
          patchFieldKeys.push('title')
        }
        if (
          patchRaw.role === 'root' ||
          patchRaw.role === 'explore' ||
          patchRaw.role === 'decision' ||
          patchRaw.role === 'implement' ||
          patchRaw.role === 'option'
        ) {
          patch.role = normalizeNodeRole(patchRaw.role)
          patchFieldKeys.push('role')
        }
        if (typeof patchRaw.prompt === 'string') {
          patch.prompt = patchRaw.prompt
          patchFieldKeys.push('prompt')
        }
        if (typeof patchRaw.conclusion === 'string') {
          patch.conclusion = patchRaw.conclusion
          patchFieldKeys.push('conclusion')
        }
        if (typeof patchRaw.rejectReason === 'string') {
          patch.rejectReason = patchRaw.rejectReason
          patchFieldKeys.push('rejectReason')
        }
        if (typeof patchRaw.chatClosed === 'boolean') {
          patch.chatClosed = patchRaw.chatClosed
          patchFieldKeys.push('chatClosed')
        }

        const outcome = await runSerializedWrite(async (tx) => {
          const current = await tx.loadState()
          const idx = current.trees.findIndex((t) => t.id === treeId)
          const targetTree = idx >= 0 ? normalizeTreeRoles(current.trees[idx]) : undefined
          const conflict = checkNodeMutationConflict({
            tree: targetTree,
            treeId,
            nodeId,
            currentRevision: normalizeRevision(current.revision),
            expectedRevision,
            baseFields,
            desiredValues: patch,
            fieldsToCheck: patchFieldKeys.length > 0 ? patchFieldKeys : undefined,
            force
          })
          if (conflict) {
            return { conflict, latestState: current }
          }
          if (!targetTree) {
            return { errorStatus: 404 as const, error: '找不到对应的决策树' }
          }
          if (!targetTree.nodes[nodeId]) {
            return { errorStatus: 404 as const, error: '找不到对应的节点' }
          }

          const nextTrees = [...current.trees]
          nextTrees[idx] = updateNode(targetTree, nodeId, patch)
          const saved = await tx.saveState(nextTrees, current.prefs)
          return { saved }
        })
        if ('conflict' in outcome && outcome.conflict) {
          sendConflict(res, outcome.conflict, outcome.latestState)
          return
        }
        if ('errorStatus' in outcome && outcome.errorStatus) {
          sendJson(res, outcome.errorStatus, { ok: false, error: outcome.error })
          return
        }
        sendJson(res, 200, { ok: true, state: attachLayouts(outcome.saved) })
        return
      }

      const closeNodeChatAfterFinalize = async (params: {
        savedState: FullStatePayload
        treeId: string
        nodeId: string
        closeTarget?: { botName: string; chatId: string; alreadyClosed: boolean }
      }): Promise<{ savedState: FullStatePayload; closeResult?: NodeCloseChatResult }> => {
        if (!params.closeTarget) {
          return { savedState: params.savedState }
        }
        if (params.closeTarget.alreadyClosed) {
          return {
            savedState: params.savedState,
            closeResult: { closed: true, alreadyClosed: true }
          }
        }
        let closeResult: NodeCloseChatResult
        try {
          // Run potentially slow external CLI chat close strictly OUTSIDE the state write lock
          // so concurrent state writes are never blocked and heal-writes cannot deadlock.
          closeResult = await backend.closeChat(params.closeTarget.botName, params.closeTarget.chatId, {
            treeId: params.treeId,
            nodeId: params.nodeId
          })
        } catch (err) {
          return {
            savedState: params.savedState,
            closeResult: {
              closed: false,
              refused: false,
              reason: err instanceof Error ? err.message : String(err)
            }
          }
        }

        if (!closeResult.closed && !closeResult.chatId) {
          return { savedState: params.savedState, closeResult }
        }

        const patchedState = await runSerializedWrite(async (tx) => {
          const latest = await tx.loadState()
          const tIdx = latest.trees.findIndex((t) => t.id === params.treeId)
          if (tIdx < 0) return latest
          const liveTree = latest.trees[tIdx]
          const liveNode = liveTree.nodes[params.nodeId]
          if (!liveNode || liveNode.status === 'chatting' || liveNode.status === 'queued') {
            return latest
          }
          const nodePatch: Parameters<typeof updateNode>[2] = {}
          if (closeResult.chatId && liveNode.chatId !== closeResult.chatId) {
            nodePatch.chatId = closeResult.chatId
          }
          if (closeResult.closed && liveNode.chatClosed !== true) {
            nodePatch.chatClosed = true
          }
          if (Object.keys(nodePatch).length === 0) {
            return latest
          }
          const nextTrees = [...latest.trees]
          nextTrees[tIdx] = updateNode(liveTree, params.nodeId, nodePatch)
          return tx.saveState(nextTrees, latest.prefs, { skipCascadeDiff: true })
        })

        return { savedState: patchedState, closeResult }
      }

      if (method === 'POST' && url.pathname === '/api/nodes/decide') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const nodeId = typeof body.nodeId === 'string' ? body.nodeId : ''
        const conclusion = typeof body.conclusion === 'string' ? body.conclusion : ''
        const expectedRevision = parseOptionalRevision(body.expectedRevision)
        const baseFields = parseNodeFieldBaseline(body.baseFields)
        const force = body.force === true

        const phase1 = await runSerializedWrite(async (tx) => {
          const current = await tx.loadState()
          const closeChildChat =
            typeof body.closeChildChat === 'boolean'
              ? body.closeChildChat
              : Boolean(current.prefs.closeChildChatOnDecide)
          const idx = current.trees.findIndex((t) => t.id === treeId)
          const targetTree = idx >= 0 ? current.trees[idx] : undefined
          const conflict = checkNodeMutationConflict({
            tree: targetTree,
            treeId,
            nodeId,
            currentRevision: normalizeRevision(current.revision),
            expectedRevision,
            baseFields,
            desiredValues: { status: 'decided', conclusion },
            fieldsToCheck: ['status', 'conclusion', 'title'],
            force
          })
          if (conflict) {
            return { conflict, latestState: current }
          }
          if (!targetTree) {
            return { errorStatus: 404 as const, error: '找不到对应的决策树' }
          }
          if (!targetTree.nodes[nodeId]) {
            return { errorStatus: 404 as const, error: '找不到对应的节点' }
          }
          const finalizeCheck = validateNodeCanFinalize(targetTree, nodeId, 'decide')
          if (!finalizeCheck.allowed) {
            return {
              errorStatus: 400 as const,
              code: 'INCOMPLETE_CHILDREN' as const,
              error: finalizeCheck.message ?? '子节点尚未完成锁定',
              incompleteNodeIds: finalizeCheck.incompleteDescendants.map((n) => n.id)
            }
          }
          let nextTree: MindTree
          try {
            nextTree = decideNode(targetTree, nodeId, conclusion)
          } catch (err) {
            return {
              errorStatus: 400 as const,
              error: err instanceof Error ? err.message : String(err)
            }
          }
          const nextTrees = [...current.trees]
          nextTrees[idx] = nextTree
          const saved = await tx.saveState(nextTrees, current.prefs)
          const decidedNode = nextTree.nodes[nodeId]
          const closeTarget =
            closeChildChat &&
            decidedNode?.chatId &&
            getNodeSessionKind(decidedNode, nextTree) !== 'project' &&
            decidedNode.botName &&
            decidedNode.id !== nextTree.rootId
              ? {
                  botName: decidedNode.botName,
                  chatId: decidedNode.chatId,
                  alreadyClosed: decidedNode.chatClosed === true
                }
              : undefined
          return { saved, closeTarget }
        })

        if ('conflict' in phase1 && phase1.conflict) {
          sendConflict(res, phase1.conflict, phase1.latestState)
          return
        }
        if ('errorStatus' in phase1 && phase1.errorStatus) {
          sendJson(res, phase1.errorStatus, {
            ok: false,
            ...('code' in phase1 && phase1.code ? { code: phase1.code } : {}),
            error: phase1.error,
            ...('incompleteNodeIds' in phase1 && phase1.incompleteNodeIds
              ? { incompleteNodeIds: phase1.incompleteNodeIds }
              : {})
          })
          return
        }

        const finalized = await closeNodeChatAfterFinalize({
          savedState: phase1.saved,
          treeId,
          nodeId,
          closeTarget: phase1.closeTarget
        })
        sendJson(res, 200, {
          ok: true,
          closeResult: finalized.closeResult,
          state: attachLayouts(finalized.savedState)
        })
        return
      }

      if (method === 'POST' && url.pathname === '/api/nodes/reject') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const nodeId = typeof body.nodeId === 'string' ? body.nodeId : ''
        const rejectReason = typeof body.rejectReason === 'string' ? body.rejectReason : '暂不采用'
        const expectedRevision = parseOptionalRevision(body.expectedRevision)
        const baseFields = parseNodeFieldBaseline(body.baseFields)
        const force = body.force === true

        const phase1 = await runSerializedWrite(async (tx) => {
          const current = await tx.loadState()
          const closeChildChat =
            typeof body.closeChildChat === 'boolean'
              ? body.closeChildChat
              : Boolean(current.prefs.closeChildChatOnDecide)
          const idx = current.trees.findIndex((t) => t.id === treeId)
          const targetTree = idx >= 0 ? current.trees[idx] : undefined
          const conflict = checkNodeMutationConflict({
            tree: targetTree,
            treeId,
            nodeId,
            currentRevision: normalizeRevision(current.revision),
            expectedRevision,
            baseFields,
            desiredValues: { status: 'rejected', rejectReason },
            fieldsToCheck: ['status', 'rejectReason', 'title'],
            force
          })
          if (conflict) {
            return { conflict, latestState: current }
          }
          if (!targetTree) {
            return { errorStatus: 404 as const, error: '找不到对应的决策树' }
          }
          if (!targetTree.nodes[nodeId]) {
            return { errorStatus: 404 as const, error: '找不到对应的节点' }
          }
          const finalizeCheck = validateNodeCanFinalize(targetTree, nodeId, 'reject')
          if (!finalizeCheck.allowed) {
            return {
              errorStatus: 400 as const,
              code: 'INCOMPLETE_CHILDREN' as const,
              error: finalizeCheck.message ?? '子节点尚未完成锁定或否决',
              incompleteNodeIds: finalizeCheck.incompleteDescendants.map((n) => n.id)
            }
          }
          let nextTree: MindTree
          try {
            nextTree = rejectNode(targetTree, nodeId, rejectReason)
          } catch (err) {
            return {
              errorStatus: 400 as const,
              error: err instanceof Error ? err.message : String(err)
            }
          }
          const nextTrees = [...current.trees]
          nextTrees[idx] = nextTree
          const saved = await tx.saveState(nextTrees, current.prefs)
          const rejectedNode = nextTree.nodes[nodeId]
          const closeTarget =
            closeChildChat &&
            rejectedNode?.chatId &&
            getNodeSessionKind(rejectedNode, nextTree) !== 'project' &&
            rejectedNode.botName &&
            rejectedNode.id !== nextTree.rootId
              ? {
                  botName: rejectedNode.botName,
                  chatId: rejectedNode.chatId,
                  alreadyClosed: rejectedNode.chatClosed === true
                }
              : undefined
          return { saved, closeTarget }
        })

        if ('conflict' in phase1 && phase1.conflict) {
          sendConflict(res, phase1.conflict, phase1.latestState)
          return
        }
        if ('errorStatus' in phase1 && phase1.errorStatus) {
          sendJson(res, phase1.errorStatus, {
            ok: false,
            ...('code' in phase1 && phase1.code ? { code: phase1.code } : {}),
            error: phase1.error,
            ...('incompleteNodeIds' in phase1 && phase1.incompleteNodeIds
              ? { incompleteNodeIds: phase1.incompleteNodeIds }
              : {})
          })
          return
        }

        const finalized = await closeNodeChatAfterFinalize({
          savedState: phase1.saved,
          treeId,
          nodeId,
          closeTarget: phase1.closeTarget
        })
        sendJson(res, 200, {
          ok: true,
          closeResult: finalized.closeResult,
          state: attachLayouts(finalized.savedState)
        })
        return
      }

      if (method === 'POST' && url.pathname === '/api/nodes/reset-status') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId.trim() : ''
        const nodeId = typeof body.nodeId === 'string' ? body.nodeId.trim() : ''
        const expectedRevision = parseOptionalRevision(body.expectedRevision)
        const baseFields = parseNodeFieldBaseline(body.baseFields)
        const force = body.force === true
        if (!treeId || !nodeId) {
          sendJson(res, 400, { ok: false, error: '缺少 treeId 或 nodeId' })
          return
        }
        const outcome = await runSerializedWrite(async (tx) => {
          const current = await tx.loadState()
          const idx = current.trees.findIndex((t) => t.id === treeId)
          const targetTree = idx >= 0 ? current.trees[idx] : undefined
          const targetNode = targetTree?.nodes[nodeId]
          const desiredStatus = targetNode?.chatId?.trim() ? 'waiting' : 'todo'
          const conflict = checkNodeMutationConflict({
            tree: targetTree,
            treeId,
            nodeId,
            currentRevision: normalizeRevision(current.revision),
            expectedRevision,
            baseFields,
            desiredValues: { status: desiredStatus },
            fieldsToCheck: ['status'],
            force
          })
          if (conflict) {
            return { conflict, latestState: current }
          }
          if (!targetTree) {
            return { errorStatus: 404 as const, error: '找不到对应的决策树' }
          }
          if (!targetTree.nodes[nodeId]) {
            return { errorStatus: 404 as const, error: '找不到对应的节点' }
          }
          let nextTree: MindTree
          try {
            nextTree = resetNodeStatus(targetTree, nodeId)
          } catch (err) {
            return {
              errorStatus: 400 as const,
              error: err instanceof Error ? err.message : String(err)
            }
          }
          const nextTrees = [...current.trees]
          nextTrees[idx] = nextTree
          const saved = await tx.saveState(nextTrees, current.prefs)
          return { node: nextTree.nodes[nodeId], saved }
        })
        if ('conflict' in outcome && outcome.conflict) {
          sendConflict(res, outcome.conflict, outcome.latestState)
          return
        }
        if ('errorStatus' in outcome && outcome.errorStatus) {
          sendJson(res, outcome.errorStatus, { ok: false, error: outcome.error })
          return
        }
        sendJson(res, 200, {
          ok: true,
          node: outcome.node,
          state: attachLayouts(outcome.saved)
        })
        return
      }

      if (method === 'POST' && url.pathname === '/api/nodes/pending-conclusion') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId.trim() : ''
        const nodeId = typeof body.nodeId === 'string' ? body.nodeId.trim() : ''
        const action = body.action === 'accept' || body.action === 'dismiss' ? body.action : ''
        const expectedRevision = parseOptionalRevision(body.expectedRevision)
        const baseFields = parseNodeFieldBaseline(body.baseFields)
        const force = body.force === true
        if (!treeId || !nodeId || !action) {
          sendJson(res, 400, { ok: false, error: '缺少 treeId、nodeId 或有效的 action（accept/dismiss）' })
          return
        }
        const outcome = await runSerializedWrite(async (tx) => {
          const current = await tx.loadState()
          const idx = current.trees.findIndex((t) => t.id === treeId)
          const targetTree = idx >= 0 ? current.trees[idx] : undefined
          const conflict = checkNodeMutationConflict({
            tree: targetTree,
            treeId,
            nodeId,
            currentRevision: normalizeRevision(current.revision),
            expectedRevision,
            baseFields,
            fieldsToCheck:
              action === 'accept'
                ? ['conclusion', 'pendingAutoConclusion']
                : ['pendingAutoConclusion'],
            force
          })
          if (conflict) {
            return { conflict, latestState: current }
          }
          if (!targetTree) {
            return { errorStatus: 404 as const, error: '找不到对应的决策树' }
          }
          if (!targetTree.nodes[nodeId]) {
            return { errorStatus: 404 as const, error: '找不到对应的节点' }
          }
          const nextTree =
            action === 'accept'
              ? acceptPendingConclusion(targetTree, nodeId)
              : dismissPendingConclusion(targetTree, nodeId)
          let saved = current
          if (nextTree !== targetTree) {
            const nextTrees = [...current.trees]
            nextTrees[idx] = nextTree
            saved = await tx.saveState(nextTrees, current.prefs)
          }
          const latestTree = saved.trees.find((t) => t.id === treeId) ?? nextTree
          return { node: latestTree.nodes[nodeId], saved }
        })
        if ('conflict' in outcome && outcome.conflict) {
          sendConflict(res, outcome.conflict, outcome.latestState)
          return
        }
        if ('errorStatus' in outcome && outcome.errorStatus) {
          sendJson(res, outcome.errorStatus, { ok: false, error: outcome.error })
          return
        }
        sendJson(res, 200, {
          ok: true,
          action,
          node: outcome.node,
          state: attachLayouts(outcome.saved)
        })
        return
      }

      if (method === 'POST' && url.pathname === '/api/nodes/delete') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const nodeId = typeof body.nodeId === 'string' ? body.nodeId : ''
        const expectedRevision = parseOptionalRevision(body.expectedRevision)
        const baseFields = parseNodeFieldBaseline(body.baseFields)
        const force = body.force === true
        const outcome = await runSerializedWrite(async (tx) => {
          const current = await tx.loadState()
          const idx = current.trees.findIndex((t) => t.id === treeId)
          if (idx < 0) {
            return { errorStatus: 404 as const, error: '找不到对应的决策树' }
          }
          const targetTree = current.trees[idx]
          if (!targetTree.nodes[nodeId]) {
            // Node already deleted concurrently -> idempotent success so deletion can never lock up
            return { saved: current }
          }
          const conflict = checkNodeMutationConflict({
            tree: targetTree,
            treeId,
            nodeId,
            currentRevision: normalizeRevision(current.revision),
            expectedRevision,
            baseFields,
            fieldsToCheck: ['title', 'status', 'conclusion'],
            force,
            allowMissingNode: true
          })
          if (conflict) {
            return { conflict, latestState: current }
          }
          const nextTrees = [...current.trees]
          nextTrees[idx] = deleteNodeSubtree(targetTree, nodeId)
          const saved = await tx.saveState(nextTrees, current.prefs)
          return { saved }
        })
        if ('conflict' in outcome && outcome.conflict) {
          sendConflict(res, outcome.conflict, outcome.latestState)
          return
        }
        if ('errorStatus' in outcome && outcome.errorStatus) {
          sendJson(res, outcome.errorStatus, { ok: false, error: outcome.error })
          return
        }
        sendJson(res, 200, { ok: true, state: attachLayouts(outcome.saved) })
        return
      }

      if (method === 'POST' && url.pathname === '/api/nodes/reparent') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId.trim() : ''
        const nodeId = typeof body.nodeId === 'string' ? body.nodeId.trim() : ''
        const newParentId = typeof body.newParentId === 'string' ? body.newParentId.trim() : ''
        const expectedRevision = parseOptionalRevision(body.expectedRevision)
        const baseFields = parseNodeFieldBaseline(body.baseFields)
        const force = body.force === true
        if (!treeId || !nodeId || !newParentId) {
          sendJson(res, 400, { ok: false, error: '缺少 treeId、nodeId 或 newParentId' })
          return
        }
        const outcome = await runSerializedWrite(async (tx) => {
          const current = await tx.loadState()
          const idx = current.trees.findIndex((t) => t.id === treeId)
          const targetTree = idx >= 0 ? current.trees[idx] : undefined
          const conflict = checkNodeMutationConflict({
            tree: targetTree,
            treeId,
            nodeId,
            currentRevision: normalizeRevision(current.revision),
            expectedRevision,
            baseFields,
            desiredValues: { parentId: newParentId },
            fieldsToCheck: ['parentId'],
            force
          })
          if (conflict) {
            return { conflict, latestState: current }
          }
          if (!targetTree) {
            return { errorStatus: 404 as const, error: '找不到对应的决策树' }
          }
          let nextTree: MindTree
          try {
            nextTree = reparentNode(targetTree, nodeId, newParentId)
          } catch (err) {
            return {
              errorStatus: 400 as const,
              error: err instanceof Error ? err.message : String(err)
            }
          }
          if (nextTree === targetTree) {
            return { changed: false, saved: current }
          }
          const nextTrees = [...current.trees]
          nextTrees[idx] = nextTree
          const saved = await tx.saveState(nextTrees, current.prefs)
          return { changed: true, saved }
        })
        if ('conflict' in outcome && outcome.conflict) {
          sendConflict(res, outcome.conflict, outcome.latestState)
          return
        }
        if ('errorStatus' in outcome && outcome.errorStatus) {
          sendJson(res, outcome.errorStatus, { ok: false, error: outcome.error })
          return
        }
        sendJson(res, 200, { ok: true, changed: outcome.changed, state: attachLayouts(outcome.saved) })
        return
      }

      if (method === 'POST' && url.pathname === '/api/nodes/rebind-session') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId.trim() : ''
        const nodeId = typeof body.nodeId === 'string' ? body.nodeId.trim() : ''
        if (!treeId || !nodeId) {
          sendJson(res, 400, { ok: false, error: '缺少 treeId 或 nodeId' })
          return
        }
        if (!isValidChatId(body.sessionId)) {
          sendJson(res, 400, { ok: false, error: '请选择有效的项目会话' })
          return
        }
        const projectSession = parseProjectSessionRefInput(body.projectSession)
        if (!projectSession) {
          sendJson(res, 400, { ok: false, error: '缺少有效的项目会话工作区信息' })
          return
        }
        const cleanSessionId = normalizeChatId(body.sessionId)
        const chatTitle =
          typeof body.chatTitle === 'string' && body.chatTitle.trim()
            ? body.chatTitle.trim()
            : undefined
        const lastSaid =
          typeof body.lastSaid === 'string' && body.lastSaid.trim()
            ? body.lastSaid.trim()
            : undefined
        const lastActivityAt =
          typeof body.lastActivityAt === 'number' && Number.isFinite(body.lastActivityAt)
            ? body.lastActivityAt
            : undefined

        if (backend.rebindNodeSession) {
          const rebound = await backend.rebindNodeSession({
            treeId,
            nodeId,
            sessionId: cleanSessionId,
            projectSession,
            ...(chatTitle ? { chatTitle } : {}),
            ...(lastSaid ? { lastSaid } : {}),
            ...(lastActivityAt ? { lastActivityAt } : {})
          })
          const state = await backend.loadState()
          sendJson(res, 200, { ok: true, tree: rebound.tree, state: attachLayouts(state) })
          return
        }

        const current = await backend.loadState()
        const idx = current.trees.findIndex((t) => t.id === treeId)
        if (idx < 0) {
          sendJson(res, 404, { ok: false, error: '找不到对应的决策树' })
          return
        }
        const targetTree = current.trees[idx]
        const targetNode = targetTree.nodes[nodeId]
        if (!targetNode) {
          sendJson(res, 404, { ok: false, error: '找不到对应的节点' })
          return
        }
        const nextStatus =
          nodeId === targetTree.rootId
            ? targetNode.status
            : targetNode.status === 'chatting' || targetNode.status === 'todo'
              ? 'waiting'
              : targetNode.status
        const updatedTree = updateNode(targetTree, nodeId, {
          sessionKind: 'project',
          projectSession,
          botName: undefined,
          botId: undefined,
          chatId: cleanSessionId,
          ...(chatTitle ? { chatTitle } : {}),
          ...(lastSaid ? { lastSaid } : {}),
          ...(lastActivityAt ? { lastActivityAt } : {}),
          chatClosed: false,
          status: nextStatus,
          dispatchBaselineVersion: undefined,
          projectNeedsInput: undefined,
          sessionDisconnected: undefined,
          sessionDisconnectedReason: undefined
        })
        const nextTrees = [...current.trees]
        nextTrees[idx] = updatedTree
        const saved = await backend.saveState(nextTrees, current.prefs)
        sendJson(res, 200, { ok: true, tree: updatedTree, state: attachLayouts(saved) })
        return
      }

      if (method === 'GET' && url.pathname === '/api/bots') {
        const bots = await backend.listBots()
        sendJson(res, 200, { ok: true, bots })
        return
      }

      if (method === 'GET' && url.pathname === '/api/project-sessions') {
        const scope = url.searchParams.get('scope') ?? 'local'
        const page = backend.listProjectSessionPage
          ? await backend.listProjectSessionPage(scope)
          : { sessions: await backend.listProjectSessions?.() ?? [] }
        sendJson(res, 200, { ok: true, ...page })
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
        let sessionKind: SessionKind | undefined =
          body.sessionKind === 'project' || body.sessionKind === 'bot'
            ? body.sessionKind
            : undefined

        if (!sessionKind && !botName && treeId && nodeId) {
          const current = await backend.loadState()
          const targetTree = current.trees.find((t) => t.id === treeId)
          const targetNode = targetTree?.nodes[nodeId]
          if (targetTree && targetNode && getNodeSessionKind(targetNode, targetTree) === 'project') {
            sessionKind = 'project'
          }
        }

        if (!chatId || (sessionKind !== 'project' && !botName)) {
          sendJson(res, 400, { ok: false, error: '缺少 botName 或 chatId' })
          return
        }
        const openResult = await backend.openChat(botName, chatId, body.focus !== false, {
          ...(treeId ? { treeId } : {}),
          ...(nodeId ? { nodeId } : {}),
          ...(sessionKind ? { sessionKind } : {})
        })
        const metaFields = {
          ...(openResult?.chatId ? { chatId: openResult.chatId } : {}),
          ...(openResult?.healed ? { healed: true } : {}),
          ...(openResult?.mode ? { mode: openResult.mode } : {}),
          ...(openResult?.title ? { title: openResult.title } : {}),
          ...(openResult?.workspaceName ? { workspaceName: openResult.workspaceName } : {}),
          ...(openResult?.message ? { message: openResult.message } : {})
        }
        if (openResult && (openResult.healed || openResult.stateUpdated)) {
          const state = await backend.loadState()
          sendJson(res, 200, {
            ok: true,
            ...metaFields,
            state: attachLayouts(state)
          })
          return
        }
        sendJson(res, 200, { ok: true, ...metaFields })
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
        const parsedTarget = parseDispatchTargetInput(body.target)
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
        const targetNode = tree.nodes[nodeId]
        const isFollowUp =
          explicitMode === 'followup' ||
          (explicitMode !== 'initial' && followUpInstruction !== undefined)
        const followUpKind: SessionKind | undefined =
          parsedTarget?.kind === 'project'
            ? 'project'
            : parsedTarget?.kind === 'bot'
              ? 'bot'
              : targetNode
                ? getNodeSessionKind(targetNode, tree)
                : undefined
        const initialPromptTarget =
          parsedTarget?.kind === 'project'
            ? {
                kind: 'project' as const,
                targetLabel: formatProjectSessionLocation(parsedTarget.projectSession),
                projectSession: parsedTarget.projectSession
              }
            : parsedTarget?.kind === 'bot'
              ? parsedTarget.botName
              : targetBotName
        const payload = isFollowUp
          ? buildFollowUpDispatchPayload(tree, nodeId, {
              targetBotName: parsedTarget?.kind === 'bot' ? parsedTarget.botName : targetBotName,
              ...(followUpKind ? { targetKind: followUpKind } : {}),
              referenceNodeIds,
              followUpInstruction
            })
          : buildDispatchPayload(tree, nodeId, initialPromptTarget, referenceNodeIds)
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
        const parsedTarget = parseDispatchTargetInput(body.target)
        if (parsedTarget === null) {
          sendJson(res, 400, { ok: false, error: '无效的派发目标参数' })
          return
        }
        const referenceNodeIds = Array.isArray(body.referenceNodeIds)
          ? body.referenceNodeIds.filter((id): id is string => typeof id === 'string')
          : undefined
        const followUpInstruction =
          typeof body.followUpInstruction === 'string' ? body.followUpInstruction : undefined
        const dispatchOpts =
          followUpInstruction !== undefined || parsedTarget !== undefined
            ? {
                ...(followUpInstruction !== undefined ? { followUpInstruction } : {}),
                ...(parsedTarget !== undefined ? { target: parsedTarget } : {})
              }
            : undefined
        const result = dispatchOpts
          ? await backend.dispatchNodes(treeId, nodeIds, targetBotName, referenceNodeIds, dispatchOpts)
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
        const includeRemoteRootTreeId =
          typeof body.includeRemoteRootTreeId === 'string' && body.includeRemoteRootTreeId.trim()
            ? body.includeRemoteRootTreeId.trim()
            : undefined
        const result = includeRemoteRootTreeId
          ? await backend.refreshChatting(treeId, { includeRemoteRootTreeId })
          : await backend.refreshChatting(treeId)
        const state = await backend.loadState()
        sendJson(res, 200, { ok: true, ...result, state: attachLayouts(state) })
        return
      }

      if (method === 'POST' && url.pathname === '/api/distill') {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const nodeId = typeof body.nodeId === 'string' ? body.nodeId : ''
        const result = await backend.distillConclusion(treeId, nodeId)
        const saved = await runSerializedWrite(async (tx) => {
          const current = await tx.loadState()
          const idx = current.trees.findIndex((t) => t.id === treeId)
          if (idx >= 0 && current.trees[idx].nodes[nodeId]) {
            const existingNode = current.trees[idx].nodes[nodeId]
            const cleanConclusion = result.conclusion.trim()
            const alreadySynced =
              existingNode.conclusion.trim() === cleanConclusion &&
              existingNode.distillMeta?.lastAutoText?.trim() === cleanConclusion &&
              !existingNode.distillMeta?.pendingAutoConclusion &&
              existingNode.distillMeta?.status !== 'error' &&
              existingNode.distillMeta?.status !== 'distilling'
            if (cleanConclusion && !alreadySynced) {
              const nextTrees = [...current.trees]
              nextTrees[idx] = applyManualDistillResult(current.trees[idx], nodeId, {
                conclusion: cleanConclusion,
                subtreeSourceVersion: computeSubtreeSourceVersion(current.trees[idx], nodeId),
                lastSaid: result.lastSaid || existingNode.lastSaid
              })
              return tx.saveState(nextTrees, current.prefs)
            }
          }
          return current
        })
        sendJson(res, 200, { ok: true, ...result, state: attachLayouts(saved) })
        return
      }

      if (method === 'GET' && url.pathname === '/api/main-plan/external-chats') {
        const botName = url.searchParams.get('botName')?.trim()
        const project = url.searchParams.get('sessionKind') === 'project'
        if (!botName && !project) { sendJson(res, 200, { ok: true, bots: await backend.listBots() }); return }
        const current = await backend.loadState()
        const tree = current.trees.find((entry) => entry.id === url.searchParams.get('treeId'))
        // The external-chat picker is local. A paired node with the same ID does not occupy it.
        const used = new Set(tree ? Object.values(tree.nodes)
          .filter((node) => !nodeEnvironment(node, tree))
          .map((node) => node.chatId || (node.id === tree.rootId ? tree.rootChatId : undefined))
          .filter(Boolean).map((id) => normalizeChatId(String(id))) : [])
        if (project) {
          const sessions = backend.listProjectSessions ? await backend.listProjectSessions() : []
          const chats = sessions.filter((session) => !used.has(normalizeChatId(session.sessionId))).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 40).map((session) => ({ id: session.sessionId, title: `💻 ${session.title || formatProjectSessionLocation(session) || '项目会话'}`, closed: session.sleeping, lastActivityAt: session.updatedAt }))
          sendJson(res, 200, { ok: true, sessionKind: 'project', chats })
          return
        }
        const chats = (await backend.listChats(botName!, true)).filter((chat) => !used.has(normalizeChatId(chat.id))).sort((a, b) => b.lastActivityAt - a.lastActivityAt).slice(0, 40).map(({ id, title, closed, lastActivityAt }) => ({ id, title, closed, lastActivityAt }))
        sendJson(res, 200, { ok: true, botName, chats })
        return
      }

      if (method === 'POST' && url.pathname.startsWith('/api/main-plan/')) {
        const body = await readJsonBody(req)
        const treeId = typeof body.treeId === 'string' ? body.treeId : ''
        const text = (key: string) => typeof body[key] === 'string' ? body[key] as string : ''
        const ids = (key: string) => Array.isArray(body[key]) ? (body[key] as unknown[]).filter((id): id is string => typeof id === 'string') : []
        const externalChats: PlanChatReference[] = Array.isArray(body.externalChats) ? body.externalChats.map((ref: unknown) => {
          if (!ref || typeof ref !== 'object' || typeof (ref as Record<string, unknown>).chatId !== 'string') throw new MainPlanInputError('树外会话选择无效。')
          const obj = ref as Record<string, unknown>
          return { chatId: obj.chatId as string, botName: typeof obj.botName === 'string' ? obj.botName : undefined, title: typeof obj.title === 'string' ? obj.title : undefined }
        }) : []
        if (url.pathname === '/api/main-plan/save') {
          if (!backend.saveMainPlan) throw new MainPlanInputError('当前后台不支持主线方案，请更新插件。')
          const result = await backend.saveMainPlan({ treeId, body: text('body'), summary: text('summary'), expectedRevision: body.expectedRevision as number })
          sendJson(res, 200, { ok: true, ...result, state: attachLayouts(await backend.loadState()) })
          return
        }
        if (url.pathname === '/api/main-plan/suggestions') {
          if (!backend.generateMainPlanSuggestions) throw new MainPlanInputError('当前后台不支持增量建议。')
          const sources: PlanSourceSelection[] = Array.isArray(body.sources) ? body.sources.map((source: unknown) => {
            if (!source || typeof source !== 'object' || typeof (source as Record<string, unknown>).nodeId !== 'string') throw new MainPlanInputError('节点素材选择无效。')
            const obj = source as Record<string, unknown>
            return { nodeId: obj.nodeId as string, readChat: obj.readChat === true }
          }) : []
          const result = await backend.generateMainPlanSuggestions({ treeId, body: text('body'), sources, externalChats })
          sendJson(res, 200, { ok: true, ...result })
          return
        }
        if (url.pathname === '/api/main-plan/summary') {
          if (!backend.summarizeMainPlan) throw new MainPlanInputError('当前后台不支持生成摘要。')
          sendJson(res, 200, { ok: true, ...await backend.summarizeMainPlan(text('body')) })
          return
        }
        if (url.pathname === '/api/main-plan/adopt') {
          const suggestions = parsePlanSuggestions(JSON.stringify(body.suggestions ?? []))
          const resultBody = adoptPlanSuggestions(text('body'), suggestions, ids('selectedIds'))
          sendJson(res, 200, { ok: true, body: resultBody })
          return
        }
        if (url.pathname === '/api/main-plan/execution/preview' || url.pathname === '/api/main-plan/execution/send') {
          const input: MainExecutionInput = { treeId, targetBotName: text('targetBotName'), includePlan: body.includePlan !== false, nodeIds: ids('nodeIds'), chatNodeIds: ids('chatNodeIds'), externalChats, includeAutoConclusion: body.includeAutoConclusion === true, instruction: text('instruction'), expectedRevision: typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined }
          if (url.pathname.endsWith('/preview')) {
            const current = await backend.loadState()
            const tree = current.trees.find((entry) => entry.id === treeId)
            if (!tree) throw new MainPlanInputError('找不到对应的决策树。')
            sendJson(res, 200, { ok: true, ...buildMainExecutionPayload(tree, input) })
          } else {
            if (!backend.sendMainExecution) throw new MainPlanInputError('当前后台不支持发回主线执行。')
            const result = await backend.sendMainExecution({ ...input, expectedBody: text('expectedBody') })
            sendJson(res, 200, { ok: true, ...result, state: attachLayouts(await backend.loadState()) })
          }
          return
        }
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
      if (isWriteConflictError<FullStatePayload>(error)) {
        if (!res.headersSent) {
          sendConflict(res, error.conflict, error.state)
        }
        return
      }
      const msg = error instanceof Error ? error.message : String(error)
      backend.log?.(`MainView HTTP 请求异常：${msg}`)
      if (!res.headersSent) {
        if (error instanceof MainPlanConflict) sendJson(res, 409, { ok: false, error: msg, code: error.code, currentRevision: error.currentRevision })
        else if (error instanceof MainPlanInputError) sendJson(res, 400, { ok: false, error: msg, code: error.code })
        else sendJson(res, 500, { ok: false, error: msg })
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
