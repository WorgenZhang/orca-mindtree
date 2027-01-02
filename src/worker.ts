import crypto from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { createAiAssist, type AiAssist, type AiDistillResult } from './ai.ts'
import {
  CHAT_NOT_FOUND_REASON_RE,
  createOrcaCli,
  formatWorktreeSelector,
  isPairedServerBrowserError,
  isValidChatId,
  listProjectSessionPage,
  matchChatForNode,
  normalizeChatId,
  rankLocalFallbackWorktrees,
  type ActiveWorktreeInfo,
  type CloseChatResult,
  type OrcaCli
} from './cli.ts'
import {
  buildConflictErrorMessage,
  checkStateRevisionConflict,
  createSerialWriteQueue,
  isWriteConflictError,
  nextRevision,
  normalizeRevision,
  WriteConflictError
} from './core/concurrency.ts'
import {
  buildDistillLineageContext,
  cleanAssistantMessageForDistill,
  combineDistillSourceVersion,
  computeSubtreeSourceVersion,
  filterDistillMessages,
  findCascadeDistillAncestors,
  MAX_SUBTREE_CONTEXT_PURE_PARENT_CHARS,
  MAX_SUBTREE_CONTEXT_WITH_DIALOGUE_CHARS,
  OPTION_EXTRACT_MESSAGE_MAX_CHARS
} from './core/distill.ts'
import {
  alignPlanSuggestionsToSources,
  buildLocalBranchSummary,
  buildMainExecutionPayload,
  buildPlanBranchSummaryPrompt,
  extractMainPlanSummary,
  MainPlanInputError,
  MAX_MAIN_PLAN_BRANCH_SOURCES,
  MAX_MAIN_PLAN_CHARS,
  MAX_MAIN_PLAN_SESSIONS,
  MAIN_PLAN_BRANCH_CHILDREN_CHARS,
  MAIN_PLAN_BRANCH_CONCLUSION_CHARS,
  MAIN_PLAN_BRANCH_PROMPT_CHARS,
  MAIN_PLAN_CHAT_CHARS,
  MAIN_PLAN_HISTORY_CHARS,
  MAIN_PLAN_SOURCE_CHARS,
  normalizePlanChatReferences,
  saveMainPlan,
  type MainExecutionInput,
  type MainPlanSaveInput,
  type PlanBranchChildConclusion,
  type PlanBranchSourceItem,
  type PlanChatReference,
  type PlanSourceSelection,
  type PlanSuggestion
} from './core/mainPlan.ts'
import { extractParentOptionsHeuristic } from './core/heuristics.ts'
import {
  buildDispatchPayload,
  buildFollowUpDispatchPayload,
  resolveDispatchReferenceNodes
} from './core/prompts.ts'
import {
  applyAutoDistillResult,
  applyChatStatusRefresh,
  applyManualDistillResult,
  computeChatSourceVersion,
  getAncestors,
  getSyncableNodes,
  isAutoDistillEligibleNode,
  isTerminalNodeStatus,
  markNodeDispatched,
  normalizeTreeRoles,
  updateNode
} from './core/tree.ts'
import {
  formatProjectSessionLocation,
  getNodeSessionKind,
  getNodeTargetLabel,
  getTreeRootSessionKind,
  isProjectEnvironment,
  nodeEnvironment,
  projectSessionKey,
  normalizeUserPrefs,
  type AgentSessionInspection,
  type BotChatInfo,
  type BotInfo,
  type ChatAutomationInfo,
  type ChatHistoryMessage,
  type ChatRuntimeState,
  type DispatchTarget,
  type ExtractParentOptionsResult,
  type MindNode,
  type MindTree,
  type MindTreeSettings,
  type NodeDistillMeta,
  type OptionExtractSourceType,
  type ProjectEnvironment,
  type ProjectSessionInfo,
  type ProjectSessionRef,
  type ProjectSessionSnapshot,
  type SaveStateOptions,
  type SessionKind,
  type StoredMindTreeState,
  type UserPrefs,
  type WaitingBotItemInfo
} from './core/types.ts'
import type { DispatchNodeResult, OpenChatMode, SaveStateRpcOutput } from './protocol.ts'
import './protocol.ts'
import {
  selectReusableMindTreeTab,
  startMainViewServer,
  type FullStatePayload,
  type MainViewBackend,
  type MainViewServer,
  type MainViewServerOptions,
  type MainViewWriteTx,
  type OpenChatBackendResult
} from './server.ts'

const STORAGE_KEY = 'mindtree.state.v1'
const SERVER_BINDING_KEY = 'mindtree.serverBinding.v1'
const MINDTREE_TAB_URL_RE = /^http:\/\/127\.0\.0\.1:\d+\/mindtree(?:[/?#]|$)/
const CHAT_NOT_FOUND_ERR_RE = CHAT_NOT_FOUND_REASON_RE

function collectUsedChatIds(tree: MindTree, excludeNodeId: string): Set<string> {
  const used = new Set<string>()
  for (const n of Object.values(tree.nodes)) {
    if (n.id === excludeNodeId) continue
    if (n.chatId && isValidChatId(n.chatId)) {
      used.add(normalizeChatId(n.chatId))
    }
  }
  return used
}

function findTargetNodeRef(
  trees: readonly MindTree[],
  query: { botName?: string; chatId: string; treeId?: string; nodeId?: string; sessionKind?: SessionKind }
): { treeIdx: number; nodeId: string } | null {
  if (query.treeId && query.nodeId) {
    const idx = trees.findIndex((t) => t.id === query.treeId)
    if (idx >= 0 && trees[idx].nodes[query.nodeId]) {
      return { treeIdx: idx, nodeId: query.nodeId }
    }
  }

  const needle = normalizeChatId(query.chatId)
  if (!needle) return null

  for (let i = 0; i < trees.length; i += 1) {
    const tree = trees[i]
    for (const node of Object.values(tree.nodes)) {
      if (!node.chatId || normalizeChatId(node.chatId) !== needle) continue
      const kind = getNodeSessionKind(node, tree)
      if (query.sessionKind === 'project' || (!query.botName && kind === 'project')) {
        if (kind === 'project') return { treeIdx: i, nodeId: node.id }
        continue
      }
      const nodeBot = node.botName || (node.id === tree.rootId ? tree.rootBotName : undefined)
      if (nodeBot === query.botName) {
        return { treeIdx: i, nodeId: node.id }
      }
    }
    if (tree.rootChatId && normalizeChatId(tree.rootChatId) === needle) {
      const rootKind = getTreeRootSessionKind(tree)
      if (query.sessionKind === 'project' || (!query.botName && rootKind === 'project')) {
        if (rootKind === 'project') return { treeIdx: i, nodeId: tree.rootId }
      } else if (tree.rootBotName === query.botName) {
        return { treeIdx: i, nodeId: tree.rootId }
      }
    }
  }

  return null
}

function findSessionOccupantNode(
  tree: MindTree,
  sessionId: string,
  environment?: ProjectEnvironment,
  excludeNodeId?: string
): { nodeId: string; title: string } | null {
  const needle = projectSessionKey(sessionId, environment)
  if (!needle) return null
  for (const node of Object.values(tree.nodes)) {
    if (!node || node.id === excludeNodeId) continue
    const rawId = node.chatId || (node.id === tree.rootId ? tree.rootChatId : undefined)
    if (rawId && isValidChatId(rawId) && projectSessionKey(rawId, nodeEnvironment(node, tree)) === needle) {
      return { nodeId: node.id, title: node.title || '未命名节点' }
    }
  }
  return null
}

interface StoredServerBinding {
  port: number
  token: string
}

const DEFAULT_PREFS: UserPrefs = {
  viewMode: 'mindmap',
  closeChildChatOnDecide: true,
  autoCloseDefaultMigrated: true
}

export interface BackgroundSyncOptions {
  enabled?: boolean
  chattingIntervalMs?: number
  queuedIntervalMs?: number
  waitingIntervalMs?: number
}

export interface WorkerDeps {
  cli?: OrcaCli
  ai?: AiAssist
  now?: () => number
  startServer?: (backend: MainViewBackend, options?: MainViewServerOptions) => Promise<MainViewServer>
  backgroundSync?: BackgroundSyncOptions
  autoDistill?: {
    enabled?: boolean
    maxConcurrency?: number
    cascadeDebounceMs?: number
  }
}

export interface RefreshChattingResult {
  tree?: MindTree
  trees?: MindTree[]
  changedNodeIds: string[]
  waitingNodeIds: string[]
  queuedNodeIds?: string[]
  timedOutNodeIds?: string[]
  chattingNodeIds: string[]
  distillQueuedNodeIds?: string[]
  unavailableDevices?: string[]
  unavailableEnvironmentIds?: string[]
  autoClosedNodeIds?: string[]
}

export interface RegisteredWorkerHandle {
  reattachExistingTabs(): Promise<number>
  ensureServerRunning(): Promise<void>
  syncAllNow(): Promise<RefreshChattingResult>
  waitForIdleDistills(): Promise<void>
  dispose(): Promise<void>
}

function normalizeStoredState(raw: unknown, defaultCloseOnDecide: boolean): StoredMindTreeState {
  if (!raw || typeof raw !== 'object') {
    return {
      version: 1,
      revision: 0,
      trees: [],
      prefs: {
        ...DEFAULT_PREFS,
        closeChildChatOnDecide: defaultCloseOnDecide,
        autoCloseDefaultMigrated: true
      }
    }
  }
  const obj = raw as Partial<StoredMindTreeState>
  const trees = Array.isArray(obj.trees) ? (obj.trees as MindTree[]).map(normalizeTreeRoles) : []
  const rawPrefs = obj.prefs && typeof obj.prefs === 'object' ? (obj.prefs as Partial<UserPrefs>) : undefined
  return {
    version: 1,
    revision: normalizeRevision(obj.revision),
    trees: [...trees].sort((a, b) => b.updatedAt - a.updatedAt),
    prefs: normalizeUserPrefs(rawPrefs, defaultCloseOnDecide)
  }
}

async function readSettings(orca: OrcaWorkerApi): Promise<MindTreeSettings> {
  try {
    const closeChild = await orca.settings.get('closeChildChatOnDecide')
    const enableAi = await orca.settings.get('enableLocalAiAssist')
    return {
      closeChildChatOnDecide: typeof closeChild === 'boolean' ? closeChild : true,
      enableLocalAiAssist: typeof enableAi === 'boolean' ? enableAi : true
    }
  } catch {
    return {
      closeChildChatOnDecide: true,
      enableLocalAiAssist: true
    }
  }
}

async function loadStoredState(
  orca: OrcaWorkerApi,
  settings: MindTreeSettings
): Promise<StoredMindTreeState> {
  const raw = await orca.storage.get(STORAGE_KEY)
  return normalizeStoredState(raw, settings.closeChildChatOnDecide)
}

function toCleanJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

let activeWorkerHandle: RegisteredWorkerHandle | null = null

export function registerWorkerHandlers(
  orca: OrcaWorkerApi,
  deps: WorkerDeps = {}
): RegisteredWorkerHandle {
  const cli = deps.cli ?? createOrcaCli()
  const ai = deps.ai ?? createAiAssist()
  const nowFn = deps.now ?? (() => Date.now())
  const serverStarter =
    deps.startServer ?? ((b: MainViewBackend, opts?: MainViewServerOptions) => startMainViewServer(b, opts))

  let mainViewServer: MainViewServer | null = null
  let serverStartPromise: Promise<MainViewServer> | null = null
  let openMainViewQueue: Promise<unknown> = Promise.resolve()
  const writeQueue = createSerialWriteQueue()
  let lastInternalWriteAt = 0
  let disposed = false

  function serializeStatePatch<T>(fn: () => Promise<T>): Promise<T> {
    return writeQueue.run(fn)
  }

  const bgSyncEnabled = deps.backgroundSync?.enabled ?? true
  const bgChattingIntervalMs = Math.max(10, deps.backgroundSync?.chattingIntervalMs ?? 10_000)
  const bgQueuedIntervalMs = Math.max(10, deps.backgroundSync?.queuedIntervalMs ?? bgChattingIntervalMs)
  const bgWaitingIntervalMs = Math.max(10, deps.backgroundSync?.waitingIntervalMs ?? 30_000)
  const autoDistillEnabled = deps.autoDistill?.enabled ?? true
  const maxDistillConcurrency = Math.max(1, Math.min(2, deps.autoDistill?.maxConcurrency ?? 2))
  const cascadeDebounceMs = Math.max(10, deps.autoDistill?.cascadeDebounceMs ?? 1_200)
  let bgSyncTimer: ReturnType<typeof setTimeout> | null = null
  let bgSyncCurrentIntervalMs: number | null = null
  let activeAllRefresh: Promise<RefreshChattingResult> | null = null
  const REMOTE_ENV_BACKOFF_STEPS_MS = [30_000, 60_000, 120_000, 300_000] as const
  const remoteEnvBackoffById = new Map<
    string,
    { consecutiveFailures: number; nextRetryAt: number }
  >()

  interface AutoDistillTask {
    treeId: string
    nodeId: string
    chatSourceVersion: string
    subtreeSourceVersion: string
    combinedVersion: string
    trigger: 'chat' | 'cascade'
  }

  interface PendingCascadeBatch {
    timer: ReturnType<typeof setTimeout>
    /** Maps ancestorId -> its pre-burst subtreeSourceVersion baseline */
    baselines: Map<string, string>
  }

  const distillKey = (treeId: string, nodeId: string): string => `${treeId}::${nodeId}`
  const inFlightDistillVersions = new Map<string, string>()
  const runningDistillKeys = new Set<string>()
  const failedDistillVersions = new Map<string, string>()
  const pendingCascades = new Map<string, PendingCascadeBatch>()
  const distillQueue: AutoDistillTask[] = []
  let runningDistillCount = 0
  const idleDistillWaiters: Array<() => void> = []

  function clearAllPendingCascades(): void {
    for (const batch of pendingCascades.values()) {
      clearTimeout(batch.timer)
    }
    pendingCascades.clear()
  }

  function resolveIdleDistillWaitersIfDone(): void {
    if (runningDistillCount === 0 && distillQueue.length === 0 && idleDistillWaiters.length > 0) {
      const waiters = idleDistillWaiters.splice(0, idleDistillWaiters.length)
      for (const resolve of waiters) resolve()
    }
  }

  function waitForIdleDistills(): Promise<void> {
    if (runningDistillCount === 0 && distillQueue.length === 0) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      idleDistillWaiters.push(resolve)
    })
  }

  async function readHistorySilently(
    chatId: string | undefined,
    nodeTitle: string,
    environment?: ProjectEnvironment
  ): Promise<{ messages?: ChatHistoryMessage[]; limited: boolean }> {
    if (!chatId || !isValidChatId(chatId) || !cli.readChatHistory) {
      return { limited: false }
    }
    try {
      const history = await cli.readChatHistory(chatId, {
        limit: 100,
        ...(environment ? { environment } : {}),
        maxChars: Number.POSITIVE_INFINITY
      })
      return { messages: history.messages, limited: history.limited }
    } catch (err) {
      if (!disposed) {
        orca.log(
          `静默读取分叉「${nodeTitle}」对话历史失败，降级使用最新回复：${err instanceof Error ? err.message : String(err)}`
        )
      }
      return { limited: false }
    }
  }

  /**
   * Single unified distillation pipeline shared by BOTH background auto-distill (chat & cascade)
   * and user-triggered manual distill (`✨ 提炼定论` / `POST /api/distill`).
   * Strictly reads ONLY the target node's own chat history (zero N+1 child history reads) and
   * builds the in-memory 1A + 2B + 3A lineage snapshot from persisted `MindTree` fields.
   */
  async function runUnifiedDistill(params: {
    tree: MindTree
    nodeId: string
    nodeTitle: string
    nodePrompt?: string
    chatId?: string
    lastSaid: string
    previousConclusion?: string
    enableAi: boolean
    allowHeuristicFallback: boolean
    shouldAbort?: () => boolean
  }): Promise<AiDistillResult | null> {
    const { messages, limited } = await readHistorySilently(
      params.chatId, params.nodeTitle, nodeEnvironment(params.tree.nodes[params.nodeId], params.tree)
    )
    if (disposed || params.shouldAbort?.()) {
      return null
    }

    const cleanedMessages = filterDistillMessages(messages, Number.POSITIVE_INFINITY)
    const cleanedLastSaid = cleanAssistantMessageForDistill(params.lastSaid)
    const hasOwnDialogue = cleanedMessages.length > 0 || cleanedLastSaid.length >= 6
    const lineage = buildDistillLineageContext(params.tree, params.nodeId, {
      subtreeBudgetChars: hasOwnDialogue
        ? MAX_SUBTREE_CONTEXT_WITH_DIALOGUE_CHARS
        : MAX_SUBTREE_CONTEXT_PURE_PARENT_CHARS
    })

    return ai.distillConclusion({
      nodeTitle: params.nodeTitle,
      nodePrompt: params.nodePrompt,
      lastSaid: params.lastSaid.trim(),
      messages,
      limited,
      previousConclusion: params.previousConclusion,
      lineage,
      enableAi: params.enableAi,
      allowHeuristicFallback: params.allowHeuristicFallback
    })
  }

  async function runAutoDistillTask(task: AutoDistillTask): Promise<void> {
    const key = distillKey(task.treeId, task.nodeId)
    if (disposed) return

    try {
      const settings = await readSettings(orca)
      const state = await loadStoredState(orca, settings)
      if (disposed) return

      const tree = state.trees.find((t) => t.id === task.treeId)
      const node = tree?.nodes[task.nodeId]
      const clearStaleDistilling = async (): Promise<void> => {
        await serializeStatePatch(async () => {
          if (disposed) return
          const curSettings = await readSettings(orca)
          const curState = await loadStoredState(orca, curSettings)
          const idx = curState.trees.findIndex((t) => t.id === task.treeId)
          if (idx < 0) return
          const curTree = curState.trees[idx]
          const curNode = curTree.nodes[task.nodeId]
          if (!curNode || curNode.distillMeta?.status !== 'distilling') return
          const now = nowFn()
          const nextTrees = [...curState.trees]
          nextTrees[idx] = updateNode(
            curTree,
            task.nodeId,
            {
              distillMeta: {
                ...curNode.distillMeta,
                status: 'idle',
                updatedAt: now
              }
            },
            now
          )
          await persistStateUnlocked(nextTrees, curState.prefs, { skipCascadeDiff: true })
        })
      }

      if (!tree || !node || !isAutoDistillEligibleNode(tree, node)) {
        await clearStaleDistilling()
        return
      }

      if (inFlightDistillVersions.get(key) !== task.combinedVersion) {
        return
      }

      const effectiveChatId =
        node.chatId && isValidChatId(node.chatId)
          ? normalizeChatId(node.chatId)
          : node.id === tree.rootId && tree.rootChatId && isValidChatId(tree.rootChatId)
            ? normalizeChatId(tree.rootChatId)
            : undefined
      const liveSubtreeVersion = computeSubtreeSourceVersion(tree, task.nodeId)
      const hasAnyInput =
        Boolean(effectiveChatId) || Boolean(node.lastSaid?.trim()) || Boolean(liveSubtreeVersion)
      if (!hasAnyInput) {
        await clearStaleDistilling()
        return
      }

      const currentConclusion = node.conclusion.trim()
      const lastAuto = node.distillMeta?.lastAutoText?.trim() ?? ''
      const hasExistingConclusion = currentConclusion.length > 0
      const isUserEdited = hasExistingConclusion && currentConclusion !== lastAuto
      const allowHeuristicFallback =
        !hasExistingConclusion || !settings.enableLocalAiAssist || !isUserEdited

      const distilled = await runUnifiedDistill({
        tree,
        nodeId: task.nodeId,
        nodeTitle: node.title,
        nodePrompt: node.prompt,
        chatId: effectiveChatId,
        lastSaid: node.lastSaid ?? '',
        previousConclusion: currentConclusion || undefined,
        enableAi: settings.enableLocalAiAssist,
        allowHeuristicFallback,
        shouldAbort: () => inFlightDistillVersions.get(key) !== task.combinedVersion
      })

      if (!distilled || disposed || inFlightDistillVersions.get(key) !== task.combinedVersion) {
        return
      }

      // Reload fresh state inside serialized patch lock so concurrent auto-close / auto-distill writes never clobber each other
      await serializeStatePatch(async () => {
        if (disposed) return
        const latestSettings = await readSettings(orca)
        const latestState = await loadStoredState(orca, latestSettings)
        if (disposed) return

        const latestIdx = latestState.trees.findIndex((t) => t.id === task.treeId)
        if (latestIdx < 0) return
        const latestTree = latestState.trees[latestIdx]
        const latestNode = latestTree.nodes[task.nodeId]
        if (!latestNode) return

        const now = nowFn()

        // Guard: node was locked/rejected/resumed chatting while we were distilling
        if (!isAutoDistillEligibleNode(latestTree, latestNode)) {
          if (latestNode.distillMeta?.status === 'distilling') {
            const nextTrees = [...latestState.trees]
            nextTrees[latestIdx] = updateNode(
              latestTree,
              task.nodeId,
              {
                distillMeta: {
                  ...latestNode.distillMeta,
                  status: 'idle',
                  updatedAt: now
                }
              },
              now
            )
            await persistStateUnlocked(nextTrees, latestState.prefs, { skipCascadeDiff: true })
          }
          return
        }

        // Guard: subtree changed again while we were distilling -> drop stale result
        const postSubtreeVersion = computeSubtreeSourceVersion(latestTree, task.nodeId)
        if (postSubtreeVersion !== liveSubtreeVersion) {
          const hasQueuedFollowup = distillQueue.some(
            (item) => item.treeId === task.treeId && item.nodeId === task.nodeId
          )
          if (!hasQueuedFollowup && latestNode.distillMeta?.status === 'distilling') {
            const nextTrees = [...latestState.trees]
            nextTrees[latestIdx] = updateNode(
              latestTree,
              task.nodeId,
              {
                distillMeta: {
                  ...latestNode.distillMeta,
                  status: 'idle',
                  updatedAt: now
                }
              },
              now
            )
            await persistStateUnlocked(nextTrees, latestState.prefs, { skipCascadeDiff: true })
          }
          return
        }

        // Guard: user manually distilled or newer turn already settled this exact version
        const metaChat = latestNode.distillMeta?.sourceVersion ?? ''
        const metaSubtree = latestNode.distillMeta?.subtreeSourceVersion ?? ''
        if (
          latestNode.distillMeta?.status === 'idle' &&
          (!task.chatSourceVersion || metaChat === task.chatSourceVersion) &&
          metaSubtree === liveSubtreeVersion
        ) {
          return
        }
        const latestLiveChatVersion = computeChatSourceVersion({
          lastActivityAt: latestNode.lastActivityAt ?? 0,
          lastSaid: latestNode.lastSaid
        })
        if (
          inFlightDistillVersions.get(key) !== task.combinedVersion ||
          (task.chatSourceVersion &&
            latestNode.distillMeta?.sourceVersion &&
            latestNode.distillMeta.sourceVersion !== task.chatSourceVersion &&
            latestNode.distillMeta.sourceVersion === latestLiveChatVersion)
        ) {
          return
        }

        const cleanConclusion = distilled.conclusion.trim()
        if (!cleanConclusion) {
          if (distilled.skippedNoContent) {
            // Pure process-receipt turn with no substantive reply yet: keep existing conclusion & settle cleanly
            failedDistillVersions.delete(key)
            const settledMeta: NodeDistillMeta = {
              ...(latestNode.distillMeta ?? {}),
              ...(task.chatSourceVersion ? { sourceVersion: task.chatSourceVersion } : {}),
              ...(liveSubtreeVersion ? { subtreeSourceVersion: liveSubtreeVersion } : {}),
              status: 'idle',
              updatedAt: now
            }
            delete settledMeta.errorMessage
            const nextTrees = [...latestState.trees]
            nextTrees[latestIdx] = updateNode(
              latestTree,
              task.nodeId,
              { distillMeta: settledMeta },
              now
            )
            await persistStateUnlocked(nextTrees, latestState.prefs, { skipCascadeDiff: true })
            return
          }
          // AI unavailable/timed out while node already has hand-edited content: NEVER overwrite old conclusion
          failedDistillVersions.set(key, task.combinedVersion)
          const reason = distilled.error || '自动提炼暂不可用，已保留原核心记录'
          orca.log(`分叉「${latestNode.title}」自动提炼跳过覆盖：${reason}`)
          const nextMeta: NodeDistillMeta = {
            ...(latestNode.distillMeta ?? {}),
            status: 'error',
            updatedAt: now,
            errorMessage: reason
          }
          const nextTrees = [...latestState.trees]
          nextTrees[latestIdx] = updateNode(latestTree, task.nodeId, { distillMeta: nextMeta }, now)
          await persistStateUnlocked(nextTrees, latestState.prefs, { skipCascadeDiff: true })
          return
        }

        failedDistillVersions.delete(key)
        const applied = applyAutoDistillResult(latestTree, task.nodeId, {
          conclusion: cleanConclusion,
          sourceVersion: task.chatSourceVersion || undefined,
          subtreeSourceVersion: liveSubtreeVersion,
          now
        })
        if (applied.tree !== latestTree) {
          const nextTrees = [...latestState.trees]
          nextTrees[latestIdx] = applied.tree
          await persistStateUnlocked(nextTrees, latestState.prefs, { skipCascadeDiff: true })
          const fallbackHint =
            distilled.source === 'heuristic' && distilled.aiFailed && distilled.error
              ? `（AI 不可用已降级本地兜底：${distilled.error}）`
              : `（${distilled.source}）`
          orca.log(
            applied.applied === 'pending'
              ? `节点「${latestNode.title}」已提炼出新版核心记录（检测到手改，已暂存待确认）`
              : `节点「${latestNode.title}」已自动合并更新核心记录${fallbackHint}`
          )
        }
      })
    } catch (err) {
      if (!disposed) {
        failedDistillVersions.set(key, task.combinedVersion)
        orca.log(
          `后台自动提炼节点失败（${task.nodeId}）：${err instanceof Error ? err.message : String(err)}`
        )
        try {
          await serializeStatePatch(async () => {
            if (disposed) return
            const latestSettings = await readSettings(orca)
            const latestState = await loadStoredState(orca, latestSettings)
            const idx = latestState.trees.findIndex((t) => t.id === task.treeId)
            if (idx >= 0) {
              const node = latestState.trees[idx].nodes[task.nodeId]
              if (node && node.distillMeta?.status === 'distilling') {
                const now = nowFn()
                const nextTrees = [...latestState.trees]
                nextTrees[idx] = updateNode(
                  latestState.trees[idx],
                  task.nodeId,
                  {
                    distillMeta: {
                      ...node.distillMeta,
                      status: 'error',
                      updatedAt: now,
                      errorMessage: err instanceof Error ? err.message : String(err)
                    }
                  },
                  now
                )
                await persistStateUnlocked(nextTrees, latestState.prefs, { skipCascadeDiff: true })
              }
            }
          })
        } catch {
          // ignore secondary persistence error
        }
      }
    } finally {
      runningDistillKeys.delete(key)
      const stillQueued = distillQueue.some(
        (item) => item.treeId === task.treeId && item.nodeId === task.nodeId
      )
      if (!stillQueued && inFlightDistillVersions.get(key) === task.combinedVersion) {
        inFlightDistillVersions.delete(key)
      }
      runningDistillCount = Math.max(0, runningDistillCount - 1)
      drainDistillQueue()
      resolveIdleDistillWaitersIfDone()
    }
  }

  function drainDistillQueue(): void {
    if (disposed) {
      distillQueue.length = 0
      inFlightDistillVersions.clear()
      runningDistillKeys.clear()
      resolveIdleDistillWaitersIfDone()
      return
    }
    while (runningDistillCount < maxDistillConcurrency && distillQueue.length > 0) {
      const nextIdx = distillQueue.findIndex(
        (item) => !runningDistillKeys.has(distillKey(item.treeId, item.nodeId))
      )
      if (nextIdx < 0) break
      const [next] = distillQueue.splice(nextIdx, 1)
      const nextKey = distillKey(next.treeId, next.nodeId)
      runningDistillKeys.add(nextKey)
      runningDistillCount += 1
      void runAutoDistillTask(next)
    }
  }

  function enqueueAutoDistill(task: AutoDistillTask): boolean {
    if (!autoDistillEnabled || disposed) return false
    const key = distillKey(task.treeId, task.nodeId)
    if (inFlightDistillVersions.get(key) === task.combinedVersion) {
      return false
    }
    if (failedDistillVersions.get(key) === task.combinedVersion) {
      return false
    }

    inFlightDistillVersions.set(key, task.combinedVersion)
    const existingIdx = distillQueue.findIndex(
      (q) => q.treeId === task.treeId && q.nodeId === task.nodeId
    )
    if (existingIdx >= 0) {
      distillQueue[existingIdx] = task
    } else {
      distillQueue.push(task)
    }
    drainDistillQueue()
    return true
  }

  async function flushCascadeBatch(
    treeId: string,
    baselines: ReadonlyMap<string, string>
  ): Promise<void> {
    if (!autoDistillEnabled || disposed || baselines.size === 0) return
    try {
      const tasksToEnqueue = await serializeStatePatch(async (): Promise<AutoDistillTask[]> => {
        if (disposed) return []
        const settings = await readSettings(orca)
        const state = await loadStoredState(orca, settings)
        if (disposed) return []

        const idx = state.trees.findIndex((t) => t.id === treeId)
        if (idx < 0) return []
        const origTree = state.trees[idx]
        let stagedTree = origTree
        const now = nowFn()

        // Sort affected ancestors strictly bottom-up (deepest first, root last)
        const sortedEntries = Array.from(baselines.entries())
          .filter(([nodeId]) => Boolean(origTree.nodes[nodeId]))
          .sort(
            ([idA], [idB]) =>
              getAncestors(origTree, idB).length - getAncestors(origTree, idA).length
          )

        const pendingTasks: AutoDistillTask[] = []

        for (const [nodeId, burstBaseline] of sortedEntries) {
          const node = stagedTree.nodes[nodeId]
          if (!node || !isAutoDistillEligibleNode(stagedTree, node)) continue

          const liveSubtreeVer = computeSubtreeSourceVersion(stagedTree, nodeId)
          if (liveSubtreeVer === burstBaseline) continue
          if (
            node.distillMeta?.subtreeSourceVersion !== undefined &&
            node.distillMeta.subtreeSourceVersion === liveSubtreeVer
          ) {
            continue
          }

          const boundChatId =
            node.chatId || (node.id === stagedTree.rootId ? stagedTree.rootChatId : undefined)
          const hasOwnInput =
            Boolean(boundChatId && isValidChatId(boundChatId)) || Boolean(node.lastSaid?.trim())
          if (!hasOwnInput && !liveSubtreeVer) {
            // Pure parent whose last 2B descendant was unlocked: skip rather than overwriting with empty text
            continue
          }

          const chatVer = node.distillMeta?.sourceVersion ?? ''
          const combinedVersion = combineDistillSourceVersion(chatVer, liveSubtreeVer)
          if (!combinedVersion) continue

          const key = distillKey(stagedTree.id, nodeId)
          if (
            inFlightDistillVersions.get(key) === combinedVersion ||
            failedDistillVersions.get(key) === combinedVersion
          ) {
            continue
          }

          const stagedMeta: NodeDistillMeta = {
            ...(node.distillMeta ?? {}),
            status: 'distilling',
            updatedAt: now
          }
          delete stagedMeta.errorMessage
          stagedTree = {
            ...stagedTree,
            nodes: {
              ...stagedTree.nodes,
              [nodeId]: {
                ...node,
                distillMeta: stagedMeta
              }
            }
          }
          pendingTasks.push({
            treeId: stagedTree.id,
            nodeId,
            chatSourceVersion: chatVer,
            subtreeSourceVersion: liveSubtreeVer,
            combinedVersion,
            trigger: 'cascade'
          })
        }

        if (pendingTasks.length === 0) return []

        if (stagedTree !== origTree) {
          const nextTrees = [...state.trees]
          nextTrees[idx] = stagedTree
          await persistStateUnlocked(nextTrees, state.prefs, { skipCascadeDiff: true })
        }

        return pendingTasks
      })

      for (const task of tasksToEnqueue) {
        enqueueAutoDistill(task)
      }
    } catch (err) {
      if (!disposed) {
        orca.log(
          `级联自动提炼父节点失败（${treeId}）：${err instanceof Error ? err.message : String(err)}`
        )
      }
    }
  }

  function scheduleCascadeDistill(
    treeId: string,
    prevTree: MindTree,
    ancestorIds: readonly string[]
  ): void {
    if (!autoDistillEnabled || disposed || ancestorIds.length === 0) return

    let batch = pendingCascades.get(treeId)
    if (batch) {
      clearTimeout(batch.timer)
    } else {
      batch = {
        timer: setTimeout(() => undefined, 0),
        baselines: new Map()
      }
      clearTimeout(batch.timer)
      pendingCascades.set(treeId, batch)
    }

    for (const ancestorId of ancestorIds) {
      if (!batch.baselines.has(ancestorId)) {
        const baseVer = prevTree.nodes[ancestorId]
          ? computeSubtreeSourceVersion(prevTree, ancestorId)
          : ''
        batch.baselines.set(ancestorId, baseVer)
      }
    }

    const activeBatch = batch
    activeBatch.timer = setTimeout(() => {
      if (pendingCascades.get(treeId) === activeBatch) {
        pendingCascades.delete(treeId)
      }
      void flushCascadeBatch(treeId, activeBatch.baselines)
    }, cascadeDebounceMs)
    activeBatch.timer.unref?.()
  }

  function clearBackgroundSyncTimer(): void {
    if (bgSyncTimer !== null) {
      clearTimeout(bgSyncTimer)
      bgSyncTimer = null
    }
    bgSyncCurrentIntervalMs = null
  }

  function computeNextSyncIntervalMs(trees: readonly MindTree[]): number | null {
    let hasQueued = false
    let hasWaiting = false
    for (const tree of trees) {
      for (const node of getSyncableNodes(tree)) {
        if (node.id === tree.rootId) continue
        if (node.status === 'chatting') return bgChattingIntervalMs
        if (node.status === 'queued') hasQueued = true
        if (node.status === 'waiting') hasWaiting = true
      }
    }
    if (hasQueued) return bgQueuedIntervalMs
    return hasWaiting ? bgWaitingIntervalMs : null
  }

  function scheduleBackgroundSync(trees: readonly MindTree[]): void {
    if (!bgSyncEnabled || disposed) return
    const nextInterval = computeNextSyncIntervalMs(trees)
    if (nextInterval === null) {
      clearBackgroundSyncTimer()
      return
    }
    if (bgSyncTimer !== null && bgSyncCurrentIntervalMs === nextInterval) {
      return
    }
    clearBackgroundSyncTimer()
    bgSyncCurrentIntervalMs = nextInterval
    bgSyncTimer = setTimeout(() => {
      bgSyncTimer = null
      bgSyncCurrentIntervalMs = null
      if (disposed) return
      void refreshChatting()
        .catch((err) => {
          if (!disposed) {
            orca.log(`后台同步节点状态失败：${err instanceof Error ? err.message : String(err)}`)
          }
        })
        .finally(() => {
          if (disposed) return
          void loadFullState()
            .then((latest) => {
              if (!disposed) scheduleBackgroundSync(latest.trees)
            })
            .catch(() => undefined)
        })
    }, nextInterval)
    bgSyncTimer.unref?.()
  }

  async function safeListWorktreeRuntimeSnapshot(environment?: ProjectEnvironment): Promise<{
    unavailable?: boolean
    runtimeByChatId: Record<string, ChatRuntimeState>
    projectSnapshotsBySessionId: Record<string, ProjectSessionSnapshot>
  }> {
    if (cli.listWorktreeRuntimeSnapshot) {
      try {
        return await cli.listWorktreeRuntimeSnapshot(environment)
      } catch (err) {
        if (!disposed) {
          orca.log(
            `读取 worktree 运行态失败，降级为仅依据聊窗快照判定：${err instanceof Error ? err.message : String(err)}`
          )
        }
        return { runtimeByChatId: {}, projectSnapshotsBySessionId: {}, unavailable: true }
      }
    }
    if (environment || !cli.listChatRuntimeStates) {
      return { runtimeByChatId: {}, projectSnapshotsBySessionId: {} }
    }
    try {
      const runtimeByChatId = await cli.listChatRuntimeStates()
      return { runtimeByChatId, projectSnapshotsBySessionId: {} }
    } catch (err) {
      if (!disposed) {
        orca.log(
          `读取 worktree 运行态失败，降级为仅依据聊窗快照判定：${err instanceof Error ? err.message : String(err)}`
        )
      }
      return { runtimeByChatId: {}, projectSnapshotsBySessionId: {} }
    }
  }

  async function safeListChatRuntimeStates(): Promise<Record<string, ChatRuntimeState>> {
    const snap = await safeListWorktreeRuntimeSnapshot()
    return snap.runtimeByChatId
  }

  async function listProjectSessions(): Promise<ProjectSessionInfo[]> {
    if (!cli.listProjectSessions) return []
    return cli.listProjectSessions()
  }

  async function safeListAutomations(): Promise<ChatAutomationInfo[]> {
    if (!cli.listAutomations) return []
    try {
      return await cli.listAutomations()
    } catch (err) {
      if (!disposed) {
        orca.log(
          `读取 Orca 自动化列表失败，降级忽略定时接力信号：${err instanceof Error ? err.message : String(err)}`
        )
      }
      return []
    }
  }

  async function safeListWaitingBotItems(botName: string): Promise<WaitingBotItemInfo[]> {
    if (!cli.listWaitingBotItems) return []
    try {
      return await cli.listWaitingBotItems(botName)
    } catch (err) {
      if (!disposed) {
        orca.log(
          `读取 ${botName} 等待事项失败，降级忽略 item waiting 信号：${err instanceof Error ? err.message : String(err)}`
        )
      }
      return []
    }
  }

  async function loadFullState(): Promise<FullStatePayload & { revision: number }> {
    const settings = await readSettings(orca)
    const state = await loadStoredState(orca, settings)
    scheduleBackgroundSync(state.trees)
    return toCleanJson({
      revision: normalizeRevision(state.revision),
      trees: state.trees,
      prefs: state.prefs,
      settings
    })
  }

  /**
   * Low-level persistence primitive. Callers MUST already hold `writeQueue`.
   */
  async function persistStateUnlocked(
    trees: MindTree[],
    prefs: UserPrefs,
    options?: SaveStateOptions & { allowMainPlanWrite?: boolean }
  ): Promise<FullStatePayload & { revision: number }> {
    const settings = await readSettings(orca)
    const prevState = await loadStoredState(orca, settings)
    const currentRevision = normalizeRevision(prevState.revision)

    const revisionConflict = checkStateRevisionConflict({
      expectedRevision: options?.expectedRevision,
      currentRevision,
      force: options?.force
    })
    if (revisionConflict) {
      throw new WriteConflictError<FullStatePayload & { revision: number }>(
        buildConflictErrorMessage(revisionConflict),
        revisionConflict,
        toCleanJson({
          revision: currentRevision,
          trees: prevState.trees,
          prefs: prevState.prefs,
          settings
        })
      )
    }

    // Even legacy whole-state writers must preserve separately saved plans and execution records.
    if (!options?.allowMainPlanWrite) {
      const latestById = new Map(prevState.trees.map((tree) => [tree.id, tree]))
      trees = trees.map((tree) => {
        const live = latestById.get(tree.id)
        if (!live) return tree
        const executionRecords = live.merges.filter((record) => record.kind === 'main-execution' && !tree.merges.some((candidate) => candidate.kind === record.kind && candidate.mergedAt === record.mergedAt && candidate.summary === record.summary && candidate.chatId === record.chatId))
        return {
          ...tree,
          ...(live.mainPlan ? { mainPlan: live.mainPlan, updatedAt: Math.max(tree.updatedAt, live.updatedAt) } : {}),
          ...(executionRecords.length ? {
            merges: [...tree.merges, ...executionRecords], rootChatId: live.rootChatId,
            rootBotName: live.rootBotName, rootChatTitle: live.rootChatTitle,
            rootSessionKind: live.rootSessionKind, rootProjectSession: live.rootProjectSession,
            nodes: { ...tree.nodes, [tree.rootId]: { ...tree.nodes[tree.rootId], chatId: live.rootChatId, botName: live.rootBotName, chatTitle: live.rootChatTitle, sessionKind: live.nodes[live.rootId]?.sessionKind, projectSession: live.nodes[live.rootId]?.projectSession } }
          } : {})
        }
      })
    }

    const shouldDiffCascade = autoDistillEnabled && !disposed && !options?.skipCascadeDiff
    const prevTreesById = shouldDiffCascade
      ? new Map(prevState.trees.map((t) => [t.id, t]))
      : null

    const normalizedPrefs: UserPrefs = {
      viewMode: prefs.viewMode === 'outline' ? 'outline' : 'mindmap',
      closeChildChatOnDecide:
        typeof prefs.closeChildChatOnDecide === 'boolean'
          ? prefs.closeChildChatOnDecide
          : settings.closeChildChatOnDecide,
      autoCloseDefaultMigrated: true,
      ...(typeof prefs.activeTreeId === 'string' ? { activeTreeId: prefs.activeTreeId } : {})
    }
    const nextRev = nextRevision(currentRevision)
    const sorted: StoredMindTreeState = toCleanJson({
      version: 1,
      revision: nextRev,
      trees: [...trees].map(normalizeTreeRoles).sort((a, b) => b.updatedAt - a.updatedAt),
      prefs: normalizedPrefs
    })
    if (disposed) {
      return { revision: currentRevision, trees: sorted.trees, prefs: sorted.prefs, settings }
    }
    lastInternalWriteAt = Date.now()
    await orca.storage.set(STORAGE_KEY, sorted as unknown as Parameters<typeof orca.storage.set>[1])

    const fullPayload: FullStatePayload & { revision: number } = {
      revision: nextRev,
      trees: sorted.trees,
      prefs: sorted.prefs,
      settings
    }

    const eventPayload: { activeTreeId?: string; updatedAt: number; revision: number } = {
      updatedAt: nowFn(),
      revision: nextRev
    }
    if (sorted.prefs.activeTreeId) {
      eventPayload.activeTreeId = sorted.prefs.activeTreeId
    }
    orca.panels.post('mindtree.stateChanged', eventPayload)
    mainViewServer?.broadcastState(fullPayload)
    scheduleBackgroundSync(sorted.trees)

    if (prevTreesById && prevTreesById.size > 0) {
      for (const nextTree of sorted.trees) {
        const prevTree = prevTreesById.get(nextTree.id)
        if (!prevTree) continue
        const affectedAncestors = findCascadeDistillAncestors(prevTree, nextTree)
        if (affectedAncestors.length > 0) {
          scheduleCascadeDistill(nextTree.id, prevTree, affectedAncestors)
        }
      }
    }

    return fullPayload
  }

  async function saveFullState(
    trees: MindTree[],
    prefs: UserPrefs,
    options?: SaveStateOptions
  ): Promise<FullStatePayload & { revision: number }> {
    return writeQueue.run(() => persistStateUnlocked(trees, prefs, options))
  }

  interface HealCandidate {
    state: StoredMindTreeState
    treeIdx: number
    treeId: string
    nodeId: string
    matched: BotChatInfo
  }

  async function findHealCandidate(query: {
    botName: string
    chatId: string
    treeId?: string
    nodeId?: string
  }): Promise<HealCandidate | null> {
    const settings = await readSettings(orca)
    const state = await loadStoredState(orca, settings)
    const ref = findTargetNodeRef(state.trees, query)
    if (!ref) return null

    const chats = await cli.listChats(query.botName, true)
    const tree = state.trees[ref.treeIdx]
    const node = tree.nodes[ref.nodeId]
    if (!node) return null

    const matched = matchChatForNode({
      node,
      tree,
      chats,
      usedChatIds: collectUsedChatIds(tree, node.id)
    })
    if (!matched || !isValidChatId(matched.id)) return null

    return { state, treeIdx: ref.treeIdx, treeId: tree.id, nodeId: ref.nodeId, matched }
  }

  async function persistHealedNodeChat(
    candidate: HealCandidate,
    options?: { markOpen?: boolean; markClosed?: boolean }
  ): Promise<MindTree> {
    const origTree = candidate.state.trees[candidate.treeIdx]
    const origNode = origTree?.nodes[candidate.nodeId]
    const botName =
      origNode?.botName || (candidate.nodeId === origTree?.rootId ? origTree?.rootBotName : undefined)

    // Gather external CLI signals strictly outside the state write lock
    const [runtimeMap, automations, waitingItems] = botName
      ? await Promise.all([
          safeListChatRuntimeStates(),
          safeListAutomations(),
          safeListWaitingBotItems(botName)
        ])
      : [{}, [], []]

    return writeQueue.run(async () => {
      const latestSettings = await readSettings(orca)
      const latestState = await loadStoredState(orca, latestSettings)
      const liveIdx = latestState.trees.findIndex((t) => t.id === candidate.treeId)
      if (liveIdx < 0) return origTree
      const tree = latestState.trees[liveIdx]
      const node = tree.nodes[candidate.nodeId]
      if (!node) return tree

      const oldChatId = node.chatId
      const chatClosed = options?.markOpen
        ? false
        : options?.markClosed !== undefined
          ? options.markClosed
          : Boolean(candidate.matched.closed)

      const now = nowFn()
      let updatedTree = updateNode(
        tree,
        candidate.nodeId,
        {
          chatId: candidate.matched.id,
          chatTitle: candidate.matched.title || node.chatTitle,
          chatClosed
        },
        now
      )

      const liveBotName =
        node.botName || (candidate.nodeId === tree.rootId ? tree.rootBotName : undefined)
      if (liveBotName) {
        const refreshed = applyChatStatusRefresh(
          updatedTree,
          { [liveBotName]: [candidate.matched] },
          now,
          runtimeMap,
          { automations, waitingItemsByBot: { [liveBotName]: waitingItems } }
        )
        updatedTree = refreshed.tree
        if (options?.markOpen || options?.markClosed !== undefined) {
          updatedTree = updateNode(updatedTree, candidate.nodeId, { chatClosed }, now)
        }
      }

      const nextTrees = [...latestState.trees]
      nextTrees[liveIdx] = updatedTree
      await persistStateUnlocked(nextTrees, latestState.prefs)
      orca.log(
        `已自愈节点「${node.title ?? candidate.nodeId}」的聊窗 ID：${oldChatId ?? '无'} -> ${candidate.matched.id}`
      )
      return updatedTree
    })
  }

  async function clearNodeChatClosedIfNeeded(query: {
    botName: string
    chatId: string
    treeId?: string
    nodeId?: string
  }): Promise<boolean> {
    if (disposed) return false
    return serializeStatePatch(async () => {
      if (disposed) return false
      try {
        const settings = await readSettings(orca)
        const state = await loadStoredState(orca, settings)
        if (disposed) return false
        const ref = findTargetNodeRef(state.trees, query)
        if (!ref) return false
        const tree = state.trees[ref.treeIdx]
        const node = tree.nodes[ref.nodeId]
        if (!node || node.chatClosed !== true) return false
        const nextTrees = [...state.trees]
        nextTrees[ref.treeIdx] = updateNode(tree, ref.nodeId, { chatClosed: false }, nowFn())
        await persistStateUnlocked(nextTrees, state.prefs, { skipCascadeDiff: true })
        return true
      } catch {
        return false
      }
    })
  }

  async function openProjectSession(
    chatId: string,
    context?: { treeId?: string; nodeId?: string }
  ): Promise<OpenChatBackendResult & { chatId: string; healed: boolean }> {
    if (!isValidChatId(chatId)) {
      throw new Error(`无效的项目会话 ID（${chatId}），无法打开原会话。`)
    }
    const cleanId = normalizeChatId(chatId)
    const settings = await readSettings(orca)
    const state = await loadStoredState(orca, settings)
    const ref = findTargetNodeRef(state.trees, {
      chatId: cleanId,
      treeId: context?.treeId,
      nodeId: context?.nodeId,
      sessionKind: 'project'
    })
    const tree = ref ? state.trees[ref.treeIdx] : undefined
    const node = ref && tree ? tree.nodes[ref.nodeId] : undefined
    const storedProjectRef =
      node?.projectSession ?? (tree && node?.id === tree.rootId ? tree.rootProjectSession : undefined)

    let inspection: AgentSessionInspection | null = null
    if (cli.inspectAgentSession) {
      try {
        inspection = await cli.inspectAgentSession(cleanId, storedProjectRef?.environment)
      } catch (err) {
        orca.log(
          `查询项目会话 ${cleanId} 位置失败，将使用缓存元数据尝试定位：${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    const sessionTitle =
      inspection?.title ||
      node?.chatTitle ||
      (tree && node?.id === tree.rootId ? tree.rootChatTitle : undefined) ||
      node?.title ||
      '目标项目会话'
    const resolvedWorktreeId = inspection?.worktreeId || storedProjectRef?.worktreeId || ''
    const locLabel =
      formatProjectSessionLocation({
        worktreeId: resolvedWorktreeId,
        repoName: inspection?.repoName || storedProjectRef?.repoName,
        workspaceName: inspection?.workspaceName || storedProjectRef?.workspaceName
      }) ||
      storedProjectRef?.workspaceName ||
      resolvedWorktreeId ||
      '项目工作区'

    // A paired terminal handle only belongs to its own runtime. Never focus a
    // local tab or take over the other desktop on behalf of this window.
    if (storedProjectRef?.environment) {
      return {
        chatId: cleanId, healed: false, mode: 'manual_guide' as OpenChatMode,
        title: sessionTitle, workspaceName: locLabel,
        message: `请在 Orca 侧栏选择「${storedProjectRef.environment.name}」，打开「${locLabel}」中的会话「${sessionTitle}」。`
      }
    }

    // Layer 1: Live terminal handle -> `orca terminal switch --terminal <handle> --json` + verify `focus.navigated`
    const liveTerminalHandle =
      inspection !== null
        ? inspection.activePlaces.length > 0
          ? inspection.terminalHandle
          : undefined
        : storedProjectRef?.terminalHandle
    let terminalSwitchUnconfirmed = false

    if (liveTerminalHandle && cli.switchTerminal) {
      try {
        const sw = await cli.switchTerminal(liveTerminalHandle)
        if (sw.navigated) {
          let stateUpdated = false
          if (ref && tree && node) {
            const nextProjectRef: ProjectSessionRef = {
              ...(storedProjectRef ?? { worktreeId: resolvedWorktreeId || 'unknown' }),
              ...(resolvedWorktreeId ? { worktreeId: resolvedWorktreeId } : {}),
              terminalHandle: liveTerminalHandle,
              surface: 'terminal',
              ...(inspection?.repoName ? { repoName: inspection.repoName } : {}),
              ...(inspection?.workspaceName ? { workspaceName: inspection.workspaceName } : {}),
              ...(inspection?.agentType ? { agentType: inspection.agentType } : {})
            }
            const needsSync =
              node.sessionDisconnected === true ||
              storedProjectRef?.terminalHandle !== liveTerminalHandle ||
              (inspection?.title && inspection.title !== node.chatTitle)
            if (needsSync) {
              await serializeStatePatch(async () => {
                if (disposed) return
                const curSettings = await readSettings(orca)
                const curState = await loadStoredState(orca, curSettings)
                const curRef = findTargetNodeRef(curState.trees, {
                  chatId: cleanId,
                  treeId: tree.id,
                  nodeId: node.id,
                  sessionKind: 'project'
                })
                if (!curRef) return
                const nextTrees = [...curState.trees]
                nextTrees[curRef.treeIdx] = updateNode(
                  curState.trees[curRef.treeIdx],
                  curRef.nodeId,
                  {
                    projectSession: nextProjectRef,
                    ...(inspection?.title ? { chatTitle: inspection.title } : {}),
                    sessionDisconnected: undefined,
                    sessionDisconnectedReason: undefined
                  },
                  nowFn()
                )
                await persistStateUnlocked(nextTrees, curState.prefs, { skipCascadeDiff: true })
                stateUpdated = true
              })
            }
          }
          return {
            chatId: cleanId,
            healed: false,
            mode: 'terminal' as OpenChatMode,
            title: sessionTitle,
            workspaceName: locLabel,
            ...(stateUpdated ? { stateUpdated: true } : {})
          }
        }
        terminalSwitchUnconfirmed = true
      } catch (err) {
        orca.log(
          `切换项目终端标签失败（${liveTerminalHandle}），尝试回退工作区定位：${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    // Layer 2: Git worktree -> `orca worktree activate --worktree <sel>` + toast with session title
    if (resolvedWorktreeId && !resolvedWorktreeId.startsWith('folder:') && cli.activateWorktree) {
      const activated = await cli.activateWorktree(resolvedWorktreeId)
      if (activated) {
        const message = terminalSwitchUnconfirmed
          ? `未确认终端标签自动聚焦，已切到项目工作区「${locLabel}」，请查看会话「${sessionTitle}」`
          : `已切到项目工作区「${locLabel}」，请在工作区内查看会话「${sessionTitle}」`
        return {
          chatId: cleanId,
          healed: false,
          mode: 'workspace_only' as OpenChatMode,
          title: sessionTitle,
          workspaceName: locLabel,
          message
        }
      }
      throw new Error(
        `无法切换到项目工作区「${locLabel}」，请在 Orca 左侧栏手动打开该工作区并查找会话「${sessionTitle}」。`
      )
    }

    // Layer 3: Plain folder workspace without live terminal (or unconfirmed switch with no Git worktree)
    const guideMessage = terminalSwitchUnconfirmed
      ? `Orca 窗口未确认切换到终端标签，请在 Orca 左侧栏打开「${locLabel}」并查找会话「${sessionTitle}」。`
      : `普通文件夹工作区「${locLabel}」暂不支持命令行直接聚焦聊窗，请在 Orca 左侧栏打开该工作区并选择会话「${sessionTitle}」。`
    return {
      chatId: cleanId,
      healed: false,
      mode: (terminalSwitchUnconfirmed ? 'unconfirmed' : 'manual_guide') as OpenChatMode,
      title: sessionTitle,
      workspaceName: locLabel,
      message: guideMessage
    }
  }

  async function openChatWithHeal(
    botName: string,
    chatId: string,
    focus = true,
    context?: { treeId?: string; nodeId?: string; sessionKind?: SessionKind }
  ): Promise<OpenChatBackendResult & { chatId: string; healed: boolean }> {
    let isProject = context?.sessionKind === 'project' || !botName.trim()
    if (!isProject && context?.treeId && context?.nodeId) {
      try {
        const settings = await readSettings(orca)
        const state = await loadStoredState(orca, settings)
        const t = state.trees.find((item) => item.id === context.treeId)
        const n = t?.nodes[context.nodeId]
        if (t && n && getNodeSessionKind(n, t) === 'project') {
          isProject = true
        }
      } catch {
        // fall through to Bot open
      }
    }
    if (isProject) {
      return openProjectSession(chatId, context)
    }

    if (!isValidChatId(chatId)) {
      const candidate = await findHealCandidate({
        botName,
        chatId,
        treeId: context?.treeId,
        nodeId: context?.nodeId
      })
      if (!candidate) {
        throw new Error(
          `该节点记录的聊窗 ID（${chatId}）不是有效聊窗，且未在「${botName}」的历史聊窗中匹配到原聊窗。`
        )
      }
      await cli.openChat(botName, candidate.matched.id, focus)
      await persistHealedNodeChat(candidate, { markOpen: true })
      return { chatId: candidate.matched.id, healed: true, stateUpdated: true, mode: 'bot_chat' }
    }

    const cleanId = normalizeChatId(chatId)
    try {
      await cli.openChat(botName, cleanId, focus)
      const stateUpdated = await clearNodeChatClosedIfNeeded({
        botName,
        chatId: cleanId,
        treeId: context?.treeId,
        nodeId: context?.nodeId
      })
      return {
        chatId: cleanId,
        healed: false,
        mode: 'bot_chat',
        ...(stateUpdated ? { stateUpdated: true } : {})
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (CHAT_NOT_FOUND_ERR_RE.test(msg)) {
        const candidate = await findHealCandidate({
          botName,
          chatId: cleanId,
          treeId: context?.treeId,
          nodeId: context?.nodeId
        })
        if (candidate && candidate.matched.id !== cleanId) {
          await cli.openChat(botName, candidate.matched.id, focus)
          await persistHealedNodeChat(candidate, { markOpen: true })
          return {
            chatId: candidate.matched.id,
            healed: true,
            stateUpdated: true,
            mode: 'bot_chat'
          }
        }
      }
      throw err
    }
  }

  async function rebindNodeSession(input: {
    treeId: string
    nodeId: string
    sessionId: string
    projectSession: ProjectSessionRef
    chatTitle?: string
    lastSaid?: string
    lastActivityAt?: number
  }): Promise<{ tree: MindTree }> {
    if (!isValidChatId(input.sessionId)) {
      throw new Error(`无效的项目会话 ID（${input.sessionId}），无法重绑会话。`)
    }
    if (!input.projectSession?.worktreeId?.trim()) {
      throw new Error('缺少项目会话工作区信息，无法重绑会话。')
    }
    if (
      input.projectSession.environment !== undefined &&
      !isProjectEnvironment(input.projectSession.environment)
    ) {
      throw new Error('配对设备信息无效，请重新选择设备。')
    }
    const cleanSessionId = normalizeChatId(input.sessionId)
    return serializeStatePatch(async () => {
      const settings = await readSettings(orca)
      const state = await loadStoredState(orca, settings)
      const idx = state.trees.findIndex((t) => t.id === input.treeId)
      if (idx < 0) {
        throw new Error('找不到对应的决策树，无法重绑会话。')
      }
      const tree = state.trees[idx]
      const node = tree.nodes[input.nodeId]
      if (!node) {
        throw new Error('找不到要重绑会话的节点。')
      }

      const occupant = findSessionOccupantNode(tree, cleanSessionId, input.projectSession.environment, input.nodeId)
      if (occupant) {
        throw new Error(
          `该项目会话已被节点「${occupant.title}」占用，请选择其他项目会话避免多分支回复串台。`
        )
      }

      const now = nowFn()
      const nextStatus =
        input.nodeId === tree.rootId
          ? node.status
          : node.status === 'chatting' || node.status === 'todo'
            ? 'waiting'
            : node.status
      const updatedTree = updateNode(
        tree,
        input.nodeId,
        {
          sessionKind: 'project',
          projectSession: { ...input.projectSession },
          botName: undefined,
          botId: undefined,
          chatId: cleanSessionId,
          ...(input.chatTitle?.trim() ? { chatTitle: input.chatTitle.trim() } : {}),
          ...(input.lastSaid?.trim() ? { lastSaid: input.lastSaid.trim() } : {}),
          ...(typeof input.lastActivityAt === 'number' && input.lastActivityAt > 0
            ? { lastActivityAt: input.lastActivityAt }
            : {}),
          chatClosed: false,
          status: nextStatus,
          dispatchBaselineVersion: undefined,
          projectNeedsInput: undefined,
          sessionDisconnected: undefined,
          sessionDisconnectedReason: undefined
        },
        now
      )
      const nextTrees = [...state.trees]
      nextTrees[idx] = updatedTree
      await persistStateUnlocked(nextTrees, state.prefs, { skipCascadeDiff: true })
      orca.log(
        `已重绑节点「${node.title}」到项目会话 ${cleanSessionId}（${formatProjectSessionLocation(input.projectSession)}）`
      )
      return toCleanJson({ tree: updatedTree })
    })
  }

  async function closeChatWithHeal(
    botName: string,
    chatId: string,
    context?: { treeId?: string; nodeId?: string }
  ): Promise<CloseChatResult & { chatId?: string }> {
    // Strictly never close Project sessions automatically or via bot close API
    if (!botName.trim()) {
      return {
        closed: false,
        refused: true,
        reason: '项目会话不支持自动关闭，请按需在 Orca 中手动管理。'
      }
    }
    if (context?.treeId && context?.nodeId) {
      try {
        const settings = await readSettings(orca)
        const state = await loadStoredState(orca, settings)
        const t = state.trees.find((item) => item.id === context.treeId)
        const n = t?.nodes[context.nodeId]
        if (t && n && getNodeSessionKind(n, t) === 'project') {
          return {
            closed: false,
            refused: true,
            reason: '项目会话不支持自动关闭，请按需在 Orca 中手动管理。'
          }
        }
      } catch {
        // ignore lookup error and proceed
      }
    }

    const closeCandidate = async (
      candidate: HealCandidate
    ): Promise<CloseChatResult & { chatId: string }> => {
      if (candidate.matched.closed) {
        await persistHealedNodeChat(candidate, { markClosed: true })
        return { closed: true, alreadyClosed: true, chatId: candidate.matched.id }
      }
      const res = await cli.closeChat(botName, candidate.matched.id)
      await persistHealedNodeChat(candidate, { markClosed: res.closed })
      return { ...res, chatId: candidate.matched.id }
    }

    if (!isValidChatId(chatId)) {
      const candidate = await findHealCandidate({
        botName,
        chatId,
        treeId: context?.treeId,
        nodeId: context?.nodeId
      })
      if (!candidate) {
        throw new Error(
          `该节点记录的聊窗 ID（${chatId}）不是有效聊窗，且未在「${botName}」的历史聊窗中匹配到原聊窗。`
        )
      }
      return closeCandidate(candidate)
    }

    const cleanId = normalizeChatId(chatId)
    try {
      return await cli.closeChat(botName, cleanId)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (CHAT_NOT_FOUND_ERR_RE.test(msg)) {
        const candidate = await findHealCandidate({
          botName,
          chatId: cleanId,
          treeId: context?.treeId,
          nodeId: context?.nodeId
        })
        if (candidate && candidate.matched.id !== cleanId) {
          return closeCandidate(candidate)
        }
      }
      throw err
    }
  }

  async function splitBranches(treeId: string, sourceText?: string) {
    const settings = await readSettings(orca)
    const state = await loadStoredState(orca, settings)
    const tree = state.trees.find((t) => t.id === treeId)
    if (!tree) {
      throw new Error('找不到对应的决策树，请刷新后重试。')
    }

    let textToAnalyze = sourceText?.trim() ?? ''
    if (!textToAnalyze && tree.rootChatId) {
      const rootKind = getTreeRootSessionKind(tree)
      if (rootKind === 'project') {
        const environment = nodeEnvironment(tree.nodes[tree.rootId], tree)
        const cleanRootChatId = isValidChatId(tree.rootChatId)
          ? normalizeChatId(tree.rootChatId)
          : undefined
        if (cleanRootChatId && cli.readChatHistory) {
          try {
            const history = await cli.readChatHistory(cleanRootChatId, {
              ...(environment ? { environment } : {}),
              limit: 20,
              maxChars: OPTION_EXTRACT_MESSAGE_MAX_CHARS
            })
            for (let i = history.messages.length - 1; i >= 0; i -= 1) {
              const msg = history.messages[i]
              if (msg.role !== 'assistant') continue
              const cleaned = cleanAssistantMessageForDistill(msg.text)
              if (cleaned.length >= 6) {
                textToAnalyze = cleaned
                break
              }
            }
          } catch (err) {
            orca.log(
              `读取主项目会话历史失败，将尝试 worktree ps 快照或缓存文本：${err instanceof Error ? err.message : String(err)}`
            )
          }
        }
        if (!textToAnalyze && cleanRootChatId) {
          const psSnap = await safeListWorktreeRuntimeSnapshot(environment)
          const liveSaid = psSnap.projectSnapshotsBySessionId[cleanRootChatId]?.lastSaid?.trim()
          if (liveSaid) {
            textToAnalyze = liveSaid
          }
        }
      } else if (tree.rootBotName) {
        try {
          const chats = await cli.listChats(tree.rootBotName, true)
          const cleanRootChatId = isValidChatId(tree.rootChatId)
            ? normalizeChatId(tree.rootChatId)
            : undefined
          let matched = cleanRootChatId ? chats.find((c) => c.id === cleanRootChatId) : undefined
          if (!matched && !cleanRootChatId && tree.nodes[tree.rootId]) {
            matched = matchChatForNode({
              node: tree.nodes[tree.rootId],
              tree,
              chats,
              usedChatIds: collectUsedChatIds(tree, tree.rootId)
            })
          }
          if (matched?.lastSaid?.trim()) {
            textToAnalyze = matched.lastSaid.trim()
          }
        } catch (err) {
          orca.log(
            `读取主会话最新回复失败，将使用缓存文本：${err instanceof Error ? err.message : String(err)}`
          )
        }
      }
    }
    if (!textToAnalyze) {
      const rootNode = tree.nodes[tree.rootId]
      textToAnalyze = rootNode?.lastSaid?.trim() || rootNode?.conclusion?.trim() || tree.title
    }

    const result = await ai.splitFirstLevel({
      rootTitle: tree.title,
      sourceText: textToAnalyze,
      enableAi: settings.enableLocalAiAssist
    })

    return toCleanJson({
      candidates: result.candidates,
      source: result.source,
      contextPreview: textToAnalyze.slice(0, 320)
    })
  }

  const OPTION_CACHE_TTL_MS = 5 * 60_000
  const OPTION_CACHE_MAX_ENTRIES = 60
  const parentOptionsCache = new Map<
    string,
    { expiresAt: number; result: ExtractParentOptionsResult }
  >()
  const dispatchTargetQueues = new Map<string, Promise<unknown>>()

  function enqueueForTarget<T>(targetKey: string, task: () => Promise<T>): Promise<T> {
    const prev = dispatchTargetQueues.get(targetKey) ?? Promise.resolve()
    const next = prev.then(task, task)
    const cleanup = next.finally(() => {
      if (dispatchTargetQueues.get(targetKey) === cleanup) {
        dispatchTargetQueues.delete(targetKey)
      }
    })
    dispatchTargetQueues.set(targetKey, cleanup)
    return next
  }

  async function extractParentOptions(input: {
    treeId: string
    parentId: string
    customText?: string
    mode?: 'auto' | 'heuristic'
  }): Promise<ExtractParentOptionsResult> {
    const settings = await readSettings(orca)
    const state = await loadStoredState(orca, settings)
    const tree = state.trees.find((t) => t.id === input.treeId)
    if (!tree) {
      throw new Error('找不到对应的决策树，请刷新后重试。')
    }
    const parent = tree.nodes[input.parentId]
    if (!parent) {
      throw new Error('找不到指定的父节点，请刷新后重试。')
    }

    const mode: 'auto' | 'heuristic' = input.mode === 'heuristic' ? 'heuristic' : 'auto'
    const customTrimmed = input.customText?.trim() ?? ''

    let sourceText = ''
    let sourceType: OptionExtractSourceType = 'empty'

    if (customTrimmed) {
      sourceText = customTrimmed
      sourceType = 'custom'
    } else {
      const boundBotName =
        parent.botName || (parent.id === tree.rootId ? tree.rootBotName : undefined)
      const boundChatId =
        parent.chatId || (parent.id === tree.rootId ? tree.rootChatId : undefined)

      let effectiveChatId =
        boundChatId && isValidChatId(boundChatId) ? normalizeChatId(boundChatId) : undefined
      let liveMatchedChat: BotChatInfo | undefined

      if (!effectiveChatId && boundBotName && boundChatId) {
        try {
          const chats = await cli.listChats(boundBotName, true)
          liveMatchedChat = matchChatForNode({
            node: parent,
            tree,
            chats,
            usedChatIds: collectUsedChatIds(tree, parent.id)
          })
          if (liveMatchedChat && isValidChatId(liveMatchedChat.id)) {
            effectiveChatId = liveMatchedChat.id
          }
        } catch {
          // ignore lookup failure, proceed to fallbacks
        }
      }

      // Priority 1: Live chat history (relaxed 8000-char per-message budget so middle options are never truncated)
      if (effectiveChatId && cli.readChatHistory) {
        try {
          const history = await cli.readChatHistory(effectiveChatId, {
            environment: nodeEnvironment(parent, tree),
            limit: 20,
            maxChars: OPTION_EXTRACT_MESSAGE_MAX_CHARS
          })
          for (let i = history.messages.length - 1; i >= 0; i -= 1) {
            const msg = history.messages[i]
            if (msg.role !== 'assistant') continue
            const cleaned = cleanAssistantMessageForDistill(msg.text)
            if (cleaned.length >= 6) {
              sourceText = cleaned
              sourceType = 'history'
              break
            }
          }
        } catch (err) {
          if (!disposed) {
            orca.log(
              `提取父节点「${parent.title}」选项时读取聊窗历史失败，降级使用最新回复：${err instanceof Error ? err.message : String(err)}`
            )
          }
        }
      }

      // Priority 2: Live snapshot (`worktree ps` for project sessions, `listChats` for Bot chats)
      if (!sourceText && effectiveChatId && getNodeSessionKind(parent, tree) === 'project') {
        try {
          const psSnap = await safeListWorktreeRuntimeSnapshot(nodeEnvironment(parent, tree))
          const projSnap = psSnap.projectSnapshotsBySessionId[effectiveChatId]
          if (projSnap?.lastSaid?.trim()) {
            const cleaned = cleanAssistantMessageForDistill(projSnap.lastSaid)
            if (cleaned.length >= 6) {
              sourceText = cleaned
              sourceType = 'live_last_said'
            }
          }
        } catch {
          // fall through to cached fields
        }
      } else if (!sourceText && boundBotName && boundChatId) {
        try {
          if (!liveMatchedChat) {
            const chats = await cli.listChats(boundBotName, true)
            liveMatchedChat = effectiveChatId
              ? chats.find((c) => c.id === effectiveChatId)
              : matchChatForNode({
                  node: parent,
                  tree,
                  chats,
                  usedChatIds: collectUsedChatIds(tree, parent.id)
                })
          }
          if (liveMatchedChat?.lastSaid?.trim()) {
            const cleaned = cleanAssistantMessageForDistill(liveMatchedChat.lastSaid)
            if (cleaned.length >= 6) {
              sourceText = cleaned
              sourceType = 'live_last_said'
            }
          }
        } catch {
          // fall through to cached fields
        }
      }

      // Priority 3: Cached parent.lastSaid
      if (!sourceText && parent.lastSaid?.trim()) {
        const cleaned = cleanAssistantMessageForDistill(parent.lastSaid)
        if (cleaned.length >= 6) {
          sourceText = cleaned
          sourceType = 'cached_last_said'
        }
      }

      // Priority 4: parent.conclusion
      if (!sourceText && parent.conclusion?.trim()) {
        sourceText = parent.conclusion.trim()
        sourceType = 'conclusion'
      }
    }

    if (!sourceText) {
      return toCleanJson({
        options: [],
        sourceType: 'empty',
        sourcePreview: '',
        usedEngine: 'heuristic',
        cached: false,
        warning:
          '父节点还没有 AI 回复或核心记录，可等回复完成后再来，或在下方粘贴方案文本 / 手动补充选项。'
      })
    }

    const sourceHash = crypto.createHash('sha256').update(sourceText).digest('hex').slice(0, 16)
    const cacheKey = `${tree.id}::${parent.id}::${mode}:${settings.enableLocalAiAssist ? 1 : 0}::${sourceHash}`
    const now = nowFn()
    const cachedEntry = parentOptionsCache.get(cacheKey)
    if (cachedEntry && cachedEntry.expiresAt > now) {
      return toCleanJson({
        ...cachedEntry.result,
        sourceType,
        cached: true
      })
    }

    const extracted = ai.extractParentOptions
      ? await ai.extractParentOptions({
          parentTitle: parent.title,
          sourceText,
          enableAi: settings.enableLocalAiAssist,
          mode
        })
      : {
          options: extractParentOptionsHeuristic(sourceText),
          usedEngine: 'heuristic' as const
        }

    const warning =
      extracted.options.length === 0
        ? '未在父节点回复中识别到明确的并列选项，可展开下方原文粘贴片段重抽，或直接手动补充选项。'
        : extracted.options.length === 1
          ? '仅识别到 1 个候选选项，建议展开原文微调重抽，或手动补充其他对比选项。'
          : undefined

    const freshResult: ExtractParentOptionsResult = {
      options: extracted.options,
      sourceType,
      sourcePreview: sourceText.slice(0, 2400),
      usedEngine: extracted.usedEngine,
      cached: false,
      ...(warning ? { warning } : {})
    }

    if (parentOptionsCache.size >= OPTION_CACHE_MAX_ENTRIES) {
      const oldestKey = parentOptionsCache.keys().next().value
      if (oldestKey) parentOptionsCache.delete(oldestKey)
    }
    parentOptionsCache.set(cacheKey, {
      expiresAt: now + OPTION_CACHE_TTL_MS,
      result: freshResult
    })

    return toCleanJson(freshResult)
  }

  async function dispatchNodes(
    treeId: string,
    nodeIds: string[],
    targetBotName: string,
    referenceNodeIds?: string[],
    options?: { followUpInstruction?: string; target?: DispatchTarget }
  ) {
    const settings = await readSettings(orca)
    const state = await loadStoredState(orca, settings)
    const treeIdx = state.trees.findIndex((t) => t.id === treeId)
    if (treeIdx < 0) {
      throw new Error('找不到对应的决策树，无法派发。')
    }
    const baseTree = state.trees[treeIdx]
    const explicitTarget = options?.target
    const explicitBot =
      explicitTarget?.kind === 'bot'
        ? explicitTarget.botName.trim()
        : explicitTarget?.kind === 'project'
          ? ''
          : targetBotName.trim()
    const defaultBot =
      explicitBot || (getTreeRootSessionKind(baseTree) === 'bot' ? baseTree.rootBotName.trim() : '')

    const validNodeIds = nodeIds.filter((id) => Boolean(baseTree.nodes[id]) && id !== baseTree.rootId)
    const rawRefIds = Array.isArray(referenceNodeIds)
      ? referenceNodeIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : undefined
    const cleanFollowUpInstruction =
      typeof options?.followUpInstruction === 'string' && options.followUpInstruction.trim()
        ? options.followUpInstruction.trim()
        : undefined

    const needsAnyBotTarget = validNodeIds.some((id) => {
      const n = baseTree.nodes[id]
      if (!n) return false
      const hasExisting = Boolean(n.chatId && n.chatId.trim())
      if (hasExisting) {
        return getNodeSessionKind(n, baseTree) === 'bot'
      }
      return explicitTarget?.kind !== 'project'
    })

    if (validNodeIds.length === 0 && !explicitTarget && !defaultBot) {
      throw new Error('请先选择要派发的目标 Bot 或项目会话。')
    }

    // Snapshot reachable bots only when at least one Bot target is involved (project-only dispatches skip knownBots)
    let knownBots: BotInfo[] = []
    if (needsAnyBotTarget) {
      try {
        const listed = await cli.listBots()
        if (Array.isArray(listed)) knownBots = listed
      } catch {
        knownBots = []
      }
    }
    const botByName = new Map<string, BotInfo>()
    const botById = new Map<string, BotInfo>()
    for (const b of knownBots) {
      if (b?.name) botByName.set(b.name, b)
      if (b?.id) botById.set(b.id, b)
    }

    const resultByNodeId = new Map<string, DispatchNodeResult>()
    const resolvedRefIdsByNodeId = new Map<string, string[]>()
    const resolvedMetaByNodeId = new Map<
      string,
      {
        sessionKind: SessionKind
        botId?: string
        projectSession?: ProjectSessionRef
        isFollowUp: boolean
        baselineVersion?: string
        followUpInstruction?: string
      }
    >()

    type QueuedDispatchEntry =
      | {
          kind: 'bot'
          nodeId: string
          botName: string
          isFollowUp: boolean
          botId?: string
        }
      | {
          kind: 'project'
          nodeId: string
          sessionId: string
          projectSession: ProjectSessionRef
          chatTitle?: string
          isFollowUp: boolean
        }

    // Group dispatches by target key (`bot:<name>` or `session:<id>`): same target runs strictly
    // serially to avoid snapshot races or interleaved messages; distinct targets dispatch in parallel.
    const groupsByTargetKey = new Map<string, QueuedDispatchEntry[]>()
    const addEntry = (targetKey: string, entry: QueuedDispatchEntry) => {
      const list = groupsByTargetKey.get(targetKey) ?? []
      list.push(entry)
      groupsByTargetKey.set(targetKey, list)
    }

    // Guard: never allow batch-binding multiple unbound nodes to the same existing project session
    const initialProjectNodeIds =
      explicitTarget?.kind === 'project'
        ? validNodeIds.filter((id) => {
            const n = baseTree.nodes[id]
            return Boolean(n && !(n.chatId && n.chatId.trim()))
          })
        : []
    if (explicitTarget?.kind === 'project' && initialProjectNodeIds.length > 1) {
      for (const nodeId of initialProjectNodeIds) {
        resultByNodeId.set(nodeId, {
          nodeId,
          ok: false,
          botName: '',
          sessionKind: 'project',
          isFollowUp: false,
          error:
            '单个已有项目会话不支持同时绑定多个分叉节点，请逐个节点派发或改派给 Bot 自动新开独立子聊窗。'
        })
      }
    }

    for (const nodeId of validNodeIds) {
      if (resultByNodeId.has(nodeId)) continue
      const node = baseTree.nodes[nodeId]
      const hasExistingChat = Boolean(node?.chatId && node.chatId.trim())
      const existingKind = getNodeSessionKind(node, baseTree)

      if (hasExistingChat && existingKind === 'project') {
        const rawChatId = node.chatId!.trim()
        if (!isValidChatId(rawChatId)) {
          resultByNodeId.set(nodeId, {
            nodeId,
            ok: false,
            botName: '',
            sessionKind: 'project',
            isFollowUp: true,
            disconnected: true,
            error: `原项目会话 ID（${rawChatId}）无效，请在右侧详情栏点击「重绑会话」后重试。`
          })
          continue
        }
        const boundSessionId = normalizeChatId(rawChatId)
        if (explicitTarget?.kind === 'bot' || explicitBot) {
          const attemptedBot = explicitTarget?.kind === 'bot' ? explicitTarget.botName : explicitBot
          resultByNodeId.set(nodeId, {
            nodeId,
            ok: false,
            botName: '',
            sessionKind: 'project',
            isFollowUp: true,
            error: `原节点已绑定项目会话，不可切换为 Bot「${attemptedBot}」续发（避免新开会话）。`
          })
          continue
        }
        if (
          explicitTarget?.kind === 'project' &&
          projectSessionKey(explicitTarget.sessionId, explicitTarget.projectSession.environment) !==
            projectSessionKey(boundSessionId, nodeEnvironment(node, baseTree))
        ) {
          resultByNodeId.set(nodeId, {
            nodeId,
            ok: false,
            botName: '',
            sessionKind: 'project',
            isFollowUp: true,
            error:
              '原节点已绑定项目会话，不可直接切换到另一个会话续发；如原会话已失联，请先在详情栏点击「重绑会话」。'
          })
          continue
        }
        const projectRef: ProjectSessionRef = node.projectSession ?? {
          worktreeId: 'unknown'
        }
        addEntry(`session:${projectSessionKey(boundSessionId, projectRef.environment)}`, {
          kind: 'project',
          nodeId,
          sessionId: boundSessionId,
          projectSession: projectRef,
          chatTitle: node.chatTitle,
          isFollowUp: true
        })
        continue
      }

      if (hasExistingChat) {
        if (explicitTarget?.kind === 'project') {
          const boundBotName = node.botName?.trim() || baseTree.rootBotName || ''
          resultByNodeId.set(nodeId, {
            nodeId,
            ok: false,
            botName: boundBotName,
            sessionKind: 'bot',
            isFollowUp: true,
            error: `原会话归属于 Bot「${boundBotName || '原 Bot'}」，不可切换为项目会话续发（避免新开会话）。`
          })
          continue
        }

        const boundBot = node.botName?.trim() || baseTree.rootBotName || explicitBot
        if (!boundBot) {
          resultByNodeId.set(nodeId, {
            nodeId,
            ok: false,
            botName: '',
            isFollowUp: true,
            error: '该节点缺少原会话所属 Bot 信息，无法在原会话中继续派发（不会新开会话）。'
          })
          continue
        }

        let effectiveBot = boundBot
        let resolvedBotInfo: BotInfo | undefined
        if (knownBots.length > 0) {
          resolvedBotInfo = botByName.get(boundBot)
          if (!resolvedBotInfo && node.botId) {
            resolvedBotInfo = botById.get(node.botId)
            if (resolvedBotInfo) {
              effectiveBot = resolvedBotInfo.name
            }
          }
          if (!resolvedBotInfo) {
            resultByNodeId.set(nodeId, {
              nodeId,
              ok: false,
              botName: boundBot,
              isFollowUp: true,
              error: `原绑定 Bot「${boundBot}」已不存在或已改名，无法在原会话中继续派发（不会新开会话）。`
            })
            continue
          }
        }

        if (explicitBot && explicitBot !== boundBot && explicitBot !== effectiveBot) {
          resultByNodeId.set(nodeId, {
            nodeId,
            ok: false,
            botName: effectiveBot,
            isFollowUp: true,
            error: `原会话归属于 Bot「${effectiveBot}」，不可切换为「${explicitBot}」续发（避免新开会话）。`
          })
          continue
        }

        addEntry(`bot:${effectiveBot}`, {
          kind: 'bot',
          nodeId,
          botName: effectiveBot,
          isFollowUp: true,
          botId: resolvedBotInfo?.id ?? node.botId
        })
      } else if (explicitTarget?.kind === 'project') {
        if (
          explicitTarget.projectSession.environment !== undefined &&
          !isProjectEnvironment(explicitTarget.projectSession.environment)
        ) {
          resultByNodeId.set(nodeId, {
            nodeId,
            ok: false,
            botName: '',
            sessionKind: 'project',
            isFollowUp: false,
            error: '配对设备信息无效，请重新选择设备。'
          })
          continue
        }
        if (!isValidChatId(explicitTarget.sessionId)) {
          resultByNodeId.set(nodeId, {
            nodeId,
            ok: false,
            botName: '',
            sessionKind: 'project',
            isFollowUp: false,
            error: `目标项目会话 ID（${explicitTarget.sessionId}）无效，无法派发。`
          })
          continue
        }
        const cleanSessionId = normalizeChatId(explicitTarget.sessionId)
        const occupant = findSessionOccupantNode(baseTree, cleanSessionId, explicitTarget.projectSession.environment, nodeId)
        if (occupant) {
          resultByNodeId.set(nodeId, {
            nodeId,
            ok: false,
            botName: '',
            sessionKind: 'project',
            isFollowUp: false,
            error: `该项目会话已被节点「${occupant.title}」占用，请选择其他项目会话或改派给 Bot 新开独立子聊窗。`
          })
          continue
        }
        addEntry(`session:${projectSessionKey(cleanSessionId, explicitTarget.projectSession.environment)}`, {
          kind: 'project',
          nodeId,
          sessionId: cleanSessionId,
          projectSession: explicitTarget.projectSession,
          chatTitle: explicitTarget.chatTitle,
          isFollowUp: false
        })
      } else {
        const bot = explicitBot || node?.botName?.trim() || defaultBot
        if (!bot) {
          resultByNodeId.set(nodeId, {
            nodeId,
            ok: false,
            botName: '',
            isFollowUp: false,
            error: '请先选择要派发的目标 Bot 或项目会话。'
          })
          continue
        }
        const resolvedBotInfo = botByName.get(bot)
        addEntry(`bot:${bot}`, {
          kind: 'bot',
          nodeId,
          botName: bot,
          isFollowUp: false,
          botId: resolvedBotInfo?.id ?? node?.botId
        })
      }
    }

    await Promise.all(
      Array.from(groupsByTargetKey.entries()).map(([targetKey, entriesForTarget]) =>
        enqueueForTarget(targetKey, async () => {
          for (const entry of entriesForTarget) {
            if (entry.kind === 'project') {
              const { nodeId, sessionId, isFollowUp } = entry
              const node = baseTree.nodes[nodeId]
              const fallbackLabel =
                formatProjectSessionLocation(entry.projectSession) ||
                entry.chatTitle ||
                '项目会话'
              try {
                if (!cli.sendToProjectSession) {
                  throw new Error('当前环境暂不支持向项目会话派发任务。')
                }
                const resolvedRefs = resolveDispatchReferenceNodes(baseTree, nodeId, rawRefIds)
                const effectiveRefIds = resolvedRefs.map((ref) => ref.node.id)

                let inspection: AgentSessionInspection | null = null
                if (cli.inspectAgentSession) {
                  inspection = await cli.inspectAgentSession(sessionId, entry.projectSession.environment)
                  if (!inspection.found || inspection.activePlaces.length === 0) {
                    const reason = isFollowUp
                      ? inspection.sleeping
                        ? `原项目会话「${fallbackLabel}」已休眠（工作区已关闭），无法继续派发；请重新打开工作区或在右侧详情栏点击「重绑会话」。`
                        : `原项目会话「${fallbackLabel}」已失联或已关闭（如执行过 /clear 或关闭了标签页），无法继续派发；请在右侧详情栏点击「重绑会话」。`
                      : `目标项目会话「${fallbackLabel}」已关闭或失联，请刷新会话列表后重新选择活跃的项目会话。`
                    resultByNodeId.set(nodeId, {
                      nodeId,
                      ok: false,
                      botName: '',
                      sessionKind: 'project',
                      targetLabel: fallbackLabel,
                      isFollowUp,
                      ...(isFollowUp ? { disconnected: true } : {}),
                      error: reason
                    })
                    continue
                  }
                }

                const mergedProjectSession: ProjectSessionRef = {
                  ...entry.projectSession,
                  ...(inspection?.worktreeId ? { worktreeId: inspection.worktreeId } : {}),
                  ...(inspection?.worktreeId
                    ? { worktreeSelector: formatWorktreeSelector(inspection.worktreeId) }
                    : {}),
                  ...(inspection?.repoName ? { repoName: inspection.repoName } : {}),
                  ...(inspection?.workspaceName ? { workspaceName: inspection.workspaceName } : {}),
                  ...(inspection?.agentType ? { agentType: inspection.agentType } : {}),
                  ...(inspection?.kind ? { surface: inspection.kind } : {}),
                  ...(inspection?.hostId ? { hostId: inspection.hostId } : {}),
                  ...(inspection?.terminalHandle
                    ? { terminalHandle: inspection.terminalHandle }
                    : {})
                }
                const liveTerminalHandle =
                  inspection !== null
                    ? inspection.terminalHandle
                    : mergedProjectSession.terminalHandle
                const resolvedChatTitle =
                  inspection?.title || entry.chatTitle || node?.chatTitle || node?.title || '项目会话'
                const targetLabel =
                  formatProjectSessionLocation(mergedProjectSession) || resolvedChatTitle

                // Mandatory pre-dispatch baseline capture: prevents pre-existing replies in an
                // already-active project session from triggering false premature completion.
                let baselineVersion =
                  (inspection
                    ? computeChatSourceVersion({
                        lastActivityAt: inspection.updatedAt ?? 0,
                        lastSaid: inspection.lastSaid ?? ''
                      })
                    : '') || ''
                if (!baselineVersion) {
                  const psSnap = await safeListWorktreeRuntimeSnapshot(entry.projectSession.environment)
                  const liveProjSnap = psSnap.projectSnapshotsBySessionId[sessionId]
                  if (liveProjSnap) {
                    baselineVersion = computeChatSourceVersion({
                      lastActivityAt: liveProjSnap.updatedAt ?? 0,
                      lastSaid: liveProjSnap.lastSaid ?? ''
                    })
                  }
                }
                if (!baselineVersion && isFollowUp && node) {
                  baselineVersion =
                    computeChatSourceVersion({
                      lastActivityAt: node.lastActivityAt ?? 0,
                      lastSaid: node.lastSaid
                    }) ||
                    node.distillMeta?.sourceVersion ||
                    ''
                }

                const payload = isFollowUp
                  ? buildFollowUpDispatchPayload(baseTree, nodeId, {
                      targetKind: 'project',
                      targetLabel,
                      referenceNodeIds: effectiveRefIds,
                      followUpInstruction: cleanFollowUpInstruction
                    })
                  : buildDispatchPayload(
                      baseTree,
                      nodeId,
                      {
                        kind: 'project',
                        targetLabel,
                        projectSession: mergedProjectSession
                      },
                      effectiveRefIds
                    )

                await cli.sendToProjectSession(sessionId, payload.subject, payload.body, {
                  ...(mergedProjectSession.environment ? { environment: mergedProjectSession.environment } : {}),
                  terminalHandle: liveTerminalHandle
                })

                if (isFollowUp || effectiveRefIds.length > 0) {
                  resolvedRefIdsByNodeId.set(nodeId, effectiveRefIds)
                }
                resolvedMetaByNodeId.set(nodeId, {
                  sessionKind: 'project',
                  projectSession: mergedProjectSession,
                  isFollowUp,
                  ...(baselineVersion ? { baselineVersion } : {}),
                  ...(isFollowUp && cleanFollowUpInstruction
                    ? { followUpInstruction: cleanFollowUpInstruction }
                    : {})
                })
                resultByNodeId.set(nodeId, {
                  nodeId,
                  ok: true,
                  chatId: sessionId,
                  chatTitle: resolvedChatTitle,
                  botName: '',
                  sessionKind: 'project',
                  projectSession: mergedProjectSession,
                  targetLabel,
                  isFollowUp
                })
              } catch (error) {
                resultByNodeId.set(nodeId, {
                  nodeId,
                  ok: false,
                  botName: '',
                  sessionKind: 'project',
                  targetLabel: fallbackLabel,
                  isFollowUp,
                  error: error instanceof Error ? error.message : String(error)
                })
              }
              continue
            }

            // Bot dispatch path (initial or v0.1.5 follow-up)
            const { nodeId, botName: bot, isFollowUp, botId } = entry
            try {
              const node = baseTree.nodes[nodeId]
              const resolvedRefs = resolveDispatchReferenceNodes(baseTree, nodeId, rawRefIds)
              const effectiveRefIds = resolvedRefs.map((ref) => ref.node.id)

              if (isFollowUp && node) {
                const rawChatId = node.chatId?.trim() ?? ''
                let resolvedChatId = isValidChatId(rawChatId) ? normalizeChatId(rawChatId) : ''
                let resolvedChatTitle = node.chatTitle || node.title
                let healed = false
                let liveChats: BotChatInfo[] | null = null

                const loadLiveChatsOnce = async (): Promise<BotChatInfo[]> => {
                  if (liveChats !== null) return liveChats
                  liveChats = await cli.listChats(bot, true)
                  return liveChats
                }

                const healExistingChat = async (
                  excludeChatId?: string
                ): Promise<BotChatInfo | undefined> => {
                  const chats = await loadLiveChatsOnce()
                  const matched = matchChatForNode({
                    node,
                    tree: baseTree,
                    chats,
                    usedChatIds: collectUsedChatIds(baseTree, node.id)
                  })
                  if (!matched || !isValidChatId(matched.id)) return undefined
                  const cleanMatched = normalizeChatId(matched.id)
                  if (excludeChatId && cleanMatched === excludeChatId) return undefined
                  return matched
                }

                let matchedSnapshot: BotChatInfo | undefined
                if (!resolvedChatId) {
                  const candidate = await healExistingChat()
                  if (!candidate) {
                    throw new Error(
                      `该节点记录的原聊窗 ID（${rawChatId}）无效，且未在「${bot}」历史聊窗中匹配到原会话，已停止续发（不会新开会话）。`
                    )
                  }
                  resolvedChatId = normalizeChatId(candidate.id)
                  resolvedChatTitle = candidate.title || resolvedChatTitle
                  matchedSnapshot = candidate
                  healed = true
                } else {
                  try {
                    const chats = await loadLiveChatsOnce()
                    matchedSnapshot = chats.find((c) => normalizeChatId(c.id) === resolvedChatId)
                    if (matchedSnapshot?.title) {
                      resolvedChatTitle = matchedSnapshot.title
                    }
                  } catch {
                    // Proceed to send directly using persisted chatId; CLI will report real errors
                  }
                }

                const payload = buildFollowUpDispatchPayload(baseTree, nodeId, {
                  targetBotName: bot,
                  targetKind: 'bot',
                  referenceNodeIds: effectiveRefIds,
                  followUpInstruction: cleanFollowUpInstruction
                })

                try {
                  await cli.sendToExistingChat(bot, resolvedChatId, payload.subject, payload.body)
                } catch (sendErr) {
                  const msg = sendErr instanceof Error ? sendErr.message : String(sendErr)
                  if (CHAT_NOT_FOUND_ERR_RE.test(msg)) {
                    const candidate = await healExistingChat(resolvedChatId)
                    if (candidate) {
                      resolvedChatId = normalizeChatId(candidate.id)
                      resolvedChatTitle = candidate.title || resolvedChatTitle
                      matchedSnapshot = candidate
                      healed = true
                      await cli.sendToExistingChat(bot, resolvedChatId, payload.subject, payload.body)
                    } else {
                      throw new Error(
                        `原会话（${resolvedChatId}）不存在或已不可恢复，已停止续发（不会新开会话）：${msg}`
                      )
                    }
                  } else {
                    throw sendErr
                  }
                }

                const baselineVersion =
                  (matchedSnapshot ? computeChatSourceVersion(matchedSnapshot) : '') ||
                  computeChatSourceVersion({
                    lastActivityAt: node.lastActivityAt ?? 0,
                    lastSaid: node.lastSaid
                  }) ||
                  node.distillMeta?.sourceVersion ||
                  undefined

                resolvedRefIdsByNodeId.set(nodeId, effectiveRefIds)
                resolvedMetaByNodeId.set(nodeId, {
                  sessionKind: 'bot',
                  ...(botId ? { botId } : {}),
                  isFollowUp: true,
                  ...(baselineVersion ? { baselineVersion } : {}),
                  ...(cleanFollowUpInstruction
                    ? { followUpInstruction: cleanFollowUpInstruction }
                    : {})
                })
                resultByNodeId.set(nodeId, {
                  nodeId,
                  ok: true,
                  chatId: resolvedChatId,
                  chatTitle: resolvedChatTitle,
                  botName: bot,
                  sessionKind: 'bot',
                  targetLabel: bot,
                  isFollowUp: true,
                  ...(healed ? { healed: true } : {})
                })
              } else {
                const payload = buildDispatchPayload(baseTree, nodeId, bot, effectiveRefIds)
                const res = await cli.sendToNewChat(bot, payload.subject, payload.body)
                if (!res.chatId || !isValidChatId(res.chatId)) {
                  throw new Error(
                    `已发送派发消息，但未获取到有效聊窗 ID（收到：${String(res.chatId ?? '空')}）`
                  )
                }
                if (effectiveRefIds.length > 0) {
                  resolvedRefIdsByNodeId.set(nodeId, effectiveRefIds)
                }
                resolvedMetaByNodeId.set(nodeId, {
                  sessionKind: 'bot',
                  ...(botId ? { botId } : {}),
                  isFollowUp: false
                })
                resultByNodeId.set(nodeId, {
                  nodeId,
                  ok: true,
                  chatId: normalizeChatId(res.chatId),
                  chatTitle: res.chatTitle,
                  botName: bot,
                  sessionKind: 'bot',
                  targetLabel: bot,
                  isFollowUp: false
                })
              }
            } catch (error) {
              resultByNodeId.set(nodeId, {
                nodeId,
                ok: false,
                botName: bot,
                sessionKind: 'bot',
                isFollowUp,
                error: error instanceof Error ? error.message : String(error)
              })
            }
          }
        })
      )
    )

    const settled: DispatchNodeResult[] = validNodeIds
      .map((id) => resultByNodeId.get(id))
      .filter((item): item is DispatchNodeResult => Boolean(item))

    // Reload latest state inside writeQueue before writing back so concurrent edits during serial dispatch are preserved
    const updatedTree = await writeQueue.run(async () => {
      const latestSettings = await readSettings(orca)
      const latestState = await loadStoredState(orca, latestSettings)
      const latestIdx = latestState.trees.findIndex((t) => t.id === treeId)
      const writeTrees = latestIdx >= 0 ? [...latestState.trees] : [...state.trees]
      const writeIdx = latestIdx >= 0 ? latestIdx : treeIdx
      const writePrefs = latestIdx >= 0 ? latestState.prefs : state.prefs

      let nextTree = writeTrees[writeIdx] ?? baseTree
      const now = nowFn()
      for (const item of settled) {
        const node = nextTree.nodes[item.nodeId]
        if (!node) continue
        if (!item.ok) {
          if (item.disconnected && getNodeSessionKind(node, nextTree) === 'project') {
            nextTree = updateNode(
              nextTree,
              item.nodeId,
              {
                sessionDisconnected: true,
                sessionDisconnectedReason: item.error || '原项目会话已失联或关闭'
              },
              now
            )
          }
          continue
        }
        const attachedRefIds = resolvedRefIdsByNodeId.get(item.nodeId)
        const meta = resolvedMetaByNodeId.get(item.nodeId)
        const beforeTerminalAncestors = getAncestors(nextTree, item.nodeId)
          .filter((anc) => anc.id !== nextTree.rootId && isTerminalNodeStatus(anc.status))
          .map((anc) => anc.id)

        nextTree = markNodeDispatched(nextTree, item.nodeId, {
          ...(meta?.sessionKind === 'project'
            ? {
                sessionKind: 'project' as const,
                projectSession: meta.projectSession ?? item.projectSession
              }
            : {
                botName: item.botName,
                ...(meta?.botId ? { botId: meta.botId } : {})
              }),
          chatId: item.chatId,
          chatTitle: item.chatTitle || node.chatTitle || node.title,
          dispatchedAt: now,
          isFollowUp: Boolean(meta?.isFollowUp),
          ...(meta?.baselineVersion ? { dispatchBaselineVersion: meta.baselineVersion } : {}),
          ...(meta?.followUpInstruction ? { followUpInstruction: meta.followUpInstruction } : {}),
          ...(attachedRefIds !== undefined ? { dispatchRefNodeIds: attachedRefIds } : {})
        })

        const unlockedAncestorIds = beforeTerminalAncestors.filter((ancId) => {
          const afterAnc = nextTree.nodes[ancId]
          return Boolean(afterAnc && !isTerminalNodeStatus(afterAnc.status))
        })
        if (unlockedAncestorIds.length > 0) {
          item.unlockedAncestorIds = unlockedAncestorIds
        }
        const latestDispatchedNode = nextTree.nodes[item.nodeId]
        if (latestDispatchedNode?.dispatchCount !== undefined) {
          item.dispatchCount = latestDispatchedNode.dispatchCount
        }
        failedDistillVersions.delete(distillKey(treeId, item.nodeId))
      }

      writeTrees[writeIdx] = nextTree
      await persistStateUnlocked(writeTrees, writePrefs)
      return nextTree
    })

    return toCleanJson({
      tree: updatedTree,
      results: settled
    })
  }

  function healDirtyNodeChatIds(
    tree: MindTree,
    chatsByBot: Record<string, BotChatInfo[]>,
    now: number
  ): MindTree {
    let healedTree = tree
    for (const node of Object.values(tree.nodes)) {
      if (!node.botName || !node.chatId || isValidChatId(node.chatId)) continue
      const chats = chatsByBot[node.botName]
      if (!chats) continue
      const matched = matchChatForNode({
        node,
        tree: healedTree,
        chats,
        usedChatIds: collectUsedChatIds(healedTree, node.id)
      })
      if (matched && isValidChatId(matched.id)) {
        orca.log(`刷新时自愈节点「${node.title}」的聊窗 ID：${node.chatId} -> ${matched.id}`)
        healedTree = updateNode(
          healedTree,
          node.id,
          {
            chatId: matched.id,
            chatTitle: matched.title || node.chatTitle
          },
          now
        )
      }
    }
    return healedTree
  }

  async function executeRefreshTrees(
    targetTreeId?: string,
    options?: { includeRemoteRootTreeId?: string }
  ): Promise<RefreshChattingResult> {
    const settings = await readSettings(orca)
    const state = await loadStoredState(orca, settings)
    if (disposed) {
      return { trees: state.trees, changedNodeIds: [], waitingNodeIds: [], chattingNodeIds: [] }
    }

    let targetIndices: number[]
    if (targetTreeId) {
      const idx = state.trees.findIndex((t) => t.id === targetTreeId)
      if (idx < 0) {
        throw new Error('找不到对应的决策树。')
      }
      targetIndices = [idx]
    } else {
      targetIndices = state.trees.map((_t, idx) => idx)
    }

    const includeRemoteRootTreeId = options?.includeRemoteRootTreeId?.trim() || undefined
    const shouldIncludeIdleRemoteRoot = (treeId: string): boolean =>
      Boolean(targetTreeId && treeId === targetTreeId) ||
      Boolean(includeRemoteRootTreeId && treeId === includeRemoteRootTreeId)

    const botNameSet = new Set<string>()
    const environments = new Map<string, ProjectEnvironment>()
    const forcedEnvironmentIds = new Set<string>()
    const indicesWithWork: number[] = []
    let needsLocalWorktreeSnapshot = false
    for (const idx of targetIndices) {
      const tree = state.trees[idx]
      const explicitTree = shouldIncludeIdleRemoteRoot(tree.id)
      const syncable = getSyncableNodes(tree, {
        includeIdleRemoteRoot: explicitTree
      })
      if (syncable.length === 0) continue
      indicesWithWork.push(idx)
      const rootNode = tree.nodes[tree.rootId]
      if (
        getTreeRootSessionKind(tree) === 'project' &&
        (rootNode?.chatId || tree.rootChatId) &&
        !nodeEnvironment(rootNode, tree)
      ) {
        needsLocalWorktreeSnapshot = true
      }
      for (const n of syncable) {
        const env = nodeEnvironment(n, tree)
        if (env) {
          environments.set(env.id, env)
          if (explicitTree) {
            forcedEnvironmentIds.add(env.id)
          }
        } else {
          needsLocalWorktreeSnapshot = true
        }
        if (getNodeSessionKind(n, tree) === 'bot' && n.botName) {
          botNameSet.add(n.botName)
          needsLocalWorktreeSnapshot = true
        }
      }
    }

    if (indicesWithWork.length === 0) {
      scheduleBackgroundSync(state.trees)
      return toCleanJson({
        ...(targetTreeId ? { tree: state.trees[targetIndices[0]] } : {}),
        trees: state.trees,
        changedNodeIds: [],
        waitingNodeIds: [],
        chattingNodeIds: []
      })
    }

    const chatsByBot: Record<string, BotChatInfo[]> = {}
    const waitingItemsByBot: Record<string, WaitingBotItemInfo[]> = {}
    const uniqueBots = Array.from(botNameSet)
    const pollStartedAt = nowFn()
    const [worktreeSnap, automations, paired] = await Promise.all([
      needsLocalWorktreeSnapshot
        ? safeListWorktreeRuntimeSnapshot()
        : Promise.resolve({
            runtimeByChatId: {} as Record<string, ChatRuntimeState>,
            projectSnapshotsBySessionId: {} as Record<string, ProjectSessionSnapshot>
          }),
      uniqueBots.length > 0 ? safeListAutomations() : Promise.resolve([] as ChatAutomationInfo[]),
      Promise.all([...environments.values()].map(async (environment) => {
        const isForced = forcedEnvironmentIds.has(environment.id)
        if (isForced) {
          remoteEnvBackoffById.delete(environment.id)
        } else {
          const existingBackoff = remoteEnvBackoffById.get(environment.id)
          if (existingBackoff && pollStartedAt < existingBackoff.nextRetryAt) {
            return {
              environment,
              snapshot: {
                unavailable: true,
                runtimeByChatId: {} as Record<string, ChatRuntimeState>,
                projectSnapshotsBySessionId: {} as Record<string, ProjectSessionSnapshot>
              }
            }
          }
        }
        const snapshot = await safeListWorktreeRuntimeSnapshot(environment)
        if (snapshot.unavailable) {
          const prevFailures = isForced
            ? 0
            : (remoteEnvBackoffById.get(environment.id)?.consecutiveFailures ?? 0)
          const consecutiveFailures = prevFailures + 1
          const stepIdx = Math.min(consecutiveFailures - 1, REMOTE_ENV_BACKOFF_STEPS_MS.length - 1)
          remoteEnvBackoffById.set(environment.id, {
            consecutiveFailures,
            nextRetryAt: nowFn() + REMOTE_ENV_BACKOFF_STEPS_MS[stepIdx]
          })
        } else {
          remoteEnvBackoffById.delete(environment.id)
        }
        return { environment, snapshot }
      })),
      ...uniqueBots.map(async (botName) => {
        try {
          chatsByBot[botName] = await cli.listChats(botName, true)
        } catch (err) {
          if (!disposed) {
            orca.log(
              `刷新 ${botName} 聊窗状态失败：${err instanceof Error ? err.message : String(err)}`
            )
          }
        }
      }),
      ...uniqueBots.map(async (botName) => {
        waitingItemsByBot[botName] = await safeListWaitingBotItems(botName)
      })
    ])

    if (disposed) {
      return { trees: state.trees, changedNodeIds: [], waitingNodeIds: [], chattingNodeIds: [] }
    }

    const runtimeMap = { ...worktreeSnap.runtimeByChatId }
    const effectiveProjectSnapshots: Record<string, ProjectSessionSnapshot> = {
      ...worktreeSnap.projectSnapshotsBySessionId
    }

    // One ps per bound pairing, independent of the number of trees/nodes.
    const unavailable = new Set<string>()
    for (const { environment, snapshot } of paired) {
      if (snapshot.unavailable) unavailable.add(environment.id)
      for (const [id, snap] of Object.entries(snapshot.projectSnapshotsBySessionId)) {
        effectiveProjectSnapshots[projectSessionKey(id, environment)] = snap
      }
      for (const [id, runtime] of Object.entries(snapshot.runtimeByChatId)) {
        runtimeMap[projectSessionKey(id, environment)] = runtime
      }
    }

    // On-demand single fallback (`agent show` + `agent read --limit 5`) ONLY for `chatting`
    // project nodes that disappeared from `worktree ps`, preventing infinite spinner & N+1 polling.
    const disappearedSessionIds = new Map<string, { sid: string; environment?: ProjectEnvironment }>()
    for (const idx of indicesWithWork) {
      const tree = state.trees[idx]
      for (const n of Object.values(tree.nodes)) {
        if (
          n.id !== tree.rootId &&
          n.status === 'chatting' &&
          getNodeSessionKind(n, tree) === 'project' &&
          n.chatId &&
          isValidChatId(n.chatId)
        ) {
          const cleanId = normalizeChatId(n.chatId)
          const environment = nodeEnvironment(n, tree)
          if (environment && unavailable.has(environment.id)) continue
          const key = projectSessionKey(cleanId, environment)
          if (!effectiveProjectSnapshots[key]) {
            disappearedSessionIds.set(key, { sid: cleanId, environment })
          }
        }
      }
    }

    interface DisappearedProjectOutcome {
      disconnectedReason: string
      latestAssistantText?: string
      historyState?: string
      updatedAt?: number
      sleeping?: boolean
    }
    const disappearedOutcomes = new Map<string, DisappearedProjectOutcome>()

    if (disappearedSessionIds.size > 0) {
      await Promise.all(
        Array.from(disappearedSessionIds).map(async ([key, { sid, environment }]) => {
          let inspection: AgentSessionInspection | null = null
          let inspectionFailed = false
          let latestAssistantText: string | undefined
          let historyState: string | undefined

          await Promise.all([
            cli.inspectAgentSession
              ? cli
                  .inspectAgentSession(sid, environment)
                  .then((res) => {
                    inspection = res
                  })
                  .catch((err) => {
                    inspectionFailed = true
                    if (!disposed) {
                      orca.log(
                        `兜底检测失踪项目会话 ${sid} 失败（agent show）：${err instanceof Error ? err.message : String(err)}`
                      )
                    }
                  })
              : Promise.resolve(),
            cli.readChatHistory
              ? cli
                  .readChatHistory(sid, { limit: 5, ...(environment ? { environment } : {}) })
                  .then((hist) => {
                    historyState = hist.state
                    for (let i = hist.messages.length - 1; i >= 0; i -= 1) {
                      const msg = hist.messages[i]
                      if (msg.role === 'assistant' && msg.text.trim()) {
                        latestAssistantText = msg.text.trim()
                        break
                      }
                    }
                  })
                  .catch(() => undefined)
              : Promise.resolve()
          ])

          const inspected = inspection as AgentSessionInspection | null
          if (inspected && inspected.found && inspected.activePlaces.length > 0) {
            effectiveProjectSnapshots[key] = {
              sessionId: sid,
              state: inspected.state || historyState || 'done',
              surface: inspected.kind,
              agentType: inspected.agentType,
              title: inspected.title,
              lastSaid: inspected.lastSaid || latestAssistantText,
              updatedAt: inspected.updatedAt || nowFn(),
              worktreeId: inspected.worktreeId,
              worktreeSelector: inspected.worktreeId
                ? formatWorktreeSelector(inspected.worktreeId)
                : undefined,
              repoName: inspected.repoName,
              workspaceName: inspected.workspaceName,
              hostId: inspected.hostId,
              terminalHandle: inspected.terminalHandle
            }
            return
          }

          if (inspected && (!inspected.found || inspected.activePlaces.length === 0)) {
            const disconnectedReason = inspected.sleeping
              ? '项目会话已休眠（工作区已关闭），如需继续对话请重新打开工作区或点击「重绑会话」'
              : inspected.found
                ? '项目会话窗口已关闭（无活跃窗口），如需继续对话请点击「重绑会话」'
                : '项目会话已失联（可能已关闭或执行了 /clear），如需继续对话请点击「重绑会话」'
            disappearedOutcomes.set(key, {
              disconnectedReason,
              latestAssistantText: inspected.lastSaid || latestAssistantText,
              historyState: historyState || inspected.state,
              updatedAt: inspected.updatedAt,
              sleeping: inspected.sleeping
            })
            return
          }

          // Fallback when `inspectAgentSession` is unavailable (e.g. minimal mock) but `readChatHistory` returned a terminal state
          if (!inspectionFailed && !cli.inspectAgentSession && latestAssistantText) {
            disappearedOutcomes.set(key, {
              disconnectedReason: '项目会话已不在活跃工作区列表中，已读取最新回复；如需继续请重绑会话',
              latestAssistantText,
              historyState
            })
          }
        })
      )
    }

    if (disposed) {
      return { trees: state.trees, changedNodeIds: [], waitingNodeIds: [], chattingNodeIds: [] }
    }

    const queueSignals = { automations, waitingItemsByBot }
    const allChanged: string[] = []
    const allWaiting: string[] = []
    const allQueued: string[] = []
    const allTimedOut: string[] = []
    const allChatting: string[] = []
    const pendingEnqueue: AutoDistillTask[] = []
    const pendingAutoClose: Array<{
      treeId: string
      nodeId: string
      botName: string
      chatId: string
      nodeTitle: string
    }> = []

    // Phase 1: reload fresh state inside writeQueue so concurrent user edits during CLI polling are never clobbered
    let finalTrees = await writeQueue.run(async () => {
      const latestSettings = await readSettings(orca)
      const latestState = await loadStoredState(orca, latestSettings)
      if (disposed) return latestState.trees

      const now = nowFn()
      const liveIndices = targetTreeId
        ? (() => {
            const i = latestState.trees.findIndex((t) => t.id === targetTreeId)
            return i >= 0 ? [i] : []
          })()
        : latestState.trees.map((_t, i) => i)

      const stagedTrees = [...latestState.trees]
      let anyMutated = false

      for (const idx of liveIndices) {
        const origTree = latestState.trees[idx]
        if (
          getSyncableNodes(origTree, {
            includeIdleRemoteRoot: shouldIncludeIdleRemoteRoot(origTree.id)
          }).length === 0
        ) continue

        let workingTree = healDirtyNodeChatIds(origTree, chatsByBot, now)

        // Self-heal stale `distilling` badges left behind by a prior worker restart
        for (const node of Object.values(workingTree.nodes)) {
          if (
            node.distillMeta?.status === 'distilling' &&
            !inFlightDistillVersions.has(distillKey(workingTree.id, node.id))
          ) {
            workingTree = {
              ...workingTree,
              nodes: {
                ...workingTree.nodes,
                [node.id]: {
                  ...node,
                  distillMeta: {
                    ...node.distillMeta,
                    status: 'idle'
                  }
                }
              }
            }
          }
        }

        const res = applyChatStatusRefresh(
          workingTree,
          chatsByBot,
          now,
          runtimeMap,
          queueSignals,
          effectiveProjectSnapshots
        )
        let stagedTree = res.tree
        const extraDistillCandidates = [...res.distillCandidates]

        // Apply on-demand disappearance fallback outcomes for chatting project nodes
        if (disappearedOutcomes.size > 0) {
          for (const node of Object.values(stagedTree.nodes)) {
            if (
              node.id === stagedTree.rootId ||
              node.status !== 'chatting' ||
              getNodeSessionKind(node, stagedTree) !== 'project' ||
              !node.chatId ||
              !isValidChatId(node.chatId)
            ) {
              continue
            }
            const cleanId = normalizeChatId(node.chatId)
            const outcome = disappearedOutcomes.get(projectSessionKey(cleanId, nodeEnvironment(node, stagedTree)))
            if (!outcome) continue

            const incomingSaid = outcome.latestAssistantText?.trim() ?? ''
            const prevSaid = node.lastSaid?.trim() ?? ''
            const fallbackTs = outcome.updatedAt || now
            const incomingVersion = incomingSaid
              ? computeChatSourceVersion({ lastActivityAt: fallbackTs, lastSaid: incomingSaid })
              : ''
            const baseline = node.dispatchBaselineVersion?.trim() || ''
            const hasFreshReply =
              Boolean(incomingSaid) &&
              incomingSaid !== prevSaid &&
              (!baseline || (Boolean(incomingVersion) && incomingVersion !== baseline))

            stagedTree = updateNode(
              stagedTree,
              node.id,
              {
                status: 'waiting',
                ...(hasFreshReply ? { lastSaid: incomingSaid, lastActivityAt: fallbackTs } : {}),
                projectNeedsInput: undefined,
                dispatchBaselineVersion: undefined,
                sessionDisconnected: true,
                sessionDisconnectedReason: outcome.disconnectedReason
              },
              now
            )
            res.changedNodeIds.push(node.id)
            res.waitingNodeIds.push(node.id)
            if (hasFreshReply && incomingVersion) {
              extraDistillCandidates.push({ nodeId: node.id, sourceVersion: incomingVersion })
            }
          }
        }

        if (autoDistillEnabled && extraDistillCandidates.length > 0) {
          for (const cand of extraDistillCandidates) {
            const subtreeVer = computeSubtreeSourceVersion(stagedTree, cand.nodeId)
            const combinedVersion = combineDistillSourceVersion(cand.sourceVersion, subtreeVer)
            const key = distillKey(stagedTree.id, cand.nodeId)
            if (
              inFlightDistillVersions.get(key) === combinedVersion ||
              failedDistillVersions.get(key) === combinedVersion
            ) {
              continue
            }
            const targetNode = stagedTree.nodes[cand.nodeId]
            if (!targetNode || targetNode.status !== 'waiting') continue

            const stagedMeta: NodeDistillMeta = {
              ...(targetNode.distillMeta ?? {}),
              status: 'distilling',
              updatedAt: now
            }
            delete stagedMeta.errorMessage
            stagedTree = {
              ...stagedTree,
              nodes: {
                ...stagedTree.nodes,
                [cand.nodeId]: {
                  ...targetNode,
                  distillMeta: stagedMeta
                }
              }
            }
            pendingEnqueue.push({
              treeId: stagedTree.id,
              nodeId: cand.nodeId,
              chatSourceVersion: cand.sourceVersion,
              subtreeSourceVersion: subtreeVer,
              combinedVersion,
              trigger: 'chat'
            })
          }
        }

        if (latestState.prefs.closeChildChatOnDecide && res.waitingNodeIds.length > 0) {
          for (const waitingId of res.waitingNodeIds) {
            const waitingNode = stagedTree.nodes[waitingId]
            if (
              !waitingNode ||
              waitingNode.status !== 'waiting' ||
              waitingNode.queueMeta?.timedOut === true ||
              waitingNode.id === stagedTree.rootId ||
              getNodeSessionKind(waitingNode, stagedTree) === 'project' ||
              !waitingNode.botName ||
              !waitingNode.chatId ||
              waitingNode.chatClosed === true
            ) {
              continue
            }
            pendingAutoClose.push({
              treeId: stagedTree.id,
              nodeId: waitingNode.id,
              botName: waitingNode.botName,
              chatId: waitingNode.chatId,
              nodeTitle: waitingNode.title
            })
          }
        }

        if (stagedTree !== origTree) {
          stagedTrees[idx] = stagedTree
          anyMutated = true
        }
        if (res.changedNodeIds.length > 0) allChanged.push(...res.changedNodeIds)
        if (res.waitingNodeIds.length > 0) allWaiting.push(...res.waitingNodeIds)
        if (res.queuedNodeIds.length > 0) allQueued.push(...res.queuedNodeIds)
        if (res.timedOutNodeIds.length > 0) allTimedOut.push(...res.timedOutNodeIds)
        if (res.chattingNodeIds.length > 0) allChatting.push(...res.chattingNodeIds)
      }

      if (anyMutated) {
        const savedPhase1 = await persistStateUnlocked(stagedTrees, latestState.prefs, {
          skipCascadeDiff: true
        })
        return savedPhase1.trees
      }
      scheduleBackgroundSync(stagedTrees)
      return stagedTrees
    })

    // Phase 2: kick off background rate-limited distillation tasks asynchronously
    const queuedNodeIds: string[] = []
    for (const task of pendingEnqueue) {
      if (enqueueAutoDistill(task)) {
        queuedNodeIds.push(task.nodeId)
      }
    }

    // Phase 3: auto-close child chats for nodes that just flipped `chatting -> waiting`
    // Runs strictly after Phase 1 & Phase 2 so status updates, latestReply, and auto-distill are never blocked.
    const autoClosedNodeIds: string[] = []
    if (pendingAutoClose.length > 0 && !disposed) {
      const closeOutcomes = await Promise.all(
        pendingAutoClose.map(async (item) => {
          try {
            const closeRes = await closeChatWithHeal(item.botName, item.chatId, {
              treeId: item.treeId,
              nodeId: item.nodeId
            })
            if (!closeRes.closed && !disposed) {
              orca.log(
                `分叉「${item.nodeTitle}」已完结，Orca 保留子聊窗为打开状态：${closeRes.reason ?? '正在使用中'}`
              )
            }
            return { item, closeRes }
          } catch (err) {
            if (!disposed) {
              orca.log(
                `分叉「${item.nodeTitle}」完结后自动收起子聊窗失败（已静默降级）：${err instanceof Error ? err.message : String(err)}`
              )
            }
            return { item, closeRes: null }
          }
        })
      )

      const closedEntries = closeOutcomes.filter(
        (
          entry
        ): entry is {
          item: (typeof pendingAutoClose)[number]
          closeRes: CloseChatResult & { chatId?: string }
        } => Boolean(entry.closeRes?.closed)
      )

      if (closedEntries.length > 0 && !disposed) {
        await serializeStatePatch(async () => {
          if (disposed) return
          const latestSettings = await readSettings(orca)
          const latestState = await loadStoredState(orca, latestSettings)
          if (disposed) return

          const patchedTrees = [...latestState.trees]
          let closeMutated = false
          const closeNow = nowFn()

          for (const { item, closeRes } of closedEntries) {
            const tIdx = patchedTrees.findIndex((t) => t.id === item.treeId)
            if (tIdx < 0) continue
            const liveTree = patchedTrees[tIdx]
            const liveNode = liveTree.nodes[item.nodeId]
            if (
              !liveNode ||
              liveNode.status === 'chatting' ||
              liveNode.status === 'queued' ||
              !liveNode.chatId
            ) {
              continue
            }
            const expectedChatId = normalizeChatId(closeRes.chatId ?? item.chatId)
            if (!closeRes.chatId && normalizeChatId(liveNode.chatId) !== expectedChatId) continue

            autoClosedNodeIds.push(item.nodeId)
            const needsPatch =
              liveNode.chatClosed !== true ||
              Boolean(closeRes.chatId && liveNode.chatId !== closeRes.chatId)
            if (needsPatch) {
              patchedTrees[tIdx] = updateNode(
                liveTree,
                item.nodeId,
                {
                  chatClosed: true,
                  ...(closeRes.chatId ? { chatId: closeRes.chatId } : {})
                },
                closeNow
              )
              closeMutated = true
            }
          }

          if (closeMutated) {
            const savedPhase3 = await persistStateUnlocked(patchedTrees, latestState.prefs, {
              skipCascadeDiff: true
            })
            finalTrees = savedPhase3.trees
          } else {
            finalTrees = patchedTrees
          }
        })
      }
    }

    const resolvedTree = targetTreeId ? finalTrees.find((t) => t.id === targetTreeId) : undefined
    const unavailableEntries = paired.filter(({ snapshot }) => snapshot.unavailable)
    const unavailableDevices = Array.from(
      new Set(unavailableEntries.map(({ environment }) => environment.name))
    )
    const unavailableEnvironmentIds = unavailableEntries.map(({ environment }) => environment.id)
    return toCleanJson({
      ...(resolvedTree ? { tree: resolvedTree } : {}),
      trees: finalTrees,
      ...(unavailableDevices.length > 0
        ? { unavailableDevices, unavailableEnvironmentIds }
        : {}),
      changedNodeIds: allChanged,
      waitingNodeIds: allWaiting,
      ...(allQueued.length > 0 ? { queuedNodeIds: allQueued } : {}),
      ...(allTimedOut.length > 0 ? { timedOutNodeIds: allTimedOut } : {}),
      chattingNodeIds: allChatting,
      ...(queuedNodeIds.length > 0 ? { distillQueuedNodeIds: queuedNodeIds } : {}),
      ...(autoClosedNodeIds.length > 0 ? { autoClosedNodeIds } : {})
    })
  }

  async function refreshChatting(
    treeId?: string,
    options?: { includeRemoteRootTreeId?: string }
  ): Promise<RefreshChattingResult> {
    const cleanTreeId = treeId?.trim() || undefined
    const includeRemoteRootTreeId = options?.includeRemoteRootTreeId?.trim() || undefined
    if (!cleanTreeId && !includeRemoteRootTreeId) {
      if (activeAllRefresh) return activeAllRefresh
      const p = executeRefreshTrees(undefined).finally(() => {
        if (activeAllRefresh === p) activeAllRefresh = null
      })
      activeAllRefresh = p
      return p
    }
    if (activeAllRefresh) {
      await activeAllRefresh.catch(() => undefined)
    }
    return executeRefreshTrees(
      cleanTreeId,
      includeRemoteRootTreeId ? { includeRemoteRootTreeId } : undefined
    )
  }

  async function distillConclusion(treeId: string, nodeId: string) {
    const settings = await readSettings(orca)
    const state = await loadStoredState(orca, settings)
    const treeIdx = state.trees.findIndex((t) => t.id === treeId)
    if (treeIdx < 0) {
      throw new Error('找不到对应的决策树。')
    }
    const tree = state.trees[treeIdx]
    const node = tree.nodes[nodeId]
    if (!node) {
      throw new Error('找不到该分叉节点。')
    }

    let workingTree = tree
    let lastSaid = node.lastSaid?.trim() ?? ''
    const nodeKind = getNodeSessionKind(node, tree)
    const boundBotName =
      nodeKind === 'bot'
        ? node.botName || (node.id === tree.rootId ? tree.rootBotName : undefined)
        : undefined
    const boundChatId = node.chatId || (node.id === tree.rootId ? tree.rootChatId : undefined)
    let effectiveChatId =
      boundChatId && isValidChatId(boundChatId) ? normalizeChatId(boundChatId) : undefined
    let sourceVersion = node.distillMeta?.sourceVersion

    if (nodeKind === 'project' && effectiveChatId) {
      try {
        const environment = nodeEnvironment(node, tree)
        const psSnap = await safeListWorktreeRuntimeSnapshot(environment)
        const snap = psSnap.projectSnapshotsBySessionId[effectiveChatId]
        if (snap) {
          const computedVer = computeChatSourceVersion({
            lastActivityAt: snap.updatedAt ?? 0,
            lastSaid: snap.lastSaid
          })
          if (computedVer) sourceVersion = computedVer
          if (snap.lastSaid?.trim()) {
            lastSaid = snap.lastSaid.trim()
          }
          const now = nowFn()
          const snapChatId = projectSessionKey(effectiveChatId, environment)
          const remoteRuntime = environment ? psSnap.runtimeByChatId[effectiveChatId] : undefined
          const updatedWorking = await writeQueue.run(async () => {
            const latestSettings = await readSettings(orca)
            const latestState = await loadStoredState(orca, latestSettings)
            const liveIdx = latestState.trees.findIndex((t) => t.id === treeId)
            if (liveIdx < 0) return workingTree
            const liveTree = latestState.trees[liveIdx]
            const refreshed = applyChatStatusRefresh(
              liveTree,
              {},
              now,
              environment
                ? remoteRuntime
                  ? { [snapChatId]: remoteRuntime }
                  : undefined
                : psSnap.runtimeByChatId,
              undefined,
              { [snapChatId]: snap }
            )
            if (refreshed.tree !== liveTree) {
              const nextTrees = [...latestState.trees]
              nextTrees[liveIdx] = refreshed.tree
              await persistStateUnlocked(nextTrees, latestState.prefs, { skipCascadeDiff: true })
              return refreshed.tree
            }
            return liveTree
          })
          workingTree = updatedWorking
        }
      } catch (err) {
        orca.log(
          `读取项目会话最新快照失败：${err instanceof Error ? err.message : String(err)}`
        )
      }
    } else if (boundBotName && boundChatId) {
      try {
        const chats = await cli.listChats(boundBotName, true)
        const cleanId = isValidChatId(boundChatId) ? normalizeChatId(boundChatId) : undefined
        let matched = cleanId ? chats.find((c) => c.id === cleanId) : undefined
        let healed = false
        if (!matched && !cleanId) {
          matched = matchChatForNode({
            node,
            tree: workingTree,
            chats,
            usedChatIds: collectUsedChatIds(workingTree, node.id)
          })
          if (matched && isValidChatId(matched.id)) {
            healed = true
          }
        }
        if (matched) {
          effectiveChatId = matched.id
          const computedVer = computeChatSourceVersion(matched)
          if (computedVer) sourceVersion = computedVer
        }
        if (matched && (matched.lastSaid?.trim() || healed || matched.lastTurn)) {
          if (matched.lastSaid?.trim()) {
            lastSaid = matched.lastSaid.trim()
          }
          const [runtimeMap, automations, waitingItems] = await Promise.all([
            safeListChatRuntimeStates(),
            safeListAutomations(),
            safeListWaitingBotItems(boundBotName)
          ])
          workingTree = await writeQueue.run(async () => {
            const latestSettings = await readSettings(orca)
            const latestState = await loadStoredState(orca, latestSettings)
            const liveIdx = latestState.trees.findIndex((t) => t.id === treeId)
            if (liveIdx < 0) return workingTree
            const liveTree = latestState.trees[liveIdx]
            const liveNode = liveTree.nodes[nodeId]
            if (!liveNode) return liveTree
            const now = nowFn()
            let updatedTree = healed
              ? updateNode(
                  liveTree,
                  nodeId,
                  {
                    chatId: matched.id,
                    chatTitle: matched.title || liveNode.chatTitle
                  },
                  now
                )
              : liveTree
            const refreshed = applyChatStatusRefresh(
              updatedTree,
              { [boundBotName]: [matched] },
              now,
              runtimeMap,
              { automations, waitingItemsByBot: { [boundBotName]: waitingItems } }
            )
            updatedTree = refreshed.tree
            if (updatedTree !== liveTree) {
              const nextTrees = [...latestState.trees]
              nextTrees[liveIdx] = updatedTree
              await persistStateUnlocked(nextTrees, latestState.prefs, { skipCascadeDiff: true })
            }
            return updatedTree
          })
        }
      } catch (err) {
        orca.log(
          `读取分叉子聊窗最新回复失败：${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    const existingConclusion = workingTree.nodes[nodeId]?.conclusion.trim() || undefined
    const distilled = await runUnifiedDistill({
      tree: workingTree,
      nodeId,
      nodeTitle: node.title,
      nodePrompt: node.prompt,
      chatId: effectiveChatId,
      lastSaid,
      previousConclusion: existingConclusion,
      enableAi: settings.enableLocalAiAssist,
      allowHeuristicFallback: true
    })
    if (!distilled) {
      throw new Error('插件正在关闭，提炼已中止。')
    }

    const key = distillKey(treeId, nodeId)
    failedDistillVersions.delete(key)

    const finalConclusion = distilled.conclusion.trim() || existingConclusion || ''

    // Persist manual distillation result inside writeQueue so concurrent edits are never lost
    await writeQueue.run(async () => {
      const latestSettings = await readSettings(orca)
      const latestState = await loadStoredState(orca, latestSettings)
      const latestIdx = latestState.trees.findIndex((t) => t.id === treeId)
      if (finalConclusion && latestIdx >= 0 && latestState.trees[latestIdx].nodes[nodeId]) {
        const now = nowFn()
        const latestTree = latestState.trees[latestIdx]
        const subtreeSourceVersion = computeSubtreeSourceVersion(latestTree, nodeId)
        const nextTrees = [...latestState.trees]
        nextTrees[latestIdx] = applyManualDistillResult(latestTree, nodeId, {
          conclusion: finalConclusion,
          sourceVersion,
          subtreeSourceVersion,
          lastSaid: lastSaid || undefined,
          now
        })
        await persistStateUnlocked(nextTrees, latestState.prefs)
      }
    })

    return toCleanJson({
      conclusion: finalConclusion,
      source: distilled.source,
      lastSaid
    })
  }

  async function mergeToMain(treeId: string, nodeIds: string[], summaryText: string) {
    const settings = await readSettings(orca)
    const state = await loadStoredState(orca, settings)
    const treeIdx = state.trees.findIndex((t) => t.id === treeId)
    if (treeIdx < 0) {
      throw new Error('找不到对应的决策树，无法合回主线。')
    }
    const tree = state.trees[treeIdx]
    const cleanSummary = summaryText.trim()
    if (!cleanSummary) {
      throw new Error('汇总文案不能为空。')
    }
    const subject = `[脉络合回 #${tree.merges.length + 1}] ${tree.title}`.slice(0, 90)
    const rootKind = getTreeRootSessionKind(tree)

    if (rootKind === 'project') {
      const rawRootChatId = tree.rootChatId?.trim() || tree.nodes[tree.rootId]?.chatId?.trim() || ''
      if (!rawRootChatId || !isValidChatId(rawRootChatId)) {
        throw new Error(
          '该脉络的主线项目会话尚未绑定有效会话 ID，请先在主线节点重绑项目会话后再合回主干。'
        )
      }
      if (!cli.sendToProjectSession) {
        throw new Error('当前环境暂不支持向项目会话发送合回汇总。')
      }
      const cleanSessionId = normalizeChatId(rawRootChatId)
      const rootNode = tree.nodes[tree.rootId]
      const rootRef = tree.rootProjectSession ?? rootNode?.projectSession
      const targetLabel =
        getNodeTargetLabel(rootNode ?? { id: tree.rootId }, tree) ||
        tree.rootChatTitle?.trim() ||
        '主线项目会话'

      let inspection: AgentSessionInspection | null = null
      if (cli.inspectAgentSession) {
        inspection = await cli.inspectAgentSession(cleanSessionId, rootRef?.environment)
        if (!inspection.found || inspection.activePlaces.length === 0) {
          const reason = inspection.sleeping
            ? `主线项目会话「${targetLabel}」已休眠（工作区已关闭），无法合回主干；请重新打开工作区或在主线节点点击「重绑会话」后再合回。`
            : `主线项目会话「${targetLabel}」已失联或已关闭，无法合回主干；请先在主线节点点击「重绑会话」后再合回。`
          await writeQueue.run(async () => {
            const latestSettings = await readSettings(orca)
            const latestState = await loadStoredState(orca, latestSettings)
            const liveIdx = latestState.trees.findIndex((t) => t.id === treeId)
            if (liveIdx < 0) return
            const nextTrees = [...latestState.trees]
            nextTrees[liveIdx] = updateNode(
              latestState.trees[liveIdx],
              latestState.trees[liveIdx].rootId,
              { sessionDisconnected: true, sessionDisconnectedReason: reason },
              nowFn()
            )
            await persistStateUnlocked(nextTrees, latestState.prefs, { skipCascadeDiff: true })
          })
          throw new Error(reason)
        }
      }

      const liveTerminalHandle =
        inspection !== null ? inspection.terminalHandle : rootRef?.terminalHandle

      await enqueueForTarget(`session:${projectSessionKey(cleanSessionId, rootRef?.environment)}`, () =>
        cli.sendToProjectSession!(cleanSessionId, subject, cleanSummary, {
          ...(rootRef?.environment ? { environment: rootRef.environment } : {}),
          terminalHandle: liveTerminalHandle
        })
      )

      const updatedTree = await writeQueue.run(async () => {
        const latestSettings = await readSettings(orca)
        const latestState = await loadStoredState(orca, latestSettings)
        const liveIdx = latestState.trees.findIndex((t) => t.id === treeId)
        const liveTree = liveIdx >= 0 ? latestState.trees[liveIdx] : tree
        const liveRootNode = liveTree.nodes[liveTree.rootId]
        const now = nowFn()
        const resolvedChatTitle = inspection?.title || liveTree.rootChatTitle
        let nextTree: MindTree = {
          ...liveTree,
          rootChatId: cleanSessionId,
          ...(resolvedChatTitle ? { rootChatTitle: resolvedChatTitle } : {}),
          merges: [
            ...liveTree.merges,
            {
              mergedAt: now,
              summary: cleanSummary,
              nodeIds: [...nodeIds],
              chatId: cleanSessionId,
              botName: '',
              sessionKind: 'project',
              targetLabel
            }
          ],
          updatedAt: now
        }
        if (liveRootNode?.sessionDisconnected) {
          nextTree = updateNode(
            nextTree,
            nextTree.rootId,
            { sessionDisconnected: undefined, sessionDisconnectedReason: undefined },
            now
          )
        }

        if (liveIdx >= 0) {
          const nextTrees = [...latestState.trees]
          nextTrees[liveIdx] = nextTree
          await persistStateUnlocked(nextTrees, latestState.prefs)
        }
        return nextTree
      })

      return toCleanJson({
        tree: updatedTree,
        chatId: cleanSessionId,
        botName: '',
        sessionKind: 'project' as const,
        targetLabel
      })
    }

    const botName = tree.rootBotName.trim()
    if (!botName) {
      throw new Error('该脉络尚未指定主线 Bot，请先在主线节点绑定 Bot。')
    }

    let resolvedChatId = tree.rootChatId
    let resolvedChatTitle = tree.rootChatTitle

    const healRootChat = async (): Promise<BotChatInfo | undefined> => {
      const rootNode = tree.nodes[tree.rootId]
      if (!rootNode) return undefined
      const chats = await cli.listChats(botName, true)
      return matchChatForNode({
        node: rootNode,
        tree,
        chats,
        usedChatIds: collectUsedChatIds(tree, tree.rootId)
      })
    }

    if (resolvedChatId) {
      if (!isValidChatId(resolvedChatId)) {
        const matched = await healRootChat()
        if (!matched || !isValidChatId(matched.id)) {
          throw new Error(
            `主线绑定的聊窗 ID（${resolvedChatId}）无效，且未在「${botName}」的历史聊窗中找到对应主聊窗，请重新绑定后再合回。`
          )
        }
        resolvedChatId = matched.id
        resolvedChatTitle = matched.title || resolvedChatTitle
        await cli.sendToExistingChat(botName, resolvedChatId, subject, cleanSummary)
      } else {
        resolvedChatId = normalizeChatId(resolvedChatId)
        try {
          await cli.sendToExistingChat(botName, resolvedChatId, subject, cleanSummary)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (CHAT_NOT_FOUND_ERR_RE.test(msg)) {
            const matched = await healRootChat()
            if (matched && isValidChatId(matched.id) && matched.id !== resolvedChatId) {
              resolvedChatId = matched.id
              resolvedChatTitle = matched.title || resolvedChatTitle
              await cli.sendToExistingChat(botName, resolvedChatId, subject, cleanSummary)
            } else {
              throw err
            }
          } else {
            throw err
          }
        }
      }
    } else {
      const created = await cli.sendToNewChat(botName, subject, cleanSummary)
      if (!created.chatId || !isValidChatId(created.chatId)) {
        throw new Error(
          `已向「${botName}」发送合回内容，但未获取到有效主聊窗 ID（收到：${String(created.chatId ?? '空')}）`
        )
      }
      resolvedChatId = normalizeChatId(created.chatId)
      resolvedChatTitle = created.chatTitle || resolvedChatTitle
    }

    const updatedTree = await writeQueue.run(async () => {
      const latestSettings = await readSettings(orca)
      const latestState = await loadStoredState(orca, latestSettings)
      const liveIdx = latestState.trees.findIndex((t) => t.id === treeId)
      const liveTree = liveIdx >= 0 ? latestState.trees[liveIdx] : tree
      const now = nowFn()
      let nextTree: MindTree = {
        ...liveTree,
        rootChatId: resolvedChatId ?? liveTree.rootChatId,
        ...(resolvedChatTitle ? { rootChatTitle: resolvedChatTitle } : {}),
        merges: [
          ...liveTree.merges,
          {
            mergedAt: now,
            summary: cleanSummary,
            nodeIds: [...nodeIds],
            chatId: resolvedChatId,
            botName
          }
        ],
        updatedAt: now
      }
      if (resolvedChatId && resolvedChatId !== liveTree.rootChatId) {
        nextTree = updateNode(
          nextTree,
          nextTree.rootId,
          { chatId: resolvedChatId, chatTitle: resolvedChatTitle || liveTree.title },
          now
        )
      }

      if (liveIdx >= 0) {
        const nextTrees = [...latestState.trees]
        nextTrees[liveIdx] = nextTree
        await persistStateUnlocked(nextTrees, latestState.prefs)
      }
      return nextTree
    })

    return toCleanJson({
      tree: updatedTree,
      chatId: resolvedChatId,
      botName
    })
  }

  async function saveMainPlanState(input: MainPlanSaveInput) {
    return serializeStatePatch(async () => {
      const current = await loadFullState()
      const index = current.trees.findIndex((tree) => tree.id === input.treeId)
      if (index < 0) throw new MainPlanInputError('找不到对应的决策树。')
      const tree = saveMainPlan(current.trees[index], input, nowFn())
      const next = [...current.trees]
      next[index] = tree
      await persistStateUnlocked(next, current.prefs, { skipCascadeDiff: true, allowMainPlanWrite: true })
      return { tree }
    })
  }

  function buildBranchPathLabel(tree: MindTree, nodeId: string): string {
    const chain: string[] = []
    const seen = new Set<string>()
    let cursor: string | null = nodeId
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor)
      const entry: MindNode | undefined = tree.nodes[cursor]
      if (!entry) break
      chain.unshift(entry.title.trim() || entry.id)
      cursor = entry.parentId
    }
    return chain.join(' > ')
  }

  function collectBranchChildConclusions(
    tree: MindTree,
    nodeId: string,
    selectedNodeIds: ReadonlySet<string>,
    includeSelectedDescendants: boolean
  ): PlanBranchChildConclusion[] {
    const node = tree.nodes[nodeId]
    if (!node || !node.childrenOrder.length) return []
    const queue = [...node.childrenOrder]
    const seen = new Set<string>([nodeId])
    const candidates: PlanBranchChildConclusion[] = []
    while (queue.length) {
      const id = queue.shift()!
      if (seen.has(id)) continue
      seen.add(id)
      const child = tree.nodes[id]
      if (!child || child.status === 'rejected') continue
      for (const grandChildId of child.childrenOrder) queue.push(grandChildId)
      if (!includeSelectedDescendants && selectedNodeIds.has(child.id)) continue
      const conclusion = child.conclusion.trim()
      if (!conclusion) continue
      candidates.push({
        title: child.title.trim() || child.id,
        status: child.status === 'decided' ? 'decided' : 'open',
        conclusion: conclusion.slice(0, 240)
      })
    }
    const ordered = [
      ...candidates.filter((entry) => entry.status === 'decided'),
      ...candidates.filter((entry) => entry.status !== 'decided')
    ]
    const picked: PlanBranchChildConclusion[] = []
    let usedChars = 0
    for (const entry of ordered) {
      if (picked.length >= 8) break
      const cost = entry.title.length + entry.conclusion.length + 12
      if (picked.length > 0 && usedChars + cost > MAIN_PLAN_BRANCH_CHILDREN_CHARS) break
      picked.push(entry)
      usedChars += cost
    }
    return picked
  }

  async function generateMainPlanSuggestions(input: { treeId: string; body: string; sources: PlanSourceSelection[]; externalChats: PlanChatReference[] }) {
    const current = await loadFullState()
    const tree = current.trees.find((entry) => entry.id === input.treeId)
    if (!tree) throw new MainPlanInputError('找不到对应的决策树。')
    if (input.body.length > MAX_MAIN_PLAN_CHARS) throw new MainPlanInputError('方案正文超过 60,000 字符。')

    const warnings: string[] = []
    const uniqueSources = [...new Map(input.sources.map((entry) => [entry.nodeId, entry])).values()]
    const selectedNodes: Array<{ source: PlanSourceSelection; node: MindNode }> = []
    for (const source of uniqueSources) {
      const node = tree.nodes[source.nodeId]
      if (!node) throw new MainPlanInputError('所选素材节点不存在。')
      if (node.status === 'rejected') continue
      selectedNodes.push({ source, node })
    }
    const selectedNodeIds = new Set(selectedNodes.map((entry) => entry.node.id))

    const branchSources: PlanBranchSourceItem[] = []
    const chatReadRefs: PlanChatReference[] = []
    const chatItemsById = new Map<string, PlanBranchSourceItem[]>()
    const selectedNodeChatIds = new Set<string>()

    const registerChatItem = (rawChatId: string, item: PlanBranchSourceItem, ref: PlanChatReference) => {
      const cleanId = projectSessionKey(rawChatId, ref.environment)
      chatReadRefs.push(ref)
      const list = chatItemsById.get(cleanId) ?? []
      list.push(item)
      chatItemsById.set(cleanId, list)
    }

    for (const { source, node } of selectedNodes) {
      const rawChatId = node.id === tree.rootId ? tree.rootChatId || node.chatId : node.chatId
      const wantsChat = Boolean(source.readChat && rawChatId)
      const prompt = (node.prompt?.trim() ?? '').slice(0, MAIN_PLAN_BRANCH_PROMPT_CHARS)
      const conclusion = node.conclusion.trim().slice(0, MAIN_PLAN_BRANCH_CONCLUSION_CHARS)
      const childConclusions = collectBranchChildConclusions(
        tree,
        node.id,
        selectedNodeIds,
        !prompt && !conclusion && !wantsChat
      )
      const item: PlanBranchSourceItem = {
        sourceKey: `node:${node.id}`,
        sourceKind: 'node',
        sourceLabel: `分支 · ${node.title}`,
        defaultHeading: node.title.replace(/^#{1,6}\s*/, '').replace(/[\r\n]/g, ' ').trim().slice(0, 120) || '未命名分支',
        status: node.status === 'decided' ? 'decided' : 'open',
        pathLabel: buildBranchPathLabel(tree, node.id),
        ...(prompt ? { prompt } : {}),
        ...(conclusion ? { conclusion } : {}),
        ...(childConclusions.length ? { childConclusions } : {})
      }
      branchSources.push(item)
      if (wantsChat && rawChatId) {
        const environment = nodeEnvironment(node, tree)
        selectedNodeChatIds.add(projectSessionKey(rawChatId, environment))
        registerChatItem(rawChatId, item, { chatId: rawChatId, environment, botName: node.botName, title: node.title })
      }
    }

    const validatedExternal = normalizePlanChatReferences(input.externalChats)
    for (const ref of validatedExternal.chats) {
      if (selectedNodeChatIds.has(projectSessionKey(ref.chatId, ref.environment))) continue
      const title = (ref.title?.trim() || ref.chatId).replace(/[\r\n]/g, ' ').slice(0, 120)
      const item: PlanBranchSourceItem = {
        sourceKey: `chat:${ref.chatId}`,
        sourceKind: 'external_chat',
        sourceLabel: `树外聊窗 · ${title}`,
        defaultHeading: title,
        status: 'external'
      }
      branchSources.push(item)
      registerChatItem(ref.chatId, item, ref)
    }

    if (branchSources.length > MAX_MAIN_PLAN_BRANCH_SOURCES) {
      throw new MainPlanInputError(`单次最多勾选 ${MAX_MAIN_PLAN_BRANCH_SOURCES} 个分支/聊窗进行总结，请减少勾选后分批整理。`)
    }

    const normalizedChats = normalizePlanChatReferences(chatReadRefs)
    const omittedChats = normalizedChats.omitted + validatedExternal.omitted
    if (omittedChats > 0) {
      warnings.push(`会话读取上限为 ${MAX_MAIN_PLAN_SESSIONS} 个，已跳过 ${omittedChats} 个额外会话的聊天记录。`)
    }

    const allowedChatIds = new Set(normalizedChats.chats.map((ref) => projectSessionKey(ref.chatId, ref.environment)))
    for (const [chatId, items] of chatItemsById.entries()) {
      if (!allowedChatIds.has(chatId)) {
        for (const item of items) {
          item.readError = `超过单次 ${MAX_MAIN_PLAN_SESSIONS} 个会话读取上限，未读取聊天记录`
        }
      }
    }

    let historyChars = 0
    const sessionCount = normalizedChats.chats.length
    const fairPerChatBudget =
      sessionCount > 0
        ? Math.min(MAIN_PLAN_CHAT_CHARS, Math.floor(MAIN_PLAN_HISTORY_CHARS / sessionCount))
        : 0
    let emittedFairBudgetWarning = false

    for (const ref of normalizedChats.chats) {
      const budget = Math.min(fairPerChatBudget, MAIN_PLAN_HISTORY_CHARS - historyChars)
      if (budget <= 0) {
        warnings.push('近期会话达到总字符预算，剩余会话未读取。')
        break
      }
      if (!cli.readChatHistory) {
        warnings.push('当前 CLI 不支持读取近期会话，已仅使用分支定论与说明。')
        break
      }
      try {
        const history = await cli.readChatHistory(ref.chatId, {
          limit: 60, maxChars: MAIN_PLAN_CHAT_CHARS, ...(ref.environment ? { environment: ref.environment } : {})
        })
        const messages = filterDistillMessages(history.messages, MAIN_PLAN_CHAT_CHARS)
        const rawText = messages.map((message) => `${message.role}: ${message.text}`).join('\n')
        const text = rawText.slice(-budget)
        historyChars += text.length
        for (const item of chatItemsById.get(projectSessionKey(ref.chatId, ref.environment)) ?? []) {
          if (text.trim()) item.chatExcerpt = text
        }
        if (rawText.length > budget && fairPerChatBudget < MAIN_PLAN_CHAT_CHARS && !emittedFairBudgetWarning) {
          emittedFairBudgetWarning = true
          warnings.push(
            `所选 ${sessionCount} 个会话内容较长，已按总字符预算（${MAIN_PLAN_HISTORY_CHARS.toLocaleString()} 字）为每个会话截取最近 ${fairPerChatBudget.toLocaleString()} 字对话。`
          )
        } else if (history.limited || rawText.length > budget) {
          warnings.push(`「${ref.title || ref.chatId}」仅读取预算内近期对话。`)
        }
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error)
        warnings.push(`读取「${ref.title || ref.chatId}」失败：${errMsg}`)
        for (const item of chatItemsById.get(projectSessionKey(ref.chatId, ref.environment)) ?? []) {
          item.readError = errMsg
        }
      }
    }

    const hasReadableContent = branchSources.some((item) =>
      Boolean(item.prompt || item.conclusion || item.childConclusions?.length || item.chatExcerpt)
    )
    if (!branchSources.length || !hasReadableContent) {
      throw new MainPlanInputError(`所选素材没有可读取内容。${warnings.join(' ')}`)
    }

    const built = buildPlanBranchSummaryPrompt(input.body, branchSources, MAIN_PLAN_SOURCE_CHARS)
    const sourceChars = built.sourceText.length
    if (built.truncatedLabels.length > 0) {
      warnings.push(
        `部分分支素材较长，已按总字符预算（${MAIN_PLAN_SOURCE_CHARS.toLocaleString()} 字）精简「${built.truncatedLabels.join('、')}」的辅助上下文。`
      )
    }

    const localSuggestions = branchSources.map((item, index) => buildLocalBranchSummary(item, index))
    const result = ai.generateMainPlanSuggestions
      ? await ai.generateMainPlanSuggestions({
          body: input.body,
          sourceText: built.sourceText,
          branchSources,
          enableAi: current.settings.enableLocalAiAssist
        })
      : {
          suggestions: localSuggestions,
          source: 'heuristic' as const,
          warning: '后台 AI 不可用，已按所选分支的本地素材逐个整理总结。'
        }

    let finalSuggestions: PlanSuggestion[]
    let finalSource: 'ai' | 'heuristic' = result.source
    const extraWarnings: string[] = []
    if (result.source === 'heuristic') {
      finalSuggestions = result.suggestions.length === branchSources.length
        ? result.suggestions
        : localSuggestions
    } else {
      const alreadyAligned =
        result.suggestions.length === branchSources.length &&
        result.suggestions.every((entry, idx) => entry.sourceKey === branchSources[idx].sourceKey)
      if (alreadyAligned) {
        finalSuggestions = result.suggestions
      } else {
        const aligned = alignPlanSuggestionsToSources(result.suggestions, branchSources)
        finalSuggestions = aligned.suggestions
        if (aligned.matchedCount === 0) {
          finalSource = 'heuristic'
          extraWarnings.push('后台 AI 返回结果未能对应所选分支，已改为按各分支本地素材逐个整理总结。')
        } else if (aligned.missingLabels.length > 0) {
          extraWarnings.push(`AI 漏掉了「${aligned.missingLabels.join('、')}」，已用本地素材自动补齐，其余分支保留 AI 总结。`)
        }
      }
    }

    return {
      ...result,
      source: finalSource,
      suggestions: finalSuggestions,
      warnings: [...warnings, ...(result.warning ? [result.warning] : []), ...extraWarnings],
      sourceChars,
      historyChars
    }
  }

  async function summarizeMainPlan(body: string) {
    if (!body.trim() || body.length > MAX_MAIN_PLAN_CHARS) throw new MainPlanInputError('请先填写不超过 60,000 字符的正文。')
    const settings = await readSettings(orca)
    return ai.summarizeMainPlan ? ai.summarizeMainPlan({ body, enableAi: settings.enableLocalAiAssist }) : { summary: extractMainPlanSummary(body), source: 'heuristic' as const }
  }

  const mainExecutionQueues = new Map<string, Promise<unknown>>()
  async function sendMainExecution(input: MainExecutionInput & { expectedBody: string }) {
    const previous = mainExecutionQueues.get(input.treeId) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(async () => {
      const current = await loadFullState()
      const tree = current.trees.find((entry) => entry.id === input.treeId)
      if (!tree) throw new MainPlanInputError('找不到对应的决策树。')
      const payload = buildMainExecutionPayload(tree, input)
      if (payload.sessionKind === 'bot' && !payload.botName) throw new MainPlanInputError('请选择一个主线 Bot。')
      if (input.expectedBody !== payload.body) throw new MainPlanInputError('素材已变化，请重新预览并确认后发送。')
      let chatId = payload.chatId, chatTitle = tree.rootChatTitle
      if (payload.sessionKind === 'project') {
        if (!chatId || !cli.sendToProjectSession) throw new MainPlanInputError('当前环境无法发回该主线项目会话，请确认绑定与官方接口可用。')
        const rootRef = tree.rootProjectSession ?? tree.nodes[tree.rootId]?.projectSession
        const inspection = cli.inspectAgentSession ? await cli.inspectAgentSession(chatId, rootRef?.environment) : null
        if (inspection && (!inspection.found || !inspection.activePlaces.length)) {
          throw new MainPlanInputError(`主线项目会话「${payload.targetLabel}」${inspection.sleeping ? '已休眠' : '已失联或关闭'}，请重新打开工作区或重绑会话；不会新建 Bot 聊窗。`)
        }
        const terminalHandle = inspection !== null ? inspection.terminalHandle : rootRef?.terminalHandle
        const sessionId = chatId
        await enqueueForTarget(`session:${projectSessionKey(sessionId, rootRef?.environment)}`, () =>
          cli.sendToProjectSession!(sessionId, payload.subject, payload.body, {
            terminalHandle, ...(rootRef?.environment ? { environment: rootRef.environment } : {})
          })
        )
        chatTitle = inspection?.title || chatTitle
      } else if (chatId) await cli.sendToExistingChat(payload.botName, chatId, payload.subject, payload.body)
      else {
        const created = await cli.sendToNewChat(payload.botName, payload.subject, payload.body)
        if (!created.chatId || !isValidChatId(created.chatId)) throw new MainPlanInputError('内容已发出但未获取有效主线会话 ID，请先在 Bot 聊窗中确认，不要重复发送。')
        chatId = normalizeChatId(created.chatId)
        chatTitle = created.chatTitle
      }
      const resolvedChatId = chatId
      try {
        return await serializeStatePatch(async () => {
          const latest = await loadFullState()
          const index = latest.trees.findIndex((entry) => entry.id === input.treeId)
          if (index < 0) throw new Error('发送期间决策树被删除。')
          const live = latest.trees[index], now = nowFn()
          const preservedRootRef =
            payload.sessionKind === 'project'
              ? live.rootProjectSession ??
                live.nodes[live.rootId]?.projectSession ??
                tree.rootProjectSession ??
                tree.nodes[tree.rootId]?.projectSession
              : undefined
          const updatedTree: MindTree = {
            ...live, rootBotName: payload.botName, rootChatId: resolvedChatId, rootChatTitle: chatTitle,
            rootSessionKind: payload.sessionKind,
            rootProjectSession: preservedRootRef,
            nodes: { ...live.nodes, [live.rootId]: { ...live.nodes[live.rootId], botName: payload.botName, chatId: resolvedChatId, chatTitle, sessionKind: payload.sessionKind, projectSession: preservedRootRef, chatClosed: false, sessionDisconnected: undefined, sessionDisconnectedReason: undefined, updatedAt: now } },
            merges: [...live.merges, { kind: 'main-execution', planRevision: payload.planRevision, mergedAt: now, summary: payload.body, nodeIds: payload.nodeIds, chatId: resolvedChatId, botName: payload.botName, sessionKind: payload.sessionKind, targetLabel: payload.targetLabel }], updatedAt: now
          }
          const nextTrees = [...latest.trees]
          nextTrees[index] = updatedTree
          await persistStateUnlocked(nextTrees, latest.prefs, { skipCascadeDiff: true })
          return { tree: updatedTree, chatId: resolvedChatId, botName: payload.botName }
        })
      } catch (error) { throw new Error(`内容已成功发送至主线会话 ${resolvedChatId}，但本地记录保存失败，请勿重复发送：${error instanceof Error ? error.message : String(error)}`) }
    })
    mainExecutionQueues.set(input.treeId, next)
    try { return await next } finally { if (mainExecutionQueues.get(input.treeId) === next) mainExecutionQueues.delete(input.treeId) }
  }

  function updateStatusBar(connectedClients: number, running: boolean): void {
    const text = running
      ? connectedClients > 0
        ? `脉络: 已连接`
        : `脉络: 在线`
      : `脉络: 启动中`
    const tone = running ? (connectedClients > 0 ? 'success' : 'neutral') : 'warning'
    const tooltip = running
      ? connectedClients > 0
        ? `脉络 · MindTree 后台常驻运行中（已连接 ${connectedClients} 个大视图页签），点击切换大视图`
        : `脉络 · MindTree 后台常驻运行中，点击在主窗口打开大视图`
      : `脉络 · MindTree 后台正在启动…`
    try {
      const hostCall = (
        orca as unknown as {
          host?: { call?: (method: string, params: Record<string, unknown>) => Promise<unknown> }
        }
      ).host?.call
      if (typeof hostCall === 'function') {
        void hostCall('statusBar.update', {
          id: 'mindtree-status',
          text,
          tone,
          tooltip
        }).catch(() => undefined)
      }
    } catch {
      // Ignore in test hosts without statusBar service
    }
  }

  const backend: MainViewBackend = {
    loadState: loadFullState,
    saveState: (trees, prefs, options) => saveFullState(trees, prefs, options),
    runWrite: <T>(fn: (tx: MainViewWriteTx) => Promise<T>) =>
      writeQueue.run(() =>
        fn({
          loadState: loadFullState,
          saveState: persistStateUnlocked
        })
      ),
    listBots: () => cli.listBots(),
    listProjectSessions,
    listProjectSessionPage: (scope) => listProjectSessionPage(cli, scope),
    listChats: (botName, includeClosed) => cli.listChats(botName, includeClosed ?? true),
    openChat: (botName, chatId, focus, context) =>
      openChatWithHeal(botName, chatId, focus ?? true, context),
    rebindNodeSession,
    closeChat: (botName, chatId, context) => closeChatWithHeal(botName, chatId, context),
    splitBranches,
    extractParentOptions,
    dispatchNodes,
    refreshChatting,
    distillConclusion,
    mergeToMain,
    saveMainPlan: saveMainPlanState,
    generateMainPlanSuggestions,
    summarizeMainPlan,
    sendMainExecution,
    onClientCountChange: (connectedClients) => {
      const running = Boolean(mainViewServer)
      orca.panels.post('mindtree.mainViewStatus', {
        running,
        connectedClients
      })
      updateStatusBar(connectedClients, running)
    },
    onHeartbeat: (connectedClients) => {
      const running = Boolean(mainViewServer)
      orca.panels.post('mindtree.mainViewStatus', {
        running,
        connectedClients
      })
      updateStatusBar(connectedClients, running)
    },
    log: (msg) => orca.log(msg)
  }

  async function readServerBinding(): Promise<StoredServerBinding | null> {
    try {
      const raw = await orca.storage.get(SERVER_BINDING_KEY)
      if (!raw || typeof raw !== 'object') return null
      const obj = raw as Record<string, unknown>
      if (
        typeof obj.port === 'number' &&
        Number.isInteger(obj.port) &&
        obj.port >= 1024 &&
        obj.port <= 65535 &&
        typeof obj.token === 'string' &&
        obj.token.length >= 24
      ) {
        return { port: obj.port, token: obj.token }
      }
      return null
    } catch {
      return null
    }
  }

  async function writeServerBinding(binding: StoredServerBinding): Promise<void> {
    try {
      await orca.storage.set(
        SERVER_BINDING_KEY,
        toCleanJson(binding) as unknown as Parameters<typeof orca.storage.set>[1]
      )
    } catch {
      // non-fatal
    }
  }

  async function ensureMainViewServer(): Promise<MainViewServer> {
    if (mainViewServer) return mainViewServer
    if (!serverStartPromise) {
      serverStartPromise = (async () => {
        const saved = await readServerBinding()
        const srv = await serverStarter(backend, {
          preferredPort: saved?.port,
          token: saved?.token
        })
        if (disposed) {
          await srv.close().catch(() => undefined)
          throw new Error('MindTree worker already disposed')
        }
        mainViewServer = srv
        if (!saved || saved.port !== srv.port || saved.token !== srv.token) {
          await writeServerBinding({ port: srv.port, token: srv.token })
        }
        const connected = srv.getConnectedClientCount()
        orca.panels.post('mindtree.mainViewStatus', {
          running: true,
          connectedClients: connected
        })
        updateStatusBar(connected, true)
        return srv
      })().finally(() => {
        serverStartPromise = null
      })
    }
    return serverStartPromise
  }

  /**
   * Detects any MindTree browser tabs that were already open before this worker started/restarted,
   * spins up the local HTTP+SSE server immediately, and heals any stale-port/stale-token tabs
   * in-place without stealing focus.
   */
  async function reattachExistingTabs(): Promise<number> {
    let tabs: Awaited<ReturnType<OrcaCli['listBrowserTabs']>> = []
    try {
      tabs = await cli.listBrowserTabs('all')
    } catch {
      return 0
    }
    const mindTreeTabs = tabs.filter(
      (t) => MINDTREE_TAB_URL_RE.test(t.url) || t.title.includes('脉络 · MindTree')
    )
    if (mindTreeTabs.length === 0) return 0

    const server = await ensureMainViewServer()
    const livePrefix = `${server.baseUrl}/mindtree`
    let healed = 0

    for (const tab of mindTreeTabs) {
      let needsNavigate = !tab.url.startsWith(livePrefix)
      let treeId: string | undefined
      let theme: 'light' | 'dark' | undefined
      try {
        const parsed = new URL(tab.url)
        const existingToken = parsed.searchParams.get('token')
        if (existingToken !== server.token) needsNavigate = true
        const existingVersion = parsed.searchParams.get('v')
        if (existingVersion !== server.assetVersion) needsNavigate = true
        const tParam = parsed.searchParams.get('tree')?.trim()
        if (tParam) treeId = tParam
        const thParam = parsed.searchParams.get('theme')
        if (thParam === 'light' || thParam === 'dark') theme = thParam
      } catch {
        needsNavigate = true
      }

      if (needsNavigate) {
        try {
          const targetUrl = server.buildUrl({ treeId, theme })
          await cli.navigateBrowserTab(tab.browserPageId, targetUrl, {
            worktreeSelector: tab.worktreeId ? formatWorktreeSelector(tab.worktreeId) : undefined
          })
          healed += 1
        } catch (err) {
          orca.log(
            `自动重连旧脉络大视图页签失败：${err instanceof Error ? err.message : String(err)}`
          )
        }
      }
    }
    return healed
  }

  function hasCurrentAssetVersion(tabUrl: string, expectedVersion: string): boolean {
    try {
      const parsed = new URL(tabUrl)
      return parsed.searchParams.get('v') === expectedVersion
    } catch {
      return false
    }
  }

  async function activateWorkspaceById(targetWorktreeId: string): Promise<boolean> {
    if (orca.grantedCapabilities?.includes('workspace:write') && orca.host?.has?.('workspace.open')) {
      try {
        await orca.host.call('workspace.open', { workspaceId: targetWorktreeId })
        return true
      } catch {
        // Fall through to CLI activation
      }
    }
    if (cli.activateWorktree) {
      try {
        return await cli.activateWorktree(targetWorktreeId)
      } catch (err) {
        orca.log(
          `跨工作区切换大视图所在工作区失败（${targetWorktreeId}）：${err instanceof Error ? err.message : String(err)}`
        )
      }
    }
    return false
  }

  function buildPairedServerUnavailableError(
    activeWs: ActiveWorktreeInfo | null,
    detail?: string
  ): Error {
    const wsLabel = activeWs?.displayName?.trim() ? `「${activeWs.displayName.trim()}」` : ''
    const envName = activeWs?.environmentName?.trim()
    const envLabel = envName && envName !== 'local' ? `（${envName}）` : ''
    const suffix = detail ? `（${detail}）` : ''
    return new Error(
      `当前工作区${wsLabel}运行在配对服务器${envLabel}上，本地大视图无法直接打开在配对服务器工作区；请先在 Orca 中切换到任意本地工作区后再打开大视图${suffix}`
    )
  }

  async function openMainViewInLocalFallback(params: {
    targetUrl: string
    activeWs: ActiveWorktreeInfo | null
    initialWorktrees: readonly ActiveWorktreeInfo[]
    preferredBotName?: string
    preferredWorktreeId?: string
  }): Promise<{
    ok: true
    url: string
    reused: false
    browserPageId?: string
    fallbackWorkspaceName: string
    fallbackWorkspaceActivated: boolean
  }> {
    const excludeActiveId = params.activeWs?.worktreeId
    const filterCandidates = (rows: readonly ActiveWorktreeInfo[]) =>
      rankLocalFallbackWorktrees(
        excludeActiveId ? rows.filter((w) => w.worktreeId !== excludeActiveId) : rows,
        {
          preferredBotName: params.preferredBotName,
          preferredWorktreeId: params.preferredWorktreeId
        }
      )

    let candidates = filterCandidates(params.initialWorktrees)
    if (candidates.length === 0 && cli.listWorktrees) {
      const localRows = await cli.listWorktrees({ environment: 'local' })
      candidates = filterCandidates(localRows)
    }
    if (candidates.length === 0) {
      throw buildPairedServerUnavailableError(params.activeWs, '未找到可用的本地工作区')
    }

    const maxAttempts = Math.min(candidates.length, 3)
    const attemptedCreateIds = new Set<string>()
    let lastError: unknown = null

    for (let i = 0; i < maxAttempts; i += 1) {
      const candidate = candidates[i]
      const activated = await activateWorkspaceById(candidate.worktreeId)
      if (!activated) continue
      attemptedCreateIds.add(candidate.worktreeId)
      try {
        const created = await cli.createBrowserTab(params.targetUrl, {
          worktreeSelector: candidate.selector,
          focus: true,
          fallbackToActive: true
        })
        return {
          ok: true as const,
          url: params.targetUrl,
          reused: false as const,
          ...(created.browserPageId ? { browserPageId: created.browserPageId } : {}),
          fallbackWorkspaceName: candidate.displayName || candidate.botName || candidate.worktreeId,
          fallbackWorkspaceActivated: true
        }
      } catch (err) {
        lastError = err
        orca.log(
          `在本地工作区「${candidate.displayName || candidate.worktreeId}」打开大视图失败：${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    // No candidate could be activated programmatically; still try creating the tab in a local workspace
    // without falling back to the remote active workspace.
    for (let i = 0; i < maxAttempts; i += 1) {
      const candidate = candidates[i]
      if (attemptedCreateIds.has(candidate.worktreeId)) continue
      try {
        const created = await cli.createBrowserTab(params.targetUrl, {
          worktreeSelector: candidate.selector,
          focus: true,
          fallbackToActive: false
        })
        return {
          ok: true as const,
          url: params.targetUrl,
          reused: false as const,
          ...(created.browserPageId ? { browserPageId: created.browserPageId } : {}),
          fallbackWorkspaceName: candidate.displayName || candidate.botName || candidate.worktreeId,
          fallbackWorkspaceActivated: false
        }
      } catch (err) {
        lastError = err
      }
    }

    const detail =
      lastError && !isPairedServerBrowserError(lastError)
        ? lastError instanceof Error
          ? lastError.message
          : String(lastError)
        : undefined
    throw buildPairedServerUnavailableError(params.activeWs, detail)
  }

  async function openMainViewSerialized(input?: {
    treeId?: string
    theme?: 'light' | 'dark'
  }): Promise<{
    ok: true
    url: string
    reused: boolean
    browserPageId?: string
    fallbackWorkspaceName?: string
    fallbackWorkspaceActivated?: boolean
  }> {
    const server = await ensureMainViewServer()
    const current = await loadFullState()

    let resolvedTreeId = input?.treeId?.trim() || current.prefs.activeTreeId || current.trees[0]?.id
    if (resolvedTreeId && !current.trees.some((t) => t.id === resolvedTreeId)) {
      resolvedTreeId = current.trees[0]?.id
    }
    const resolvedTree = resolvedTreeId
      ? current.trees.find((t) => t.id === resolvedTreeId)
      : current.trees[0]

    if (resolvedTreeId && current.prefs.activeTreeId !== resolvedTreeId) {
      await writeQueue.run(async () => {
        const latest = await loadFullState()
        if (
          latest.trees.some((t) => t.id === resolvedTreeId) &&
          latest.prefs.activeTreeId !== resolvedTreeId
        ) {
          await persistStateUnlocked(latest.trees, {
            ...latest.prefs,
            activeTreeId: resolvedTreeId
          })
        }
      })
    }

    const targetUrl = server.buildUrl({
      treeId: resolvedTreeId,
      theme: input?.theme
    })

    const allWorktrees = cli.listWorktrees ? await cli.listWorktrees() : []
    const activeWs = cli.listWorktrees
      ? (allWorktrees.find((w) => w.isActive === true) ?? null)
      : await cli.getActiveWorktree()
    const worktreeSelector = activeWs?.selector
    const activeIsPairedServer = Boolean(activeWs?.isPairedServer)

    let tabs = [] as Awaited<ReturnType<OrcaCli['listBrowserTabs']>>
    try {
      tabs = await cli.listBrowserTabs('all')
    } catch {
      if (worktreeSelector && !activeIsPairedServer) {
        try {
          tabs = await cli.listBrowserTabs(worktreeSelector)
        } catch {
          tabs = []
        }
      }
    }

    const pairedWorktreeIds = new Set(
      allWorktrees.filter((w) => w.isPairedServer).map((w) => w.worktreeId)
    )
    const reusableTabs =
      pairedWorktreeIds.size > 0
        ? tabs.filter((t) => !t.worktreeId || !pairedWorktreeIds.has(t.worktreeId))
        : tabs

    const match = selectReusableMindTreeTab(
      reusableTabs,
      server.baseUrl,
      activeWs?.worktreeId,
      resolvedTreeId
    )
    if (match) {
      const pageId = match.tab.browserPageId
      const targetWorktreeId = match.tab.worktreeId?.trim() || undefined
      const targetWorktreeSelector = targetWorktreeId
        ? formatWorktreeSelector(targetWorktreeId)
        : worktreeSelector
      const needsWorkspaceSwitch = Boolean(
        targetWorktreeId && activeWs?.worktreeId && targetWorktreeId !== activeWs.worktreeId
      )

      let switchedWorkspace = false
      if (needsWorkspaceSwitch && targetWorktreeId) {
        switchedWorkspace = await activateWorkspaceById(targetWorktreeId)
      }

      if (
        match.isLiveCurrentServer &&
        match.tab.loaded !== false &&
        hasCurrentAssetVersion(match.tab.url, server.assetVersion)
      ) {
        server.broadcastFocusTree({
          treeId: resolvedTreeId,
          theme: input?.theme
        })
        await cli.switchBrowserTab(pageId, { worktreeSelector: targetWorktreeSelector, focus: true })
      } else {
        await cli.navigateBrowserTab(pageId, targetUrl, { worktreeSelector: targetWorktreeSelector })
        await cli.switchBrowserTab(pageId, { worktreeSelector: targetWorktreeSelector, focus: true })
      }
      const reusedWs = targetWorktreeId
        ? allWorktrees.find((w) => w.worktreeId === targetWorktreeId)
        : undefined
      return {
        ok: true as const,
        url: targetUrl,
        reused: true,
        browserPageId: pageId,
        ...(activeIsPairedServer && targetWorktreeId
          ? {
              fallbackWorkspaceName: reusedWs?.displayName || reusedWs?.botName || targetWorktreeId,
              fallbackWorkspaceActivated: switchedWorkspace
            }
          : {})
      }
    }

    const localPreferredWorktreeId = resolvedTree?.rootProjectSession?.environment
      ? undefined
      : resolvedTree?.rootProjectSession?.worktreeId
    if (activeIsPairedServer) {
      return openMainViewInLocalFallback({
        targetUrl,
        activeWs,
        initialWorktrees: allWorktrees,
        preferredBotName: resolvedTree?.rootBotName,
        preferredWorktreeId: localPreferredWorktreeId
      })
    }

    try {
      const created = await cli.createBrowserTab(targetUrl, {
        worktreeSelector,
        focus: true
      })
      return {
        ok: true as const,
        url: targetUrl,
        reused: false,
        ...(created.browserPageId ? { browserPageId: created.browserPageId } : {})
      }
    } catch (err) {
      if (isPairedServerBrowserError(err)) {
        return openMainViewInLocalFallback({
          targetUrl,
          activeWs,
          initialWorktrees: allWorktrees,
          preferredBotName: resolvedTree?.rootBotName,
          preferredWorktreeId: localPreferredWorktreeId
        })
      }
      throw err
    }
  }

  function openMainView(input?: { treeId?: string; theme?: 'light' | 'dark' }) {
    const next = openMainViewQueue.then(
      () => openMainViewSerialized(input),
      () => openMainViewSerialized(input)
    )
    openMainViewQueue = next.catch(() => undefined)
    return next
  }

  // Propagate direct panel/external storage writes to connected MainView SSE clients
  const storageSub = orca.storage.onDidChange(({ key }) => {
    if (key !== STORAGE_KEY) return
    if (Date.now() - lastInternalWriteAt < 180) return
    if (!mainViewServer || mainViewServer.getConnectedClientCount() === 0) return
    void loadFullState()
      .then((payload) => mainViewServer?.broadcastState(payload))
      .catch(() => undefined)
  })

  // Command palette entry: 脉络 · 在主窗口打开大视图
  const cmdSub = orca.commands.register('mindtree.openMainView', async () => {
    const res = await openMainView()
    if (res.fallbackWorkspaceName) {
      return res.fallbackWorkspaceActivated
        ? `当前工作区在配对服务器上，已切换到本地工作区「${res.fallbackWorkspaceName}」${res.reused ? '中的「脉络 · MindTree」大视图' : '并打开「脉络 · MindTree」大视图'}`
        : `当前工作区在配对服务器上，大视图已打开在本地工作区「${res.fallbackWorkspaceName}」，请切换到该本地工作区查看`
    }
    return res.reused ? '已切换到主窗口中的「脉络 · MindTree」大视图' : '已在当前主窗口打开「脉络 · MindTree」大视图'
  })

  // Panel RPC handlers
  const panelSubs = [
    orca.panels.handle('mindtree.loadState', () => loadFullState()),
    orca.panels.handle(
      'mindtree.saveState',
      async ({ trees, prefs, expectedRevision, force }): Promise<SaveStateRpcOutput> => {
        try {
          const saved = await saveFullState(trees, prefs, {
            ...(expectedRevision !== undefined ? { expectedRevision } : {}),
            ...(force ? { force: true } : {})
          })
          return { ok: true as const, revision: normalizeRevision(saved.revision) }
        } catch (err) {
          if (isWriteConflictError<FullStatePayload & { revision: number }>(err)) {
            return toCleanJson({
              ok: false as const,
              code: 'WRITE_CONFLICT' as const,
              error: err.message,
              conflict: err.conflict,
              state: {
                revision: normalizeRevision(err.state.revision),
                trees: err.state.trees,
                prefs: err.state.prefs,
                settings: err.state.settings
              }
            })
          }
          throw err
        }
      }
    ),
    orca.panels.handle('mindtree.listBots', async () => {
      const bots = await cli.listBots()
      return toCleanJson({ bots })
    }),
    orca.panels.handle('mindtree.listProjectSessions', async (input) =>
      toCleanJson(await listProjectSessionPage(cli, input?.scope))
    ),
    orca.panels.handle('mindtree.listChats', async ({ botName, includeClosed }) => {
      const chats = await cli.listChats(botName, includeClosed ?? true)
      return toCleanJson({ botName, chats })
    }),
    orca.panels.handle(
      'mindtree.openChat',
      async ({ botName, chatId, sessionKind, focus, treeId, nodeId }) => {
        const res = await openChatWithHeal(botName ?? '', chatId, focus ?? true, {
          treeId,
          nodeId,
          sessionKind
        })
        return toCleanJson({
          ok: true as const,
          chatId: res.chatId,
          healed: res.healed,
          ...(res.mode ? { mode: res.mode } : {}),
          ...(res.title ? { title: res.title } : {}),
          ...(res.workspaceName ? { workspaceName: res.workspaceName } : {}),
          ...(res.message ? { message: res.message } : {})
        })
      }
    ),
    orca.panels.handle('mindtree.rebindNodeSession', (input) => rebindNodeSession(input)),
    orca.panels.handle('mindtree.closeChat', async ({ botName, chatId, treeId, nodeId }) => {
      return toCleanJson(await closeChatWithHeal(botName, chatId, { treeId, nodeId }))
    }),
    orca.panels.handle('mindtree.splitBranches', ({ treeId, sourceText }) =>
      splitBranches(treeId, sourceText)
    ),
    orca.panels.handle('mindtree.extractParentOptions', (input) => extractParentOptions(input)),
    orca.panels.handle(
      'mindtree.dispatchNodes',
      ({ treeId, nodeIds, targetBotName, target, referenceNodeIds, followUpInstruction }) => {
        const opts =
          followUpInstruction !== undefined || target !== undefined
            ? {
                ...(followUpInstruction !== undefined ? { followUpInstruction } : {}),
                ...(target !== undefined ? { target } : {})
              }
            : undefined
        return opts
          ? dispatchNodes(treeId, nodeIds, targetBotName ?? '', referenceNodeIds, opts)
          : dispatchNodes(treeId, nodeIds, targetBotName ?? '', referenceNodeIds)
      }
    ),
    orca.panels.handle('mindtree.refreshChatting', (input) =>
      refreshChatting(
        input?.treeId,
        input?.includeRemoteRootTreeId
          ? { includeRemoteRootTreeId: input.includeRemoteRootTreeId }
          : undefined
      )
    ),
    orca.panels.handle('mindtree.distillConclusion', ({ treeId, nodeId }) =>
      distillConclusion(treeId, nodeId)
    ),
    orca.panels.handle('mindtree.mergeToMain', ({ treeId, nodeIds, summaryText }) =>
      mergeToMain(treeId, nodeIds, summaryText)
    ),
    orca.panels.handle('mindtree.openMainView', (input) => openMainView(input ?? undefined)),
    orca.panels.handle('mindtree.getMainViewStatus', async () => {
      if (!mainViewServer) {
        await reattachExistingTabs().catch(() => 0)
      }
      return {
        running: Boolean(mainViewServer),
        connectedClients: mainViewServer?.getConnectedClientCount() ?? 0,
        ...(mainViewServer ? { url: mainViewServer.buildUrl() } : {})
      }
    })
  ]

  const handle: RegisteredWorkerHandle = {
    reattachExistingTabs,
    ensureServerRunning: () => ensureMainViewServer().then(() => undefined),
    syncAllNow: () => refreshChatting(),
    waitForIdleDistills,
    async dispose(): Promise<void> {
      disposed = true
      clearAllPendingCascades()
      parentOptionsCache.clear()
      distillQueue.length = 0
      inFlightDistillVersions.clear()
      runningDistillKeys.clear()
      failedDistillVersions.clear()
      remoteEnvBackoffById.clear()
      resolveIdleDistillWaitersIfDone()
      clearBackgroundSyncTimer()
      storageSub.dispose()
      cmdSub.dispose()
      for (const s of panelSubs) s.dispose()
      if (mainViewServer) {
        const srv = mainViewServer
        mainViewServer = null
        await srv.close()
      }
    }
  }

  activeWorkerHandle = handle
  return handle
}

export default function activate(orca: OrcaWorkerApi): void {
  const handle = registerWorkerHandlers(orca)
  void handle
    .ensureServerRunning()
    .then(() => handle.reattachExistingTabs())
    .catch(() => undefined)
  void handle.syncAllNow().catch(() => undefined)
}

export async function deactivate(): Promise<void> {
  const handle = activeWorkerHandle
  activeWorkerHandle = null
  if (handle) {
    await handle.dispose()
  }
}
