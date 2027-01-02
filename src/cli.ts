import { execFile as execFileCb } from 'node:child_process'
import { accessSync, constants as fsConstants, statSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { sanitizeChatHistoryMessage } from './core/distill.ts'
import {
  BRANCH_ROLE_ORDER,
  getRoleMeta,
  isProjectEnvironment,
  isValidChatId,
  normalizeChatId,
  ROLE_META,
  type AgentSessionInspection,
  type AgentSessionPlace,
  type BotChatInfo,
  type BotInfo,
  type BotItemLinkInfo,
  type ChatAutomationInfo,
  type ChatHistoryMessage,
  type ChatHistoryResult,
  type ChatRuntimeState,
  type MindNode,
  type MindTree,
  type ProjectEnvironment,
  type ProjectSessionPage,
  type ProjectSessionInfo,
  type ProjectSessionSnapshot,
  type ProjectSessionSurface,
  type WaitingBotItemInfo,
  type WorktreeAgentInfo
} from './core/types.ts'

const execFileAsync = promisify(execFileCb)

export interface ExecFileResult {
  stdout: string
  stderr: string
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv; windowsHide?: boolean }
) => Promise<ExecFileResult>

export interface SendNewChatResult {
  chatId?: string
  chatTitle: string
  raw: unknown
}

export interface ActiveWorktreeInfo {
  worktreeId: string
  selector: string
  displayName?: string
  repoName?: string
  branch?: string
  workspaceKind?: string
  botName?: string
  botHome?: boolean
  hostId?: string
  environmentId?: string
  environmentName?: string
  isActive?: boolean
  isArchived?: boolean
  isPairedServer?: boolean
}

export interface WorktreeRuntimeSnapshot {
  worktrees: ActiveWorktreeInfo[]
  runtimeByChatId: Record<string, ChatRuntimeState>
  projectSnapshotsBySessionId: Record<string, ProjectSessionSnapshot>
}

export const PAIRED_SERVER_BROWSER_ERR_RE =
  /配对服务器|paired server|server['’]s browser tabs|该服务器的浏览器标签页/i

export function isPairedServerBrowserError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return PAIRED_SERVER_BROWSER_ERR_RE.test(msg)
}

export function isPairedServerWorktree(info: {
  hostId?: string | null
  environmentId?: string | null
  addressEnvironment?: string | null
}): boolean {
  const envId = info.environmentId?.trim() || ''
  if (envId && envId !== 'local') return true

  const addrEnv = info.addressEnvironment?.trim() || ''
  if (addrEnv && addrEnv !== 'local') return true

  const hostId = info.hostId?.trim() || ''
  if (!hostId || hostId === 'local') return false
  // SSH targets run through the local desktop runtime (no --environment flag);
  // paired servers and WSL hosts use non-local hostIds such as runtime:/wsl:/relayed-wsl:.
  if (hostId.startsWith('ssh:')) return false
  return true
}

export function isLocalDesktopWorktree(
  info: Pick<ActiveWorktreeInfo, 'hostId' | 'environmentId' | 'isPairedServer'>
): boolean {
  if (info.isPairedServer) return false
  const envId = info.environmentId?.trim() || ''
  if (envId && envId !== 'local') return false
  const hostId = info.hostId?.trim() || ''
  if (hostId && hostId !== 'local') return false
  return true
}

export function rankLocalFallbackWorktrees(
  worktrees: readonly ActiveWorktreeInfo[],
  preferred?: string | { preferredBotName?: string; preferredWorktreeId?: string }
): ActiveWorktreeInfo[] {
  const cleanPreferredBot =
    typeof preferred === 'string'
      ? preferred.trim()
      : preferred?.preferredBotName?.trim() || ''
  const cleanPreferredWorktreeId =
    typeof preferred === 'object' && preferred !== null
      ? preferred.preferredWorktreeId?.trim() || ''
      : ''
  const localOnly = worktrees.filter((w) => !w.isArchived && isLocalDesktopWorktree(w))
  const tierOf = (w: ActiveWorktreeInfo): number => {
    if (cleanPreferredWorktreeId && w.worktreeId === cleanPreferredWorktreeId) {
      return 0
    }
    if (
      cleanPreferredBot &&
      (w.botName === cleanPreferredBot ||
        (w.worktreeId.startsWith('folder:') && w.displayName === cleanPreferredBot))
    ) {
      return 0
    }
    if (w.botName) return 1
    if (!w.worktreeId.startsWith('folder:')) return 2
    return 3
  }
  return localOnly
    .map((w, idx) => ({ w, idx, tier: tierOf(w) }))
    .sort((a, b) => (a.tier !== b.tier ? a.tier - b.tier : a.idx - b.idx))
    .map((item) => item.w)
}

export interface BrowserTabInfo {
  browserPageId: string
  index: number
  url: string
  title: string
  active: boolean
  worktreeId?: string
  loaded?: boolean
}

export interface CloseChatResult {
  closed: boolean
  alreadyClosed?: boolean
  refused?: boolean
  reason?: string
}

export interface OrcaCli {
  listBots(): Promise<BotInfo[]>
  listChats(botName: string, includeClosed?: boolean): Promise<BotChatInfo[]>
  listChatRuntimeStates?(): Promise<Record<string, ChatRuntimeState>>
  listWorktreeRuntimeSnapshot?(environment?: ProjectEnvironment): Promise<{
    runtimeByChatId: Record<string, ChatRuntimeState>
    projectSnapshotsBySessionId: Record<string, ProjectSessionSnapshot>
  }>
  listProjectSessions?(environment?: ProjectEnvironment): Promise<ProjectSessionInfo[]>
  listProjectEnvironments?(): Promise<ProjectEnvironment[]>
  inspectAgentSession?(sessionId: string, environment?: ProjectEnvironment): Promise<AgentSessionInspection>
  sendToProjectSession?(
    sessionId: string,
    subject: string,
    body: string,
    options?: { terminalHandle?: string; environment?: ProjectEnvironment }
  ): Promise<{ raw: unknown; recipient: string }>
  switchTerminal?(terminalHandle: string): Promise<{ navigated: boolean }>
  listAutomations?(): Promise<ChatAutomationInfo[]>
  listWaitingBotItems?(botName: string): Promise<WaitingBotItemInfo[]>
  readChatHistory?(
    chatId: string,
    options?: { limit?: number; maxChars?: number; environment?: ProjectEnvironment }
  ): Promise<ChatHistoryResult>
  openChat(botName: string, chatId: string, focus?: boolean): Promise<void>
  closeChat(botName: string, chatId: string): Promise<CloseChatResult>
  sendToNewChat(botName: string, subject: string, body: string): Promise<SendNewChatResult>
  sendToExistingChat(
    botName: string,
    chatId: string,
    subject: string,
    body: string
  ): Promise<{ raw: unknown }>
  getActiveWorktree(): Promise<ActiveWorktreeInfo | null>
  listWorktrees?(options?: { environment?: string }): Promise<ActiveWorktreeInfo[]>
  activateWorktree?(worktreeId: string): Promise<boolean>
  listBrowserTabs(worktreeSelector?: string): Promise<BrowserTabInfo[]>
  createBrowserTab(
    url: string,
    options?: { worktreeSelector?: string; focus?: boolean; fallbackToActive?: boolean }
  ): Promise<{ browserPageId?: string }>
  switchBrowserTab(
    pageId: string,
    options?: { worktreeSelector?: string; focus?: boolean }
  ): Promise<void>
  navigateBrowserTab(
    pageId: string,
    url: string,
    options?: { worktreeSelector?: string }
  ): Promise<void>
}

const DEFAULT_TIMEOUT_MS = 25_000
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024
export const MINDTREE_SENDER_HANDLE = 'plugin:mindtree'

function sanitizeSubject(subject: string): string {
  return subject.replace(/[\r\n]+/g, ' ').trim().slice(0, 140) || '脉络任务'
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export interface ResolveOrcaBinaryOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  execPath?: string
  homedir?: string
  exists?: (filePath: string) => boolean
}

export interface BuildAugmentedEnvOptions {
  platform?: NodeJS.Platform
  execPath?: string
  homedir?: string
}

function normalizeEnvPathValue(raw: string | undefined): string {
  if (typeof raw !== 'string') return ''
  let value = raw.trim()
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    value = value.slice(1, -1).trim()
  }
  return value
}

function getEnvVar(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform
): string | undefined {
  if (env[key] !== undefined) return env[key]
  if (platform !== 'win32') return undefined
  const target = key.toLowerCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target && v !== undefined) return v
  }
  return undefined
}

function defaultExecutableFileExists(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const mode = platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK
    accessSync(filePath, mode)
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function normalizePathDedupKey(entry: string, isWin: boolean): string {
  if (!isWin) return entry
  const trimmed = entry.trim()
  // Strip trailing backslashes except drive roots like `C:\`
  const withoutTrailing = /^[A-Za-z]:\\+$/.test(trimmed)
    ? `${trimmed.slice(0, 2)}\\`
    : trimmed.replace(/\\+$/, '')
  return withoutTrailing.toLowerCase()
}

export function resolveOrcaBinary(options?: ResolveOrcaBinaryOptions): string {
  const platform = options?.platform ?? process.platform
  const isWin = platform === 'win32'
  const pathApi = isWin ? path.win32 : path.posix
  const env = options?.env ?? process.env
  const exists = options?.exists ?? ((filePath: string) => defaultExecutableFileExists(filePath, platform))

  const fromPath = normalizeEnvPathValue(getEnvVar(env, 'ORCA_CLI_PATH', platform))
  if (fromPath) return fromPath

  const fromCommand = normalizeEnvPathValue(getEnvVar(env, 'ORCA_CLI_COMMAND', platform))
  if (fromCommand) {
    if (!isWin) return fromCommand
    // On Windows, a bare `orca` / `orca.exe` risks resolving to Electron's `Orca.exe`
    // in the app root directory; keep probing concrete `resources\bin\orca.exe` candidates first.
    if (!/^orca(?:\.exe)?$/i.test(fromCommand)) {
      if (!/\.exe$/i.test(fromCommand) && exists(`${fromCommand}.exe`)) {
        return `${fromCommand}.exe`
      }
      return fromCommand
    }
  }

  const execPath = normalizeEnvPathValue(
    options?.execPath !== undefined
      ? options.execPath
      : platform === process.platform
        ? process.execPath
        : ''
  )
  const homedir = normalizeEnvPathValue(
    options?.homedir !== undefined
      ? options.homedir
      : isWin
        ? getEnvVar(env, 'USERPROFILE', platform) ?? (platform === process.platform ? os.homedir() : '')
        : platform === process.platform
          ? os.homedir()
          : ''
  )
  const binDir = normalizeEnvPathValue(getEnvVar(env, 'ORCA_CLI_BIN_DIR', platform))

  const rawCandidates: string[] = []
  if (isWin) {
    if (binDir) {
      rawCandidates.push(pathApi.join(binDir, 'orca.exe'))
    }
    if (execPath) {
      rawCandidates.push(pathApi.join(pathApi.dirname(execPath), 'resources', 'bin', 'orca.exe'))
    }
    const localAppData = normalizeEnvPathValue(getEnvVar(env, 'LOCALAPPDATA', platform))
    if (localAppData) {
      rawCandidates.push(pathApi.join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'))
    }
    if (homedir) {
      rawCandidates.push(
        pathApi.join(homedir, 'AppData', 'Local', 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
      )
    }
    const programFiles = normalizeEnvPathValue(getEnvVar(env, 'PROGRAMFILES', platform))
    if (programFiles) {
      rawCandidates.push(pathApi.join(programFiles, 'Orca', 'resources', 'bin', 'orca.exe'))
    }
    const programFilesX86 = normalizeEnvPathValue(getEnvVar(env, 'PROGRAMFILES(X86)', platform))
    if (programFilesX86) {
      rawCandidates.push(pathApi.join(programFilesX86, 'Orca', 'resources', 'bin', 'orca.exe'))
    }
  } else {
    if (binDir) {
      rawCandidates.push(pathApi.join(binDir, 'orca'))
    }
    rawCandidates.push('/Applications/Orca.app/Contents/Resources/bin/orca')
    if (homedir) {
      rawCandidates.push(
        pathApi.join(homedir, 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca')
      )
    }
    rawCandidates.push('/usr/local/bin/orca', '/opt/homebrew/bin/orca')
    if (homedir) {
      rawCandidates.push(pathApi.join(homedir, '.local', 'bin', 'orca'))
    }
  }

  const seen = new Set<string>()
  for (const candidate of rawCandidates) {
    const key = normalizePathDedupKey(candidate, isWin)
    if (!key || seen.has(key)) continue
    seen.add(key)
    if (exists(candidate)) {
      return candidate
    }
  }
  return 'orca'
}

export function buildAugmentedEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options?: BuildAugmentedEnvOptions
): NodeJS.ProcessEnv {
  const platform = options?.platform ?? process.platform
  const isWin = platform === 'win32'
  const pathApi = isWin ? path.win32 : path.posix
  const delimiter = isWin ? ';' : ':'

  const execPath = normalizeEnvPathValue(
    options?.execPath !== undefined
      ? options.execPath
      : platform === process.platform
        ? process.execPath
        : ''
  )
  const homedir = normalizeEnvPathValue(
    options?.homedir !== undefined
      ? options.homedir
      : isWin
        ? getEnvVar(baseEnv, 'USERPROFILE', platform) ??
          (platform === process.platform ? os.homedir() : '')
        : platform === process.platform
          ? os.homedir()
          : ''
  )
  const binDir = normalizeEnvPathValue(getEnvVar(baseEnv, 'ORCA_CLI_BIN_DIR', platform))

  const env: NodeJS.ProcessEnv = { ...baseEnv }

  // Strip ELECTRON_RUN_AS_NODE inherited from the Electron plugin worker so spawned
  // child binaries are never forced into Node script execution mode.
  if (isWin) {
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'electron_run_as_node') {
        delete env[key]
      }
    }
  } else {
    delete env.ELECTRON_RUN_AS_NODE
  }

  // Resolve PATH / Path cleanly without creating duplicate case-variant keys on Windows.
  let pathKey = 'PATH'
  const rawExistingSegments: string[] = []
  if (isWin) {
    const pathKeys = Object.keys(env).filter((k) => k.toLowerCase() === 'path')
    pathKey = pathKeys.includes('Path') ? 'Path' : (pathKeys[0] ?? 'PATH')
    for (const key of pathKeys) {
      const val = env[key]
      if (typeof val === 'string' && val.length > 0) {
        rawExistingSegments.push(...val.split(delimiter))
      }
      if (key !== pathKey) {
        delete env[key]
      }
    }
  } else {
    const existing = env.PATH ?? ''
    if (existing) {
      rawExistingSegments.push(...existing.split(delimiter))
    }
  }

  const extraPaths: string[] = []
  if (isWin) {
    if (binDir) extraPaths.push(binDir)
    if (execPath) {
      extraPaths.push(pathApi.join(pathApi.dirname(execPath), 'resources', 'bin'))
    }
    const localAppData = normalizeEnvPathValue(getEnvVar(baseEnv, 'LOCALAPPDATA', platform))
    if (localAppData) {
      extraPaths.push(pathApi.join(localAppData, 'Programs', 'orca', 'resources', 'bin'))
    } else if (homedir) {
      extraPaths.push(
        pathApi.join(homedir, 'AppData', 'Local', 'Programs', 'orca', 'resources', 'bin')
      )
    }
    if (homedir) {
      extraPaths.push(pathApi.join(homedir, '.local', 'bin'))
    }
    const appData = normalizeEnvPathValue(getEnvVar(baseEnv, 'APPDATA', platform))
    if (appData) {
      extraPaths.push(pathApi.join(appData, 'npm'))
    }
  } else {
    if (binDir) extraPaths.push(binDir)
    extraPaths.push(
      '/Applications/Orca.app/Contents/Resources/bin',
      '/opt/homebrew/bin',
      '/usr/local/bin'
    )
    if (homedir) {
      extraPaths.push(pathApi.join(homedir, '.local', 'bin'))
    }
  }

  const parts: string[] = []
  const seen = new Set<string>()
  const appendUnique = (entry: string) => {
    const cleaned = entry.trim()
    if (!cleaned) return
    const key = normalizePathDedupKey(cleaned, isWin)
    if (!key || seen.has(key)) return
    seen.add(key)
    parts.push(cleaned)
  }

  for (const seg of rawExistingSegments) appendUnique(seg)
  for (const extra of extraPaths) appendUnique(extra)

  env[pathKey] = parts.join(delimiter)
  return env
}

export { isValidChatId, normalizeChatId }

export function stripChatSenderPrefix(title: string): string {
  return title.trim().replace(/^plugin:[^:\s]+:\s*/i, '').trim()
}

export function stripMindTreeSubjectPrefix(title: string): string {
  return stripChatSenderPrefix(title)
    .replace(/^\[脉络(?:·续派\s*#\d+|·[^\]\s]+|合回\s*#\d+)\]\s*/, '')
    .trim()
}

export interface NodeChatMatchInput {
  node: Pick<MindNode, 'id' | 'role' | 'title' | 'chatTitle' | 'dispatchedAt'>
  tree: Pick<MindTree, 'rootId' | 'title' | 'rootChatTitle'>
  chats: readonly BotChatInfo[]
  usedChatIds?: ReadonlySet<string>
  senderHandle?: string
}

/**
 * Safely matches a MindTree node to its real Orca bot chat from `orca bot chats --all`.
 * Used for self-healing historical nodes whose persisted `chatId` was polluted (e.g. `msg_...`)
 * or no longer resolves. Returns `undefined` if no high-confidence match exists.
 */
export function matchChatForNode(input: NodeChatMatchInput): BotChatInfo | undefined {
  const { node, tree, chats, usedChatIds } = input
  const senderHandle = input.senderHandle?.trim() || MINDTREE_SENDER_HANDLE
  const senderPrefixLower = `${senderHandle.toLowerCase()}:`
  const isRoot = node.id === tree.rootId

  const nodeTitle = node.title.trim()
  const nodeChatTitle = node.chatTitle?.trim() ?? ''
  const rootChatTitle = tree.rootChatTitle?.trim() ?? ''
  const treeTitle = tree.title.trim()

  const candidates = chats.filter((c) => {
    if (!isValidChatId(c.id)) return false
    if (!isRoot && c.home) return false
    return true
  })
  if (candidates.length === 0) return undefined

  const isMindTreePrefixed = (c: BotChatInfo): boolean => {
    const t = c.title.trim()
    if (t.toLowerCase().startsWith(senderPrefixLower)) return true
    if (/^\[脉络(?:·|合回)/.test(stripChatSenderPrefix(t))) return true
    if (c.lastAsked && c.lastAsked.includes(senderHandle)) return true
    return false
  }

  const roleMeta = getRoleMeta(node.role, { isRoot })
  const expectedSubject = isRoot
    ? ''
    : `[脉络·${roleMeta.shortLabel}] ${nodeTitle}`.slice(0, 90)
  // Include both canonical 3 prefixes and legacy historical prefixes (`拍板`, `方案`) for self-healing
  const allRoleShortLabels = [
    ...BRANCH_ROLE_ORDER.map((r) => ROLE_META[r].shortLabel),
    '拍板',
    '方案'
  ]
  const allRoleSubjects = isRoot
    ? []
    : allRoleShortLabels.map((label) => `[脉络·${label}] ${nodeTitle}`.slice(0, 90))

  const scored: Array<{ chat: BotChatInfo; tier: number }> = []

  for (const chat of candidates) {
    const rawTitle = chat.title.trim()
    const noSender = stripChatSenderPrefix(rawTitle)
    const strippedBody = stripMindTreeSubjectPrefix(rawTitle)
    const prefixed = isMindTreePrefixed(chat)

    let tier = 0

    if (!isRoot) {
      if (
        (expectedSubject && noSender === expectedSubject) ||
        (nodeChatTitle &&
          /^\[脉络(?:·|合回)/.test(stripChatSenderPrefix(nodeChatTitle)) &&
          noSender === stripChatSenderPrefix(nodeChatTitle))
      ) {
        tier = 1
      } else if (
        allRoleSubjects.includes(noSender) ||
        (prefixed && nodeTitle.length > 0 && strippedBody === nodeTitle) ||
        (prefixed &&
          nodeChatTitle.length > 0 &&
          strippedBody === stripMindTreeSubjectPrefix(nodeChatTitle)) ||
        (expectedSubject && Boolean(chat.lastAsked?.includes(`Subject: ${expectedSubject}`)))
      ) {
        tier = 2
      } else if (
        prefixed &&
        nodeTitle.length >= 6 &&
        strippedBody.length >= 6 &&
        (strippedBody.startsWith(nodeTitle.slice(0, 20)) || nodeTitle.startsWith(strippedBody))
      ) {
        tier = 3
      } else if (
        (nodeChatTitle.length >= 4 && rawTitle === nodeChatTitle) ||
        (nodeTitle.length >= 4 && rawTitle === nodeTitle)
      ) {
        tier = 4
      }
    } else {
      if (
        (rootChatTitle && rawTitle === rootChatTitle) ||
        (nodeChatTitle && rawTitle === nodeChatTitle) ||
        (treeTitle && (rawTitle === treeTitle || noSender === treeTitle))
      ) {
        tier = 1
      } else if (prefixed && treeTitle.length > 0 && strippedBody === treeTitle) {
        tier = 2
      } else if (
        prefixed &&
        treeTitle.length >= 6 &&
        strippedBody.length >= 6 &&
        (strippedBody.startsWith(treeTitle.slice(0, 20)) || treeTitle.startsWith(strippedBody))
      ) {
        tier = 3
      }
    }

    if (tier > 0) {
      scored.push({ chat, tier })
    }
  }

  if (scored.length === 0) return undefined

  const dispatchedAt = node.dispatchedAt
  scored.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier
    const aUsed = usedChatIds?.has(a.chat.id) ? 1 : 0
    const bUsed = usedChatIds?.has(b.chat.id) ? 1 : 0
    if (aUsed !== bUsed) return aUsed - bUsed
    if (typeof dispatchedAt === 'number' && dispatchedAt > 0) {
      const aAfter = a.chat.lastActivityAt >= dispatchedAt - 15_000 ? 0 : 1
      const bAfter = b.chat.lastActivityAt >= dispatchedAt - 15_000 ? 0 : 1
      if (aAfter !== bAfter) return aAfter - bAfter
    }
    if (isRoot && rootChatTitle !== 'Home') {
      const aHome = a.chat.home ? 1 : 0
      const bHome = b.chat.home ? 1 : 0
      if (aHome !== bHome) return aHome - bHome
    }
    return b.chat.lastActivityAt - a.chat.lastActivityAt
  })

  return scored[0].chat
}

/**
 * Converts a `worktreeId` returned by `orca worktree ps --json` into a valid `--worktree` selector.
 * Bot & folder workspaces already carry the `folder:` prefix; Git worktrees (`<repo>::<path>`)
 * require the `id:` prefix.
 */
const ACTIVE_AGENT_STATES = new Set(['working', 'running', 'in_progress'])

/**
 * Returns true only for states representing an actively executing agent/worker.
 * Terminal or human-input states (`done`, `waiting`, `blocked`, `idle`, `exited`, etc.)
 * are NOT active execution states.
 */
export function isActiveAgentState(state: unknown): boolean {
  if (typeof state !== 'string') return false
  return ACTIVE_AGENT_STATES.has(state.trim().toLowerCase())
}

/**
 * Builds a per-chat runtime activity map from `orca worktree ps --json` agent entries,
 * tracking both the chat's own execution state and whether any direct or descendant
 * child worker (`parentPaneKey` chain) is still actively running.
 */
export function computeChatRuntimeMap(
  agents: readonly WorktreeAgentInfo[]
): Record<string, ChatRuntimeState> {
  const childrenByParent = new Map<string, WorktreeAgentInfo[]>()
  for (const agent of agents) {
    const parent = agent.parentPaneKey?.trim()
    if (!parent) continue
    const list = childrenByParent.get(parent)
    if (list) list.push(agent)
    else childrenByParent.set(parent, [agent])
  }

  const hasActiveDescendant = (rootPaneKey: string): boolean => {
    const visited = new Set<string>([rootPaneKey])
    const queue = [...(childrenByParent.get(rootPaneKey) ?? [])]
    while (queue.length > 0) {
      const child = queue.shift()!
      if (isActiveAgentState(child.state)) return true
      const key = child.paneKey.trim()
      if (!key || visited.has(key)) continue
      visited.add(key)
      const grandChildren = childrenByParent.get(key)
      if (grandChildren) queue.push(...grandChildren)
    }
    return false
  }

  const map: Record<string, ChatRuntimeState> = {}
  for (const agent of agents) {
    const cleanId = normalizeChatId(agent.orcaSessionId)
    if (!cleanId) continue
    const ownActive = isActiveAgentState(agent.state)
    const childActive = agent.paneKey ? hasActiveDescendant(agent.paneKey.trim()) : false
    const prev = map[cleanId]
    if (prev) {
      prev.agentActive = prev.agentActive || ownActive
      prev.hasActiveChildWorker = prev.hasActiveChildWorker || childActive
      if (ownActive) prev.rawState = agent.state
    } else {
      map[cleanId] = {
        agentActive: ownActive,
        hasActiveChildWorker: childActive,
        rawState: agent.state
      }
    }
  }

  return map
}

/**
 * Parses `orca automations list --json` output into normalized chat-bound automation entries.
 * Only retains entries carrying a valid `bot.chat.sessionId`; malformed entries are skipped safely.
 */
export function parseAutomationsListOutput(parsed: unknown): ChatAutomationInfo[] {
  if (!parsed || typeof parsed !== 'object') return []
  const root = parsed as { result?: { automations?: unknown }; automations?: unknown }
  const rawList = Array.isArray(root.result?.automations)
    ? root.result!.automations
    : Array.isArray(root.automations)
      ? root.automations
      : []

  const out: ChatAutomationInfo[] = []
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const botObj = obj.bot && typeof obj.bot === 'object' ? (obj.bot as Record<string, unknown>) : null
    const chatObj =
      botObj?.chat && typeof botObj.chat === 'object'
        ? (botObj.chat as Record<string, unknown>)
        : null
    const rawSessionId = chatObj?.sessionId
    if (!isValidChatId(rawSessionId)) continue

    const onceObj =
      obj.once && typeof obj.once === 'object' ? (obj.once as Record<string, unknown>) : null
    const onceBy =
      onceObj && typeof onceObj.by === 'number' && Number.isFinite(onceObj.by) && onceObj.by > 0
        ? onceObj.by
        : undefined
    const lastRunAt =
      typeof obj.lastRunAt === 'number' && Number.isFinite(obj.lastRunAt) && obj.lastRunAt > 0
        ? obj.lastRunAt
        : undefined

    out.push({
      id: typeof obj.id === 'string' ? obj.id.trim() : '',
      name: typeof obj.name === 'string' ? obj.name.trim() : '',
      enabled: obj.enabled === true,
      ...(onceBy !== undefined ? { onceBy } : {}),
      ...(lastRunAt !== undefined ? { lastRunAt } : {}),
      chatId: normalizeChatId(rawSessionId)
    })
  }
  return out
}

/**
 * Parses `orca bot item list --bot <name> --status waiting --json` output into normalized waiting items.
 * Retains only waiting items carrying a valid `chat.id`; malformed entries are skipped safely.
 */
export function parseWaitingBotItemsOutput(parsed: unknown): WaitingBotItemInfo[] {
  if (!parsed || typeof parsed !== 'object') return []
  const root = parsed as { result?: { items?: unknown }; items?: unknown }
  const rawList = Array.isArray(root.result?.items)
    ? root.result!.items
    : Array.isArray(root.items)
      ? root.items
      : []

  const out: WaitingBotItemInfo[] = []
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue
    const obj = raw as Record<string, unknown>
    if (typeof obj.status === 'string' && obj.status.trim().toLowerCase() !== 'waiting') {
      continue
    }
    const chatObj =
      obj.chat && typeof obj.chat === 'object' ? (obj.chat as Record<string, unknown>) : null
    const rawChatId = chatObj?.id
    if (!isValidChatId(rawChatId)) continue

    const waitObj =
      obj.wait && typeof obj.wait === 'object' ? (obj.wait as Record<string, unknown>) : null
    const waitText =
      waitObj && typeof waitObj.text === 'string' && waitObj.text.trim()
        ? waitObj.text.trim()
        : undefined
    const waitAt =
      waitObj && typeof waitObj.at === 'number' && Number.isFinite(waitObj.at) && waitObj.at > 0
        ? waitObj.at
        : undefined

    const rawLinks = Array.isArray(obj.links) ? obj.links : []
    const links: BotItemLinkInfo[] = []
    for (const rawLink of rawLinks) {
      if (!rawLink || typeof rawLink !== 'object') continue
      const linkObj = rawLink as Record<string, unknown>
      if (typeof linkObj.kind !== 'string' || !linkObj.kind.trim()) continue
      links.push({
        kind: linkObj.kind.trim().toLowerCase(),
        ...(typeof linkObj.ref === 'string' && linkObj.ref.trim()
          ? { ref: linkObj.ref.trim() }
          : {}),
        ...(typeof linkObj.name === 'string' && linkObj.name.trim()
          ? { name: linkObj.name.trim() }
          : {}),
        ...(typeof linkObj.active === 'boolean' ? { active: linkObj.active } : {}),
        ...(typeof linkObj.wakesAt === 'number' &&
        Number.isFinite(linkObj.wakesAt) &&
        linkObj.wakesAt > 0
          ? { wakesAt: linkObj.wakesAt }
          : {}),
        ...(typeof linkObj.state === 'string' && linkObj.state.trim()
          ? { state: linkObj.state.trim() }
          : {}),
        ...(typeof linkObj.settledAt === 'number' && Number.isFinite(linkObj.settledAt)
          ? { settledAt: linkObj.settledAt }
          : linkObj.settledAt === null
            ? { settledAt: null }
            : {})
      })
    }

    out.push({
      ...(typeof obj.uid === 'string' && obj.uid.trim() ? { uid: obj.uid.trim() } : {}),
      ...(typeof obj.number === 'number' && Number.isFinite(obj.number)
        ? { number: obj.number }
        : {}),
      ...(typeof obj.title === 'string' && obj.title.trim() ? { title: obj.title.trim() } : {}),
      chatId: normalizeChatId(rawChatId),
      ...(waitText !== undefined ? { waitText } : {}),
      ...(waitAt !== undefined ? { waitAt } : {}),
      ...(links.length > 0 ? { links } : {})
    })
  }
  return out
}

export function formatWorktreeSelector(worktreeId: string): string {
  const clean = worktreeId.trim()
  if (!clean) return clean
  if (/^(folder:|id:|identity:|path:|name:|branch:|issue:)/.test(clean)) {
    return clean
  }
  return `id:${clean}`
}

const NON_TERMINAL_HANDLE_PREFIX_RE = /^(?:orca_session_id:|chat:|bot:|msg_|task_|run_|ctx_|dispatch:|@)/i

function pickValidTerminalHandle(val: unknown, requireTermPrefix = false): string | undefined {
  if (typeof val !== 'string') return undefined
  const clean = val.trim()
  if (!clean || /\s/.test(clean) || NON_TERMINAL_HANDLE_PREFIX_RE.test(clean)) {
    return undefined
  }
  if (requireTermPrefix && !/^term_/i.test(clean)) {
    return undefined
  }
  return clean
}

/**
 * Defensively extracts a runtime terminal handle (`term_...`) across all known/candidate
 * `orca agent list`, `orca agent show`, and `orca worktree ps` JSON shapes.
 */
export function extractTerminalHandle(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>

  for (const key of ['terminalHandle', 'terminal_handle', 'terminalId', 'terminal_id', 'handle']) {
    const found = pickValidTerminalHandle(obj[key], false)
    if (found) return found
  }

  if (typeof obj.terminal === 'string') {
    const found = pickValidTerminalHandle(obj.terminal, false)
    if (found) return found
  } else if (obj.terminal && typeof obj.terminal === 'object') {
    const termObj = obj.terminal as Record<string, unknown>
    for (const key of ['handle', 'terminalHandle', 'terminal_handle', 'terminalId', 'terminal_id', 'id']) {
      const found = pickValidTerminalHandle(termObj[key], false)
      if (found) return found
    }
  }

  if (obj.pane && typeof obj.pane === 'object') {
    const paneObj = obj.pane as Record<string, unknown>
    for (const key of ['terminalHandle', 'terminal_handle', 'handle', 'terminalId']) {
      const found = pickValidTerminalHandle(paneObj[key], false)
      if (found) return found
    }
  }

  for (const key of ['address', 'paneKey']) {
    const found = pickValidTerminalHandle(obj[key], true)
    if (found) return found
  }

  return undefined
}

function inferProjectSurface(
  raw: Record<string, unknown>,
  terminalHandle?: string
): ProjectSessionSurface {
  const kind = typeof raw.kind === 'string' ? raw.kind.trim().toLowerCase() : ''
  if (kind === 'terminal') return 'terminal'
  if (terminalHandle) return 'terminal'
  const paneKey = typeof raw.paneKey === 'string' ? raw.paneKey.trim().toLowerCase() : ''
  if (paneKey.startsWith('term_') || paneKey.startsWith('terminal')) return 'terminal'
  return 'chat'
}

function extractSessionIdFromAgentRecord(raw: Record<string, unknown>): string | undefined {
  for (const key of ['orcaSessionId', 'orca_session_id', 'sessionId', 'session_id']) {
    if (isValidChatId(raw[key])) {
      return normalizeChatId(String(raw[key]))
    }
  }
  const addr = typeof raw.address === 'string' ? raw.address.trim() : ''
  if (addr.startsWith('orca_session_id:') && isValidChatId(addr)) {
    return normalizeChatId(addr)
  }
  return undefined
}

function pickNonEmptyString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) {
      return v.trim()
    }
  }
  return undefined
}

function pickPositiveTimestamp(...values: unknown[]): number {
  let best = 0
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v) && v > best) {
      best = v
    }
  }
  return best
}

export function parseWorktreeRow(row: Record<string, unknown>): ActiveWorktreeInfo | null {
  if (typeof row.worktreeId !== 'string') return null
  const worktreeId = row.worktreeId.trim()
  if (!worktreeId) return null

  const envObj =
    row.environment && typeof row.environment === 'object'
      ? (row.environment as Record<string, unknown>)
      : null
  const addrObj =
    row.address && typeof row.address === 'object'
      ? (row.address as Record<string, unknown>)
      : null

  const hostId =
    typeof row.hostId === 'string' && row.hostId.trim() ? row.hostId.trim() : undefined
  const addressEnvironment =
    typeof addrObj?.environment === 'string' && addrObj.environment.trim()
      ? addrObj.environment.trim()
      : undefined
  const environmentId =
    typeof envObj?.id === 'string' && envObj.id.trim() ? envObj.id.trim() : addressEnvironment
  const environmentName =
    typeof envObj?.name === 'string' && envObj.name.trim() ? envObj.name.trim() : environmentId
  const botName = typeof row.bot === 'string' && row.bot.trim() ? row.bot.trim() : undefined
  const repoName = typeof row.repo === 'string' && row.repo.trim() ? row.repo.trim() : undefined
  const branch = typeof row.branch === 'string' && row.branch.trim() ? row.branch.trim() : undefined

  return {
    worktreeId,
    selector: formatWorktreeSelector(worktreeId),
    displayName: typeof row.displayName === 'string' ? row.displayName : undefined,
    ...(repoName ? { repoName } : {}),
    ...(branch ? { branch } : {}),
    workspaceKind: typeof row.workspaceKind === 'string' ? row.workspaceKind : undefined,
    ...(botName ? { botName } : {}),
    ...(row.botHome === true ? { botHome: true } : {}),
    ...(hostId ? { hostId } : {}),
    ...(environmentId ? { environmentId } : {}),
    ...(environmentName ? { environmentName } : {}),
    isActive: row.isActive === true,
    isArchived: row.isArchived === true,
    isPairedServer: isPairedServerWorktree({ hostId, environmentId, addressEnvironment })
  }
}

/**
 * Parses a single `orca worktree ps --json` response in one pass, producing:
 * - normalized `worktrees`
 * - `runtimeByChatId` (including cross-worktree active child worker tracking)
 * - `projectSnapshotsBySessionId` for non-Bot-Home workspaces of the selected runtime
 */
export function parseWorktreePsSnapshot(parsed: unknown, environment?: ProjectEnvironment): WorktreeRuntimeSnapshot {
  if (!parsed || typeof parsed !== 'object') {
    return { worktrees: [], runtimeByChatId: {}, projectSnapshotsBySessionId: {} }
  }
  const root = parsed as {
    result?: { worktrees?: Array<Record<string, unknown>> }
    worktrees?: Array<Record<string, unknown>>
  }
  const rawWorktrees = Array.isArray(root.result?.worktrees)
    ? root.result!.worktrees
    : Array.isArray(root.worktrees)
      ? root.worktrees
      : []

  const worktrees: ActiveWorktreeInfo[] = []
  const allAgents: WorktreeAgentInfo[] = []
  const rawProjectEntries: Array<{
    wt: ActiveWorktreeInfo
    raw: Record<string, unknown>
    sessionId: string
  }> = []

  for (const row of rawWorktrees) {
    if (!row || typeof row !== 'object') continue
    const wt = parseWorktreeRow(row)
    if (wt) worktrees.push(wt)
    if (wt && !matchesProjectEnvironment(wt, environment)) continue

    const agents = Array.isArray(row.agents) ? row.agents : []
    for (const item of agents) {
      if (!item || typeof item !== 'object') continue
      const raw = item as Record<string, unknown>
      const sessionId = extractSessionIdFromAgentRecord(raw) ?? ''
      const paneKey = typeof raw.paneKey === 'string' ? raw.paneKey.trim() : ''
      const mainAgentObj =
        raw.mainAgent && typeof raw.mainAgent === 'object'
          ? (raw.mainAgent as Record<string, unknown>)
          : null
      const activityObj =
        raw.activity && typeof raw.activity === 'object'
          ? (raw.activity as Record<string, unknown>)
          : null
      const state =
        pickNonEmptyString(raw.state, mainAgentObj?.state, activityObj?.status) ?? ''

      if (sessionId || paneKey) {
        allAgents.push({
          orcaSessionId: sessionId,
          paneKey,
          parentPaneKey: typeof raw.parentPaneKey === 'string' ? raw.parentPaneKey : null,
          state
        })
      }

      if (
        wt &&
        wt.botHome !== true &&
        !wt.isArchived &&
        sessionId
      ) {
        rawProjectEntries.push({ wt, raw, sessionId })
      }
    }
  }

  const runtimeByChatId = computeChatRuntimeMap(allAgents)
  const projectSnapshotsBySessionId: Record<string, ProjectSessionSnapshot> = {}

  for (const { wt, raw, sessionId } of rawProjectEntries) {
    const mainAgentObj =
      raw.mainAgent && typeof raw.mainAgent === 'object'
        ? (raw.mainAgent as Record<string, unknown>)
        : null
    const activityObj =
      raw.activity && typeof raw.activity === 'object'
        ? (raw.activity as Record<string, unknown>)
        : null

    const terminalHandle = extractTerminalHandle(raw)
    const surface = inferProjectSurface(raw, terminalHandle)
    const state =
      pickNonEmptyString(raw.state, mainAgentObj?.state, activityObj?.status) ?? 'done'
    const title = pickNonEmptyString(
      raw.conversationName,
      raw.title,
      raw.taskTitle,
      raw.displayName,
      activityObj?.title
    )
    const lastAsked = pickNonEmptyString(raw.prompt, raw.lastAsked)
    const lastSaid = pickNonEmptyString(raw.lastAssistantMessage, raw.lastSaid)
    const updatedAt = pickPositiveTimestamp(
      raw.updatedAt,
      activityObj?.sortAt,
      raw.stateStartedAt,
      mainAgentObj?.stateStartedAt
    )
    const agentType = pickNonEmptyString(raw.agentType, raw.agent)
    const paneKey = typeof raw.paneKey === 'string' && raw.paneKey.trim() ? raw.paneKey.trim() : undefined
    const parentPaneKey =
      typeof raw.parentPaneKey === 'string' && raw.parentPaneKey.trim()
        ? raw.parentPaneKey.trim()
        : null
    const sleeping = raw.sleeping === true || raw.asleep === true || state.toLowerCase() === 'sleeping'
    const hasActiveChildWorker = Boolean(runtimeByChatId[sessionId]?.hasActiveChildWorker)

    const candidate: ProjectSessionSnapshot = {
      sessionId,
      state,
      surface,
      ...(agentType ? { agentType } : {}),
      ...(title ? { title } : {}),
      ...(lastAsked ? { lastAsked } : {}),
      ...(lastSaid ? { lastSaid } : {}),
      updatedAt,
      worktreeId: wt.worktreeId,
      worktreeSelector: wt.selector,
      ...(wt.repoName ? { repoName: wt.repoName } : {}),
      ...(wt.displayName ? { workspaceName: wt.displayName } : {}),
      ...(wt.hostId ? { hostId: wt.hostId } : {}),
      ...(terminalHandle ? { terminalHandle } : {}),
      ...(paneKey ? { paneKey } : {}),
      parentPaneKey,
      hasActiveChildWorker,
      ...(sleeping ? { sleeping: true } : {})
    }

    const prev = projectSnapshotsBySessionId[sessionId]
    if (!prev) {
      projectSnapshotsBySessionId[sessionId] = candidate
    } else {
      const prevActive = isActiveAgentState(prev.state)
      const candActive = isActiveAgentState(candidate.state)
      const pickCand =
        (candActive && !prevActive) ||
        (candActive === prevActive && Boolean(candidate.terminalHandle) && !prev.terminalHandle) ||
        (candActive === prevActive && candidate.updatedAt >= prev.updatedAt)
      const winner = pickCand ? candidate : prev
      const other = pickCand ? prev : candidate
      projectSnapshotsBySessionId[sessionId] = {
        ...other,
        ...winner,
        terminalHandle: winner.terminalHandle || other.terminalHandle,
        hasActiveChildWorker: Boolean(prev.hasActiveChildWorker || candidate.hasActiveChildWorker),
        parentPaneKey:
          prev.parentPaneKey === null || candidate.parentPaneKey === null
            ? null
            : winner.parentPaneKey
      }
    }
  }

  return { worktrees, runtimeByChatId, projectSnapshotsBySessionId }
}

// A scoped response may label its rows as local or echo the pairing ID.
function matchesProjectEnvironment(
  row: { hostId?: string; environmentId?: string },
  environment?: ProjectEnvironment
): boolean {
  if (!isPairedServerWorktree(row)) return true
  if (!environment) return false
  const { hostId, environmentId } = row
  return (!environmentId || environmentId === 'local' || environmentId === environment.id) &&
    (!hostId || hostId === 'local' || hostId.startsWith('ssh:') || hostId === `runtime:${environment.id}`)
}

/**
 * Merges `orca agent list --json` and `orca worktree ps --json` for one runtime,
 * excluding Bot Home and archived workspaces, covering both `chat` and `terminal`
 * surfaces, annotating `isChildWorker = Boolean(parentPaneKey)` and sorted by `updatedAt` desc.
 */
export function parseProjectSessions(
  agentListParsed: unknown,
  worktreePsParsed: unknown,
  environment?: ProjectEnvironment
): ProjectSessionInfo[] {
  const psSnap = parseWorktreePsSnapshot(worktreePsParsed, environment)
  const worktreeById = new Map<string, ActiveWorktreeInfo>()
  for (const wt of psSnap.worktrees) {
    worktreeById.set(wt.worktreeId, wt)
  }

  const root =
    agentListParsed && typeof agentListParsed === 'object'
      ? (agentListParsed as {
          result?: { agents?: Array<Record<string, unknown>> }
          agents?: Array<Record<string, unknown>>
        })
      : null
  const rawAgents = Array.isArray(root?.result?.agents)
    ? root!.result!.agents
    : Array.isArray(root?.agents)
      ? root!.agents
      : []

  const bySessionId = new Map<string, ProjectSessionInfo>()

  const upsert = (entry: ProjectSessionInfo) => {
    const prev = bySessionId.get(entry.sessionId)
    if (!prev) {
      bySessionId.set(entry.sessionId, entry)
      return
    }
    const prevActive = isActiveAgentState(prev.state)
    const nextActive = isActiveAgentState(entry.state)
    const preferNext =
      (nextActive && !prevActive) ||
      (nextActive === prevActive && Boolean(entry.terminalHandle) && !prev.terminalHandle) ||
      (nextActive === prevActive && entry.updatedAt >= prev.updatedAt)
    const winner = preferNext ? entry : prev
    const other = preferNext ? prev : entry
    bySessionId.set(entry.sessionId, {
      ...other,
      ...winner,
      terminalHandle: winner.terminalHandle || other.terminalHandle,
      surface:
        winner.surface === 'terminal' || other.surface === 'terminal' || Boolean(winner.terminalHandle || other.terminalHandle)
          ? 'terminal'
          : 'chat',
      lastAsked: winner.lastAsked || other.lastAsked,
      lastSaid: winner.lastSaid || other.lastSaid,
      isChildWorker: prev.isChildWorker && entry.isChildWorker,
      parentPaneKey: prev.isChildWorker && entry.isChildWorker ? winner.parentPaneKey : null,
      updatedAt: Math.max(prev.updatedAt, entry.updatedAt)
    })
  }

  for (const item of rawAgents) {
    if (!item || typeof item !== 'object') continue
    const raw = item as Record<string, unknown>
    const rawKind = typeof raw.kind === 'string' ? raw.kind.trim().toLowerCase() : ''
    if (rawKind && rawKind !== 'chat' && rawKind !== 'terminal') continue

    const sessionId = extractSessionIdFromAgentRecord(raw)
    if (!sessionId) continue

    const hostId = pickNonEmptyString(raw.hostId, raw.executionHostId)
    const envId =
      typeof raw.environmentId === 'string'
        ? raw.environmentId
        : raw.environment && typeof raw.environment === 'object'
          ? pickNonEmptyString((raw.environment as Record<string, unknown>).id)
          : undefined
    if (!matchesProjectEnvironment({ hostId, environmentId: envId }, environment)) continue

    const worktreeId = pickNonEmptyString(raw.worktreeId)
    const psAgent = psSnap.projectSnapshotsBySessionId[sessionId]
    const resolvedWorktreeId = worktreeId || psAgent?.worktreeId || ''
    const wt = resolvedWorktreeId ? worktreeById.get(resolvedWorktreeId) : undefined

    if (wt) {
      if (wt.botHome === true || !matchesProjectEnvironment(wt, environment) || wt.isArchived) continue
    } else if (raw.botHome === true) {
      continue
    }

    if (!resolvedWorktreeId) continue

    const terminalHandle = extractTerminalHandle(raw) || psAgent?.terminalHandle
    const surface = inferProjectSurface(raw, terminalHandle) === 'terminal' || psAgent?.surface === 'terminal'
      ? 'terminal'
      : 'chat'
    const parentPaneKey =
      typeof raw.parentPaneKey === 'string' && raw.parentPaneKey.trim()
        ? raw.parentPaneKey.trim()
        : psAgent?.parentPaneKey ?? null
    const isChildWorker = Boolean(parentPaneKey)
    const repoName = pickNonEmptyString(raw.repo, raw.repoName, wt?.repoName, psAgent?.repoName)
    const workspaceName = pickNonEmptyString(
      raw.workspace,
      raw.workspaceName,
      wt?.displayName,
      psAgent?.workspaceName
    )
    const agentType = pickNonEmptyString(raw.agent, raw.agentType, psAgent?.agentType)
    const state =
      pickNonEmptyString(raw.state, raw.mainAgentState, psAgent?.state) ?? 'done'
    const title =
      pickNonEmptyString(raw.title, raw.conversationName, psAgent?.title, workspaceName, repoName) ??
      '未命名项目会话'
    const lastAsked = pickNonEmptyString(psAgent?.lastAsked, raw.prompt, raw.lastAsked)
    const lastSaid = pickNonEmptyString(raw.lastAssistantMessage, psAgent?.lastSaid, raw.lastSaid)
    const updatedAt = pickPositiveTimestamp(raw.updatedAt, psAgent?.updatedAt)
    const sleeping =
      raw.sleeping === true ||
      raw.asleep === true ||
      psAgent?.sleeping === true ||
      state.toLowerCase() === 'sleeping'
    const paneKey = pickNonEmptyString(raw.paneKey, psAgent?.paneKey)

    upsert({
      sessionId,
      title,
      state,
      surface,
      ...(agentType ? { agentType } : {}),
      worktreeId: resolvedWorktreeId,
      worktreeSelector: formatWorktreeSelector(resolvedWorktreeId),
      ...(repoName ? { repoName } : {}),
      ...(workspaceName ? { workspaceName } : {}),
      ...(hostId || wt?.hostId ? { hostId: hostId || wt?.hostId } : {}),
      ...(terminalHandle ? { terminalHandle } : {}),
      ...(paneKey ? { paneKey } : {}),
      parentPaneKey,
      isChildWorker,
      ...(lastAsked ? { lastAsked } : {}),
      ...(lastSaid ? { lastSaid } : {}),
      updatedAt,
      ...(sleeping ? { sleeping: true } : {})
    })
  }

  // Also include any valid non-Bot-Home local sessions present in worktree ps that weren't in agent list
  for (const snap of Object.values(psSnap.projectSnapshotsBySessionId)) {
    if (bySessionId.has(snap.sessionId) || !snap.worktreeId) continue
    upsert({
      sessionId: snap.sessionId,
      title: snap.title || snap.workspaceName || snap.repoName || '未命名项目会话',
      state: snap.state || 'done',
      surface: snap.surface ?? (snap.terminalHandle ? 'terminal' : 'chat'),
      ...(snap.agentType ? { agentType: snap.agentType } : {}),
      worktreeId: snap.worktreeId,
      worktreeSelector: snap.worktreeSelector || formatWorktreeSelector(snap.worktreeId),
      ...(snap.repoName ? { repoName: snap.repoName } : {}),
      ...(snap.workspaceName ? { workspaceName: snap.workspaceName } : {}),
      ...(snap.hostId ? { hostId: snap.hostId } : {}),
      ...(snap.terminalHandle ? { terminalHandle: snap.terminalHandle } : {}),
      ...(snap.paneKey ? { paneKey: snap.paneKey } : {}),
      parentPaneKey: snap.parentPaneKey ?? null,
      isChildWorker: Boolean(snap.parentPaneKey),
      ...(snap.lastAsked ? { lastAsked: snap.lastAsked } : {}),
      ...(snap.lastSaid ? { lastSaid: snap.lastSaid } : {}),
      updatedAt: snap.updatedAt,
      ...(snap.sleeping ? { sleeping: true } : {})
    })
  }

  const sessions = Array.from(bySessionId.values()).sort((a, b) => b.updatedAt - a.updatedAt)
  return environment ? sessions.map((session) => ({ ...session, environment })) : sessions
}

function parseSingleAgentPlace(raw: Record<string, unknown>): AgentSessionPlace {
  const terminalHandle = extractTerminalHandle(raw)
  const rawState = pickNonEmptyString(raw.state, raw.mainAgentState)
  const sleeping =
    raw.sleeping === true ||
    raw.asleep === true ||
    raw.closed === true ||
    rawState?.toLowerCase() === 'sleeping' ||
    rawState?.toLowerCase() === 'closed'
  return {
    orcaSessionId: extractSessionIdFromAgentRecord(raw),
    kind: pickNonEmptyString(raw.kind),
    agent: pickNonEmptyString(raw.agent, raw.agentType),
    state: rawState,
    mainAgentState: pickNonEmptyString(raw.mainAgentState),
    worktreeId: pickNonEmptyString(raw.worktreeId),
    workspace: pickNonEmptyString(raw.workspace, raw.workspaceName),
    repo: pickNonEmptyString(raw.repo, raw.repoName),
    hostId: pickNonEmptyString(raw.hostId, raw.executionHostId),
    paneKey: pickNonEmptyString(raw.paneKey),
    title: pickNonEmptyString(raw.title, raw.conversationName),
    lastAssistantMessage:
      typeof raw.lastAssistantMessage === 'string'
        ? raw.lastAssistantMessage
        : typeof raw.lastSaid === 'string'
          ? raw.lastSaid
          : null,
    updatedAt: pickPositiveTimestamp(raw.updatedAt) || undefined,
    ...(terminalHandle ? { terminalHandle } : {}),
    ...(sleeping ? { sleeping: true } : {})
  }
}

export function parseAgentShowOutput(sessionId: string, parsed: unknown): AgentSessionInspection {
  const cleanId = normalizeChatId(sessionId)
  if (!parsed || typeof parsed !== 'object') {
    return { found: false, sessionId: cleanId, places: [], activePlaces: [] }
  }
  const root = parsed as Record<string, unknown>
  if (root.ok === false) {
    return { found: false, sessionId: cleanId, places: [], activePlaces: [] }
  }
  const result =
    root.result && typeof root.result === 'object' ? (root.result as Record<string, unknown>) : root

  const rawPlaces = Array.isArray(result.places)
    ? result.places.filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
    : result.worktreeId || result.paneKey || extractTerminalHandle(result)
      ? [result]
      : []

  const places = rawPlaces.map(parseSingleAgentPlace)
  const activePlaces = places.filter((p) => p.sleeping !== true)

  const sortedActive = [...activePlaces].sort((a, b) => {
    const aLiveTerm = a.terminalHandle ? 1 : 0
    const bLiveTerm = b.terminalHandle ? 1 : 0
    if (aLiveTerm !== bLiveTerm) return bLiveTerm - aLiveTerm
    const aWork = isActiveAgentState(a.state) ? 1 : 0
    const bWork = isActiveAgentState(b.state) ? 1 : 0
    if (aWork !== bWork) return bWork - aWork
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
  })
  const primary = sortedActive[0] ?? places[0]
  const topHandle = extractTerminalHandle(result)
  const liveHandle =
    sortedActive.find((p) => Boolean(p.terminalHandle))?.terminalHandle ??
    (activePlaces.length > 0 ? topHandle : undefined)
  const rawKind = pickNonEmptyString(result.kind, primary?.kind)?.toLowerCase()
  const kind: ProjectSessionSurface | undefined =
    rawKind === 'terminal' || Boolean(liveHandle) || Boolean(primary?.terminalHandle)
      ? 'terminal'
      : rawKind === 'chat'
        ? 'chat'
        : undefined
  const sleeping =
    places.length > 0 && activePlaces.length === 0 && places.some((p) => p.sleeping === true)

  return {
    found: true,
    sessionId: extractSessionIdFromAgentRecord(result) ?? cleanId,
    ...(kind ? { kind } : {}),
    places,
    activePlaces,
    ...(liveHandle ? { terminalHandle: liveHandle } : {}),
    ...(primary?.state ? { state: primary.state } : {}),
    ...(primary?.title ? { title: primary.title } : {}),
    ...(typeof primary?.lastAssistantMessage === 'string' && primary.lastAssistantMessage.trim()
      ? { lastSaid: primary.lastAssistantMessage.trim() }
      : {}),
    ...(primary?.updatedAt ? { updatedAt: primary.updatedAt } : {}),
    ...(primary?.worktreeId ? { worktreeId: primary.worktreeId } : {}),
    ...(primary?.repo ? { repoName: primary.repo } : {}),
    ...(primary?.workspace ? { workspaceName: primary.workspace } : {}),
    ...(primary?.agent ? { agentType: primary.agent } : {}),
    ...(primary?.hostId ? { hostId: primary.hostId } : {}),
    ...(sleeping ? { sleeping: true } : {})
  }
}

export { sanitizeChatHistoryMessage }

function parseJsonSafe(stdout: string): unknown {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    // Handle CLI output that might have leading log lines before the JSON block
    const firstBrace = trimmed.indexOf('{')
    const lastBrace = trimmed.lastIndexOf('}')
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1))
    }
    throw new Error(`Orca CLI 返回了无法解析的输出：${trimmed.slice(0, 160)}`)
  }
}

function extractCliError(parsed: unknown, fallback: string): string {
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>
    if (typeof obj.error === 'string' && obj.error.trim()) {
      return obj.error.trim()
    }
    if (obj.error && typeof obj.error === 'object') {
      const errObj = obj.error as Record<string, unknown>
      if (typeof errObj.message === 'string' && errObj.message.trim()) {
        return errObj.message.trim()
      }
    }
    if (typeof obj.message === 'string' && obj.message.trim()) {
      return obj.message.trim()
    }
  }
  return fallback
}

/**
 * Extracts a newly created chat ID from any known `orca orchestration send --json` receipt shape.
 * Never returns message IDs (`msg_...`), bot handles, or generic non-chat `.id` fields.
 */
export function extractChatIdFromSendReceipt(parsed: unknown): string | undefined {
  if (!parsed || typeof parsed !== 'object') return undefined
  const root = parsed as Record<string, unknown>
  const result =
    root.result && typeof root.result === 'object' ? (root.result as Record<string, unknown>) : root
  const dataObj =
    root.data && typeof root.data === 'object' ? (root.data as Record<string, unknown>) : undefined

  const pickChatId = (val: unknown): string | undefined => {
    if (!isValidChatId(val)) return undefined
    return normalizeChatId(val)
  }

  const pickPrefixedHandle = (val: unknown): string | undefined => {
    if (typeof val !== 'string') return undefined
    const trimmed = val.trim()
    if (!/^(chat:|orca_session_id:)/.test(trimmed)) return undefined
    return pickChatId(trimmed)
  }

  const directKeys = [
    'chatId',
    'chat_id',
    'botChatId',
    'bot_chat_id',
    'targetChatId',
    'target_chat_id',
    'recipientChatId',
    'recipient_chat_id',
    'recipientSessionId',
    'recipient_session_id',
    'toChatId',
    'to_chat_id',
    'sessionId',
    'session_id',
    'toSessionId'
  ]
  for (const container of [result, dataObj, root]) {
    if (!container) continue
    for (const key of directKeys) {
      const id = pickChatId(container[key])
      if (id) return id
    }
  }

  // Only objects explicitly representing a chat may contribute their generic `id` field
  const chatObjects = [result.chat, dataObj?.chat]
  for (const nested of chatObjects) {
    if (!nested || typeof nested !== 'object') continue
    const obj = nested as Record<string, unknown>
    for (const key of ['id', ...directKeys]) {
      const id = pickChatId(obj[key])
      if (id) return id
    }
  }

  // Non-chat nested objects (e.g. `result.message` whose `.id` is `msg_...`): NEVER read `.id`
  const nonChatNestedObjects = [
    result.message,
    result.recipient,
    result.delivery,
    result.receipt,
    result.target,
    result.bot,
    dataObj?.message,
    dataObj?.delivery
  ]
  for (const nested of nonChatNestedObjects) {
    if (!nested || typeof nested !== 'object') continue
    const obj = nested as Record<string, unknown>
    for (const key of directKeys) {
      const id = pickChatId(obj[key])
      if (id) return id
    }
    for (const handleKey of ['to_handle', 'toHandle', 'to']) {
      const id = pickPrefixedHandle(obj[handleKey])
      if (id) return id
    }
  }

  for (const container of [result, dataObj]) {
    if (!container) continue
    for (const handleKey of ['to_handle', 'toHandle', 'to']) {
      const id = pickPrefixedHandle(container[handleKey])
      if (id) return id
    }
  }

  return undefined
}

async function withTempBodyFile<T>(body: string, run: (filePath: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'orca-mindtree-'))
  const filePath = path.join(dir, 'body.txt')
  try {
    await writeFile(filePath, body, { encoding: 'utf8', mode: 0o600 })
    return await run(filePath)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {
      // ignore cleanup failure
    })
  }
}

export const CHAT_NOT_FOUND_REASON_RE =
  /\bhas no such chat\b|\bhas no chat\b|\bno such chat\b|\bchat\b.*\bnot found\b|找不到.*聊窗/i

export const TRANSIENT_CLOSE_REFUSAL_RE =
  /\btry again\.?$|cannot tell yet whether it is working|changed while it was being closed|could not read its items|agent stopped, but orca could not close/i

export const UNSUPPORTED_HOST_LIST_ERR_RE =
  /\b(?:unknown|unrecognized|unsupported|invalid)\s+(?:sub)?command\b|\bno such (?:sub)?command\b|\b(?:unknown|unrecognized|unexpected)\s+(?:argument|option)\b|\busage:\s*orca\b/i

export function stripRoutingEnvVars(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  for (const key of Object.keys(env)) {
    const lower = key.toLowerCase()
    if (lower === 'orca_environment' || lower === 'orca_pairing_code') {
      delete env[key]
    }
  }
  return env
}

function environmentArgs(environment?: ProjectEnvironment, flag = '--environment'): string[] {
  if (environment === undefined) return []
  if (!isProjectEnvironment(environment)) throw new Error('配对设备信息无效，请重新选择设备')
  return [flag, environment.id]
}

// Discover pairings locally. Only query a remote when the user selects it or “all”.
export async function listProjectSessionPage(cli: OrcaCli, scope = 'local'): Promise<ProjectSessionPage> {
  const wantsLocal = scope === 'local' || scope === 'all'
  // Start local session query in parallel with host discovery so single-machine users
  // never pay a sequential `orca host list` round-trip before seeing local sessions.
  const localQuery: Promise<{ sessions: ProjectSessionInfo[]; failed: boolean }> = wantsLocal
    ? (cli.listProjectSessions?.(undefined) ?? Promise.resolve([])).then(
        (sessions) => ({ sessions, failed: false }),
        () => ({ sessions: [], failed: true })
      )
    : Promise.resolve({ sessions: [], failed: false })

  let envLookupFailed = false
  const environments = await (cli.listProjectEnvironments?.() ?? Promise.resolve([])).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err ?? '')
    if (!UNSUPPORTED_HOST_LIST_ERR_RE.test(msg)) {
      envLookupFailed = true
    }
    return [] as ProjectEnvironment[]
  })

  const remoteTargets = environments.filter((env) => scope === 'all' || scope === env.id)
  const [localResult, ...remoteResults] = await Promise.all([
    localQuery,
    ...remoteTargets.map(async (env) => {
      try {
        return { name: env.name, sessions: await cli.listProjectSessions?.(env) ?? [], failed: false }
      } catch {
        return { name: env.name, sessions: [] as ProjectSessionInfo[], failed: true }
      }
    })
  ])

  const unavailable: string[] = []
  if (localResult.failed) unavailable.push('本机')
  if (envLookupFailed && (!localResult.failed || scope !== 'local')) {
    unavailable.push('配对设备列表')
  }
  if (scope !== 'local' && scope !== 'all' && remoteTargets.length === 0 && !envLookupFailed) {
    unavailable.push('所选设备')
  }
  for (const remote of remoteResults) {
    if (remote.failed) unavailable.push(remote.name)
  }

  const sessions = [localResult.sessions, ...remoteResults.map((r) => r.sessions)]
    .flat()
    .sort((a, b) => b.updatedAt - a.updatedAt)
  return { sessions, environments, unavailable }
}

export function createOrcaCli(options?: {
  binary?: string
  execFile?: ExecFileFn
  timeoutMs?: number
  senderHandle?: string
  lookupRetryDelayMs?: number
  closeRetryDelayMs?: number
}): OrcaCli {
  const binary = options?.binary ?? resolveOrcaBinary()
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const senderHandle = options?.senderHandle?.trim() || MINDTREE_SENDER_HANDLE
  const lookupRetryDelayMs = options?.lookupRetryDelayMs ?? 350
  const closeRetryDelayMs = options?.closeRetryDelayMs ?? 350
  const runExec: ExecFileFn =
    options?.execFile ??
    (async (file, args, opts) => {
      const res = await execFileAsync(file, [...args], {
        timeout: opts.timeout,
        maxBuffer: opts.maxBuffer,
        env: opts.env,
        encoding: 'utf8',
        windowsHide: opts.windowsHide ?? true
      })
      return { stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
    })

  let hostListUnsupported = false

  async function callOrcaJson(
    args: readonly string[],
    opts?: { allowNonZeroOkJson?: boolean }
  ): Promise<unknown> {
    // The desktop worker is the routing origin. Never inherit a parent shell's
    // pairing selector, including for --on and the local-only host list.
    const env = stripRoutingEnvVars(buildAugmentedEnv())
    const isHostList = args[0] === 'host' && args[1] === 'list'
    const isRemoteMetadataQuery =
      args.includes('--environment') &&
      ((args[0] === 'agent' && (args[1] === 'list' || args[1] === 'show')) ||
        (args[0] === 'worktree' && args[1] === 'ps'))
    const effectiveTimeout = isHostList
      ? Math.min(timeoutMs, 3_000)
      : isRemoteMetadataQuery
        ? Math.min(timeoutMs, 8_000)
        : timeoutMs
    try {
      const { stdout, stderr } = await runExec(binary, args, {
        // Keep local host discovery and sleeping-peer queries bounded so they never stall local rows.
        timeout: effectiveTimeout,
        maxBuffer: DEFAULT_MAX_BUFFER,
        env,
        windowsHide: true
      })
      const parsed = parseJsonSafe(stdout)
      if (parsed && typeof parsed === 'object' && (parsed as Record<string, unknown>).ok === false) {
        throw new Error(extractCliError(parsed, stderr.trim() || 'Orca CLI 执行失败'))
      }
      return parsed
    } catch (error) {
      const err = error as {
        stdout?: string
        stderr?: string
        message?: string
        code?: string | number
        killed?: boolean
        signal?: string
      }
      if (err.stdout) {
        try {
          const parsed = parseJsonSafe(err.stdout)
          if (
            opts?.allowNonZeroOkJson &&
            parsed &&
            typeof parsed === 'object' &&
            (parsed as Record<string, unknown>).ok === true
          ) {
            return parsed
          }
          const msg = extractCliError(parsed, '')
          if (msg) throw new Error(msg)
        } catch (nested) {
          if (nested instanceof Error && !nested.message.startsWith('Orca CLI 返回了无法解析')) {
            throw nested
          }
        }
      }
      if (err.code === 'ENOENT') {
        throw new Error(`未找到 Orca 命令行工具（${binary}），请确认 Orca 已正确安装。`)
      }
      const stderrText = err.stderr?.trim()
      if (stderrText) {
        throw new Error(`调用 Orca 失败：${stderrText}`)
      }
      if (err.killed || err.signal === 'SIGTERM' || err.signal === 'SIGKILL') {
        throw new Error('调用 Orca 超时或被中断，请稍后重试。')
      }
      const rawMsg = err.message?.trim() || '未知错误'
      if (/^Command failed:/i.test(rawMsg)) {
        const exitSuffix = typeof err.code === 'number' ? `（退出码 ${err.code}）` : ''
        throw new Error(`Orca 命令执行未成功${exitSuffix}，请稍后重试。`)
      }
      throw new Error(`调用 Orca 失败：${rawMsg}`)
    }
  }

  async function listBots(): Promise<BotInfo[]> {
    const parsed = (await callOrcaJson(['bot', 'list', '--json'])) as {
      result?: { bots?: Array<Record<string, unknown>> }
    } | null
    const rawBots = parsed?.result?.bots ?? []
    return rawBots
      .filter((b) => typeof b.name === 'string' && b.name.trim().length > 0)
      .map((b) => ({
        id: String(b.id ?? b.name),
        name: String(b.name),
        agent: typeof b.agent === 'string' ? b.agent : undefined,
        paused: Boolean(b.paused),
        specialty: typeof b.specialty === 'string' ? b.specialty : undefined,
        chatCount:
          b.chats && typeof b.chats === 'object' && typeof (b.chats as { count?: unknown }).count === 'number'
            ? (b.chats as { count: number }).count
            : undefined
      }))
  }

  async function listChats(botName: string, includeClosed = true): Promise<BotChatInfo[]> {
    const args = ['bot', 'chats', '--bot', botName]
    if (includeClosed) args.push('--all')
    args.push('--json')
    const parsed = (await callOrcaJson(args)) as {
      result?: { chats?: Array<Record<string, unknown>> }
    } | null
    const rawChats = parsed?.result?.chats ?? []
    const chats: BotChatInfo[] = rawChats
      .filter((c) => typeof c.id === 'string' && c.id.trim().length > 0)
      .map((c) => {
        const rawTurn =
          c.lastTurn && typeof c.lastTurn === 'object'
            ? (c.lastTurn as Record<string, unknown>)
            : null
        const lastTurn =
          rawTurn && typeof rawTurn.state === 'string'
            ? {
                state: rawTurn.state,
                ...(typeof rawTurn.at === 'number' ? { at: rawTurn.at } : {}),
                ...(typeof rawTurn.outcome === 'string' ? { outcome: rawTurn.outcome } : {})
              }
            : undefined
        return {
          id: normalizeChatId(String(c.id)),
          title: typeof c.title === 'string' && c.title.trim() ? c.title.trim() : '未命名聊窗',
          lastActivityAt: typeof c.lastActivityAt === 'number' ? c.lastActivityAt : 0,
          lastAsked: typeof c.lastAsked === 'string' ? c.lastAsked : undefined,
          lastSaid: typeof c.lastSaid === 'string' ? c.lastSaid : undefined,
          ...(lastTurn ? { lastTurn } : {}),
          home: Boolean(c.home),
          self: Boolean(c.self),
          closed: Boolean(c.closed),
          reason: typeof c.reason === 'string' ? c.reason : undefined
        }
      })
    return chats.sort((a, b) => b.lastActivityAt - a.lastActivityAt)
  }

  async function listWorktreeRuntimeSnapshot(environment?: ProjectEnvironment): Promise<{
    runtimeByChatId: Record<string, ChatRuntimeState>
    projectSnapshotsBySessionId: Record<string, ProjectSessionSnapshot>
  }> {
    const parsed = await callOrcaJson(['worktree', 'ps', ...environmentArgs(environment), '--json'])
    const snap = parseWorktreePsSnapshot(parsed, environment)
    return {
      runtimeByChatId: snap.runtimeByChatId,
      projectSnapshotsBySessionId: snap.projectSnapshotsBySessionId
    }
  }

  async function listChatRuntimeStates(): Promise<Record<string, ChatRuntimeState>> {
    const snap = await listWorktreeRuntimeSnapshot()
    return snap.runtimeByChatId
  }

  async function listProjectEnvironments(): Promise<ProjectEnvironment[]> {
    if (hostListUnsupported) return []
    let data: { result?: { hosts?: Array<{ kind: string; id: string; name: string }> } }
    try {
      data = await callOrcaJson(['host', 'list', '--json']) as {
        result?: { hosts?: Array<{ kind: string; id: string; name: string }> }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? '')
      if (UNSUPPORTED_HOST_LIST_ERR_RE.test(msg)) {
        hostListUnsupported = true
        return []
      }
      throw err
    }
    const paired = new Map<string, ProjectEnvironment>()
    for (const host of data?.result?.hosts ?? []) {
      if (host.kind === 'environment' && isProjectEnvironment(host)) {
        paired.set(host.id, { id: host.id, name: host.name })
      }
    }
    return [...paired.values()]
  }

  async function listProjectSessions(environment?: ProjectEnvironment): Promise<ProjectSessionInfo[]> {
    const args = environmentArgs(environment)
    const [agentListParsed, worktreePsParsed] = await Promise.all([
      callOrcaJson(['agent', 'list', ...args, '--json']),
      callOrcaJson(['worktree', 'ps', ...args, '--json'])
    ])
    return parseProjectSessions(agentListParsed, worktreePsParsed, environment)
  }

  const AGENT_UNKNOWN_ERR_RE = /\bagent_unknown\b|\bno agent\b|\bunknown agent\b|\bnot found\b/i

  async function inspectAgentSession(sessionId: string, environment?: ProjectEnvironment): Promise<AgentSessionInspection> {
    if (!isValidChatId(sessionId)) {
      return { found: false, sessionId: String(sessionId ?? '').trim(), places: [], activePlaces: [] }
    }
    const cleanId = normalizeChatId(sessionId)
    try {
      const parsed = await callOrcaJson([
        'agent',
        'show',
        `orca_session_id:${cleanId}`,
        ...environmentArgs(environment),
        '--json'
      ])
      return parseAgentShowOutput(cleanId, parsed)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (AGENT_UNKNOWN_ERR_RE.test(msg)) {
        return { found: false, sessionId: cleanId, places: [], activePlaces: [] }
      }
      throw err
    }
  }

  async function sendToProjectSession(
    sessionId: string,
    subject: string,
    body: string,
    opts?: { terminalHandle?: string; environment?: ProjectEnvironment }
  ): Promise<{ raw: unknown; recipient: string }> {
    if (!isValidChatId(sessionId)) {
      throw new Error(`无效的项目会话 ID（${sessionId}），无法投递消息。`)
    }
    const cleanId = normalizeChatId(sessionId)
    const cleanSubject = sanitizeSubject(subject)
    const cleanTerminal = pickValidTerminalHandle(opts?.terminalHandle, false)
    const recipient = cleanTerminal || `orca_session_id:${cleanId}`

    const raw = await withTempBodyFile(body, async (bodyFile) =>
      callOrcaJson([
        'orchestration',
        'send',
        '--from',
        senderHandle,
        // Mail is relayed by the local runtime. --environment would run on the peer.
        ...environmentArgs(opts?.environment, '--on'),
        '--to',
        recipient,
        '--type',
        'handoff',
        '--subject',
        cleanSubject,
        '--body-file',
        bodyFile,
        '--json',
        '--full'
      ])
    )
    return { raw, recipient }
  }

  async function switchTerminal(terminalHandle: string): Promise<{ navigated: boolean }> {
    const cleanHandle = pickValidTerminalHandle(terminalHandle, false)
    if (!cleanHandle) return { navigated: false }
    const parsed = (await callOrcaJson([
      'terminal',
      'switch',
      '--terminal',
      cleanHandle,
      '--json'
    ])) as {
      result?: {
        focus?: { navigated?: unknown }
        navigated?: unknown
      }
    } | null
    const focusNavigated = parsed?.result?.focus?.navigated
    if (typeof focusNavigated === 'boolean') {
      return { navigated: focusNavigated }
    }
    if (typeof parsed?.result?.navigated === 'boolean') {
      return { navigated: parsed.result.navigated }
    }
    return { navigated: true }
  }

  async function listAutomations(): Promise<ChatAutomationInfo[]> {
    const parsed = await callOrcaJson(['automations', 'list', '--json'])
    return parseAutomationsListOutput(parsed)
  }

  async function listWaitingBotItems(botName: string): Promise<WaitingBotItemInfo[]> {
    const cleanBot = botName.trim()
    if (!cleanBot) return []
    const parsed = await callOrcaJson([
      'bot',
      'item',
      'list',
      '--bot',
      cleanBot,
      '--status',
      'waiting',
      '--json'
    ])
    return parseWaitingBotItemsOutput(parsed)
  }

  async function readChatHistory(
    chatId: string,
    opts?: { limit?: number; maxChars?: number; environment?: ProjectEnvironment }
  ): Promise<ChatHistoryResult> {
    if (!isValidChatId(chatId)) {
      throw new Error(`无效的聊窗 ID（${chatId}），无法读取对话历史。`)
    }
    const cleanId = normalizeChatId(chatId)
    const rawLimit = opts?.limit ?? 100
    const limit = Math.max(1, Math.min(100, Math.floor(rawLimit)))
    const parsed = (await callOrcaJson([
      'agent',
      'read',
      `orca_session_id:${cleanId}`,
      ...environmentArgs(opts?.environment),
      '--limit',
      String(limit),
      '--json'
    ])) as {
      result?: {
        entries?: Array<Record<string, unknown>>
        limited?: unknown
        state?: unknown
      }
    } | null

    const rawEntries = Array.isArray(parsed?.result?.entries) ? parsed.result.entries : []
    const messages: ChatHistoryMessage[] = []
    for (const entry of rawEntries) {
      if (!entry || typeof entry !== 'object') continue
      if (entry.kind !== 'message') continue
      if (entry.role !== 'user' && entry.role !== 'assistant') continue
      const rawText = typeof entry.text === 'string' ? entry.text : ''
      if (!rawText.trim()) continue
      const cleaned = sanitizeChatHistoryMessage(entry.role, rawText, opts?.maxChars)
      if (!cleaned) continue
      messages.push({ role: entry.role, text: cleaned })
    }

    return {
      messages,
      limited: Boolean(parsed?.result?.limited),
      ...(typeof parsed?.result?.state === 'string' ? { state: parsed.result.state } : {})
    }
  }

  async function openChat(botName: string, chatId: string, focus = true): Promise<void> {
    if (!isValidChatId(chatId)) {
      throw new Error(`无效的聊窗 ID（${chatId}），无法打开原聊窗。`)
    }
    const args = ['bot', 'chats', 'open', normalizeChatId(chatId), '--bot', botName]
    if (focus) args.push('--focus')
    args.push('--json')
    await callOrcaJson(args)
  }

  const ALREADY_CLOSED_RE = /\balready\s+closed\b|聊窗已关闭|已经关闭/i

  async function closeChat(botName: string, chatId: string): Promise<CloseChatResult> {
    if (!isValidChatId(chatId)) {
      throw new Error(`无效的聊窗 ID（${chatId}），无法关闭聊窗。`)
    }
    const cleanId = normalizeChatId(chatId)

    const attemptCloseOnce = async (): Promise<CloseChatResult> => {
      let parsed: {
        result?: {
          chats?: Array<{ chatId?: string; id?: string; status?: string; reason?: string }>
          closed?: string[] | boolean
          alreadyClosed?: string[] | boolean
          keptOpen?: Array<{ chatId?: string; id?: string; reason?: string }>
          skipped?: Array<{ chatId?: string; id?: string; reason?: string }>
        }
      } | null
      try {
        // Orca CLI exits with code 1 while emitting `{ ok: true, result: { chats: [...] } }` on stdout
        // whenever any requested chat has `status: "refused"`. Opt in to reading that structured JSON.
        parsed = (await callOrcaJson(
          ['bot', 'chats', 'close', cleanId, '--bot', botName, '--json'],
          { allowNonZeroOkJson: true }
        )) as typeof parsed
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (ALREADY_CLOSED_RE.test(msg)) {
          return { closed: true, alreadyClosed: true }
        }
        throw err
      }

      const result = parsed?.result
      const chatRows = Array.isArray(result?.chats) ? result.chats : []
      const matchedChat =
        chatRows.find((item) => {
          const rawId = item.chatId ?? item.id
          return Boolean(rawId && normalizeChatId(rawId) === cleanId)
        }) ?? (chatRows.length === 1 && !chatRows[0].chatId && !chatRows[0].id ? chatRows[0] : undefined)

      if (matchedChat) {
        const status =
          typeof matchedChat.status === 'string' ? matchedChat.status.trim().toLowerCase() : ''
        const reason = typeof matchedChat.reason === 'string' ? matchedChat.reason.trim() : ''
        if (
          status === 'already_closed' ||
          status === 'alreadyclosed' ||
          status === 'already-closed' ||
          (reason && ALREADY_CLOSED_RE.test(reason))
        ) {
          return { closed: true, alreadyClosed: true }
        }
        if (status === 'refused' || status === 'skipped') {
          if (reason && CHAT_NOT_FOUND_REASON_RE.test(reason)) {
            throw new Error(reason)
          }
          return {
            closed: false,
            refused: true,
            reason: reason || '该聊窗正在使用中，Orca 保留为打开状态'
          }
        }
        if (status === 'error' || status === 'failed' || status === 'not_found') {
          throw new Error(reason || `关闭聊窗失败（status=${status}）`)
        }
        if (status === 'closed' || status === 'ok') {
          return { closed: true }
        }
      }

      if (
        result?.alreadyClosed === true ||
        (Array.isArray(result?.alreadyClosed) &&
          result.alreadyClosed.some((id) => typeof id === 'string' && normalizeChatId(id) === cleanId))
      ) {
        return { closed: true, alreadyClosed: true }
      }

      const kept = [...(result?.keptOpen ?? []), ...(result?.skipped ?? [])]
      const keptMatch = kept.find((item) => {
        const rawId = item.chatId ?? item.id
        return Boolean(rawId && normalizeChatId(rawId) === cleanId)
      })
      if (keptMatch) {
        const reason = typeof keptMatch.reason === 'string' ? keptMatch.reason.trim() : ''
        if (reason && ALREADY_CLOSED_RE.test(reason)) {
          return { closed: true, alreadyClosed: true }
        }
        if (reason && CHAT_NOT_FOUND_REASON_RE.test(reason)) {
          throw new Error(reason)
        }
        return {
          closed: false,
          refused: true,
          reason: reason || '该聊窗正在使用中，Orca 保留为打开状态'
        }
      }
      return { closed: true }
    }

    const first = await attemptCloseOnce()
    if (
      !first.closed &&
      first.refused &&
      first.reason &&
      TRANSIENT_CLOSE_REFUSAL_RE.test(first.reason)
    ) {
      if (closeRetryDelayMs > 0) {
        await sleep(closeRetryDelayMs)
      }
      return attemptCloseOnce()
    }
    return first
  }

  async function sendToNewChat(
    botName: string,
    subject: string,
    body: string
  ): Promise<SendNewChatResult> {
    const cleanSubject = sanitizeSubject(subject)
    const beforeTs = Date.now()
    let beforeIds = new Set<string>()
    try {
      const existing = await listChats(botName, false)
      beforeIds = new Set(existing.map((c) => c.id))
    } catch {
      // Proceed even if pre-snapshot fails; receipt may directly include chatId
    }

    const receipt = await withTempBodyFile(body, async (bodyFile) =>
      callOrcaJson([
        'orchestration',
        'send',
        '--from',
        senderHandle,
        '--to',
        `bot:${botName}`,
        '--chat',
        'new',
        '--type',
        'handoff',
        '--subject',
        cleanSubject,
        '--body-file',
        bodyFile,
        '--json',
        '--full'
      ])
    )

    let chatId = extractChatIdFromSendReceipt(receipt)
    let chatTitle = cleanSubject

    if (!chatId) {
      const findCreatedChat = async (includeClosed: boolean): Promise<BotChatInfo | undefined> => {
        const after = await listChats(botName, includeClosed)
        const validNonHome = after.filter((c) => !c.home && isValidChatId(c.id))
        const newlyCreated = validNonHome.filter((c) => !beforeIds.has(c.id))
        const candidates = newlyCreated.length > 0 ? newlyCreated : validNonHome
        const needleLong = cleanSubject.slice(0, 24)
        const needleShort = cleanSubject.slice(0, 14)

        const byExact = candidates.find((c) => {
          const stripped = stripChatSenderPrefix(c.title)
          return (
            c.title === cleanSubject ||
            stripped === cleanSubject ||
            c.title.endsWith(cleanSubject)
          )
        })
        const byLong =
          needleLong.length >= 10
            ? candidates.find((c) => stripChatSenderPrefix(c.title).includes(needleLong))
            : undefined
        const byShort =
          needleShort.length >= 10
            ? candidates.find((c) => stripChatSenderPrefix(c.title).includes(needleShort))
            : undefined
        const byAsked = candidates.find(
          (c) => Boolean(c.lastAsked) && c.lastAsked!.includes(cleanSubject)
        )
        const byRecent = newlyCreated.find((c) => c.lastActivityAt >= beforeTs - 10_000)
        return byExact ?? byLong ?? byShort ?? byAsked ?? byRecent ?? newlyCreated[0]
      }

      const retryDelays =
        lookupRetryDelayMs > 0 ? [0, lookupRetryDelayMs, lookupRetryDelayMs * 2] : [0]
      for (let i = 0; i < retryDelays.length; i += 1) {
        if (retryDelays[i] > 0) {
          await sleep(retryDelays[i])
        }
        try {
          const includeClosed = i === retryDelays.length - 1
          const matched = await findCreatedChat(includeClosed)
          if (matched && isValidChatId(matched.id)) {
            chatId = matched.id
            chatTitle = matched.title || cleanSubject
            break
          }
        } catch {
          // Retry on next attempt if available
        }
      }
    }

    if (!chatId || !isValidChatId(chatId)) {
      throw new Error(
        `已向「${botName}」发送新分叉消息，但未能从 Orca 聊窗列表回查到真实聊窗 ID（已拒绝保存无效消息 ID），请稍后刷新并在 Bot 聊窗列表中确认。`
      )
    }

    return { chatId, chatTitle, raw: receipt }
  }

  async function sendToExistingChat(
    botName: string,
    chatId: string,
    subject: string,
    body: string
  ): Promise<{ raw: unknown }> {
    if (!isValidChatId(chatId)) {
      throw new Error(`无效的聊窗 ID（${chatId}），无法向该聊窗发送消息。`)
    }
    const cleanId = normalizeChatId(chatId)
    const cleanSubject = sanitizeSubject(subject)
    // Check if the target chat is currently closed; if so, reopen it first before mailing
    try {
      const chats = await listChats(botName, true)
      const target = chats.find((c) => c.id === cleanId)
      if (target?.closed) {
        await openChat(botName, cleanId, false)
      }
    } catch {
      // Fall through and let send attempt directly
    }

    const sendOnce = () =>
      withTempBodyFile(body, async (bodyFile) =>
        callOrcaJson([
          'orchestration',
          'send',
          '--from',
          senderHandle,
          '--to',
          `bot:${botName}`,
          '--chat',
          cleanId,
          '--type',
          'handoff',
          '--subject',
          cleanSubject,
          '--body-file',
          bodyFile,
          '--json',
          '--full'
        ])
      )

    try {
      const raw = await sendOnce()
      return { raw }
    } catch (firstErr) {
      const msg = firstErr instanceof Error ? firstErr.message : String(firstErr)
      if (/closed|not open|inactive|关闭/i.test(msg)) {
        await openChat(botName, cleanId, false)
        const raw = await sendOnce()
        return { raw }
      }
      throw firstErr
    }
  }

  async function listWorktrees(options?: { environment?: string }): Promise<ActiveWorktreeInfo[]> {
    try {
      const args = ['worktree', 'ps']
      if (options?.environment?.trim()) {
        args.push('--environment', options.environment.trim())
      }
      args.push('--json')
      const parsed = (await callOrcaJson(args)) as {
        result?: { worktrees?: Array<Record<string, unknown>> }
      } | null
      const rows = parsed?.result?.worktrees ?? []
      const results: ActiveWorktreeInfo[] = []
      for (const row of rows) {
        const info = parseWorktreeRow(row)
        if (info) results.push(info)
      }
      return results
    } catch {
      return []
    }
  }

  async function getActiveWorktree(): Promise<ActiveWorktreeInfo | null> {
    const rows = await listWorktrees()
    return rows.find((w) => w.isActive === true) ?? null
  }

  async function activateWorktree(worktreeId: string): Promise<boolean> {
    const cleanId = worktreeId.trim()
    if (!cleanId) return false
    const selector = formatWorktreeSelector(cleanId)

    // Git worktrees can be activated directly via `orca worktree activate`
    if (!cleanId.startsWith('folder:')) {
      try {
        await callOrcaJson(['worktree', 'activate', '--worktree', selector, '--json'])
        return true
      } catch {
        return false
      }
    }

    // Folder / Bot workspaces cannot use `orca worktree activate`; locate via `worktree ps`
    try {
      let rows = await listWorktrees()
      let row = rows.find((w) => w.worktreeId === cleanId)
      if (!row) {
        rows = await listWorktrees({ environment: 'local' })
        row = rows.find((w) => w.worktreeId === cleanId)
      }
      if (row?.isActive === true) return true

      // 1. Bot folder workspace: focus an already-open chat (or home chat) to switch active workspace
      const botName = row?.botName?.trim() || row?.displayName?.trim() || ''
      if (botName) {
        try {
          const openChats = await listChats(botName, false)
          const preferredOpen = openChats.find((c) => c.home) ?? openChats[0]
          if (preferredOpen && isValidChatId(preferredOpen.id)) {
            await openChat(botName, preferredOpen.id, true)
            return true
          }
          const allChats = await listChats(botName, true)
          const homeChat = allChats.find((c) => c.home && isValidChatId(c.id))
          if (homeChat) {
            await openChat(botName, homeChat.id, true)
            return true
          }
        } catch {
          // Not a bot folder workspace or bot has no chats; fall through to terminal fallback
        }
      }

      // 2. Non-bot folder workspace fallback: focus any open terminal in that workspace
      try {
        const termRes = (await callOrcaJson([
          'terminal',
          'list',
          '--worktree',
          selector,
          '--json'
        ])) as {
          result?: {
            terminals?: Array<{ handle?: unknown; id?: unknown; terminalId?: unknown }>
          }
        } | null
        const firstTerm = (termRes?.result?.terminals ?? []).find((t) => {
          const handle = t.handle ?? t.terminalId ?? t.id
          return typeof handle === 'string' && handle.trim().length > 0
        })
        const handle = firstTerm
          ? String(firstTerm.handle ?? firstTerm.terminalId ?? firstTerm.id).trim()
          : ''
        if (handle) {
          await callOrcaJson(['terminal', 'switch', '--terminal', handle, '--json'])
          return true
        }
      } catch {
        // Ignore fallback failure
      }
    } catch {
      return false
    }

    return false
  }

  async function listBrowserTabs(worktreeSelector?: string): Promise<BrowserTabInfo[]> {
    const args = ['browser', 'tab', 'list', '--worktree', worktreeSelector || 'all', '--json']
    const parsed = (await callOrcaJson(args)) as {
      result?: { tabs?: Array<Record<string, unknown>> }
    } | null
    const rawTabs = parsed?.result?.tabs ?? []
    return rawTabs
      .filter((t) => typeof t.browserPageId === 'string' && t.browserPageId.trim().length > 0)
      .map((t, idx) => ({
        browserPageId: String(t.browserPageId),
        index: typeof t.index === 'number' ? t.index : idx,
        url: typeof t.url === 'string' ? t.url : '',
        title: typeof t.title === 'string' ? t.title : '',
        active: Boolean(t.active),
        worktreeId: typeof t.worktreeId === 'string' ? t.worktreeId : undefined,
        loaded: typeof t.loaded === 'boolean' ? t.loaded : undefined
      }))
  }

  async function createBrowserTab(
    url: string,
    opts?: { worktreeSelector?: string; focus?: boolean; fallbackToActive?: boolean }
  ): Promise<{ browserPageId?: string }> {
    const buildArgs = (includeWorktree: boolean): string[] => {
      const args = ['browser', 'tab', 'create', '--url', url]
      if (includeWorktree && opts?.worktreeSelector) {
        args.push('--worktree', opts.worktreeSelector)
      }
      if (opts?.focus !== false) {
        args.push('--focus')
      }
      args.push('--json')
      return args
    }

    let parsed: { result?: { browserPageId?: unknown } } | null
    try {
      parsed = (await callOrcaJson(buildArgs(Boolean(opts?.worktreeSelector)))) as {
        result?: { browserPageId?: unknown }
      } | null
    } catch (err) {
      if (!opts?.worktreeSelector || opts.fallbackToActive === false) throw err
      // Fallback: omit --worktree so Orca opens the tab in the currently focused desktop workspace
      parsed = (await callOrcaJson(buildArgs(false))) as {
        result?: { browserPageId?: unknown }
      } | null
    }

    const pageId = parsed?.result?.browserPageId
    return {
      browserPageId: typeof pageId === 'string' && pageId.trim() ? pageId.trim() : undefined
    }
  }

  async function switchBrowserTab(
    pageId: string,
    opts?: { worktreeSelector?: string; focus?: boolean }
  ): Promise<void> {
    const args = ['browser', 'tab', 'switch', '--page', pageId]
    if (opts?.worktreeSelector) {
      args.push('--worktree', opts.worktreeSelector)
    }
    if (opts?.focus !== false) {
      args.push('--focus')
    }
    args.push('--json')
    try {
      await callOrcaJson(args)
    } catch (err) {
      if (!opts?.worktreeSelector) throw err
      const fallbackArgs = ['browser', 'tab', 'switch', '--page', pageId]
      if (opts?.focus !== false) fallbackArgs.push('--focus')
      fallbackArgs.push('--json')
      await callOrcaJson(fallbackArgs)
    }
  }

  async function navigateBrowserTab(
    pageId: string,
    url: string,
    opts?: { worktreeSelector?: string }
  ): Promise<void> {
    const args = ['browser', 'goto', '--page', pageId, '--url', url]
    if (opts?.worktreeSelector) {
      args.push('--worktree', opts.worktreeSelector)
    }
    args.push('--json')
    try {
      await callOrcaJson(args)
    } catch (err) {
      if (!opts?.worktreeSelector) throw err
      await callOrcaJson(['browser', 'goto', '--page', pageId, '--url', url, '--json'])
    }
  }

  return {
    listBots,
    listChats,
    listChatRuntimeStates,
    listWorktreeRuntimeSnapshot,
    listProjectSessions,
    listProjectEnvironments,
    inspectAgentSession,
    sendToProjectSession,
    switchTerminal,
    listAutomations,
    listWaitingBotItems,
    readChatHistory,
    openChat,
    closeChat,
    sendToNewChat,
    sendToExistingChat,
    getActiveWorktree,
    listWorktrees,
    activateWorktree,
    listBrowserTabs,
    createBrowserTab,
    switchBrowserTab,
    navigateBrowserTab
  }
}
