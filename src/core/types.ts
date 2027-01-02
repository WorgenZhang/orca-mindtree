export type BranchNodeRole = 'explore' | 'decision' | 'implement'

export type NodeRole = 'root' | BranchNodeRole

export type LegacyNodeRole = 'option'

export const BRANCH_ROLE_ORDER: readonly BranchNodeRole[] = [
  'explore',
  'decision',
  'implement'
] as const

export type NodeStatus = 'todo' | 'chatting' | 'queued' | 'waiting' | 'decided' | 'rejected'

export type NodeQueueSource = 'automation' | 'item' | 'both'

export interface NodeQueueMeta {
  nextRunAt?: number
  reason?: string
  source?: NodeQueueSource
  timedOut?: boolean
}

export type ViewMode = 'mindmap' | 'outline'

export type DistillStatus = 'idle' | 'distilling' | 'error'

export interface NodeDistillMeta {
  sourceVersion?: string
  subtreeSourceVersion?: string
  lastAutoText?: string
  pendingAutoConclusion?: string
  pendingSourceVersion?: string
  pendingSubtreeSourceVersion?: string
  status?: DistillStatus
  updatedAt?: number
  errorMessage?: string
}

export interface ChatHistoryMessage {
  role: 'user' | 'assistant'
  text: string
}

export interface ChatHistoryResult {
  messages: ChatHistoryMessage[]
  limited: boolean
  state?: string
}

export interface DispatchHistoryEntry {
  dispatchedAt: number
  instruction?: string
  refNodeIds?: string[]
}

export const MAX_DISPATCH_HISTORY_ENTRIES = 15

export type SessionKind = 'bot' | 'project'

export type ProjectSessionSurface = 'chat' | 'terminal'

// An execution host (including SSH) belongs to one Orca runtime. Its hostId can
// be 'local' even on a paired machine. Route by pairing ID, never by display name.
export interface ProjectEnvironment {
  id: string
  name: string
}

export interface ProjectSessionPage {
  sessions: ProjectSessionInfo[]
  environments: ProjectEnvironment[]
  unavailable: string[]
}

export function isProjectEnvironment(value: unknown): value is ProjectEnvironment {
  const env = value as ProjectEnvironment | undefined
  return typeof env?.id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(env.id) &&
    env.id !== 'local' && env.id !== 'all' && typeof env.name === 'string' && !!env.name.trim()
}

export function projectSessionKey(id: string, environment?: ProjectEnvironment): string {
  const sid = normalizeChatId(id)
  return environment ? `${environment.id}:${sid}` : sid
}

// Pairing IDs are relative to the desktop running MindTree. Never give a
// remote recipient a pointer that would resolve against the wrong runtime.
export function referenceReadCommand(
  chatId: string, source?: ProjectEnvironment, recipient?: ProjectEnvironment
): string {
  if (recipient && recipient.id !== source?.id) return '跨设备参考，请在来源设备查看该会话。'
  if ((source && !isProjectEnvironment(source)) || !/^[a-zA-Z0-9_.-]+$/.test(chatId)) {
    return '请在来源设备查看该会话。'
  }
  const flag = source && !recipient ? ` --environment ${source.id}` : ''
  return `orca agent read orca_session_id:${chatId}${flag} --limit 60 --json`
}

export function nodeEnvironment(node: MindNode | undefined, tree: MindTree): ProjectEnvironment | undefined {
  if (!node) return undefined
  return (node.projectSession ?? (node.id === tree.rootId ? tree.rootProjectSession : undefined))?.environment
}

export interface ProjectSessionRef {
  environment?: ProjectEnvironment
  runtimeState?: string
  worktreeId: string
  worktreeSelector?: string
  repoName?: string
  workspaceName?: string
  agentType?: string
  surface?: ProjectSessionSurface
  hostId?: string
  terminalHandle?: string
}

export interface ProjectSessionInfo {
  environment?: ProjectEnvironment
  sessionId: string
  title: string
  state: string
  surface: ProjectSessionSurface
  agentType?: string
  worktreeId: string
  worktreeSelector: string
  repoName?: string
  workspaceName?: string
  hostId?: string
  terminalHandle?: string
  paneKey?: string
  parentPaneKey?: string | null
  isChildWorker: boolean
  lastAsked?: string
  lastSaid?: string
  updatedAt: number
  sleeping?: boolean
}

export interface ProjectSessionSnapshot {
  sessionId: string
  state: string
  surface?: ProjectSessionSurface
  agentType?: string
  title?: string
  lastAsked?: string
  lastSaid?: string
  updatedAt: number
  worktreeId?: string
  worktreeSelector?: string
  repoName?: string
  workspaceName?: string
  hostId?: string
  terminalHandle?: string
  paneKey?: string
  parentPaneKey?: string | null
  hasActiveChildWorker?: boolean
  sleeping?: boolean
}

export interface AgentSessionPlace {
  orcaSessionId?: string
  kind?: string
  agent?: string
  state?: string
  mainAgentState?: string
  worktreeId?: string
  workspace?: string
  repo?: string
  hostId?: string
  paneKey?: string
  title?: string
  lastAssistantMessage?: string | null
  updatedAt?: number
  terminalHandle?: string
  sleeping?: boolean
}

export interface AgentSessionInspection {
  found: boolean
  sessionId: string
  kind?: ProjectSessionSurface
  places: AgentSessionPlace[]
  activePlaces: AgentSessionPlace[]
  terminalHandle?: string
  state?: string
  title?: string
  lastSaid?: string
  updatedAt?: number
  worktreeId?: string
  repoName?: string
  workspaceName?: string
  agentType?: string
  hostId?: string
  sleeping?: boolean
}

export type DispatchTarget =
  | {
      kind: 'bot'
      botName: string
    }
  | {
      kind: 'project'
      sessionId: string
      projectSession: ProjectSessionRef
      chatTitle?: string
    }

export interface MindNode {
  id: string
  parentId: string | null
  role: NodeRole
  status: NodeStatus
  title: string
  prompt?: string
  optionSplit?: boolean
  conclusion: string
  rejectReason: string
  sessionKind?: SessionKind
  projectSession?: ProjectSessionRef
  botName?: string
  botId?: string
  chatId?: string
  chatTitle?: string
  chatClosed?: boolean
  projectNeedsInput?: boolean
  sessionDisconnected?: boolean
  sessionDisconnectedReason?: string
  lastSaid?: string
  lastAsked?: string
  lastActivityAt?: number
  dispatchedAt?: number
  dispatchBaselineVersion?: string
  dispatchCount?: number
  dispatchHistory?: DispatchHistoryEntry[]
  dispatchRefNodeIds?: string[]
  distillMeta?: NodeDistillMeta
  queueMeta?: NodeQueueMeta
  createdAt: number
  updatedAt: number
  childrenOrder: string[]
}

export interface MergeRecord {
  kind?: 'main-execution'
  planRevision?: number
  mergedAt: number
  summary: string
  nodeIds: string[]
  chatId?: string
  botName?: string
  sessionKind?: SessionKind
  targetLabel?: string
}

export type PlanSuggestionSourceKind = 'node' | 'external_chat'

export interface MainPlan {
  body: string
  summary: string
  revision: number
  updatedAt: string
}

export interface MindTree {
  mainPlan?: MainPlan
  id: string
  title: string
  rootId: string
  rootBotName: string
  rootSessionKind?: SessionKind
  rootProjectSession?: ProjectSessionRef
  rootChatId?: string
  rootChatTitle?: string
  nodes: Record<string, MindNode>
  merges: MergeRecord[]
  createdAt: number
  updatedAt: number
}

export interface UserPrefs {
  viewMode: ViewMode
  closeChildChatOnDecide: boolean
  autoCloseDefaultMigrated?: boolean
  activeTreeId?: string
}

/**
 * Normalizes persisted `UserPrefs` and performs the one-time Scheme-1 default migration:
 * - Legacy stored states without `autoCloseDefaultMigrated: true` that had the old default `false`
 *   are migrated once to `defaultCloseOnDecide` (`true` unless the user explicitly set the plugin
 *   setting `closeChildChatOnDecide` to `false`).
 * - Once `autoCloseDefaultMigrated === true`, any user choice (`true` or `false`) is preserved forever.
 */
export function normalizeUserPrefs(
  rawPrefs: Partial<UserPrefs> | undefined,
  defaultCloseOnDecide: boolean
): UserPrefs {
  const viewMode: ViewMode = rawPrefs?.viewMode === 'outline' ? 'outline' : 'mindmap'
  const activeTreeId =
    typeof rawPrefs?.activeTreeId === 'string' ? rawPrefs.activeTreeId : undefined
  const alreadyMigrated = rawPrefs?.autoCloseDefaultMigrated === true

  let closeChildChatOnDecide: boolean
  if (alreadyMigrated) {
    closeChildChatOnDecide =
      typeof rawPrefs?.closeChildChatOnDecide === 'boolean'
        ? rawPrefs.closeChildChatOnDecide
        : defaultCloseOnDecide
  } else if (rawPrefs?.closeChildChatOnDecide === true) {
    closeChildChatOnDecide = true
  } else {
    closeChildChatOnDecide = defaultCloseOnDecide
  }

  return {
    viewMode,
    closeChildChatOnDecide,
    autoCloseDefaultMigrated: true,
    ...(activeTreeId !== undefined ? { activeTreeId } : {})
  }
}

export interface MindTreeSettings {
  closeChildChatOnDecide: boolean
  enableLocalAiAssist: boolean
}

export type EditableNodeField =
  | 'title'
  | 'role'
  | 'prompt'
  | 'conclusion'
  | 'rejectReason'
  | 'chatClosed'

export interface NodeFieldBaseline {
  title?: string
  role?: NodeRole | LegacyNodeRole
  status?: NodeStatus
  prompt?: string
  conclusion?: string
  rejectReason?: string
  chatClosed?: boolean
  parentId?: string | null
  pendingAutoConclusion?: string
}

export type WriteConflictKind =
  | 'state_revision'
  | 'node_fields'
  | 'node_deleted'
  | 'tree_deleted'
  | 'tree_title'

export interface WriteConflictInfo {
  kind: WriteConflictKind
  treeId?: string
  nodeId?: string
  fields?: string[]
  fieldLabels?: string[]
  expectedRevision?: number
  currentRevision: number
  summary: string
  serverValues?: Record<string, string | boolean | null>
}

export interface SaveStateOptions {
  expectedRevision?: number
  force?: boolean
  skipCascadeDiff?: boolean
}

export interface StoredMindTreeState {
  version: 1
  revision?: number
  trees: MindTree[]
  prefs: UserPrefs
}

export interface BotInfo {
  id: string
  name: string
  agent?: string
  paused?: boolean
  specialty?: string
  chatCount?: number
}

export interface BotChatTurnInfo {
  state: 'open' | 'settled' | string
  at?: number
  outcome?: 'success' | 'failure' | 'cancellation' | string
}

export interface BotChatInfo {
  id: string
  title: string
  lastActivityAt: number
  lastAsked?: string
  lastSaid?: string
  lastTurn?: BotChatTurnInfo
  home?: boolean
  self?: boolean
  closed?: boolean
  reason?: string
}

export interface WorktreeAgentInfo {
  orcaSessionId: string
  paneKey: string
  parentPaneKey?: string | null
  state: string
}

export interface ChatRuntimeState {
  agentActive: boolean
  hasActiveChildWorker: boolean
  rawState?: string
}

export interface ChatAutomationInfo {
  id: string
  name: string
  enabled: boolean
  onceBy?: number
  lastRunAt?: number
  chatId: string
}

export interface BotItemLinkInfo {
  kind: string
  ref?: string
  name?: string
  active?: boolean
  wakesAt?: number
  state?: string
  settledAt?: number | null
}

export interface WaitingBotItemInfo {
  uid?: string
  number?: number
  title?: string
  chatId: string
  waitText?: string
  waitAt?: number
  links?: BotItemLinkInfo[]
}

export interface SplitCandidate {
  title: string
  role: BranchNodeRole
  prompt: string
}

export interface ParentOptionCandidate {
  title: string
  summary: string
  suggestedRole?: BranchNodeRole
}

export type OptionExtractSourceType =
  | 'custom'
  | 'history'
  | 'live_last_said'
  | 'cached_last_said'
  | 'conclusion'
  | 'empty'

export interface ExtractParentOptionsResult {
  options: ParentOptionCandidate[]
  sourceType: OptionExtractSourceType
  sourcePreview: string
  usedEngine: 'ai' | 'heuristic'
  cached: boolean
  warning?: string
}

export interface MergeDraftItem {
  nodeId: string
  role: NodeRole
  status: NodeStatus
  title: string
  conclusion: string
  rejectReason?: string
  parentTitle?: string
  defaultChecked: boolean
}

export interface TreeProgress {
  decided: number
  rejected: number
  waiting: number
  queued: number
  chatting: number
  todo: number
  total: number
}

export interface RoleMeta {
  icon: string
  label: string
  shortLabel: string
  description: string
  badgeClass: string
}

export const ROLE_META: Record<NodeRole, RoleMeta> = {
  root: {
    icon: '🎯',
    label: '主线',
    shortLabel: '主线',
    description: '顶层主线目标',
    badgeClass: 'is-role-root'
  },
  explore: {
    icon: '🔍',
    label: '问明白',
    shortLabel: '问明白',
    description: '搞懂问题 / 查原因 / 摸现状，不拍板、不动手改代码',
    badgeClass: 'is-role-explore'
  },
  decision: {
    icon: '⚖️',
    label: '定方案',
    shortLabel: '定方案',
    description: '列选项 / 比优劣 / 给推荐，拍板定方向',
    badgeClass: 'is-role-decision'
  },
  implement: {
    icon: '🛠️',
    label: '改功能',
    shortLabel: '改功能',
    description: '方向已定，直接动手改代码、修 Bug 并汇报验证结果',
    badgeClass: 'is-role-implement'
  }
}

/**
 * Normalizes any persisted or incoming branch role into one of the 3 canonical branch roles.
 * Legacy `'option'` (备选方案) and unknown values smoothly map to `'decision'` (定方案).
 */
export function normalizeBranchRole(raw: unknown): BranchNodeRole {
  if (raw === 'explore' || raw === 'decision' || raw === 'implement') {
    return raw
  }
  return 'decision'
}

/**
 * Normalizes any persisted or incoming node role string.
 * When `isRoot` is true, always returns `'root'`; when `isRoot` is false, coerces into a branch role.
 * Legacy `'option'` (备选方案) maps to `'decision'` (定方案).
 */
export function normalizeNodeRole(raw: unknown, options?: { isRoot?: boolean }): NodeRole {
  if (options?.isRoot === true) return 'root'
  if (options?.isRoot === false) return normalizeBranchRole(raw)
  if (raw === 'root') return 'root'
  return normalizeBranchRole(raw)
}

export function getRoleMeta(role: unknown, options?: { isRoot?: boolean }): RoleMeta {
  return ROLE_META[normalizeNodeRole(role, options)]
}

export const STATUS_META: Record<NodeStatus, { dot: string; label: string }> = {
  todo: { dot: '⚪', label: '待聊' },
  chatting: { dot: '🔵', label: '聊着呢' },
  queued: { dot: '⏳', label: '等待执行' },
  waiting: { dot: '🟡', label: '等你拍板' },
  decided: { dot: '🟢', label: '已定案' },
  rejected: { dot: '⚫', label: '已否决' }
}

const INVALID_CHAT_ID_PREFIX_RE =
  /^(?:new$|msg_|task_|run_|ctx_|term_|bot:|dispatch:|run:|plugin:|@)/i

export function normalizeChatId(raw: string): string {
  let clean = raw.trim()
  if (clean.startsWith('chat:')) clean = clean.slice('chat:'.length)
  if (clean.startsWith('orca_session_id:')) clean = clean.slice('orca_session_id:'.length)
  return clean
}

/**
 * Validates that a candidate string represents a real Orca bot chat ID rather than
 * an orchestration message ID (`msg_...`), task/run/dispatch ID, bot handle, or `new`.
 */
export function isValidChatId(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (!trimmed || /\s/.test(trimmed) || INVALID_CHAT_ID_PREFIX_RE.test(trimmed)) {
    return false
  }
  const normalized = normalizeChatId(trimmed)
  if (!normalized || /\s/.test(normalized) || INVALID_CHAT_ID_PREFIX_RE.test(normalized)) {
    return false
  }
  return true
}

/**
 * Returns the canonical session kind of a tree's root (`'project'` or `'bot'`).
 * Legacy v1 trees without `rootSessionKind` default cleanly to `'bot'`.
 */
export function getTreeRootSessionKind(
  tree?: Pick<MindTree, 'rootSessionKind' | 'rootProjectSession'> | null
): SessionKind {
  if (!tree) return 'bot'
  if (tree.rootSessionKind === 'project') return 'project'
  if (tree.rootSessionKind === 'bot') return 'bot'
  if (tree.rootProjectSession?.worktreeId?.trim()) return 'project'
  return 'bot'
}

/**
 * Returns the canonical session kind of a node (`'project'` or `'bot'`).
 * Legacy nodes without `sessionKind` default cleanly to `'bot'`.
 */
export function getNodeSessionKind(
  node?: Pick<MindNode, 'id' | 'sessionKind' | 'projectSession'> | null,
  tree?: Pick<MindTree, 'rootId' | 'rootSessionKind' | 'rootProjectSession'> | null
): SessionKind {
  if (!node) return 'bot'
  if (node.sessionKind === 'project') return 'project'
  if (node.sessionKind === 'bot') return 'bot'
  if (node.projectSession?.worktreeId?.trim()) return 'project'
  if (tree && node.id === tree.rootId) {
    return getTreeRootSessionKind(tree)
  }
  return 'bot'
}

/**
 * Returns true if the node is bound to an Orca session (either a Bot chat or a Project session).
 * Project session nodes require only a non-empty `chatId` (no `botName`);
 * Bot nodes preserve the existing `chatId && botName` contract.
 */
export function isNodeBoundToSession(
  node?: Pick<MindNode, 'id' | 'chatId' | 'botName' | 'sessionKind' | 'projectSession'> | null,
  tree?: Pick<
    MindTree,
    'rootId' | 'rootBotName' | 'rootChatId' | 'rootSessionKind' | 'rootProjectSession'
  > | null
): boolean {
  if (!node) return false
  const isRoot = Boolean(tree && node.id === tree.rootId)
  const effectiveChatId = (node.chatId?.trim() || (isRoot ? tree?.rootChatId?.trim() : '') || '').trim()
  if (!effectiveChatId) return false
  if (getNodeSessionKind(node, tree) === 'project') {
    return true
  }
  const effectiveBotName = (
    node.botName?.trim() ||
    (isRoot ? tree?.rootBotName?.trim() : '') ||
    ''
  ).trim()
  return Boolean(effectiveBotName)
}

/**
 * Formats a concise human-readable project workspace location such as `<repo>/<workspace>`.
 */
export function formatProjectSessionLocation(ref?: ProjectSessionRef | null): string {
  if (!ref) return ''
  const location = formatWorkspaceLocation(ref)
  return ref.environment ? `${ref.environment.name} · ${location}` : location
}

function formatWorkspaceLocation(ref: ProjectSessionRef): string {
  const repo = ref.repoName?.trim() || ''
  const workspace = ref.workspaceName?.trim() || ''
  if (repo && workspace) {
    return repo === workspace ? repo : `${repo}/${workspace}`
  }
  if (workspace) return workspace
  if (repo) return repo
  const wtId = ref.worktreeId?.trim() || ''
  if (!wtId) return ''
  if (wtId.includes('::')) {
    const tail = wtId.split('::').pop()?.trim() || ''
    const parts = tail.split(/[\\/]/).filter(Boolean)
    return parts.at(-1) || tail || wtId
  }
  return wtId.replace(/^folder:/, '')
}

/**
 * Returns a human-readable target label for either a Bot node or a Project session node.
 */
export function getNodeTargetLabel(
  node?: Pick<
    MindNode,
    'id' | 'botName' | 'chatTitle' | 'sessionKind' | 'projectSession'
  > | null,
  tree?: Pick<
    MindTree,
    'rootId' | 'rootBotName' | 'rootChatTitle' | 'rootSessionKind' | 'rootProjectSession'
  > | null,
  options?: { withIcon?: boolean; withAgent?: boolean }
): string {
  if (!node) return ''
  const isRoot = Boolean(tree && node.id === tree.rootId)
  const kind = getNodeSessionKind(node, tree)
  if (kind === 'project') {
    const ref = node.projectSession ?? (isRoot ? tree?.rootProjectSession : undefined)
    const loc =
      formatProjectSessionLocation(ref) ||
      node.chatTitle?.trim() ||
      (isRoot ? tree?.rootChatTitle?.trim() : '') ||
      '项目会话'
    const agent = options?.withAgent && ref?.agentType?.trim() ? `（${ref.agentType.trim()}）` : ''
    const base = `${loc}${agent}`
    return options?.withIcon ? `💻 ${base}` : base
  }
  const botName = (node.botName?.trim() || (isRoot ? tree?.rootBotName?.trim() : '') || '').trim()
  if (!botName) return ''
  return options?.withIcon ? `🤖 ${botName}` : botName
}

