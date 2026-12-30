// Pure rules for reference sources: time ranges, material selection, ordering
// and gap accounting. No storage, CLI or hashing here.
import { PLAN_MARKER, skipPlanMessage } from './plan.ts'
import type { MindNode } from './types.ts'

export const MAX_SOURCES = 20
export type SourceMode = 'all' | 'range'
export interface ContextSource {
  id: string
  botId: string
  chatId: string
  // Display copies only. Identity is always botId + chatId.
  botName: string
  chatTitle: string
  mode: SourceMode
  // UTC milliseconds, start inclusive, end exclusive.
  start?: number
  end?: number
  zone: string
  pick?: PickChoice
}
/** [host message id or locator hash, UTC ms, role, content hash] */
export type MessageMark = [string, number | null, 'U' | 'A', string]
/**
 * Which messages of the range are meant. Without it: all of them.
 * `only`: exactly these. `except`: all but these.
 * A source with a pick is stored with an empty time range and the real one in here, so a
 * version that does not know picks finds nothing to send instead of the whole range.
 */
export type PickChoice = {
  mode: 'only' | 'except'
  items: MessageMark[]
  at: number
  range: { mode: SourceMode; start?: number; end?: number }
}
export const MAX_PICKS = 20_000
type Scoped = Pick<ContextSource, 'mode' | 'start' | 'end'> & { pick?: { range?: PickChoice['range'] } }
export const scopeOf = (s: Scoped): PickChoice['range'] => s.pick?.range ?? { mode: s.mode, start: s.start, end: s.end }
export const withPick = (s: ContextSource, pick: Omit<PickChoice, 'range'> | undefined): ContextSource => {
  const { pick: _, start: _s, end: _e, ...rest } = s
  const range = scopeOf(s)
  return pick ? { ...rest, mode: 'range', start: 0, end: 0, pick: { ...pick, range } } : { ...rest, ...range }
}
export interface ContextSelection {
  revision: number
  sources: ContextSource[]
  includeParent: boolean
}

export type RecordLine = {
  id?: string
  role: 'user' | 'assistant'
  text: string
  at?: number
  nontext: number
  unreadable?: boolean
  // The host is still writing this message.
  partial?: boolean
  // The host marked the stored text as cut. No mark means unknown, not complete.
  truncated?: boolean
  // Agent mail, with the ids of its messages. Never material, but it starts a turn.
  mail?: string[]
}
export type ChatRecord = {
  lines: RecordLine[]
  cleared: boolean
  clearedAt?: number
  // One entry per removed turn, undefined when its time is not known.
  removedAt: (number | undefined)[]
  imported: boolean
}

export type Completeness = 'full' | 'gaps' | 'unknown'
export type SourceStats = {
  count: number
  first?: number
  last?: number
  internal: number
  nontext: number
  unreadable: number
  truncated: number
  untimed: number
  updates: number
  gaps: string[]
  completeness: Completeness
  // Left out by an `except` pick, and what arrived after that pick was saved.
  excluded?: number
  fresh?: number
}
export type MaterialLine = {
  key: string
  ref: string
  tag: string
  role: 'user' | 'assistant'
  text: string
  at?: number
}
export type SourceLegend = { tag: string; bot: string; chat: string; ranges: string[] }

export class ContextError extends Error {
  code: string
  constructor(message: string, code = 'CONTEXT') {
    super(message)
    this.code = code
  }
}

function zoneOffset(zone: string, at: number): number {
  const parts: Record<string, number> = {}
  for (const { type, value } of new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    era: 'short',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric'
  }).formatToParts(at))
    parts[type] = Number(value)
  return (
    Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) -
    Math.floor(at / 1000) * 1000
  )
}

/** All UTC instants shown as this wall-clock minute: none in a DST gap, two in an overlap. */
export function wallToUtc(wall: unknown, zone: string): number[] {
  const m = typeof wall === 'string' && /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)$/.exec(wall)
  if (!m) throw new ContextError('请填写完整的起止日期和时间。', 'TIME')
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5])
  if (!Number.isFinite(guess) || new Date(guess).toISOString().slice(0, 16) !== wall)
    throw new ContextError('日期或时间无效，请重新填写。', 'TIME')
  const day = 86_400_000
  let offsets: Set<number>
  try {
    offsets = new Set([guess - day, guess, guess + day].map((t) => zoneOffset(zone, t)))
  } catch {
    throw new ContextError('时区无效，请重新选择。', 'TIME')
  }
  return [...offsets]
    .map((offset) => guess - offset)
    .filter((t) => guess - t === zoneOffset(zone, t))
    .sort((a, b) => a - b)
}

function pickInstant(wall: unknown, zone: string, fold: unknown, label: string): number {
  const found = wallToUtc(wall, zone)
  if (!found.length) throw new ContextError(label + '在该时区因夏令时切换不存在，请改选其他时刻。', 'TIME')
  if (found.length === 1) return found[0]
  if (fold !== 'first' && fold !== 'second')
    throw new ContextError(label + '在该时区因夏令时切换出现两次，请选择前一次或后一次。', 'AMBIGUOUS')
  return found[fold === 'first' ? 0 : 1]
}

/** Minute-precision UI input, end minute included, to a half-open UTC interval. */
export function parseRange(raw: Record<string, unknown>, zone: string): { start: number; end: number } {
  const start = pickInstant(raw.startWall, zone, raw.startFold, '开始时间')
  const end = pickInstant(raw.endWall, zone, raw.endFold, '结束时间') + 60_000
  if (start >= end) throw new ContextError('结束时间早于开始时间，请调整。', 'TIME')
  return { start, end }
}

export function inRange(source: Scoped, at: number | undefined | null): boolean {
  const s = scopeOf(source)
  return s.mode === 'all' || (at != null && at >= s.start! && at < s.end!)
}
/** Names one message without quoting it. */
export function messageName(at: number | null | undefined, role: string, zone: string): string {
  const time = at == null ? '时间未知' : new Intl.DateTimeFormat('zh-CN', {
    timeZone: zone, hourCycle: 'h23', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).format(at)
  return time + ' 的' + (role === 'U' || role === 'user' ? '用户' : '助手') + '消息'
}
/** Neither agent mail nor this plugin's own requests. */
export const isInternal = (line: RecordLine): boolean =>
  Boolean(line.mail) ||
  !line.unreadable && Boolean(line.text.trim()) &&
  (skipPlanMessage(line.role, line.text) || line.text.trimStart().startsWith(PLAN_MARKER))
export const isUsable = (line: RecordLine): boolean => !line.unreadable && !isInternal(line) && Boolean(line.text.trim())
type Marker = (m: { key: string; at?: number; role: string; text: string }) => MessageMark
const sourceName = (s: ContextSource) => '来源「' + s.botName + ' · ' + s.chatId.slice(-8) + '」'

/**
 * Select the messages of one frozen execution. A message hit by several
 * ranges of a chat is kept once. Lines at or after `cutoff` only count as updates.
 */
export function selectMaterial(
  sources: readonly ContextSource[],
  records: ReadonlyMap<string, ChatRecord>,
  cutoff: number,
  // Numbers used by earlier runs are not reused, so S1 never means two sources.
  usedTags = 0,
  // Needed only for sources with a pick.
  mark?: Marker
) {
  const chats = [...new Set(sources.map((s) => s.chatId))]
  const stats: SourceStats[] = sources.map(() => ({
    count: 0, internal: 0, nontext: 0, unreadable: 0, truncated: 0, untimed: 0, updates: 0, gaps: [], completeness: 'full'
  }))
  const picked: (MaterialLine & { sort: number; chat: number; order: number })[] = []
  for (const [chat, chatId] of chats.entries()) {
    const record = records.get(chatId)
    if (!record) throw new ContextError('来源聊窗不可访问，未发送。', 'UNREACHABLE')
    const tag = 'S' + (usedTags + chat + 1)
    const seen = new Set<string>()
    let ordinal = 0
    let clock = 0
    const picks = new Map(sources.flatMap((s, i) =>
      s.chatId === chatId && s.pick ? [[i, { items: new Map(s.pick.items.map((m) => [m[0], m])), found: new Map<string, MessageMark[]>() }] as const] : []))
    for (const [order, line] of record.lines.entries()) {
      clock = line.at ?? clock
      let hit = false
      let omitted: ContextSource | undefined
      const internal = isInternal(line)
      const usable = isUsable(line)
      const own = picks.size && usable ? mark!({ ...line, key: lineKey(line) }) : undefined
      for (const [i, source] of sources.entries()) {
        if (source.chatId !== chatId) continue
        const s = stats[i]
        const pick = picks.get(i)
        const only = source.pick?.mode === 'only'
        const chosen = Boolean(own && pick?.items.has(own[0]))
        if (line.at === undefined && usable && !only) s.untimed++
        if (!inRange(source, line.at)) continue
        if (chosen) pick!.found.set(own![0], [...(pick!.found.get(own![0]) ?? []), own!])
        if (pick && only !== chosen) {
          // Nothing about a message that is not meant matters, except that newer ones exist.
          if (chosen) { s.excluded = (s.excluded ?? 0) + 1; omitted = source }
          else if (usable && line.at !== undefined && line.at >= cutoff) s.updates++
          continue
        }
        if (!only && line.at !== undefined && line.at >= cutoff) {
          if (usable) s.updates++
          continue
        }
        if (line.partial) throw new ContextError('所选范围内有消息尚未写完，请稍后重试。', 'UNREADABLE')
        if (line.unreadable) s.unreadable++
        if (internal) s.internal++
        if (!internal) s.nontext += line.nontext
        if (!usable) continue
        s.count++
        if (pick && !only && line.at !== undefined && line.at >= source.pick!.at) s.fresh = (s.fresh ?? 0) + 1
        if (line.truncated) s.truncated++
        if (line.at !== undefined) {
          s.first = Math.min(s.first ?? line.at, line.at)
          s.last = Math.max(s.last ?? line.at, line.at)
        }
        hit = true
      }
      if (!hit) continue
      if (omitted)
        throw new ContextError(sourceName(omitted) + '排除了 ' + messageName(line.at, line.role, omitted.zone) + '，但同一聊窗的另一个来源包含它。请先统一，未发送。', 'PICK')
      // Without a host id only an exact, unique locator is acceptable.
      const key = line.id ?? 'at:' + JSON.stringify([line.at ?? null, line.role, line.text])
      // A chosen one is named below.
      if (seen.has(key) && own && [...picks.values()].some((p) => p.items.has(own[0]))) continue
      if (seen.has(key)) throw new ContextError('有消息无法唯一定位，来源不确定，未发送。', 'UNCERTAIN')
      seen.add(key)
      picked.push({
        key, tag, role: line.role, text: line.text, at: line.at,
        ref: tag + '-' + (line.role === 'user' ? 'U' : 'A') + ++ordinal,
        sort: clock, chat, order
      })
    }
    for (const [i, source] of sources.entries()) {
      if (source.chatId !== chatId) continue
      const s = stats[i]
      const scope = scopeOf(source)
      const pick = picks.get(i)
      for (const item of pick?.items.values() ?? []) {
        const now = pick!.found.get(item[0]) ?? []
        const why = !now.length ? '已删除、清空或不可见' : now.length > 1 ? '无法唯一定位' : now[0].join() !== item.join() ? '内容或时间已变化' : ''
        if (why)
          throw new ContextError(sourceName(source) + (source.pick!.mode === 'only' ? '已选' : '已排除') + '的 ' +
            messageName(item[1], item[2], source.zone) + why + '，请在「选消息」中处理。未发送。', 'PICK')
      }
      if (pick && !s.count)
        throw new ContextError(sourceName(source) + (source.pick!.mode === 'only' ? '没有选中任何消息' : '排除后没有剩余消息') + '，未发送。请选择消息，或移除这个来源。', 'EMPTY')
      const from = scope.mode === 'all' ? -Infinity : scope.start!
      // Exact choices are complete by themselves. What else the range lacks is not part of them.
      const only = source.pick?.mode === 'only'
      if (!only && record.cleared && (record.clearedAt === undefined || from < record.clearedAt))
        s.gaps.push('原窗曾清空，清空前的记录缺失')
      const removed = record.removedAt.filter((at) => at === undefined || inRange(source, at)).length
      if (removed && !only) s.gaps.push('有 ' + removed + ' 个轮次已删除')
      if (s.unreadable) s.gaps.push(s.unreadable + ' 条消息无法读取')
      if (s.truncated) s.gaps.push(s.truncated + ' 条消息已被宿主截断')
      if (s.nontext) s.gaps.push(s.nontext + ' 处附件或非文字内容未纳入')
      if (s.untimed) s.gaps.push(s.untimed + ' 条消息缺时间' + (scope.mode === 'all' ? '' : '，未纳入'))
      if (s.gaps.length) s.completeness = 'gaps'
      const earliest = record.lines.find((l) => l.at !== undefined)?.at
      if (!only && record.imported && (earliest === undefined || from < earliest)) {
        s.gaps.push('迁入前的历史未核实')
        s.completeness = 'unknown'
      }
    }
  }
  picked.sort((a, b) => a.sort - b.sort || a.chat - b.chat || a.order - b.order)
  const lines: MaterialLine[] = picked.map(({ key, tag, ref, role, text, at }) => ({ key, tag, ref, role, text, at }))
  return { lines, stats }
}

export function rangeLabel(source: Scoped & { pick?: { mode?: string; items?: unknown[]; count?: number } }): string {
  const s = scopeOf(source)
  const n = source.pick?.count ?? source.pick?.items?.length ?? 0
  return (s.mode === 'all'
    ? '全部可用历史'
    : new Date(s.start!).toISOString() + ' 至 ' + new Date(s.end!).toISOString() + '（不含）') +
    (!source.pick ? '' : source.pick.mode === 'only' ? '，仅用户逐条选中的 ' + n + ' 条，前后文可能不全' : '，用户排除了其中 ' + n + ' 条')
}

/** Chat titles can quote messages outside the range, so they never enter a request. */
export function legendFor(sources: readonly ContextSource[], usedTags = 0): SourceLegend[] {
  const chats = [...new Set(sources.map((s) => s.chatId))]
  return chats.map((chatId, i) => {
    const own = sources.filter((s) => s.chatId === chatId)
    return { tag: 'S' + (usedTags + i + 1), bot: own[0].botName, chat: chatId.slice(-8), ranges: own.map(rangeLabel) }
  })
}

/**
 * Whether the round after message `start` has visibly answered before index `end`.
 * If not, its answer may still show up inside a later round.
 */
export function answeredBetween(lines: readonly RecordLine[], start: string, end: number): boolean {
  const from = start ? lines.findIndex((l) => lineKey(l) === start) : -1
  // The start is gone, so the chat was cleared since and nothing of that round is left.
  if (start && from < 0) return true
  return lines.slice(from + 1, Math.max(0, end)).some((l) => l.role === 'assistant' && !l.mail)
}

/** What identifies the reply of one dispatch inside its chat. */
export type ReplyAnchor = {
  id: string
  messageId?: string
  after?: string
  // Last message before a later round started. Nothing after it belongs to this one.
  until?: string
  // Where the round before this one began, if it went to the same chat.
  prior?: string
}
export const lineKey = (l: Pick<RecordLine, 'id' | 'at' | 'role' | 'text'>) =>
  l.id ?? 'at:' + JSON.stringify([l.at ?? null, l.role, l.text])
/**
 * Bot messages from the dispatch up to whatever started the next turn. Matched by
 * mail id or run id. Without either, only what directly follows the last message
 * seen before sending counts, and anything else in between makes it uncertain.
 */
export function replyOf(record: ChatRecord, run: ReplyAnchor): { lines: RecordLine[]; closed: boolean } {
  const unsure = () => new ContextError('无法确认哪条回复属于本轮，已停止。请打开原窗核对后重新派发或手写定论。', 'UNCERTAIN')
  const { lines } = record
  const starts = (l: RecordLine) => l.role === 'user' || Boolean(l.mail)
  const keys = lines.map(lineKey)
  if (new Set(keys).size !== keys.length) throw unsure()
  let from = lines.findIndex(
    (l) => starts(l) && (l.text.includes(run.id) || Boolean(run.messageId && l.mail?.includes(run.messageId)))
  )
  if (from < 0) {
    from = run.after ? keys.indexOf(run.after) : -1
    if ((run.after && from < 0) || run.after === undefined || (lines[from + 1] && starts(lines[from + 1]))) throw unsure()
  }
  if (run.prior !== undefined && !answeredBetween(lines, run.prior, from)) throw unsure()
  let next = lines.findIndex((l, i) => i > from && starts(l))
  const until = run.until ? keys.indexOf(run.until) : -1
  if (until >= from && (next < 0 || until + 1 < next)) next = until + 1
  const own = lines.slice(from + 1, next < 0 ? undefined : next)
  if (own.some((l) => l.partial)) throw new ContextError('本轮回复尚未写完，请稍后重试。', 'WAIT')
  return { lines: own, closed: next >= 0 }
}

/** What an adoption request must repeat from the screen the user clicked on. */
export type CandidateToken = { runId?: unknown; candidateId?: unknown; base?: unknown; acceptGaps?: unknown }
/** Refuse unless the request names the current candidate, its run and the current text. */
export function checkCandidate(node: Pick<MindNode, 'conclusion' | 'distillMeta'>, token: CandidateToken): void {
  const meta = node.distillMeta
  if (typeof token.runId !== 'string' || typeof token.candidateId !== 'string' || !token.candidateId || typeof token.base !== 'string')
    throw new ContextError('请求缺少候选标识，未写入。请刷新后重看候选。', 'STALE')
  if (token.runId !== (meta?.pendingRunId ?? '') || token.candidateId !== meta?.pendingId)
    throw new ContextError('候选已更新，与你看到的不是同一条，未写入。请刷新后重看。', 'STALE')
  if (token.base.trim() !== node.conclusion.trim())
    throw new ContextError('正文在你查看之后已变化，未写入。请刷新后重看。', 'STALE')
  if (meta.pendingGaps?.length && token.acceptGaps !== true)
    throw new ContextError('候选所依据的回复有缺口：' + meta.pendingGaps.join('；') + '。请确认后再采纳。', 'GAPS')
}
