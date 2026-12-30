// Reference sources of a node, frozen executions and the record of what an
// adopted result was generated from. Message text only lives inside Frozen,
// for the duration of one execution. Storage keeps ids, times and hashes.
import crypto from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { isPlanChat, type OrcaCli } from './cli.ts'
import { isValidChatId, normalizeChatId, type MindNode, type MindTree } from './core/types.ts'
import {
  answeredBetween,
  inRange,
  isInternal,
  isUsable,
  MAX_PICKS,
  messageName,
  scopeOf,
  withPick,
  type MessageMark,
  type PickChoice,
  ContextError,
  legendFor,
  lineKey,
  replyOf,
  type RecordLine,
  MAX_SOURCES,
  parseRange,
  selectMaterial,
  type ChatRecord,
  type ContextSelection,
  type ContextSource,
  type MaterialLine,
  type SourceLegend,
  type SourceStats
} from './core/context.ts'

export type { MessageMark } from './core/context.ts'
import type { Cite, DraftParagraph, Marked } from './core/paragraphs.ts'
export type EvidenceRange = Omit<Partial<SourceStats>, 'updates' | 'fresh' | 'excluded'> & {
  // `reply` is the part of an execution chat that answered this run.
  mode: 'all' | 'range' | 'recent' | 'reply'
  start?: number
  end?: number
  zone?: string
  count: number
  // The choice of single messages. Without `items`, exactly the messages of the window.
  pick?: { mode: PickChoice['mode']; count: number; items?: MessageMark[] }
}
export type EvidenceWindow = {
  tag: string
  botId: string
  botName: string
  chatId: string
  chatTitle: string
  ranges: EvidenceRange[]
  messages: MessageMark[]
}
export type Evidence = {
  id: string
  nodeId: string
  kind: 'first' | 'changes' | 'summary' | 'dispatch' | 'followup'
  startedAt: number
  // Set on adoption. Without it the run is not evidence for anything.
  adoptedAt?: number
  cutoff: number
  bot: { id: string; name: string; agent?: string }
  chats: string[]
  segments: number
  prompt: string
  selectionRevision?: number
  parent?: { nodeId: string; hash: string }
  base: { revision?: number; hash: string }
  result?: { revision?: number; hash: string }
  // Edited in the candidate area before adoption.
  edited?: boolean
  prev?: string
  // The dispatch this adopted result came from.
  run?: string
  windows: EvidenceWindow[]
  // How the candidate of a dispatch was distilled from its reply.
  distill?: { engine: 'ai' | 'heuristic'; material: boolean }
  // The text of a branch as adopted, with what each paragraph rests on. Of the main line
  // this is kept next to its text.
  paragraphs?: Marked[]
}
/** A dispatch in progress. Everything after sending is checked against this record. */
export type Run = Evidence & {
  request?: string
  cancelled?: boolean
  // The task as it was sent. Editing it afterwards voids the run.
  task?: { title: string; prompt: string; role?: string }
  // Message numbers the reply may cite.
  refs?: string[]
  anchor?: { messageId?: string; after?: string; until?: string; prior?: string }
  reply?: EvidenceWindow
  candidate?: { id?: string; hash: string; at: number; paragraphs?: (DraftParagraph & { cites: Omit<Cite, 'run'>[] })[] }
}
export const windowsOf = (run: Run) => [...run.windows, ...(run.reply ? [run.reply] : [])]
export type Frozen = {
  sources: ContextSource[]
  cutoff: number
  lines: MaterialLine[]
  stats: SourceStats[]
  gaps: string[]
  legend: SourceLegend[]
  windows: EvidenceWindow[]
}
type Store = {
  version: 1
  nodes: Record<string, ContextSelection>
  runs: Record<string, Run>
  // The latest round sent into each branch's chat. Written before sending, so a
  // cancelled round stays marked after a restart.
  rounds?: Record<string, Round>
  // Distillations started and the latest one written, per node. Never goes back.
  turns?: Record<string, { taken: number; applied: number }>
  // Highest source number each branch has sent, cancelled runs included.
  tags?: Record<string, number>
}
export type Round = { runId: string; chatId: string; after: string; at: number }
export const tagNumber = (tag: string) => Number(/^S(\d+)$/.exec(tag)?.[1] ?? 0)
type Raw = Record<string, unknown>

export const sha = (value: unknown) =>
  crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex').slice(0, 32)
export const treeDigest = (tree: Pick<MindTree, 'id' | 'rootId' | 'createdAt'>) =>
  sha([tree.id, tree.rootId, tree.createdAt])
export const markOf = (m: { key: string; at?: number; role: string; text: string }): MessageMark => [
  m.key.startsWith('at:') ? 'at:' + sha(m.key) : m.key,
  m.at ?? null,
  m.role === 'user' ? 'U' : 'A',
  sha([m.role, m.text])
]
const saysSomething = (l: RecordLine) => l.text.trim() !== '' && !/^(?:NO_REPLY|HEARTBEAT_OK|SILENT_REPLY)$/.test(l.text.trim())
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Storage that counts its writes, before and after each. An unchanged count across a
 * check means nothing this plugin stores has moved. Reading it takes no await.
 */
export type TrackedStorage = OrcaWorkerApi['storage'] & { version(): number; bump(): void }
export function trackWrites(storage: OrcaWorkerApi['storage']): TrackedStorage {
  let count = 0
  const counted = async <T>(work: () => Promise<T>): Promise<T> => {
    count++
    try {
      return await work()
    } finally {
      count++
    }
  }
  return {
    get: (key) => storage.get(key),
    keys: () => storage.keys(),
    onDidChange: (listener) => storage.onDidChange(listener),
    set: (key, value) => counted(() => storage.set(key, value)),
    delete: (key) => counted(() => storage.delete(key)),
    version: () => count,
    bump: () => void count++
  }
}

export function createContextStore(
  storage: OrcaWorkerApi['storage'],
  cli: OrcaCli,
  serialize: <T>(fn: () => Promise<T>) => Promise<T>,
  exists: (tree: MindTree) => Promise<boolean>
) {
  const keyFor = (tree: MindTree) => 'mindtree.context.' + treeDigest(tree)

  async function load(tree: MindTree): Promise<Store> {
    const raw = (await storage.get(keyFor(tree))) as Store | null | undefined
    if (raw == null) return { version: 1, nodes: {}, runs: {} }
    if (raw.version !== 1 || !raw.nodes || !raw.runs) throw new ContextError('参考上下文存储异常，请先备份。')
    return structuredClone(raw)
  }
  const patch = <T>(tree: MindTree, change: (store: Store) => T) =>
    serialize(async () => {
      // A late write must not bring back the records of a deleted tree.
      if (!(await exists(tree))) throw new ContextError('主线已移除，未写入。', 'STALE')
      const store = await load(tree)
      const result = change(store)
      await storage.set(keyFor(tree), JSON.parse(JSON.stringify(store)))
      return result
    })
  const selection = async (tree: MindTree, nodeId: string): Promise<ContextSelection> =>
    (await load(tree)).nodes[nodeId] ?? { revision: 0, sources: [], includeParent: false }

  /** Match by stable ids only. A same-named Bot or chat is never a substitute. */
  async function resolve(source: Pick<ContextSource, 'botId' | 'chatId'>) {
    const bots = await cli.listBots()
    const own = bots.filter((b) => b.id === source.botId)
    if (own.length !== 1) throw new ContextError('来源 Bot 已失联，请重选来源。', 'UNREACHABLE')
    if (bots.filter((b) => b.name === own[0].name).length !== 1)
      throw new ContextError('有多个同名 Bot「' + own[0].name + '」，无法确认来源归属。', 'UNREACHABLE')
    const chats = (await cli.listChats(own[0].name, true)).filter((c) => normalizeChatId(c.id) === source.chatId)
    if (chats.length !== 1) throw new ContextError('来源 Bot 名下找不到该聊窗，请重选来源。', 'UNREACHABLE')
    if (isPlanChat(chats[0])) throw new ContextError('提炼专用聊窗不能作为来源。', 'UNREACHABLE')
    return { botName: own[0].name, chatTitle: chats[0].title }
  }

  async function normalize(raw: unknown, existing: readonly ContextSource[] = []): Promise<ContextSource[]> {
    if (!Array.isArray(raw)) throw new ContextError('来源格式无效。')
    if (raw.length > MAX_SOURCES) throw new ContextError('最多添加 ' + MAX_SOURCES + ' 个来源。')
    const result: ContextSource[] = []
    for (const item of raw as Raw[]) {
      // Single messages are chosen by their own action, against the chat itself.
      if (item && 'pick' in item) throw new ContextError('单条消息只能在已有节点的「选消息」里选择。', 'PICK')
      // An untouched card is kept as stored, even while its chat is unreachable.
      const kept = existing.find((s) => s.id === item?.id)
      if (kept && item.mode === undefined) {
        if (result.some((s) => s.id === kept.id)) throw new ContextError('来源重复。')
        result.push(kept)
        continue
      }
      const chatId = typeof item?.chatId === 'string' ? normalizeChatId(item.chatId) : ''
      if (typeof item?.botId !== 'string' || !item.botId || !isValidChatId(chatId))
        throw new ContextError('请选择来源 Bot 和聊窗。')
      if (item.mode !== 'all' && item.mode !== 'range') throw new ContextError('请选择全部历史或自定义时间。')
      const zone = typeof item.zone === 'string' && item.zone ? item.zone : 'UTC'
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: zone })
      } catch {
        throw new ContextError('时区无效，请重新选择。', 'TIME')
      }
      const range = item.mode === 'range' ? parseRange(item, zone) : {}
      const names = await resolve({ botId: item.botId, chatId })
      const next: ContextSource = {
        id: kept && !result.some((s) => s.id === kept.id) ? kept.id : crypto.randomUUID(),
        botId: item.botId, chatId, ...names, mode: item.mode, ...range, zone
      }
      result.push(kept?.pick ? carryPick(kept, next, item.dropPicks === true) : next)
    }
    return result
  }

  /** A changed range keeps its picks. Those it no longer covers are for the user to settle. */
  function carryPick(old: ContextSource, next: ContextSource, drop: boolean): ContextSource {
    const { mode, items, at } = old.pick!
    const moved = old.chatId !== next.chatId || old.botId !== next.botId
    const lost = moved ? items : items.filter((m) => !inRange(next, m[1]))
    if (lost.length && !drop)
      throw new ContextError(
        (moved ? '换了聊窗，原来' : '新的时间范围不包含原来') + (mode === 'only' ? '选中' : '排除') + '的 ' + lost.length + ' 条消息（' +
          lost.slice(0, 3).map((m) => messageName(m[1], m[2], next.zone)).join('、') + (lost.length > 3 ? ' 等' : '') +
          '）。请确认移除这些选择，或改回范围。' + (mode === 'except' && !moved && lost.length === items.length ? '移除后没有排除项，将发送新范围内的全部消息。' : '') + '未保存。', 'PICK_RANGE')
    // Another chat starts with nothing chosen, never with everything.
    if (moved) return withPick(next, { mode: 'only', items: [], at })
    return withPick(next, { mode, items: items.filter((m) => !lost.includes(m)), at })
  }

  /** The messages of one source as they are now, without what can never be material. */
  function listOf(source: ContextSource, record: ChatRecord) {
    const lines = record.lines.filter((l) => inRange(source, l.at))
    const rows = lines.filter(isUsable).map((l) => ({ line: l, mark: markOf({ ...l, key: lineKey(l) }) }))
    const count = new Map<string, number>()
    for (const { mark } of rows) count.set(mark[0], (count.get(mark[0]) ?? 0) + 1)
    return {
      hidden: lines.filter((l) => isInternal(l) || l.unreadable).length,
      rows: rows.map((r) => ({
        ...r,
        why: count.get(r.mark[0])! > 1 ? '没有唯一编号，无法单独选择' : r.line.partial ? '尚未写完' : ''
      }))
    }
  }
  type Rows = ReturnType<typeof listOf>['rows']
  const SHORT = 16
  // Time and role are part of what the page showed, not only the words.
  const token = (m: MessageMark): [string, string] => [m[0], sha([m[1], m[2], m[3]]).slice(0, SHORT)]
  const troubles = (source: ContextSource, rows: Rows) => {
    const now = new Map(rows.map((r) => [r.mark[0], r]))
    return (source.pick?.items ?? []).flatMap((m) => {
      const row = now.get(m[0])
      const why = !row ? '已删除、清空或不可见' : row.why || (row.mark.join() !== m.join() ? '内容或时间已变化' : '')
      return why ? [{ key: m[0], at: m[1], role: m[2], why }] : []
    })
  }
  /**
   * One page of a source, read when the user asks. The cursor names the last message seen and
   * a print of everything up to it, so a page never repeats or skips a message unnoticed.
   */
  async function listMessages(source: ContextSource, input: Raw) {
    await resolve(source)
    const { rows, hidden } = listOf(source, await readRecord(source.chatId))
    if (input.order === 'desc') rows.reverse()
    const words = typeof input.q === 'string' ? input.q.trim().slice(0, 200).toLowerCase() : ''
    const role = input.role === 'user' || input.role === 'assistant' ? input.role : ''
    const hit = ({ line }: Rows[number]) => (!role || line.role === role) && (!words || line.text.toLowerCase().includes(words))
    if (input.all === 'filter' || input.all === 'range') {
      const chosen = input.all === 'range' ? rows : rows.filter(hit)
      return { keys: chosen.filter((r) => !r.why).map((r) => token(r.mark)), skipped: chosen.filter((r) => r.why).length }
    }
    const upTo = (end: number) => sha(rows.slice(0, end).map((r) => r.mark))
    const cursor = input.cursor as { key?: unknown; print?: unknown } | undefined
    let start = 0
    let moved = false
    if (cursor) {
      start = rows.findIndex((r) => r.mark[0] === cursor.key) + 1
      if (!start) throw new ContextError('翻页位置的消息已不在，请重新加载列表。已选的内容不受影响。', 'RELOAD')
      moved = upTo(start) !== cursor.print
    }
    const limit = Math.min(200, Math.max(1, Number(input.limit) || 50))
    const page: Rows = []
    let end = start
    for (; end < rows.length && page.length < limit; end++) if (hit(rows[end])) page.push(rows[end])
    const more = rows.slice(end).some(hit)
    return {
      total: rows.length, matched: rows.filter(hit).length, matchedSelectable: rows.filter((r) => !r.why && hit(r)).length, selectable: rows.filter((r) => !r.why).length, hidden, moved,
      items: page.map(({ line, mark, why }) => {
        const at = words ? Math.max(0, line.text.toLowerCase().indexOf(words) - 20) : 0
        const text = line.text.slice(at, at + 80).replace(/\s+/g, ' ')
        return {
          key: mark[0], hash: token(mark)[1], at: line.at ?? null, role: line.role, why,
          text: (at ? '…' : '') + text + (at + 80 < line.text.length ? '…' : ''),
          length: line.text.length, nontext: line.nontext, truncated: Boolean(line.truncated)
        }
      }),
      next: more ? { key: rows[end - 1].mark[0], print: upTo(end) } : null,
      ...(cursor ? {} : { picked: source.pick?.items.map(token) ?? [], lost: troubles(source, rows) })
    }
  }
  async function readMessage(source: ContextSource, key: unknown) {
    await resolve(source)
    const found = listOf(source, await readRecord(source.chatId)).rows.filter((r) => r.mark[0] === key)
    if (found.length !== 1) throw new ContextError('这条消息已不在或无法唯一定位，请重新加载列表。', 'RELOAD')
    const { line } = found[0]
    return { text: line.text, at: line.at ?? null, role: line.role, nontext: line.nontext, truncated: Boolean(line.truncated) }
  }
  /** Turn what the user ticked into a stored choice. Every item must still be what was shown. */
  async function pickMessages(source: ContextSource, input: Raw, at: number): Promise<ContextSource> {
    if (input.mode === 'all') return withPick(source, undefined)
    if (input.mode !== 'only' && input.mode !== 'except') throw new ContextError('请选择发送范围内全部、仅所选，或排除所选。', 'PICK')
    const wanted = input.items
    if (!Array.isArray(wanted) || wanted.some((w) => !Array.isArray(w) || typeof w[0] !== 'string' || typeof w[1] !== 'string' || w[1].length !== SHORT))
      throw new ContextError('所选消息格式无效，未保存。', 'PICK')
    if (wanted.length > MAX_PICKS) throw new ContextError('单个来源最多逐条选择 ' + MAX_PICKS + ' 条，请缩小范围或改用排除。', 'PICK')
    if (new Set(wanted.map((w) => w[0])).size !== wanted.length) throw new ContextError('所选消息有重复，未保存。', 'PICK')
    if (input.mode === 'except' && !wanted.length)
      throw new ContextError('没有排除任何消息。要发送范围内全部，请改选「范围内全部」。', 'PICK')
    if (!wanted.length) return withPick(source, { mode: 'only', items: [], at })
    await resolve(source)
    const { rows } = listOf(source, await readRecord(source.chatId))
    const now = new Map(rows.map((r) => [r.mark[0], r]))
    const old = new Map(source.pick?.items.map((m) => [m[0], m]))
    const items = wanted.map(([key, hash]: [string, string]) => {
      const row = now.get(key)
      const known = row?.mark ?? old.get(key)
      const name = known ? messageName(known[1], known[2], source.zone) : '一条所选消息'
      if (!row) throw new ContextError(name + '已删除、清空或不在范围内，未保存。请重新加载列表。', 'PICK')
      if (row.why) throw new ContextError(name + row.why + '，未保存。', 'PICK')
      if (token(row.mark)[1] !== hash) throw new ContextError(name + '在你查看之后已变化，未保存。请重新加载列表。', 'PICK')
      return row.mark
    })
    // Kept in chat order, so the same choice is always stored the same way.
    const order = new Map(rows.map((r, i) => [r.mark[0], i]))
    items.sort((a, b) => order.get(a[0])! - order.get(b[0])!)
    return withPick(source, { mode: input.mode, items, at })
  }

  function save(tree: MindTree, nodeId: string, revision: unknown, sources: ContextSource[], includeParent: boolean) {
    return patch(tree, (store) => {
      const current = store.nodes[nodeId]?.revision ?? 0
      if (revision !== current) throw new ContextError('来源选择已在别处修改，请刷新后重试。', 'STALE')
      return (store.nodes[nodeId] = { revision: current + 1, sources, includeParent })
    })
  }

  async function readRecord(chatId: string): Promise<ChatRecord> {
    if (!cli.readChatRecord) throw new ContextError('无法读取完整本地历史。', 'UNREACHABLE')
    try {
      return await cli.readChatRecord(chatId)
    } catch (error) {
      throw new ContextError(reason(error), 'UNREACHABLE')
    }
  }

  /** Read-only check of each card. A failing card reports its own error. */
  async function inspect(sources: readonly ContextSource[], cutoff: number) {
    const records = new Map<string, ChatRecord>()
    const cards: (
      | ({ id: string; ok: true; botName: string; chatTitle: string } & SourceStats)
      | { id: string; ok: false; error: string; code?: string }
    )[] = []
    for (const source of sources) {
      try {
        const names = await resolve(source)
        if (!records.has(source.chatId)) records.set(source.chatId, await readRecord(source.chatId))
        cards.push({ id: source.id, ok: true as const, ...names, ...selectMaterial([source], records, cutoff, 0, markOf).stats[0] })
      } catch (error) {
        records.delete(source.chatId)
        cards.push({ id: source.id, ok: false as const, error: reason(error), code: (error as { code?: string }).code })
      }
    }
    const usable = sources.filter((_, i) => cards[i].ok)
    return { cards, total: usable.length ? selectMaterial(usable, records, cutoff, 0, markOf).lines.length : 0 }
  }

  async function freeze(sources: ContextSource[], cutoff: number, usedTags = 0): Promise<Frozen> {
    const records = new Map<string, ChatRecord>()
    const named: ContextSource[] = []
    for (const source of sources) {
      named.push({ ...source, ...(await resolve(source)) })
      if (!records.has(source.chatId)) records.set(source.chatId, await readRecord(source.chatId))
    }
    const { lines, stats } = selectMaterial(named, records, cutoff, usedTags, markOf)
    const legend = legendFor(named, usedTags)
    const windows = legend.map(({ tag }) => {
      const chatId = [...records.keys()][tagNumber(tag) - usedTags - 1]
      const own = named.flatMap((s, i) => (s.chatId === chatId ? [{ s, stat: stats[i] }] : []))
      const { botId, botName, chatTitle } = own[0].s
      const messages = lines.filter((l) => l.tag === tag).map(markOf)
      return {
        tag, botId, botName, chatId, chatTitle,
        ranges: own.map(({ s, stat: { updates: _, fresh: _f, excluded: _e, ...stat } }) => ({
          ...scopeOf(s), zone: s.zone, ...stat,
          ...(s.pick
            ? { pick: { mode: s.pick.mode, count: s.pick.items.length, ...(s.pick.mode === 'only' && own.length === 1 ? {} : { items: s.pick.items }) } }
            : {})
        })),
        messages
      }
    })
    const gaps = legend.flatMap(({ tag }) => [
      ...new Set(windows.find((w) => w.tag === tag)!.ranges.flatMap((r) => (r.gaps ?? []).map((g) => tag + '：' + g)))
    ])
    return { sources: named, cutoff, lines, stats, gaps, legend, windows }
  }

  /** Several chats at once: as of one instant where the host supports it. */
  async function readRecords(ids: readonly string[]): Promise<Map<string, ChatRecord>> {
    const unique = [...new Set(ids)]
    if (!cli.readChatRecords) {
      const records = new Map<string, ChatRecord>()
      for (const id of unique) records.set(id, await readRecord(id))
      return records
    }
    try {
      const records = await cli.readChatRecords(unique)
      return new Map(unique.map((id, i) => [id, records[i]]))
    } catch (error) {
      throw new ContextError(reason(error), 'UNREACHABLE')
    }
  }

  /**
   * Compare a recorded window with the chat as it is now: every message, their order
   * and the known gaps. Changes outside the ranges are ignored, newer messages counted.
   */
  function compareWindow(window: EvidenceWindow, record: ChatRecord, cutoff: number): { updates: number; lines: MaterialLine[] } {
    if (window.ranges.some((r) => r.mode === 'recent'))
      throw new ContextError('近期消息没有稳定编号，无法逐条核验。', 'UNCERTAIN')
    const sources = window.ranges.map(({ pick, ...r }, i) => {
      const source = { ...window, ...r, id: String(i) } as ContextSource
      return pick ? withPick(source, { mode: pick.mode, items: pick.items ?? window.messages, at: cutoff }) : source
    })
    const { lines, stats } = selectMaterial(sources, new Map([[window.chatId, record]]), cutoff, tagNumber(window.tag) - 1, markOf)
    const now = lines.map((l) => JSON.stringify(markOf(l)))
    const ids = new Map(lines.map((l, i) => [markOf(l)[0], i]))
    let last = -1
    for (const mark of window.messages) {
      const at = ids.get(mark[0])
      if (at === undefined) throw new ContextError('所选消息已清空、删除或不可见，请重选或重算。', 'STALE')
      if (now[at] !== JSON.stringify(mark)) throw new ContextError('所选消息的内容或时间已变化，请重选或重算。', 'STALE')
      if (at <= last) throw new ContextError('所选消息的顺序已变化，请重选或重算。', 'STALE')
      last = at
    }
    if (now.length !== window.messages.length)
      throw new ContextError('所选范围内补录了消息，请重选或重算。', 'STALE')
    const gaps = (list: { gaps?: string[]; completeness?: string }[]) => JSON.stringify(list.map((r) => [r.gaps, r.completeness]))
    if (gaps(stats) !== gaps(window.ranges))
      throw new ContextError('来源的缺口情况已变化，请重新核对并确认。', 'STALE')
    return { updates: Math.max(0, ...stats.map((s) => s.updates)), lines }
  }
  async function check(run: Pick<Run, 'windows' | 'cutoff'>): Promise<MaterialLine[]> {
    return (await checkAll(run as Run, false)).material
  }

  /** What the execution chat holds of this run, from a record already read. */
  function replyIn(run: Run, record: ChatRecord, names: { botName: string; chatTitle: string }) {
    const chatId = run.chats.at(-1)!
    // An adopted record carries its own id. The chat knows the dispatch it came from.
    const { lines, closed } = replyOf(record, { ...run.anchor, id: run.run ?? run.id })
    const usable = lines.filter((l) => !l.unreadable && saysSomething(l))
    const nontext = lines.reduce((n, l) => n + l.nontext, 0)
    const unreadable = lines.filter((l) => l.unreadable).length
    const window = (used: RecordLine[], extra: string[]): EvidenceWindow => {
      const times = used.flatMap((l) => (l.at === undefined ? [] : [l.at]))
      const truncated = used.filter((l) => l.truncated).length
      const gaps = [
        ...(truncated ? [truncated + ' 条消息已被宿主截断'] : []),
        ...(nontext ? [nontext + ' 处附件或非文字内容未纳入'] : []),
        ...(unreadable ? [unreadable + ' 条消息无法读取'] : []),
        ...extra
      ]
      return {
        tag: 'R', botId: run.bot.id, chatId, ...names,
        ranges: [{
          mode: 'reply', count: used.length, nontext, truncated, unreadable, gaps, completeness: gaps.length ? 'gaps' : 'full',
          ...(times.length ? { first: Math.min(...times), last: Math.max(...times) } : {})
        }],
        messages: used.map((l) => markOf({ ...l, key: lineKey(l) }))
      }
    }
    return { lines: usable, closed, window, print: JSON.stringify([nontext, unreadable, window(usable, []).messages, usable.map((l) => Boolean(l.truncated))]) }
  }
  type Reply = ReturnType<typeof replyIn>
  /** The recorded reply must still be there, in order and with the same known gaps. */
  function compareReply(recorded: EvidenceWindow, reply: Reply) {
    const known = new Set(recorded.messages.map((m) => m[0]))
    const again = reply.window(reply.lines.filter((l) => known.has(markOf({ ...l, key: lineKey(l) })[0])), [])
    if (again.messages.length < recorded.messages.length)
      throw new ContextError('本轮回复已清空、删除或不可见，请重新提炼。', 'STALE')
    if (JSON.stringify(again.messages) !== JSON.stringify(recorded.messages))
      throw new ContextError('本轮回复的内容或顺序已变化，请重新提炼。', 'STALE')
    const gaps = ({ ranges: [r] }: EvidenceWindow) => JSON.stringify([r.nontext ?? 0, r.truncated ?? 0, r.unreadable ?? 0])
    if (gaps(again) !== gaps(recorded)) throw new ContextError('本轮回复的缺口情况已变化，请重新提炼并确认。', 'STALE')
  }

  /**
   * Check every selected window, and the reply when asked, against one joint read.
   * Names are resolved first, so nothing slow follows the read.
   */
  async function checkAll(run: Run, withReply: boolean): Promise<{ material: MaterialLine[]; reply?: Reply }> {
    for (const window of run.windows) if (window.tag !== 'R') await resolve(window)
    const chat = withReply ? run.chats.at(-1)! : undefined
    const names = chat ? await resolve({ botId: run.bot.id, chatId: chat }) : undefined
    const windows = run.windows.filter((w) => w.tag !== 'R')
    const records = await readRecords([...(chat ? [chat] : []), ...windows.map((w) => w.chatId)])
    const material = windows.flatMap((w) => compareWindow(w, records.get(w.chatId)!, run.cutoff).lines)
    return { material, ...(chat ? { reply: replyIn(run, records.get(chat)!, names!) } : {}) }
  }

  /**
   * Check single messages, wherever they were cited. A chat that cannot be read right now
   * says nothing about its messages, so that is not the same as a message that is gone.
   */
  async function auditCites(cites: { run: Run; ref: string; mark: MessageMark }[]) {
    const chats = new Map<string, Map<string, MessageMark | null> | string>()
    const states = []
    for (const { run, ref, mark } of cites) {
      const window = windowsOf(run).find((w) => w.tag === ref.split('-')[0])
      if (!window) {
        states.push({ state: 'invalid' as const, error: '依据记录缺少来源' })
        continue
      }
      const id = window.botId + '/' + window.chatId
      if (!chats.has(id))
        try {
          await resolve(window)
          const now = new Map<string, MessageMark | null>()
          for (const l of (await readRecord(window.chatId)).lines) {
            if (!isUsable(l)) continue
            const m = markOf({ ...l, key: lineKey(l) })
            now.set(m[0], now.has(m[0]) ? null : m)
          }
          chats.set(id, now)
        } catch (error) {
          chats.set(id, reason(error))
        }
      const now = chats.get(id)!
      if (typeof now === 'string') {
        states.push({ state: 'unreadable' as const, error: now })
        continue
      }
      const found = now.get(mark[0])
      states.push(
        found === undefined ? { state: 'invalid' as const, error: '原消息已删除、清空或不可见' }
        : found === null ? { state: 'invalid' as const, error: '原消息已无法唯一定位' }
        : found.join() !== mark.join() ? { state: 'invalid' as const, error: '原消息的内容或时间已变化' }
        : { state: 'ok' as const }
      )
    }
    return states
  }

  /** The quoted words of a decision, with the sentence around them, if the message is still the same. */
  async function readQuote(run: Run, ref: string, mark: MessageMark, at: { start: number; length: number }) {
    const window = windowsOf(run).find((w) => w.tag === ref.split('-')[0])
    if (!window) throw new ContextError('依据记录缺少来源。', 'STALE')
    await resolve(window)
    const found = (await readRecord(window.chatId)).lines.filter((l) => isUsable(l) && markOf({ ...l, key: lineKey(l) }).join() === mark.join())
    if (found.length !== 1) throw new ContextError('原消息已删除、清空或变化，无法显示原话。', 'STALE')
    const { text } = found[0]
    const end = at.start + at.length
    return { text: text.slice(at.start, end), sentence: text.slice(Math.max(0, at.start - 40), end + 40) }
  }

  async function audit(run: Run) {
    const windows = []
    for (const w of windowsOf(run)) {
      try {
        const names = await resolve(w)
        const record = await readRecord(w.chatId)
        if (w.tag === 'R') compareReply(w, replyIn(run, record, names))
        windows.push({ tag: w.tag, ok: true as const, updates: w.tag === 'R' ? 0 : compareWindow(w, record, run.cutoff).updates })
      } catch (error) {
        windows.push({ tag: w.tag, ok: false as const, error: reason(error) })
      }
    }
    return windows
  }

  async function readReply(run: Run): Promise<Reply> {
    const chatId = run.chats.at(-1)!
    const names = await resolve({ botId: run.bot.id, chatId })
    return replyIn(run, await readRecord(chatId), names)
  }
  async function lastKey(chatId: string): Promise<string> {
    const last = (await readRecord(chatId)).lines.at(-1)
    return last ? lineKey(last) : ''
  }

  /** From here on, what earlier rounds of this chat hold is fixed. */
  function endRounds(store: Store, nodeId: string, chatId: string, after: string, keep?: string): string[] {
    const ended: string[] = []
    for (const run of Object.values(store.runs))
      if (run.nodeId === nodeId && run.id !== keep && run.chats.at(-1) === chatId && run.anchor && run.anchor.until === undefined) {
        run.anchor.until = after
        ended.push(run.id)
      }
    return ended
  }
  /** Mark the round before it is sent. Returns how to take the mark back if nothing was sent. */
  async function openRound(tree: MindTree, run: Run, chatId: string, at: number): Promise<() => Promise<void>> {
    let previous: Round | undefined
    let ended: string[] = []
    await patch(tree, (store) => {
      const rounds = (store.rounds ??= {})
      previous = rounds[run.nodeId]
      // An earlier round that has not answered yet could still answer into this one.
      if (previous && chatId && previous.chatId === chatId) run.anchor!.prior = previous.after
      rounds[run.nodeId] = { runId: run.id, chatId, after: run.anchor!.after ?? '', at }
      if (chatId) ended = endRounds(store, run.nodeId, chatId, run.anchor!.after ?? '', run.id)
      store.runs[run.id] = run
    })
    return () =>
      patch(tree, (store) => {
        if (store.rounds?.[run.nodeId]?.runId !== run.id) return
        if (previous) store.rounds[run.nodeId] = previous
        else delete store.rounds[run.nodeId]
        for (const id of ended) delete store.runs[id]?.anchor?.until
      }).catch(() => undefined)
  }
  /** The last round went into the chat this node still uses, but is not its current run. */
  function isSealed(node: MindNode, store: Store): boolean {
    const round = store.rounds?.[node.id]
    return Boolean(
      round?.chatId && round.chatId === normalizeChatId(node.chatId ?? '') && node.contextRunId !== round.runId &&
        !(node.contextFence !== undefined && node.contextFence >= round.at)
    )
  }
  /** Whatever the chat says now belongs to a round that was cancelled or overtaken. */
  function isVoid(node: MindNode, store: Store): boolean {
    if (isSealed(node, store)) return true
    if (!node.contextRunId) return false
    const run = store.runs[node.contextRunId]
    return !run || Boolean(run.cancelled) || (store.nodes[node.id]?.revision ?? 0) !== run.selectionRevision
  }
  /**
   * Messages an unsourced distillation may read once a chat has held sourced rounds:
   * those after the first unsourced dispatch that followed them.
   */
  async function linesAfterRounds(node: MindNode, store: Store, chatId: string): Promise<RecordLine[]> {
    const { lines } = await readRecord(chatId)
    const at = node.contextFenceAfter ? lines.findIndex((l) => lineKey(l) === node.contextFenceAfter) : -1
    const start = at >= 0 ? at + 1 : lines.findIndex((l) => l.at !== undefined && l.at >= node.contextFence!)
    if (start < 0) return []
    const round = store.rounds?.[node.id]
    if (round?.chatId === chatId && !answeredBetween(lines, round.after, start))
      throw new ContextError('无法区分上一轮和本轮的回复，未提炼。请打开原窗核对后手写定论，或重新派发。', 'UNCERTAIN')
    return lines.slice(start)
  }

  const putRun = (tree: MindTree, run: Run, live?: string) =>
    patch(tree, (store) => {
      // A dispatch that never led to an adopted result is dropped once superseded.
      for (const [id, old] of Object.entries(store.runs))
        if (old.nodeId === run.nodeId && !old.adoptedAt && id !== live && id !== run.id) delete store.runs[id]
      store.runs[run.id] = run
      const tags = (store.tags ??= {})
      tags[run.nodeId] = Math.max(tags[run.nodeId] ?? 0, ...run.windows.map((w) => tagNumber(w.tag)))
    })
  const dropRun = (tree: MindTree, id: string) => patch(tree, (store) => void delete store.runs[id])
  async function removeNodesLocked(tree: MindTree, ids: readonly string[]) {
    if ((await storage.get(keyFor(tree))) == null) return
    const store = await load(tree)
    for (const id of ids) {
      delete store.nodes[id]
      delete store.tags?.[id]
      delete store.rounds?.[id]
      delete store.turns?.[id]
    }
    for (const [id, run] of Object.entries(store.runs)) if (ids.includes(run.nodeId)) delete store.runs[id]
    await storage.set(keyFor(tree), JSON.parse(JSON.stringify(store)))
  }

  const takeTurn = (tree: MindTree, nodeId: string) =>
    patch(tree, (store) => {
      const turn = ((store.turns ??= {})[nodeId] ??= { taken: 0, applied: 0 })
      return ++turn.taken
    })
  function applyTurn(store: Store, nodeId: string, turn: number) {
    const own = ((store.turns ??= {})[nodeId] ??= { taken: turn, applied: 0 })
    if (own.applied > turn) throw new ContextError('较晚开始的一次提炼已先完成，这次较早的结果未写入。', 'STALE')
    own.applied = turn
  }
  async function applyTurnLocked(tree: MindTree, nodeId: string, turn: number) {
    const store = await load(tree)
    applyTurn(store, nodeId, turn)
    await storage.set(keyFor(tree), JSON.parse(JSON.stringify(store)))
  }

  return {
    listMessages, readMessage, readQuote, pickMessages, auditCites,
    load, patch, selection, resolve, normalize, save, inspect, freeze, check, checkAll, compareReply, audit, readReply, lastKey,
    openRound, endRounds, isSealed, isVoid, linesAfterRounds, putRun, dropRun, removeNodesLocked,
    takeTurn, applyTurn, applyTurnLocked,
    // Callers already hold the serialize lock.
    writeLocked: (tree: MindTree, store: Store) => storage.set(keyFor(tree), JSON.parse(JSON.stringify(store))),
    remove: (tree: MindTree) => storage.delete(keyFor(tree)),
    // A selection for a node that is about to be created.
    // Called with the lock held, in the same step that writes the node.
    async attachLocked(tree: MindTree, ids: readonly string[], sources: ContextSource[], includeParent = false) {
      const store = await load(tree)
      for (const id of ids)
        store.nodes[id] = { revision: 1, sources: sources.map((s) => ({ ...s, id: crypto.randomUUID() })), includeParent }
      await storage.set(keyFor(tree), JSON.parse(JSON.stringify(store)))
    }
  }
}
export type ContextStore = ReturnType<typeof createContextStore>

/** Everything the UI needs, without the per-message list. */
export function publicEvidence(run: Run) {
  const { refs: _, anchor: _a, reply: _r, task: _t, paragraphs: _p, candidate, windows: sources, ...rest } = run
  return {
    ...rest,
    // Selected messages only. The reply to this run is listed as its own window.
    total: sources.reduce((n, w) => n + (w.tag === 'R' ? 0 : w.messages.length), 0),
    candidate: Boolean(candidate),
    windows: windowsOf(run).map(({ messages, ranges, ...w }) => ({
      ...w, ranges: ranges.map(({ pick, ...r }) => (pick ? { ...r, pick: { mode: pick.mode, count: pick.count } } : r)), count: messages.length
    }))
  }
}
/** Stands for a choice of sources, ranges and single messages, down to each chosen message. */
export const printOf = (s: ContextSelection) =>
  sha([s.includeParent, s.sources.map((x) => [x.botId, x.chatId, scopeOf(x), x.zone, x.pick ? [x.pick.mode, x.pick.items] : null])])
/** The stored choice with its real range, and only the number of chosen messages. */
export const publicSources = (sources: readonly ContextSource[]) =>
  sources.map((s) => {
    if (!s.pick) return s
    const { pick, ...rest } = withPick(s, undefined)
    return { ...rest, pick: { mode: s.pick.mode, count: s.pick.items.length, at: s.pick.at } }
  })
