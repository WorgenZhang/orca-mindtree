import {
  normalizeNodeRole,
  STATUS_META,
  type MindNode,
  type MindTree,
  type NodeFieldBaseline,
  type WriteConflictInfo
} from './types.ts'

export interface SerialWriteQueue {
  run<T>(task: () => Promise<T>): Promise<T>
}

/**
 * Lightweight FIFO async write queue that serializes read-modify-write state transactions.
 * A failure in one queued task never poisons subsequent tasks.
 */
export function createSerialWriteQueue(): SerialWriteQueue {
  let tail: Promise<unknown> = Promise.resolve()
  return {
    run<T>(task: () => Promise<T>): Promise<T> {
      const next = tail.then(task, task)
      tail = next.catch(() => undefined)
      return next
    }
  }
}

/**
 * Normalizes a persisted or incoming revision number into a safe non-negative integer.
 * Legacy archives lacking `revision` (or downgraded saves that dropped it) cleanly default to 0.
 */
export function normalizeRevision(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return 0
  }
  return Math.floor(raw)
}

export function parseOptionalRevision(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return undefined
  }
  return Math.floor(raw)
}

export function nextRevision(current: unknown): number {
  return normalizeRevision(current) + 1
}

export class WriteConflictError<TState = unknown> extends Error {
  readonly code = 'WRITE_CONFLICT' as const
  readonly statusCode = 409 as const
  readonly conflict: WriteConflictInfo
  readonly state: TState

  constructor(message: string, conflict: WriteConflictInfo, state: TState) {
    super(message)
    this.name = 'WriteConflictError'
    this.conflict = conflict
    this.state = state
  }
}

export function isWriteConflictError<TState = unknown>(
  err: unknown
): err is WriteConflictError<TState> {
  return (
    err instanceof WriteConflictError ||
    (Boolean(err) &&
      typeof err === 'object' &&
      (err as { code?: unknown }).code === 'WRITE_CONFLICT' &&
      typeof (err as { conflict?: unknown }).conflict === 'object')
  )
}

export const CONFLICT_FIELD_LABELS: Record<string, string> = {
  title: '节点标题',
  role: '节点类型',
  status: '节点状态',
  prompt: '分叉任务说明',
  conclusion: '定论 / 核心记录',
  rejectReason: '否决原因',
  chatClosed: '聊窗关闭状态',
  parentId: '所属父节点',
  pendingAutoConclusion: '新版提炼候选'
}

export function parseNodeFieldBaseline(raw: unknown): NodeFieldBaseline | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const out: NodeFieldBaseline = {}
  let hasAny = false

  if (typeof obj.title === 'string') {
    out.title = obj.title
    hasAny = true
  }
  if (
    obj.role === 'root' ||
    obj.role === 'explore' ||
    obj.role === 'decision' ||
    obj.role === 'implement' ||
    obj.role === 'option'
  ) {
    out.role = obj.role
    hasAny = true
  }
  if (
    obj.status === 'todo' ||
    obj.status === 'chatting' ||
    obj.status === 'queued' ||
    obj.status === 'waiting' ||
    obj.status === 'decided' ||
    obj.status === 'rejected'
  ) {
    out.status = obj.status
    hasAny = true
  }
  if (typeof obj.prompt === 'string') {
    out.prompt = obj.prompt
    hasAny = true
  }
  if (typeof obj.conclusion === 'string') {
    out.conclusion = obj.conclusion
    hasAny = true
  }
  if (typeof obj.rejectReason === 'string') {
    out.rejectReason = obj.rejectReason
    hasAny = true
  }
  if (typeof obj.chatClosed === 'boolean') {
    out.chatClosed = obj.chatClosed
    hasAny = true
  }
  if (typeof obj.parentId === 'string' || obj.parentId === null) {
    out.parentId = obj.parentId
    hasAny = true
  }
  if (typeof obj.pendingAutoConclusion === 'string') {
    out.pendingAutoConclusion = obj.pendingAutoConclusion
    hasAny = true
  }

  return hasAny ? out : undefined
}

export function checkStateRevisionConflict(params: {
  expectedRevision?: number
  currentRevision: number
  force?: boolean
}): WriteConflictInfo | null {
  if (params.force) return null
  const expected = parseOptionalRevision(params.expectedRevision)
  if (expected === undefined) return null
  const current = normalizeRevision(params.currentRevision)
  if (expected === current) return null

  return {
    kind: 'state_revision',
    expectedRevision: expected,
    currentRevision: current,
    summary: '其他窗口或后台刚刚更新过脉络存档'
  }
}

function readNodeComparableValue(
  node: MindNode,
  tree: MindTree,
  field: keyof NodeFieldBaseline
): string | boolean | null {
  const isRoot = node.id === tree.rootId || node.parentId === null
  switch (field) {
    case 'title':
      return node.title ?? ''
    case 'role':
      return normalizeNodeRole(node.role, { isRoot })
    case 'status':
      return node.status
    case 'prompt':
      return node.prompt ?? ''
    case 'conclusion':
      return node.conclusion ?? ''
    case 'rejectReason':
      return node.rejectReason ?? ''
    case 'chatClosed':
      return Boolean(node.chatClosed)
    case 'parentId':
      return node.parentId ?? null
    case 'pendingAutoConclusion':
      return (node.distillMeta?.pendingAutoConclusion ?? '').trim()
  }
}

function normalizeBaselineComparableValue(
  raw: unknown,
  field: keyof NodeFieldBaseline,
  isRoot: boolean
): string | boolean | null {
  switch (field) {
    case 'role':
      return normalizeNodeRole(raw, { isRoot })
    case 'chatClosed':
      return Boolean(raw)
    case 'parentId':
      return typeof raw === 'string' ? raw : null
    case 'pendingAutoConclusion':
      return typeof raw === 'string' ? raw.trim() : ''
    default:
      return typeof raw === 'string' ? raw : ''
  }
}

function formatServerPreviewValue(field: string, value: string | boolean | null): string | boolean | null {
  if (field === 'status' && typeof value === 'string') {
    const meta = STATUS_META[value as keyof typeof STATUS_META]
    return meta ? `${meta.dot} ${meta.label}` : value
  }
  return value
}

/**
 * Checks whether a targeted node mutation conflicts with concurrent updates from another window
 * or background sync/distill task.
 *
 * Strategy:
 * - `force: true` always bypasses conflict rejection so users can explicitly confirm an overwrite
 *   and never get stuck in a permanent lock after downgrade/re-upgrade.
 * - When `baseFields` is provided, conflict detection operates at the field baseline level:
 *   unrelated background updates to other nodes (which bump global `revision`) will NOT cause
 *   spurious conflicts as long as the edited fields still match the user's pre-edit baseline
 *   (or already equal the incoming desired value).
 * - When only `expectedRevision` is provided (without `baseFields`), falls back to global revision check.
 */
export function checkNodeMutationConflict(params: {
  tree: MindTree | undefined
  nodeId: string
  treeId: string
  currentRevision: number
  expectedRevision?: number
  baseFields?: NodeFieldBaseline
  desiredValues?: Partial<Record<keyof NodeFieldBaseline, string | boolean | null>>
  fieldsToCheck?: ReadonlyArray<keyof NodeFieldBaseline>
  force?: boolean
  allowMissingNode?: boolean
}): WriteConflictInfo | null {
  if (params.force) return null
  const current = normalizeRevision(params.currentRevision)
  const expected = parseOptionalRevision(params.expectedRevision)

  if (!params.tree) {
    if (params.allowMissingNode) return null
    if (expected !== undefined && expected !== current) {
      return {
        kind: 'tree_deleted',
        treeId: params.treeId,
        nodeId: params.nodeId,
        expectedRevision: expected,
        currentRevision: current,
        summary: '当前决策脉络已被其他窗口删除'
      }
    }
    return null
  }

  const node = params.tree.nodes[params.nodeId]
  if (!node) {
    if (params.allowMissingNode) return null
    if (expected !== undefined && expected !== current) {
      return {
        kind: 'node_deleted',
        treeId: params.treeId,
        nodeId: params.nodeId,
        expectedRevision: expected,
        currentRevision: current,
        summary: '当前节点已被其他窗口删除'
      }
    }
    return null
  }

  const baseFields = params.baseFields
  if (baseFields && Object.keys(baseFields).length > 0) {
    const isRoot = node.id === params.tree.rootId || node.parentId === null
    const candidates: Array<keyof NodeFieldBaseline> = params.fieldsToCheck
      ? params.fieldsToCheck.filter((f) => f in baseFields)
      : (Object.keys(baseFields) as Array<keyof NodeFieldBaseline>)

    const conflictFields: string[] = []
    const serverValues: Record<string, string | boolean | null> = {}

    for (const field of candidates) {
      const baseVal = normalizeBaselineComparableValue(baseFields[field], field, isRoot)
      const currentVal = readNodeComparableValue(node, params.tree, field)
      if (currentVal === baseVal) continue

      // If the server already holds the exact value we intend to write, treat as idempotent (no conflict)
      if (params.desiredValues && field in params.desiredValues) {
        const desiredVal = normalizeBaselineComparableValue(params.desiredValues[field], field, isRoot)
        if (currentVal === desiredVal) continue
      }

      conflictFields.push(field)
      serverValues[field] = formatServerPreviewValue(field, currentVal)
    }

    if (conflictFields.length > 0) {
      const fieldLabels = conflictFields.map((f) => CONFLICT_FIELD_LABELS[f] ?? f)
      const labelText = fieldLabels.join('、')
      return {
        kind: 'node_fields',
        treeId: params.treeId,
        nodeId: params.nodeId,
        fields: conflictFields,
        fieldLabels,
        ...(expected !== undefined ? { expectedRevision: expected } : {}),
        currentRevision: current,
        summary: `节点「${node.title || '未命名节点'}」的${labelText}已被其他窗口或后台更新`,
        serverValues
      }
    }
    return null
  }

  // Fallback when caller supplied only `expectedRevision` without field baselines
  if (expected !== undefined && expected !== current) {
    return {
      kind: 'state_revision',
      treeId: params.treeId,
      nodeId: params.nodeId,
      expectedRevision: expected,
      currentRevision: current,
      summary: `其他窗口或后台刚刚更新过脉络数据（当前节点「${node.title || '未命名节点'}」）`
    }
  }

  return null
}

export function checkTreeTitleConflict(params: {
  tree: MindTree | undefined
  treeId: string
  currentRevision: number
  expectedRevision?: number
  baseTitle?: string
  desiredTitle?: string
  force?: boolean
  allowMissingTree?: boolean
}): WriteConflictInfo | null {
  if (params.force) return null
  const current = normalizeRevision(params.currentRevision)
  const expected = parseOptionalRevision(params.expectedRevision)

  if (!params.tree) {
    if (params.allowMissingTree) return null
    if (expected !== undefined && expected !== current) {
      return {
        kind: 'tree_deleted',
        treeId: params.treeId,
        expectedRevision: expected,
        currentRevision: current,
        summary: '该决策脉络已被其他窗口删除'
      }
    }
    return null
  }

  if (typeof params.baseTitle === 'string') {
    const curTitle = params.tree.title ?? ''
    if (curTitle !== params.baseTitle && curTitle !== params.desiredTitle) {
      return {
        kind: 'tree_title',
        treeId: params.treeId,
        fields: ['title'],
        fieldLabels: ['脉络标题'],
        ...(expected !== undefined ? { expectedRevision: expected } : {}),
        currentRevision: current,
        summary: `脉络标题已被其他窗口改为「${curTitle}」`,
        serverValues: { title: curTitle }
      }
    }
    return null
  }

  if (expected !== undefined && expected !== current) {
    return {
      kind: 'state_revision',
      treeId: params.treeId,
      expectedRevision: expected,
      currentRevision: current,
      summary: '其他窗口或后台刚刚更新过脉络数据'
    }
  }

  return null
}

export function buildConflictErrorMessage(conflict: WriteConflictInfo): string {
  switch (conflict.kind) {
    case 'node_fields':
      return `${conflict.summary}，已暂停保存以防覆盖，你输入的内容已保留。`
    case 'node_deleted':
      return `${conflict.summary}，已暂停保存，你输入的内容已保留。`
    case 'tree_deleted':
      return `${conflict.summary}，已暂停保存，你输入的内容已保留。`
    case 'tree_title':
      return `${conflict.summary}，已暂停保存以防覆盖，你输入的内容已保留。`
    case 'state_revision':
    default:
      return `${conflict.summary}，已暂停保存以防覆盖，你输入的内容已保留。`
  }
}
