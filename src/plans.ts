import crypto from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { isPlanChat, type BeforeSend, type OrcaCli } from './cli.ts'
import { isValidChatId, normalizeChatId, type MindNode, type MindTree } from './core/types.ts'
import { acceptPendingConclusion, clearCandidate, computeChatSourceVersion, getAncestors, stageRunCandidate } from './core/tree.ts'
import type { DispatchContext } from './core/prompts.ts'
import { checkCandidate, ContextError, legendFor, type CandidateToken, type ContextSelection, type ContextSource } from './core/context.ts'
import { doubtText, follow, isHeading, lower, markFor, newId, normal, parseParagraphs, settleStatus, shown, textPrint, withMarks, type Cite, type DraftParagraph, type Marked, type ParagraphMark, type Reading } from './core/paragraphs.ts'
import { checkText, looseIn } from './core/refs.ts'
import { createContextStore, printOf, publicSources, windowsOf, trackWrites, type TrackedStorage, markOf, publicEvidence, sha, tagNumber, treeDigest, type Evidence, type Run, type ContextStore, type EvidenceWindow, type Frozen } from './context.ts'
import type { MaterialLine } from './core/context.ts'
import {
  applyChanges,
  type Change,
  PLAN_MARKER,
  PLAN_SUBJECT,
  planMaterial,
  planPrompt,
  parsePlanReply,
  splitParagraphs,
  type PlanDoc
} from './core/plan.ts'

import {
  splitHistory,
  groupNotes,
  firstCandidate,
  parseRebuild,
  parseSourced,
  type Note,
  rebuildPrompt,
  sourcedChangesPrompt,
  dispatchContextSection,
  sourcedDistillInput,
  fitReply,
  batchRefs,
  type Batch
} from './core/rebuild.ts'
import type { PlanHistory } from './history.ts'
type Round = { batches: Batch[]; index: number; notes: Note[]; done: number; token: string; gaps: string[]; level: number }
function coverage(h: PlanHistory) {
  const stamp = (at?: number) => (at ? new Date(at).toISOString() : '')
  return {
    start: stamp(h.messages[0]?.at),
    end: stamp(h.messages.at(-1)?.at),
    count: h.messages.length,
    gaps: h.gaps,
    excluded: h.excluded
  }
}
function progress(r: Round) {
  return r.batches.length === 1
    ? '正在生成完整正文'
    : '第 ' + r.level + ' 轮整理 · ' + (r.index + 1) + '/' + r.batches.length
}
// Bump when the request format or rules change.
const PROMPT_VERSION = PLAN_MARKER + '/sources-4'
type Kind = Evidence['kind']
// `marks` belong to exactly the paragraphs of the text `marked` is the hash of.
type StoredDoc = PlanDoc & { evidence?: Run[]; marks?: ParagraphMark[]; marked?: string }
export type DispatchRequest = {
  treeId: string
  nodeId: string
  bot: string
  instruction?: string
  runId: string
  context: DispatchContext
  beforeSend: BeforeSend
  // After the CLI returned, before the node is touched. A reason means: leave the node alone.
  afterSend: () => Promise<string | undefined>
  // Called with the serialize lock held, right before the node is written.
  commit: (sent: { chatId: string; messageId?: string }) => Promise<boolean>
}
/** What an unsourced dispatch or distillation started from. */
export type LegacyTicket = { treeId: string; nodeId: string; revision: number; startedAt: number; body: string; turn: number }
export type PlanHost = {
  // The one existing branch dispatch path.
  dispatch?(request: DispatchRequest): Promise<{ ok: boolean; chatId?: string; error?: string; cancelled?: string }>
  aiEnabled?(): Promise<boolean>
  // The existing distillation backend, given one complete request. Must call the model
  // in the same tick, so nothing can change between the last check and the call.
  distill?(request: { title: string; prompt: string; reply: string[]; auto: boolean; enableAi: boolean }): Promise<{ conclusion: string; source: 'ai' | 'heuristic'; structured?: boolean; error?: string }>
  // Persist one tree. Called with the serialize lock held.
  saveTree?(tree: MindTree): Promise<void>
}
type Answer = {
  doc?: PlanDoc
  origin?: { id: string; owner: string; title: string; start: string; end: string; count: number; gaps: string[]; excluded: number; hash: string; segments: number }
  request?: string
  source?: string
  segments?: number
  chatId?: string
  progress?: string
  pending?: boolean
  dispatched?: boolean
  // The message had left before the cancellation. Its reply will not be used.
  cancelled?: boolean
  candidate?: Change[]
  // Where each number in the candidate points to.
  cites?: PublicCite[]
  selection?: PublicSelection
  sources?: PublicSelection['sources']
  messages?: Awaited<ReturnType<ContextStore['listMessages']>>
  message?: Awaited<ReturnType<ContextStore['readMessage']>>
  // The words behind a decision, read from the chat when asked.
  quote?: { text: string; sentence: string }
  paragraphs?: { key: string; state: 'ok' | 'invalid' | 'unreadable' | 'none' | 'unlinked'; loose?: string[]; cites: { run: string; ref: string; state: string; error?: string }[] }[]
  inspection?: Awaited<ReturnType<ContextStore['inspect']>>
  audit?: Awaited<ReturnType<ContextStore['audit']>>
  context?: {
    selection: PublicSelection
    parent: { title: string; chars: number } | null
    evidence: ReturnType<typeof publicEvidence>[]
    waiting: (ReturnType<typeof publicEvidence> & { outdated: string; paragraphs: PublicParagraph[] }) | null
    // What each paragraph of the saved text rests on, in order.
    paragraphs: PublicParagraph[]
    unrecorded: boolean
    earlierUnrecorded: boolean
    modified: boolean
  }
}
// `print` stands for exactly this choice. A page sends back the one it shows.
type PublicSelection = Omit<ContextSelection, 'sources'> & { sources: ReturnType<typeof publicSources>; print: string }
const publicSelection = (s: ContextSelection): PublicSelection => ({ ...s, sources: publicSources(s.sources), print: printOf(s) })
type PublicCite = {
  run: string; ref: string; role: 'user' | 'assistant'; at: number | null; id: string
  botId: string; botName: string; chatId: string; chatTitle: string; reply: boolean
}
type PublicParagraph = {
  key: string; text: string; cites: PublicCite[]
  // Numbers in the text that no linked message stands for.
  loose?: string[]
  // Called a decision before quotes were checked.
  old?: boolean
} & Omit<ParagraphMark, 'cites' | 'print'>
/** Where a cited message is. Its text is not kept, so it cannot be shown from here. */
function publicCite(windows: readonly EvidenceWindow[], { run, ref, mark }: Cite): PublicCite {
  const tag = ref.split('-')[0]
  const w = windows.find((x) => x.tag === tag)
  return {
    run, ref, role: mark[2] === 'U' ? 'user' : 'assistant', at: mark[1], id: mark[0].slice(-8), reply: tag === 'R',
    botId: w?.botId ?? '', botName: w?.botName ?? '', chatId: w?.chatId ?? '', chatTitle: w?.chatTitle ?? ''
  }
}
const publicParagraphs = (list: readonly Marked[], runs: readonly Run[]): PublicParagraph[] =>
  list.map((one) => ({ text: one.text, mark: shown(one) })).map(({ text, mark: { cites, print: _, ...mark } }) => ({
    key: mark.id ?? textPrint(text), text: text.length > 60 ? text.slice(0, 60) + '…' : text, ...mark,
    cites: (cites ?? []).map((c) => publicCite(windowsOf(runs.find((r) => r.id === c.run) ?? ({ windows: [] } as unknown as Run)), c))
  }))
type Snapshot = {
  kind: Kind
  cutoff: number
  windows: EvidenceWindow[]
  frozen?: Frozen
  parentBody?: string
  instruction?: string
  agent?: string
  historyHash?: string
  round?: Round
  material: ReturnType<typeof planMaterial>
  signature: string
  prompt: string
  source: string
  bot: string
  botId: string
  withChat: boolean
}
type Job = Snapshot & {
  nodeId: string
  startedAt: number
  sends: number
  chats: string[]
  // The checks passed and the CLI was about to be called.
  reached?: boolean
  // The current step definitely produced nothing usable, so it may be sent again.
  failed?: boolean
  selectionRevision: number
  selectionPrint: string
  binding: string
  messageId?: string
  reading?: boolean
  request: string
  expires: number
  chatId?: string
  candidate?: Change[]
  sent?: boolean
}
type Input = Record<string, unknown>
const stale = '正文版本、主线或材料已变化，请重新加载并核对。'
const keyFor = (tree: MindTree) => 'mindtree.plan.' + treeDigest(tree)
const rangesOf = (run: Run) => run.windows.flatMap((w) => w.ranges.map((r) => ({ ...w, ...r }) as unknown as ContextSource))
const clientDoc = ({ evidence: _, marks: _m, marked: _p, ...doc }: StoredDoc): PlanDoc => doc
const taskOf = (node: MindNode) => ({ title: node.title, prompt: node.prompt ?? '', role: node.role })
const isDispatch = (kind: Kind) => kind === 'dispatch' || kind === 'followup'
function parentText(tree: MindTree, node: MindNode, doc: PlanDoc) {
  if (!node.parentId) return ''
  return (node.parentId === tree.rootId ? doc.markdown : tree.nodes[node.parentId]?.conclusion ?? '').trim()
}
/** Everything one execution depends on besides the messages themselves. */
function bindingFor(tree: MindTree, node: MindNode, doc: PlanDoc, selection: ContextSelection) {
  if (node.id === tree.rootId)
    return JSON.stringify([tree.title, tree.rootBotName, tree.rootChatId, node.botName, node.chatId, selection.revision])
  return JSON.stringify([
    tree.title, getAncestors(tree, node.id).map((a) => a.title), node.title, node.role, node.prompt, node.parentId, node.conclusion, node.botId, node.botName,
    node.chatId, node.dispatchCount, selection.revision,
    selection.includeParent ? sha(parentText(tree, node, doc)) : ''
  ])
}

/** What the send confirmation says about single messages chosen in a window. */
function pickText(w: EvidenceWindow): string {
  const said = w.ranges.flatMap(({ pick }) => (!pick ? [] : [pick.mode === 'only' ? '仅所选' : '已排除 ' + pick.count + ' 条']))
  return said.length ? '（' + [...new Set(said)].join('，') + '）' : ''
}

type Adoption = { changes: Change[]; selected: unknown; taken: Map<number, Marked[]> }
const UNSEEN = '来源选择与你看到的不一致，未发送。请刷新后重新核对。'
/** The request must name the choice its page shows. A missing one says the page does not know it. */
function checkShown(selection: ContextSelection, input: Input): void {
  if (input.selectionRevision === undefined || input.selectionPrint === undefined)
    throw new ContextError('请求没有说明页面当时显示的来源选择，未发送。请刷新后重试。', 'STALE')
  if (input.selectionRevision !== selection.revision) throw new ContextError('来源选择已变化，请重新核对。', 'STALE')
  if (input.selectionPrint !== printOf(selection)) throw new ContextError(UNSEEN, 'STALE')
}
/** Paragraphs of a branch result that waits for adoption. */
const waitingText = (run: Run): Marked[] =>
  (run.candidate?.paragraphs ?? []).map(({ cites, ...p }) => ({
    text: p.text, mark: markFor(p, (ref) => ({ run: run.id, ...cites.find((c) => c.ref === ref)! }))
  }))

export function createPlanService(
  rawStorage: OrcaWorkerApi['storage'] | TrackedStorage,
  cli: OrcaCli,
  getTree: (id: string) => Promise<MindTree | undefined>,
  serialize: <T>(fn: () => Promise<T>) => Promise<T>,
  now = Date.now,
  host: PlanHost = {}
) {
  const storage = 'version' in rawStorage ? rawStorage : trackWrites(rawStorage)
  const context = createContextStore(storage, cli, serialize, async (tree) => {
    const now = await getTree(tree.id)
    return now?.rootId === tree.rootId && now.createdAt === tree.createdAt
  })
  const jobs = new Map<string, Job>()
  // Known the moment a cancellation arrives, before any of it is stored.
  const revoked = new Set<string>()
  /**
   * Run a check until nothing stored has changed while it ran. The returned function
   * confirms the same once more without an await. Call it right before sending or
   * calling the model.
   */
  async function settle<T>(check: () => Promise<T>): Promise<{ value: T; confirm: () => void }> {
    for (let i = 0; i < 6; i++) {
      const at = storage.version()
      const value = await check()
      if (storage.version() !== at) continue
      return {
        value,
        confirm() {
          if (storage.version() !== at) throw new ContextError('内容刚刚发生变化，本次未继续，请重试。', 'STALE')
        }
      }
    }
    throw new ContextError('内容正在频繁变化，本次未继续，请稍后重试。', 'BUSY')
  }
  // Release abandoned snapshots even if this worker receives no further requests.
  const expiryTimer = setInterval(() => {
    for (const [id, job] of jobs) if (job.expires <= now()) jobs.delete(id)
  }, 60_000)
  expiryTimer.unref()
  async function load(input: Input) {
    const tree = typeof input.treeId === 'string' ? await getTree(input.treeId) : undefined
    if (!tree || tree.rootId !== input.rootId) throw new Error('主线已移除或切换，请刷新。')
    const node = tree.nodes[typeof input.nodeId === 'string' ? input.nodeId : tree.rootId]
    if (!node) throw new Error('节点已删除，请刷新。')
    const key = keyFor(tree)
    const doc = ((await storage.get(key)) ?? { revision: 0, markdown: '' }) as StoredDoc
    if (
      (doc.summary !== undefined && typeof doc.summary !== 'string') ||
      typeof doc.markdown !== 'string' ||
      !Number.isSafeInteger(doc.revision) ||
      doc.revision < 0
    )
      throw new Error('正文存储异常，请先备份。')
    if (
      node.id === tree.rootId &&
      !['read', 'cancel', 'context', 'sources', 'inspect', 'audit', 'quote', 'messages', 'message', 'pick'].includes(String(input.action)) &&
      doc.revision !== input.revision
    )
      throw new Error(stale)
    const selection = await context.selection(tree, node.id)
    return { tree, node, key, doc, selection, jobKey: key + ':' + node.id, binding: bindingFor(tree, node, doc, selection) }
  }

  async function original(tree: MindTree) {
    const root = tree.nodes[tree.rootId]
    const id = normalizeChatId(tree.rootChatId || root.chatId || '')
    const owner = tree.rootBotName || root.botName
    if (
      !isValidChatId(id) ||
      !owner ||
      (root.botName && root.botName !== owner) ||
      (root.chatId && normalizeChatId(root.chatId) !== id)
    )
      throw new Error('请先核对主线绑定。')
    const chats = (await cli.listChats(owner, true)).filter((c) => c.id === id)
    const chat = chats[0]
    if (chats.length !== 1 || isPlanChat(chat)) throw new Error('原聊窗不存在或属于提炼任务，请检查主线绑定。')
    return { owner, id, title: chat.title }
  }
  function historyHash(origin: Awaited<ReturnType<typeof original>>, h: PlanHistory) {
    return crypto
      .createHash('sha256')
      .update(JSON.stringify([origin, h]))
      .digest('hex')
  }
  async function full(id: string) {
    if (!cli.readPlanHistory) throw new Error('无法读取完整本地历史。')
    return cli.readPlanHistory(id)
  }
  async function usableBot(botId: string) {
    const bots = await cli.listBots()
    const selected = bots.find((b) => b.id === botId && !b.paused)
    if (
      !selected ||
      bots.filter((b) => b.id === botId).length !== 1 ||
      bots.filter((b) => b.name === selected.name).length !== 1
    )
      throw new Error('所选 Bot 不可用或已暂停，请刷新列表。')
    return selected
  }

  /** The bound chat of a branch, by exact id under the exact Bot. Never healed by title. */
  async function followUpTarget(node: MindNode, bot: { id: string; name: string }, idle = false) {
    if (node.botId ? node.botId !== bot.id : node.botName !== bot.name)
      throw new Error('该分叉已绑定其他 Bot 的聊窗，续派须使用原 Bot。')
    const id = normalizeChatId(node.chatId!)
    const chats = (await cli.listChats(bot.name, true)).filter((c) => normalizeChatId(c.id) === id)
    if (!isValidChatId(id) || chats.length !== 1) throw new Error('找不到该分叉的原聊窗，未发送。')
    // Text that arrives in a running turn cannot be told apart from its reply.
    if (idle && chats[0].lastTurn?.state === 'open') throw new ContextError('原聊窗正在回复，请等它完成后再续派。', 'BUSY')
    return id
  }

  /** Freeze the selected sources into one immutable execution. */
  async function sourcedSnapshot(
    { tree, node, doc, selection }: Awaited<ReturnType<typeof load>>,
    input: Input,
    request: string
  ): Promise<Snapshot> {
    const selected = await usableBot(String(input.botId))
    const branch = node.id !== tree.rootId
    const kind: Kind = branch ? (node.chatId?.trim() ? 'followup' : 'dispatch') : doc.markdown.trim() ? 'changes' : 'first'
    if (kind === 'followup') await followUpTarget(node, selected, true)
    const parentBody = branch && selection.includeParent ? parentText(tree, node, doc) : undefined
    if (parentBody === '') throw new Error('父节点没有已保存正文，请取消引用或先保存。')
    const used = branch
      ? (await context.load(tree)).tags?.[node.id] ?? 0
      : Math.max(0, ...(doc.evidence ?? []).flatMap((r) => r.windows.map((w) => tagNumber(w.tag))))
    const frozen = await context.freeze(selection.sources, now(), used)
    if (!frozen.lines.length) throw new ContextError('所选范围内没有有效消息，未发送。', 'EMPTY')
    const batches = splitHistory({ messages: frozen.lines, gaps: frozen.gaps, excluded: 0 })
    const material =
      kind === 'changes'
        ? planMaterial(tree, doc)
        : { mode: 'changes' as const, title: tree.title, limited: false, excluded: 0, evidence: [] }
    const sentText = material.evidence.reduce((n, e) => n + e.text.length, 0)
    const cut = kind !== 'changes' ? [] : [
      ...(planMaterial({ ...tree, title: '' }, doc).limited
        ? ['已保存正文有截断，仅开头 ' + sentText + ' 字符参与，全文 ' + doc.markdown.length + ' 字符']
        : []),
      ...(tree.title.length > 180 ? ['主线标题有截断，仅前 180 字符参与'] : [])
    ]
    const gaps = [...frozen.gaps, ...cut]
    if (gaps.length && input.allowPartial !== true)
      throw new ContextError('材料有缺口：' + gaps.join('；') + '。请确认仅使用可用部分，或重选来源。', 'PARTIAL')
    if (gaps.length) material.limited = true
    const sends = batches.length > 1 ? batches.length + 1 : 1
    return {
      kind,
      cutoff: frozen.cutoff,
      windows: frozen.windows,
      frozen,
      parentBody,
      instruction: typeof input.instruction === 'string' ? input.instruction.trim() : '',
      material,
      signature: '',
      prompt: '',
      round: { batches, index: 0, notes: [], done: 0, token: request, gaps, level: 1 },
      source:
        '接收方：' + selected.name + (kind === 'followup' ? '（原聊窗）' : '（新聊窗）') +
        '\n来源：' + frozen.windows.map((w) => w.botName + ' · ' + w.chatId.slice(-8) + ' · ' + w.messages.length + ' 条' + pickText(w)).join('；') +
        '\n共 ' + frozen.lines.length + ' 条，' +
        (batches.length > 1 ? batches.length + ' 段加汇总，至少发送 ' + sends + ' 次' : '发送 1 次') +
        (kind === 'changes' ? '\n同时发送主线标题和已保存正文' + (cut.some((c) => c.startsWith('已保存')) ? '（仅开头部分）' : '') : '') +
        (kind === 'first' ? '\n同时发送主线标题' : '') +
        (branch
          ? '\n同时发送节点路径标题、分叉任务说明' + (parentBody ? '和父节点已保存正文' : '') + '。不附带树内其他结论' +
            (kind === 'followup' ? '\n执行 Bot 在原聊窗里仍看得到自己的旧对话。本机会读取原窗来定位本轮回复，发送时不额外附带旧对话' : '') +
            '\n回复后，本机 AI（如已启用）会读取本轮材料和本轮回复来提炼候选'
          : '') +
        (gaps.length ? '\n缺口：' + gaps.join('；') : ''),
      bot: selected.name,
      agent: selected.agent,
      botId: selected.id,
      withChat: true
    }
  }

  async function snapshot(
    tree: MindTree,
    doc: PlanDoc,
    withChat: boolean,
    botId: string,
    request: string,
    summary: boolean
  ): Promise<Snapshot> {
    if (summary && (withChat || !doc.markdown.trim())) throw new Error('摘要仅可使用已保存的非空正文。')
    const selected = await usableBot(botId)
    let history
    let title = ''
    const root = tree.nodes[tree.rootId]
    const chatId = normalizeChatId(tree.rootChatId || root.chatId || '')
    const owner = tree.rootBotName || root.botName
    if (!doc.markdown.trim()) {
      const origin = await original(tree)
      const h = await full(origin.id)
      const hash = historyHash(origin, h)
      const batches = splitHistory(h)
      const round = { batches, index: 0, notes: [], done: 0, token: request, gaps: h.gaps, level: 1 }
      const signature = crypto
        .createHash('sha256')
        .update(JSON.stringify([origin, tree.title, doc, selected.id, selected.name, selected.agent, hash]))
        .digest('hex')
      return {
        kind: 'first',
        cutoff: now(),
        windows: [
          {
            tag: '', botId: await botIdOf(origin.owner), botName: origin.owner, chatId: origin.id, chatTitle: origin.title,
            ranges: [{
              mode: 'all', count: h.messages.length, first: h.messages[0]?.at, last: h.messages.at(-1)?.at,
              gaps: h.gaps, completeness: h.gaps.length ? 'gaps' : 'full'
            }],
            messages: h.messages.map((m) => markOf({ ...m, key: m.id ?? 'at:' + JSON.stringify([m.at ?? null, m.role, m.text]) }))
          }
        ],
        round,
        historyHash: hash,
        signature,
        bot: selected.name,
        agent: selected.agent,
        botId,
        withChat: true,
        material: { mode: 'changes', title: tree.title, limited: false, excluded: h.excluded, evidence: [] },
        prompt: rebuildPrompt(request, tree.title, h.gaps, batches, 0),
        source:
          owner +
          ' · ' +
          chatId.slice(-8) +
          ' · 主线标题及本地文字 ' +
          h.messages.length +
          ' 条 · ' +
          batches.length +
          ' 段' +
          (batches.length > 1 ? '及后续汇总' : '') +
          ' · ' +
          (h.gaps.join('、') || '本地可见文字完整') +
          ' → ' +
          selected.name
      }
    }
    if (!summary && !withChat) throw new Error('增量建议需要原窗近期消息，请明确勾选后再发送。')
    if (withChat) {
      title = (await original(tree)).title
      if (!cli.readChatHistory) throw new Error('无法读取近期消息。')
      history = await cli.readChatHistory(chatId, { limit: 40, verbatim: true })
    }
    const material = planMaterial(tree, doc, history, summary)
    const prompt = planPrompt(material, request)
    const source = [
      selected.name + ' · ' + (selected.agent || 'Orca Bot'),
      summary ? '仅正文 → 卡片摘要' : '标题',
      doc.markdown.trim()
        ? '已保存正文 · ' + material.evidence.filter((e) => e.role === 'document').length + ' 段'
        : '缺少正文',
      withChat
        ? owner +
          ' 主聊窗 ' +
          chatId.slice(-8) +
          ' · 最近 ' +
          material.evidence.filter((x) => x.role !== 'document').length +
          ' 条消息'
        : '未引用聊天',
      material.limited ? '材料有截断，可能缺少历史或正文' : '所取材料未截断',
      '过滤 ' + material.excluded + ' 条'
    ]
      .filter(Boolean)
      .join(' / ')
    const signature = crypto
      .createHash('sha256')
      .update(
        JSON.stringify([
          tree.id,
          tree.rootId,
          tree.title,
          doc.revision,
          doc.markdown,
          owner,
          chatId,
          selected.id,
          selected.name,
          selected.agent,
          prompt
        ])
      )
      .digest('hex')
    const recent = material.evidence.filter((e) => e.role !== 'document')
    const windows: EvidenceWindow[] = withChat
      ? [{
          tag: '', botId: await botIdOf(owner), botName: owner!, chatId, chatTitle: title,
          ranges: [{ mode: 'recent', count: recent.length, gaps: material.limited ? ['近期消息有截断'] : [], completeness: 'unknown' }],
          messages: recent.map((m) => markOf({ key: 'at:' + m.id, role: m.role, text: m.text }))
        }]
      : []
    return {
      kind: summary ? 'summary' : 'changes', cutoff: now(), windows,
      material, signature, prompt, source, bot: selected.name, agent: selected.agent, botId, withChat
    }
  }
  async function botIdOf(name?: string) {
    const own = (await cli.listBots()).filter((b) => b.name === name)
    return own.length === 1 ? own[0].id : ''
  }

  function requireLocal() {
    if (process.env.ORCA_PAIRING_CODE || (process.env.ORCA_ENVIRONMENT && process.env.ORCA_ENVIRONMENT !== 'local'))
      throw new Error('方案提炼仅支持本机 Orca。')
  }

  function evidenceFor(job: Job, tree: MindTree, node: MindNode, doc: PlanDoc): Run {
    const text = node.id === tree.rootId ? doc.markdown : node.conclusion.trim()
    return {
      id: crypto.randomUUID(),
      nodeId: node.id,
      kind: job.kind,
      startedAt: job.startedAt,
      cutoff: job.cutoff,
      bot: { id: job.botId, name: job.bot, ...(job.agent ? { agent: job.agent } : {}) },
      chats: [...job.chats],
      segments: job.sends,
      prompt: PROMPT_VERSION,
      ...(job.frozen ? { selectionRevision: job.selectionRevision } : {}),
      ...(job.parentBody && node.parentId ? { parent: { nodeId: node.parentId, hash: sha(job.parentBody) } } : {}),
      base: { ...(node.id === tree.rootId ? { revision: doc.revision } : {}), hash: sha(text) },
      windows: job.windows
    }
  }

  /** Why the stored state no longer matches what the run was sent with. Empty if it does. */
  function outdated(node: MindNode, store: Awaited<ReturnType<ContextStore['load']>>, run: Run): string {
    if (run.cancelled || (run.request && revoked.has(run.request))) return '本轮已取消，结果未写入。'
    if ((store.nodes[node.id]?.revision ?? 0) !== run.selectionRevision)
      return '来源选择在派发后已变化，旧结果未写入，请重新派发。'
    if ((node.botId && node.botId !== run.bot.id) || normalizeChatId(node.chatId ?? '') !== run.chats.at(-1))
      return '执行 Bot 或子聊窗已变化，旧结果未写入，请重新派发。'
    if (sha(node.conclusion.trim()) !== run.base.hash) return '正文在派发后已修改，旧结果未写入，请重新派发。'
    const task = taskOf(node)
    if (!run.task || run.task.title !== task.title || run.task.prompt !== task.prompt || (run.task.role ?? task.role) !== task.role)
      return '节点标题、类型或任务说明在派发后已修改，旧结果未写入，请重新派发。'
    return ''
  }

  /** The saved text of a node, paragraph by paragraph, with what is known about each. */
  function markedText(tree: MindTree, node: MindNode, doc: StoredDoc, store: Awaited<ReturnType<ContextStore['load']>>): { list: Marked[]; runs: Run[] } {
    if (node.id === tree.rootId) return { list: withMarks(doc.markdown, doc.marks, doc.marked), runs: doc.evidence ?? [] }
    const runs = (node.evidenceIds ?? []).flatMap((id) => store.runs[id] ?? [])
    const latest = runs.at(-1)
    const texts = splitParagraphs(node.conclusion).map((p) => p.text)
    // Derived from the adopted record each time, so no way of saving a tree can part text and evidence.
    if (latest?.paragraphs) {
      const marks = follow(latest.paragraphs, texts)
      return { list: texts.map((text, i) => ({ text, mark: marks[i] })), runs }
    }
    const batch = Boolean(latest) && latest!.result?.hash === sha(node.conclusion.trim())
    return { list: texts.map((text) => ({ text, mark: isHeading(text) ? { kind: 'heading' } : { kind: batch ? 'batch' : 'unrecorded' } })), runs }
  }

  /** Metadata only. Opening a node never reads a chat. */
  async function describe({ tree, node, doc, selection }: Awaited<ReturnType<typeof load>>) {
    const store = await context.load(tree)
    const root = node.id === tree.rootId
    const runs = root
      ? doc.evidence ?? []
      : (node.evidenceIds ?? []).map((id) => store.runs[id]).filter((run): run is Run => Boolean(run))
    const text = root ? doc.markdown : node.conclusion.trim()
    const latest = runs.filter((r) => r.kind !== 'summary').at(-1)
    const waiting = node.contextRunId ? store.runs[node.contextRunId] : undefined
    const { list } = markedText(tree, node, doc, store)
    return {
      selection: publicSelection(selection),
      paragraphs: publicParagraphs(list, runs),
      parent: node.parentId
        ? { title: tree.nodes[node.parentId]?.title ?? '', chars: parentText(tree, node, doc).length }
        : null,
      evidence: runs.map(publicEvidence),
      // A dispatch without an adopted result is shown, but is not evidence.
      waiting: waiting && !waiting.cancelled && !runs.some((r) => r.run === waiting.id)
        ? {
            ...publicEvidence(waiting), outdated: outdated(node, store, waiting),
            paragraphs: publicParagraphs(waitingText(waiting), [waiting])
          }
        : null,
      unrecorded: Boolean(text.trim()) && !latest,
      earlierUnrecorded: Boolean(latest) && runs[0].base.hash !== sha(''),
      modified: Boolean(latest) && latest!.result?.hash !== sha(text)
    }
  }

  /** A candidate of an abandoned or replaced run is only misleading. */
  const dropCandidate = (treeId: string, nodeId: string) =>
    serialize(async () => {
      const tree = await getTree(treeId)
      const runId = tree?.nodes[nodeId]?.distillMeta?.pendingRunId
      if (tree && runId) await host.saveTree?.(clearCandidate(tree, nodeId, runId, now()))
    })

  async function handle(input: Input): Promise<Answer> {
    if (input.action === 'cancel' && typeof input.request === 'string') {
      revoked.add(input.request)
      storage.bump()
    }
    if (input.action === 'draft') {
      requireLocal()
      const sources = await context.normalize(input.sources)
      return { sources, ...(input.inspect === true ? { inspection: await context.inspect(sources, now()) } : {}) }
    }
    if (input.action === 'open') {
      const source = { botId: String(input.botId), chatId: normalizeChatId(String(input.chatId)) }
      await cli.openChat((await context.resolve(source)).botName, source.chatId, true)
      return {}
    }
    const loaded = await load(input)
    const { tree, node, key, jobKey, doc, selection } = loaded
    const branch = node.id !== tree.rootId
    const action = input.action
    if (action !== 'read' && action !== 'save' && action !== 'cancel' && action !== 'context') requireLocal()
    if (branch && !['context', 'sources', 'inspect', 'audit', 'quote', 'messages', 'message', 'pick', 'prepare', 'send', 'result', 'retry', 'cancel'].includes(String(action)))
      throw new Error('该操作仅用于主线。')
    if (action === 'read') return { doc: clientDoc(doc) }
    if (action === 'context') return { context: await describe(loaded) }
    if (action === 'messages' || action === 'message') {
      const source = selection.sources.find((s) => s.id === input.sourceId)
      if (!source) throw new ContextError('这个来源已移除或更换，请刷新。', 'STALE')
      return action === 'message'
        ? { message: await context.readMessage(source, input.key) }
        : { messages: await context.listMessages(source, input) }
    }
    if (action === 'sources' || action === 'pick') {
      if (action === 'pick') {
        if (input.selectionRevision !== selection.revision) throw new ContextError('来源选择已在别处修改，请刷新后重试。', 'STALE')
        if (!selection.sources.some((s) => s.id === input.sourceId)) throw new ContextError('这个来源已移除或更换，请刷新。', 'STALE')
      }
      const sources = action === 'pick'
        ? await Promise.all(selection.sources.map((s) => (s.id === input.sourceId ? context.pickMessages(s, input, now()) : s)))
        : await context.normalize(input.sources, selection.sources)
      await load(input)
      const saved = await context.save(tree, node.id, input.selectionRevision, sources, branch && (action === 'pick' ? selection.includeParent : input.includeParent === true))
      // Any running execution, and any candidate, was built from the previous choice.
      jobs.delete(jobKey)
      if (branch) await dropCandidate(tree.id, node.id)
      return { selection: publicSelection(saved) }
    }
    if (action === 'inspect') return { inspection: await context.inspect(selection.sources, now()) }
    if (action === 'audit') {
      const store = await context.load(tree)
      if (input.paragraphs === true) {
        const { list: saved, runs } = markedText(tree, node, doc, store)
        const list = saved.map((one) => ({ text: one.text, mark: shown(one) }))
        const all = list.flatMap(({ mark }) => mark.cites ?? [])
        const missing = { windows: [] } as unknown as Run
        const states = await context.auditCites(all.map((c) => ({ run: runs.find((r) => r.id === c.run) ?? missing, ref: c.ref, mark: c.mark })))
        let at = 0
        return {
          paragraphs: list.map(({ text, mark }) => {
            const cites = (mark.cites ?? []).map((c) => ({ run: c.run, ref: c.ref, ...states[at++] }))
            const has = (state: string) => cites.some((c) => c.state === state)
            // Linked messages can all be there while the text still names others.
            const state = has('invalid') ? 'invalid' : has('unreadable') ? 'unreadable' : mark.loose ? 'unlinked' : cites.length ? 'ok' : 'none'
            return { key: mark.id ?? textPrint(text), state, ...(mark.loose ? { loose: mark.loose } : {}), cites }
          })
        }
      }
      if (input.id === undefined) {
        // Without an id: the dispatch still waiting for adoption, if there is one.
        const waiting = node.contextRunId ? store.runs[node.contextRunId] : undefined
        return { audit: waiting ? await context.audit(waiting) : [] }
      }
      const run = branch ? store.runs[String(input.id)] : doc.evidence?.find((r) => r.id === input.id)
      if (!run || run.nodeId !== node.id) throw new Error('找不到这次提炼的依据记录。')
      return { audit: await context.audit(run) }
    }
    if (action === 'quote') {
      const store = await context.load(tree)
      const waiting = node.contextRunId ? store.runs[node.contextRunId] : undefined
      const { list, runs } = input.waiting === true && waiting
        ? { list: waitingText(waiting), runs: [waiting] }
        : markedText(tree, node, doc, store)
      const mark = list.find(({ mark }) => mark.id === input.paragraph && mark.said)?.mark
      const cite = mark?.cites?.find((c) => c.ref === mark.said!.ref)
      const run = runs.find((r) => r.id === cite?.run)
      if (!mark || !cite || !run) throw new ContextError('这一段没有记录用户原话。', 'STALE')
      return { quote: await context.readQuote(run, cite.ref, cite.mark, mark.said!) }
    }
    if (action === 'origin') {
      const origin = await original(tree)
      const history = await full(origin.id)
      return {
        origin: {
          ...origin,
          ...coverage(history),
          hash: historyHash(origin, history),
          segments: splitHistory(history).length
        }
      }
    }
    for (const [id, job] of jobs) if (job.expires <= now()) jobs.delete(id)
    if (action === 'cancel') {
      if (typeof input.request !== 'string') return { cancelled: true }
      if (jobs.get(jobKey)?.request === input.request) jobs.delete(jobKey)
      // Already dispatched: the reply may still arrive, but it is no longer wanted.
      await serialize(async () => {
        const live = await getTree(tree.id)
        const runId = live?.nodes[node.id]?.contextRunId
        const store = live && (await context.load(live))
        const run = runId ? store?.runs[runId] : undefined
        if (!live || !store || run?.request !== input.request) return
        if (Object.values(store.runs).some((r) => r.run === runId)) return
        run!.cancelled = true
        await context.writeLocked(live, store)
        const cleared = clearCandidate(live, node.id, runId, now())
        const { lastSaid: _s, lastAsked: _a, ...rest } = cleared.nodes[node.id]
        await host.saveTree?.({ ...cleared, nodes: { ...cleared.nodes, [node.id]: rest } })
      })
      return { cancelled: true }
    }
    if (action === 'prepare') {
      const sourced = selection.sources.length > 0 && input.summaryOnly !== true
      if (branch && !sourced) throw new Error('请先添加参考来源。')
      // A page that shows sources must not fall through to the default binding either.
      const claims = input.summaryOnly !== true && (input.selectionRevision !== undefined || input.selectionPrint !== undefined)
      if (sourced || claims) checkShown(selection, input)
      if (!sourced && !doc.markdown.trim() && input.summaryOnly !== true && !input.historyHash)
        throw new Error('请先读取并核对主线原窗的历史范围。')
      const request = crypto.randomUUID()
      const startedAt = now()
      const snap = sourced
        ? await sourcedSnapshot(loaded, input, request)
        : await snapshot(tree, doc, input.withChat === true, String(input.botId), request, input.summaryOnly === true)
      if (!sourced && snap.round && input.historyHash !== snap.historyHash)
        throw new Error('历史已变化，请重新读取并核对范围。')
      if (jobs.size >= 32 && !jobs.has(jobKey)) throw new Error('同时提炼过多，请稍后重试。')
      // Under the lock no choice can be saved between this check and the registered job.
      await serialize(async () => {
        if (sourced || claims) checkShown((await load(input)).selection, input)
        jobs.set(jobKey, {
          ...snap, nodeId: node.id, startedAt, sends: 0, chats: [], selectionRevision: selection.revision, selectionPrint: printOf(selection),
          binding: loaded.binding, request, expires: now() + 15 * 60_000
        })
      })
      return { request, source: snap.source, segments: snap.round?.batches.length ?? 1 }
    }

    const job = jobs.get(jobKey)
    let recheck: (() => Promise<void>) | undefined
    if (action !== 'save') {
      if (!job || job.request !== input.request) throw new Error('候选已失效，请重新提炼。')
      if (job.frozen && (action === 'send' || action === 'retry'))
        await serialize(async () => {
          const current = await load(input)
          checkShown(current.selection, input)
          if (job.selectionPrint !== input.selectionPrint) throw new ContextError(UNSEEN, 'STALE')
        })
      const checkBinding = async () => {
        const current = await load(input)
        if (
          current.jobKey !== jobKey ||
          job.binding !== current.binding ||
          jobs.get(jobKey) !== job ||
          (job.frozen && printOf(current.selection) !== job.selectionPrint) ||
          revoked.has(job.request) ||
          job.expires <= now()
        )
          throw new Error(stale)
        return current
      }
      const checkBot = async () => {
        const bots = (await cli.listBots()).filter((b) => b.name === job.bot)
        if (bots.length !== 1 || bots[0].paused || bots[0].id !== job.botId || bots[0].agent !== job.agent)
          throw new Error(stale)
      }
      // Runs before every segment, retry, summary, dispatch and adoption. A cached
      // note or candidate never skips it.
      const verify = async (passes = 1) => {
        const current = await checkBinding()
        if (job.frozen) {
          try {
            await checkBot()
            if (job.kind === 'followup') await followUpTarget(current.node, { id: job.botId, name: job.bot })
            // The second pass sees a chat that changed while a later one was being read.
            for (let i = 0; i < passes; i++) await context.check(job)
            await checkBot()
            await checkBinding()
          } catch (error) {
            // Drop the cached text. The user has to select or run again.
            if (jobs.get(jobKey) === job) jobs.delete(jobKey)
            throw error
          }
          return
        }
        const fresh = await snapshot(
          current.tree,
          current.doc,
          job.withChat,
          job.botId,
          job.request,
          job.material.mode === 'summary'
        )
        if (job.signature !== fresh.signature) throw new Error(stale)
        await checkBinding()
      }
      recheck = verify
      if (action === 'adopt') await verify()
      // The CLI lists chats and writes a file first, so everything is checked again
      // at the last moment. Only the time inside the external command stays uncovered.
      const beforeSend = async () => {
        const { confirm } = await settle(async () => {
          await checkBot()
          await verify(2)
        })
        return () => {
          confirm()
          if (jobs.get(jobKey) !== job) throw new ContextError(stale, 'STALE')
          job.reached = true
        }
      }
      const current = async () => {
        const state = await load(input).catch(() => undefined)
        return state && jobs.get(jobKey) === job && state.binding === job.binding && job.expires > now() ? state : undefined
      }
      const attempt = async <T>(run: () => Promise<T>): Promise<T> => {
        job.reached = job.failed = false
        try {
          await verify()
          const result = await run()
          job.sends++
          return result
        } catch (error) {
          job.failed = !job.reached
          if (job.failed && jobs.get(jobKey) === job && error instanceof Error) Object.assign(error, { code: 'RETRY' })
          throw error
        }
      }
      const send = async (token: string, prompt: string) => {
        job.chatId = undefined
        return attempt(async () => {
          if (!cli.sendPlanChat) throw new Error('提炼接口不可用。')
          const { chatId, messageId } = await cli.sendPlanChat(job.bot, PLAN_SUBJECT + ' ' + token, prompt, beforeSend)
          if (
            !isValidChatId(chatId) ||
            Object.values(tree.nodes).some((n) => n.chatId && normalizeChatId(n.chatId) === chatId) ||
            normalizeChatId(tree.rootChatId || '') === chatId
          )
            throw new Error('独立聊窗校验失败。')
          // Cancelled or changed while the CLI was running: the reply is not awaited.
          if (job.frozen) await verify()
          else await checkBinding()
          job.chatId = chatId
          job.messageId = messageId
          job.chats.push(chatId)
          return chatId
        })
      }
      const dispatch = (round: Round) =>
        attempt(async (): Promise<Answer> => {
          if (!host.dispatch || !job.frozen) throw new Error('派发接口不可用。')
          const run: Run = {
            ...evidenceFor(job, tree, node, doc), request: job.request, refs: batchRefs(round.batches[0]), anchor: {},
            task: taskOf(node)
          }
          run.segments++
          const chat = job.kind === 'followup' ? normalizeChatId(node.chatId!) : ''
          const mark = async () => (chat ? await context.lastKey(chat) : '')
          run.anchor!.after = await mark()
          // Written first, so the node never points at a missing record.
          await context.putRun(tree, run, node.contextRunId)
          // A round sent into a chat stays marked even if it is cancelled or the plugin restarts.
          let takeBack = await context.openRound(tree, run, chat, now())
          const discard = async () => {
            await context.dropRun(tree, run.id).catch(() => undefined)
            if (!job.reached) await takeBack()
          }
          let sent
          try {
            sent = await host.dispatch({
              treeId: tree.id,
              nodeId: node.id,
              bot: job.bot,
              instruction: job.instruction,
              runId: run.id,
              context: {
                section: dispatchContextSection(run.id, round.gaps, job.frozen.legend, round.batches[0]),
                parentBody: job.parentBody
              },
              beforeSend: async () => {
                if (chat) {
                  await followUpTarget(node, { id: job.botId, name: job.bot }, true)
                  const after = await mark()
                  if (after !== run.anchor!.after) {
                    await takeBack()
                    run.anchor!.after = after
                    takeBack = await context.openRound(tree, run, chat, now())
                  }
                }
                return beforeSend()
              },
              afterSend: async () =>
                jobs.get(jobKey) !== job ? '本次派发已取消。' : verify().then(() => undefined, (error) => error.message as string),
              async commit({ chatId, messageId }) {
                if (!(await current())) return false
                const store = await context.load(tree)
                if (!store.runs[run.id]) return false
                store.runs[run.id] = { ...run, chats: [...run.chats, chatId], anchor: { ...run.anchor, ...(messageId ? { messageId } : {}) } }
                store.rounds = { ...store.rounds, [node.id]: { runId: run.id, chatId, after: run.anchor!.after!, at: now() } }
                await context.writeLocked(tree, store)
                return true
              }
            })
          } catch (error) {
            await discard()
            throw error
          }
          if (!sent.ok || sent.cancelled) await discard()
          if (!sent.ok) throw new Error(sent.error || '派发失败。')
          jobs.delete(jobKey)
          if (sent.cancelled)
            return { cancelled: true, chatId: sent.chatId, progress: '消息已发出，无法撤回。' + sent.cancelled + ' 回复不会被提炼或采用。' }
          return { dispatched: true, chatId: sent.chatId, progress: '已派发' }
        })
      const step = async () => {
        const r = job.round
        if (!r) return { chatId: await send(job.request, job.prompt), progress: '等待 Bot 回复' }
        const final = r.batches.length === 1
        if (final && isDispatch(job.kind)) return dispatch(r)
        const prompt =
          final && job.kind === 'changes'
            ? sourcedChangesPrompt(r.token, job.material, r.gaps, job.frozen!.legend, r.batches[0])
            : rebuildPrompt(r.token, job.material.title, r.gaps, r.batches, r.index, job.frozen?.legend)
        return { chatId: await send(r.token, prompt), progress: progress(r) }
      }
      if (action === 'send') {
        if (job.sent || !cli.sendPlanChat) throw new Error('请求已发出或接口不可用，请检查独立聊窗。')
        if (job.expires <= now()) throw new Error('本次请求已过期。')
        job.sent = true
        return step()
      }
      if (action === 'retry') {
        if (!job.sent || !job.failed || job.reading) throw new Error('当前步骤无需重试，或发送结果未知，请先检查独立聊窗。')
        job.reading = true
        try {
          // A new token makes a late reply to the failed attempt invalid.
          if (job.round) job.round.token = crypto.randomUUID()
          job.expires = now() + 15 * 60_000
          return await step()
        } finally {
          job.reading = false
        }
      }
      if (action === 'result') {
        if (job.binding !== loaded.binding) throw new Error(stale)
        if (job.candidate) {
          if (job.frozen) await verify()
          return { candidate: job.candidate, ...candidateCites(job) }
        }
        if (!job.chatId || !cli.readChatHistory) throw new Error('未确认提炼会话。')
        if (job.reading) return { pending: true }
        job.reading = true
        const unusable = (message: string) => {
          job.failed = true
          return new ContextError(message, 'RETRY')
        }
        try {
          const chat = (await cli.listChats(job.bot, true)).find((c) => c.id === job.chatId)
          if (!chat || chat.home || !isPlanChat(chat)) throw new Error('找不到独立聊窗，请核对 Bot。')
          if (chat.lastTurn?.state !== 'settled') return { pending: true }
          if (chat.lastTurn.outcome !== 'success') throw unusable('Bot 未成功完成，请检查独立聊窗后重试。')
          const history = await cli.readChatHistory(job.chatId, { limit: 20, verbatim: true })
          const reply = history.messages.filter((m) => m.role === 'assistant').at(-1)
          if (history.state === 'working') return { pending: true }
          if (job.frozen) await verify()
          const raw =
            !reply || reply.text.trim() === 'NO_REPLY'
              ? job.messageId
                ? await cli.readPlanAnswer?.(job.chatId, job.messageId)
                : undefined
              : reply.text
          if (!raw) throw unusable('Bot 未返回可核验的正文，请检查独立聊窗后重新读取。')
          const r = job.round
          const final = !r || r.batches.length === 1
          const lines = job.frozen?.lines ?? []
          const about = { material: lines.map((l) => l.ref), literal: () => lines.map((l) => l.text), lines }
          let notes: Note[] = []
          try {
            if (final && job.kind !== 'first')
              job.candidate = parsePlanReply(
                raw,
                r?.token ?? job.request,
                // Quotes are checked against the frozen messages, never against notes.
                job.frozen
                  ? {
                      ...job.material,
                      evidence: [
                        ...job.material.evidence,
                        ...job.frozen.lines.map((l) => ({ id: l.ref, role: l.role, text: l.text }))
                      ]
                    }
                  : job.material,
                doc.summary,
                job.frozen ? { ...about, allowed: batchRefs(r!.batches[0]) } : undefined
              )
            else {
              const parsed = job.frozen
                ? parseSourced(raw, r!.token, final, r!.batches[r!.index], about)
                : { text: parseRebuild(raw, r!.token, final), notes: [] as Note[], paragraphs: undefined }
              notes = job.frozen ? parsed.notes : [parsed.text]
              if (final) job.candidate = [{ ...firstCandidate(parsed.text, r!.gaps), ...(parsed.paragraphs ? { paragraphs: parsed.paragraphs.map((p) => ({ ...p, id: newId() })) } : {}) }]
            }
          } catch (error) {
            job.candidate = undefined
            throw unusable(error instanceof Error ? error.message : String(error))
          }
          if (r && !final) {
            const all = [...r.notes, ...notes]
            const done = r.done + 1
            const next = done === r.batches.length
            job.round = {
              batches: next ? groupNotes(all, r.batches.length) : r.batches,
              index: next ? 0 : done,
              notes: next ? [] : all,
              done: next ? 0 : done,
              token: crypto.randomUUID(),
              gaps: r.gaps,
              level: r.level + Number(next)
            }
            job.expires = now() + 15 * 60_000
            return { pending: true, ...(await step()) }
          }
          if (jobs.get(jobKey) !== job) throw new Error(stale)
          return { candidate: job.candidate, ...candidateCites(job) }
        } finally {
          job.reading = false
        }
      }
      if (action !== 'adopt' || !job.candidate) throw new Error('候选校验失败。')
    }
    const adoption = action === 'adopt' ? readAdoption(job!, input.selected) : undefined
    const { markdown, summary } =
      adoption
        ? applyChanges(doc, adoption.changes, adoption.selected)
        : { markdown: input.markdown, summary: input.summary ?? doc.summary }
    if (summary !== undefined && (typeof summary !== 'string' || summary.length > 120 || /[\r\n]/.test(summary)))
      throw new Error('卡片摘要须为 120 字以内的单行文本。')
    if (typeof markdown !== 'string' || markdown.length > 60000)
      throw new Error('正文须为 60000 字符以内的 Markdown。')
    return serialize(async () => {
      const current = await load(input)
      if (
        key !== current.key ||
        current.doc.markdown !== doc.markdown ||
        current.doc.summary !== doc.summary ||
        (action === 'adopt' &&
          (!job || jobs.get(jobKey) !== job || job.expires <= now() || job.binding !== current.binding))
      )
        throw new Error(stale)
      if (action === 'adopt' && job?.frozen) await recheck!()
      if (action === 'adopt' && jobs.get(jobKey) !== job) throw new Error(stale)
      const evidence = [...(current.doc.evidence ?? [])]
      const before = withMarks(current.doc.markdown, current.doc.marks, current.doc.marked)
      const texts = splitParagraphs(markdown).map((p) => p.text)
      let marks = action === 'adopt' ? undefined : follow(before, texts)
      if (adoption && job) {
        const picked = adoption.selected as { index: number; text: string }[]
        const base = evidenceFor(job, tree, node, doc)
        marks = marksAfter(job, adoption, base.id, before, texts)
        evidence.push({
          ...base,
          adoptedAt: now(),
          result: { revision: doc.revision + 1, hash: sha(markdown) },
          ...(picked.some((row) => row.text.trim() !== job.candidate![row.index].text.trim()) ? { edited: true } : {}),
          ...(evidence.length ? { prev: evidence.at(-1)!.id } : {})
        })
      }
      // Text and its sources are one value, so they can only change together.
      const next: StoredDoc = {
        revision: doc.revision + 1,
        markdown,
        ...(summary !== undefined ? { summary } : {}),
        ...(action === 'adopt' && job ? { source: job.source.replaceAll('\n', ' · ') + ' · ' + job.chatId } : {}),
        ...(evidence.length ? { evidence } : {}),
        ...(texts.length ? { marks, marked: textPrint(markdown) } : {})
      }
      await storage.set(key, JSON.parse(JSON.stringify(next)))
      jobs.delete(jobKey)
      return { doc: clientDoc(next) }
    })
  }

  /** Messages behind the numbers of a candidate, for the screen it is judged on. */
  function candidateCites(job: Job): { cites?: PublicCite[] } {
    if (!job.frozen || !job.candidate) return {}
    const refs = [...new Set(job.candidate.flatMap((c) => [...(c.refs ?? []), ...(c.paragraphs ?? []).flatMap((p) => p.refs)]))]
    return { cites: refs.map((ref) => publicCite(job.windows, citeOf(job, '', ref)!)) }
  }
  const citeOf = (job: Job, run: string, ref: string): Cite | undefined => {
    const line = job.frozen!.lines.find((l) => l.ref === ref)
    return line && { run, ref, mark: markOf(line) }
  }
  /**
   * What the user took. For a first text the page names the paragraphs it kept by id, with new
   * words where they were changed. Without ids only the text is known, and paragraphs with the
   * same words cannot be told apart.
   */
  function readAdoption(job: Job, selected: unknown): Adoption {
    const invalid = () => new Error('勾选或候选校验失败，请逐项确认。')
    const taken = new Map<number, Marked[]>()
    const mark = (p: DraftParagraph): ParagraphMark => (job.frozen ? markFor(p, (ref) => citeOf(job, '', ref)) : { kind: 'batch' })
    const changes = [...job.candidate!]
    if (!Array.isArray(selected)) return { changes, selected, taken }
    const rows = selected.map((row) => {
      const change = changes[row?.index]
      const all = change?.paragraphs
      if (!change) return row
      if (all && change.target === 'FIRST') {
        const drafted = all.map((p): Marked => ({ text: p.text, mark: mark(p) }))
        const lead = splitParagraphs(change.text).slice(0, -all.length).map((p): Marked => ({ text: p.text, mark: { kind: 'note' } }))
        // Older pages name positions instead, which is just as definite.
        const parts = row.parts ?? (row.text === undefined && Array.isArray(row.keep) ? row.keep.map((i: unknown) => ({ id: all[i as number]?.id })) : undefined)
        if (parts === undefined) {
          if (typeof row.text !== 'string') return row
          const texts = splitParagraphs(row.text.trim()).map((p) => p.text)
          const marks = follow([...lead, ...drafted], texts)
          taken.set(row.index, texts.map((text, i) => ({ text, mark: marks[i] })))
          return row
        }
        if (row.text !== undefined || !Array.isArray(parts) || !parts.length || new Set(parts.map((p) => p?.id)).size !== parts.length) throw invalid()
        const kept = parts.map((part) => {
          const at = all.findIndex((p) => p.id === part?.id)
          if (at < 0 || (part.text !== undefined && (typeof part.text !== 'string' || !part.text.trim()))) throw invalid()
          return { at, text: part.text as string | undefined }
        }).sort((a, b) => a.at - b.at)
        const own = kept.flatMap(({ at, text }): Marked[] => {
          if (text === undefined || normal(text) === normal(all[at].text)) return [drafted[at]]
          // The user's words. The evidence stays for reference, with this paragraph only.
          const { id: _, ...from } = drafted[at].mark
          return splitParagraphs(normal(text)).map((p) => ({
            text: p.text, mark: from.kind === 'cited' ? { ...from, kind: 'edited', id: newId() } : { kind: 'manual' }
          }))
        })
        const list = [...lead, ...own]
        taken.set(row.index, list)
        return { index: row.index, confirmed: row.confirmed, text: list.map((m) => m.text).join('\n\n') }
      }
      // A new paragraph starts with its category. The user's own words may no longer carry it.
      if (change.target === 'NEW' && change.status === '决策' && job.frozen && typeof row.text === 'string' && row.text.trim() !== change.text.trim() &&
          looseIn(row.text, change.refs ?? []).length)
        changes[row.index] = { ...change, status: '待核实', said: undefined }
      return row
    })
    return { changes, selected: rows, taken }
  }
  /** Marks of the text that results from an adoption. Only what was adopted brings evidence. */
  function marksAfter(job: Job, { changes, selected, taken }: Adoption, run: string, before: Marked[], texts: string[]): ParagraphMark[] {
    const picked = selected as { index: number; text: string }[]
    const unfit = () => new Error('段落与依据无法对应，未写入。请放弃本次候选后重试。')
    if (changes[picked[0].index].target === 'CARD') return before.map((b) => b.mark)
    // The record of this adoption gets its id now. Until here the evidence had none.
    const ours = (mark: ParagraphMark): ParagraphMark => ({ ...mark, id: mark.id ?? newId(), ...(mark.cites ? { cites: mark.cites.map((c) => ({ ...c, run })) } : {}) })
    const mark = (p: DraftParagraph): ParagraphMark => (job.frozen ? markFor(p, (ref) => citeOf(job, run, ref)) : { kind: 'batch' })
    const first = picked.find((p) => changes[p.index].target === 'FIRST')
    if (first) {
      const list = taken.get(first.index)
      if (!list) return follow(splitParagraphs(changes[first.index].text).map((p) => ({ text: p.text, mark: { kind: 'batch' } })), texts)
      if (list.length !== texts.length || list.some((m, i) => normal(m.text) !== normal(texts[i]))) throw unfit()
      return list.map((m) => ours(m.mark))
    }
    const next = before.map((b) => b.mark)
    const added: ParagraphMark[] = []
    // In the order the text was put together, not the order they were ticked.
    for (const { index, text } of [...picked].sort((a, b) => a.index - b.index)) {
      const c = changes[index]
      const whole = c.target === 'NEW' ? '【' + c.status + '】' + c.text : c.text
      const own = mark({ text: whole, status: c.status, refs: c.refs ?? [], why: c.why, said: c.said })
      const made: ParagraphMark = text.trim() === c.text.trim() ? own : job.frozen ? { ...own, kind: 'edited' } : { kind: 'manual' }
      if (c.target === 'NEW') added.push(ours(made))
      else next[Number(c.target.slice(1)) - 1] = ours(made)
    }
    const all = [...next, ...added]
    if (all.length !== texts.length) throw unfit()
    return texts.map((text, i) => (isHeading(text) ? { kind: 'heading', id: all[i].id ?? newId() } : { ...all[i], id: all[i].id ?? newId() }))
  }

  /**
   * The one check behind every step after a dispatch: distillation before and after the
   * model call, staging and adoption. It follows the run id a request started with and
   * never whatever run the node has by now. The text and task are those of the dispatch.
   */
  async function checkRun(treeId: string, nodeId: string, runId: string, withReply = true) {
    requireLocal()
    const tree = await getTree(treeId)
    const node = tree?.nodes[nodeId]
    if (!tree || !node) throw new ContextError('节点已移除，结果未写入。', 'STALE')
    const store = await context.load(tree)
    const run = store.runs[runId]
    if (node.contextRunId !== runId || !run) throw new ContextError('该节点已有新的派发，旧结果已作废。', 'STALE')
    if (Object.values(store.runs).some((r) => r.run === runId))
      throw new ContextError('本轮结果已采纳。如需更新请重新派发。', 'ADOPTED')
    const why = outdated(node, store, run)
    if (why) throw new ContextError(why, 'STALE')
    if (run.parent) {
      const doc = ((await storage.get(keyFor(tree))) ?? { revision: 0, markdown: '' }) as PlanDoc
      if (node.parentId !== run.parent.nodeId || sha(parentText(tree, node, doc)) !== run.parent.hash)
        throw new ContextError('引用的父节点正文已变化，旧结果未写入，请重新派发。', 'STALE')
    }
    const bots = (await cli.listBots()).filter((b) => b.id === run.bot.id)
    if (bots.length !== 1 || bots[0].agent !== run.bot.agent)
      throw new ContextError('执行 Bot 已失联或更换，旧结果未写入。', 'STALE')
    return { tree, node, store, run, ...(await context.checkAll(run, withReply)) }
  }

  /** Whether distillation of this node must go through its run. */
  async function isSourced(tree: MindTree, nodeId: string) {
    return Boolean(tree.nodes[nodeId]?.contextRunId) || (await context.selection(tree, nodeId)).sources.length > 0
  }
  /** Nodes whose chat currently ends in a cancelled or overtaken round. */
  async function voidNodes(tree: MindTree): Promise<Set<string>> {
    const store = await context.load(tree)
    return new Set(Object.values(tree.nodes).filter((node) => context.isVoid(node, store)).map((node) => node.id))
  }
  /** Unsourced work holds this from start to end. Selecting sources in between voids it. */
  async function openLegacy(treeId: string, nodeId: string, dispatching = false): Promise<LegacyTicket> {
    const tree = await getTree(treeId)
    const ticket = {
      treeId, nodeId, startedAt: now(), body: tree?.nodes[nodeId]?.conclusion ?? '', turn: 0,
      revision: tree ? (await context.selection(tree, nodeId)).revision : 0
    }
    await checkLegacy(ticket, dispatching)
    if (!dispatching) ticket.turn = await context.takeTurn(tree!, nodeId)
    return ticket
  }
  async function checkLegacy(ticket: LegacyTicket, dispatching = false) {
    const tree = await getTree(ticket.treeId)
    const node = tree?.nodes[ticket.nodeId]
    if (!tree || !node) throw new ContextError('节点已移除，未继续。', 'STALE')
    const store = await context.load(tree)
    const selection = store.nodes[node.id] ?? { revision: 0, sources: [] }
    if (selection.sources.length)
      throw new ContextError('该节点已选择参考来源，请在节点详情的「参考上下文」中核对后派发。', 'SOURCED')
    if (selection.revision !== ticket.revision) throw new ContextError('来源选择已变化，本次结果未写入。', 'STALE')
    if (dispatching) return { node, store }
    if (node.contextRunId)
      throw new ContextError('来源已移除，上一轮派发的结果不再使用。请重新派发或手写定论。', 'STALE')
    if (context.isSealed(node, store))
      throw new ContextError('原聊窗的最近一轮派发已取消，其内容不再使用。请重新派发或手写定论。', 'VOID')
    return { node, store }
  }
  /**
   * Distillations of a node are numbered as they start. A result is only written if no later
   * one has been written. One that failed or was refused leaves no trace, so it blocks nothing.
   */
  async function applyTurnLocked(ticket: LegacyTicket) {
    const tree = await getTree(ticket.treeId)
    if (tree) await context.applyTurnLocked(tree, ticket.nodeId, ticket.turn)
  }
  /** Check an unsourced step for the last time. The result is called right before it. */
  const confirmLegacy = async (ticket: LegacyTicket, dispatching = false) =>
    (await settle(() => checkLegacy(ticket, dispatching))).confirm
  /**
   * An unsourced follow-up into a chat that has held sourced rounds. It waits for a
   * running turn, and remembers where the chat stood, so old rounds are never read again.
   */
  async function fenceFor(ticket: LegacyTicket, botName: string): Promise<string | undefined> {
    const { node, store } = await checkLegacy(ticket, true)
    const chatId = normalizeChatId(node.chatId ?? '')
    if (!node.contextRunId && !node.contextFence && store.rounds?.[node.id]?.chatId !== chatId) return undefined
    const chat = (await cli.listChats(botName, true)).find((c) => normalizeChatId(c.id) === chatId)
    if (chat?.lastTurn?.state === 'open') throw new ContextError('原聊窗正在回复，请等它完成后再续派。', 'BUSY')
    return context.lastKey(chatId)
  }
  /** Older runs end where an unsourced follow-up begins. Called with the lock held. */
  async function endRunsLocked(tree: MindTree, nodeId: string, after: string) {
    const store = await context.load(tree)
    if (context.endRounds(store, nodeId, normalizeChatId(tree.nodes[nodeId].chatId ?? ''), after).length)
      await context.writeLocked(tree, store)
  }
  async function readAfterRounds(ticket: LegacyTicket, chatId: string) {
    const { node, store } = await checkLegacy(ticket)
    return context.linesAfterRounds(node, store, chatId)
  }

  /** Distill the reply of the node's current run into a candidate. */
  async function distillRun(treeId: string, nodeId: string, auto = false) {
    const opened = await getTree(treeId)
    const runId = opened?.nodes[nodeId]?.contextRunId
    if (!runId) throw new ContextError('该节点已选择参考来源，但还没有按此派发，没有可提炼的回复。', 'NO_RUN')
    if (!host.distill || !host.saveTree) throw new Error('提炼接口不可用。')
    const turn = await context.takeTurn(opened!, nodeId)
    const { run, material: before } = await checkRun(treeId, nodeId, runId, false)
    const seen = await context.readReply(run)
    const { botName } = await context.resolve({ botId: run.bot.id, chatId: run.chats.at(-1)! })
    const chat = (await cli.listChats(botName, true)).find((c) => normalizeChatId(c.id) === run.chats.at(-1))
    if (!seen.lines.length) throw new ContextError('本轮还没有可用的文字回复。', 'WAIT')
    if (!seen.closed && chat?.lastTurn?.state === 'open') throw new ContextError('Bot 仍在回复，请稍后再提炼。', 'WAIT')
    const texts = seen.lines.map((l) => l.text)
    const literal = () => before.map((l) => l.text)
    for (const text of texts) checkText(text, { allowed: run.refs ?? [], literal })
    const fit = fitReply(texts)
    const used = seen.lines.slice(fit.dropped)
    const reply = seen.window(used, fit.dropped || fit.cut ? ['本轮回复过长，仅后部参与提炼'] : [])
    const gaps = reply.ranges[0].gaps ?? []
    if (auto && run.candidate && run.reply) {
      const same = (w: EvidenceWindow) => JSON.stringify([w.messages, w.ranges[0].gaps])
      if (same(run.reply) === same(reply)) return undefined
    }
    // Everything asynchronous ends here, settings included. Two joint reads, because a chat
    // read early in one of them can change while a later one is read.
    const last = await settle(async () => {
      const enableAi = (await host.aiEnabled?.()) ?? true
      let state = await checkRun(treeId, nodeId, runId)
      for (let i = 0; i < 2; i++) {
        if (i) state = await checkRun(treeId, nodeId, runId)
        if (state.reply!.print !== seen.print) throw new ContextError('本轮回复刚刚发生变化，请重新提炼。', 'WAIT')
      }
      return { ...state, enableAi }
    })
    const input = sourcedDistillInput(
      {
        title: run.task!.title, task: run.task!.prompt,
        gaps: [
          ...new Set(run.windows.flatMap((w) => w.ranges.flatMap((r) => (r.gaps ?? []).map((g) => w.tag + '：' + g)))),
          ...gaps.map((g) => 'R：' + g)
        ],
        sources: legendFor(rangesOf(run), tagNumber(run.windows[0].tag) - 1),
        material: [...last.value.material].sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
      },
      fit.used,
      used.map((_, i) => 'R-A' + (i + 1))
    )
    last.confirm()
    const result = await host.distill({ title: run.task!.title, prompt: input.prompt, reply: fit.used, auto, enableAi: last.value.enableAi })
    if (!result.conclusion.trim()) throw new Error(result.error || '没有得到可用的结论。')
    const paragraphs = distilled(result, run, fit.used, last.value.material)
    const conclusion = paragraphs.map((p) => p.text).join('\n\n')
    // What the numbers stand for, taken from the same reads the request was built on.
    const marks = new Map(last.value.material.map((l) => [l.ref, markOf(l)]))
    reply.messages.forEach((m, i) => marks.set('R-A' + (i + 1), m))
    // The quote itself stays in the chat. Its place there is enough to show it again.
    const cited = paragraphs.map(({ quote: _, quoteRef: _r, ...p }) => ({
      ...p, id: newId(), cites: p.refs.map((ref) => {
        const mark = marks.get(ref)
        if (!mark) throw new ContextError('段落依据 ' + ref + ' 找不到对应消息，未写入。', 'REFS')
        return { ref, mark }
      })
    }))
    const id = crypto.randomUUID()
    await serialize(async () => {
      const { tree, node, store, run: live, reply: again } = await checkRun(treeId, nodeId, runId)
      context.compareReply(reply, again!)
      context.applyTurn(store, nodeId, turn)
      Object.assign(live, {
        reply, candidate: { id, hash: sha(conclusion), at: now(), paragraphs: cited },
        distill: { engine: result.source, material: input.material && result.source === 'ai' }
      })
      const why = outdated(node, store, live)
      if (why) throw new ContextError(why, 'STALE')
      await context.writeLocked(tree, store)
      const last = chat ? computeChatSourceVersion(chat) : ''
      await host.saveTree!(stageRunCandidate(tree, nodeId, {
        runId, conclusion, candidateId: id, gaps, sourceVersion: last || undefined, now: now()
      }))
    })
    return { conclusion, source: result.source, reply: used.at(-1)!.text }
  }
  /**
   * Paragraphs of a distilled branch result. They may cite the reply itself (R) and those of the
   * selected messages the reply cites. What the Bot retells is never the user's own message.
   */
  function distilled(result: { conclusion: string; structured?: boolean }, run: Run, used: string[], material: MaterialLine[]): DraftParagraph[] {
    const sent = run.refs ?? []
    const literal = () => material.map((l) => l.text)
    const quoted = [...new Set(used.flatMap((text) => checkText(text, { allowed: sent, literal }).refs))]
    const own = used.map((_, i) => 'R-A' + (i + 1))
    const reading: Reading = {
      allowed: [...own, ...quoted], material: sent, literal, lines: material,
      explain: (ref) => (/^R-/.test(ref) ? '不存在的回复编号' : sent.includes(ref) ? '本轮回复没有引用过这条消息' : undefined)
    }
    if (!result.structured)
      return splitParagraphs(result.conclusion).map(({ text }) => {
        // Refused as a whole, like a structured answer. Nothing is dropped on the quiet.
        const { refs: cited, doubtful } = checkText(text, reading)
        // A sentence that stands word for word in one reply message comes from there.
        const at = used.flatMap((t, i) => (t.includes(text) ? [own[i]] : []))
        const item: DraftParagraph = { text, refs: [...new Set([...(at.length === 1 ? at : []), ...cited])], status: at.length === 1 ? '助手建议' : '待核实' }
        return doubtful.length ? lower(item, doubtText(doubtful)) : at.length === 1 ? settleStatus(item) : lower(item, '未能对应到回复中的具体消息')
      })
    let value
    try {
      value = JSON.parse(result.conclusion.replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1'))
    } catch {
      throw new ContextError('提炼结果格式无效，未写入。请重试。', 'SHAPE')
    }
    return parseParagraphs(value?.items, reading, { count: 3, text: 120, line: true }).map((p) =>
      p.why || p.refs.some((ref) => own.includes(ref)) ? p : lower(p, '没有指向本轮回复'))
  }
  /**
   * Adopt the candidate the user looked at, or refuse and keep the text. The request
   * names it. Nothing missing is filled in from the current state.
   */
  async function acceptRun(treeId: string, nodeId: string, token: CandidateToken): Promise<MindTree> {
    return serialize(async () => {
      const seen = await getTree(treeId)
      const runId = seen?.nodes[nodeId]?.contextRunId
      if (!seen || !runId) throw new ContextError('节点已移除或候选已失效，请刷新。', 'STALE')
      if (!seen.nodes[nodeId].distillMeta?.pendingAutoConclusion?.trim()) {
        const store = await context.load(seen)
        const run = store.runs[runId]
        throw new ContextError((run && outdated(seen.nodes[nodeId], store, run)) || '当前没有可采纳的候选，内容未变化。', 'NO_CANDIDATE')
      }
      checkCandidate(seen.nodes[nodeId], token)
      const { tree, node, store, run, reply, material } = await checkRun(treeId, nodeId, runId)
      const meta = node.distillMeta
      const pending = meta?.pendingAutoConclusion?.trim()
      if (!pending || !run.reply || meta?.pendingRunId !== runId || run.candidate?.hash !== sha(pending))
        throw new ContextError('候选不属于本轮派发或已失效，请重新提炼。', 'STALE')
      context.compareReply(run.reply, reply!)
      checkCandidate(node, token)
      // Again, also for candidates an earlier version let through.
      for (const p of run.candidate?.paragraphs ?? [{ text: pending, refs: undefined }])
        checkText(p.text, { allowed: [...(run.refs ?? []), ...run.reply.messages.map((_, i) => 'R-A' + (i + 1))], material: run.refs, literal: () => material.map((l) => l.text) }, p.refs)
      const why = outdated(node, store, run)
      if (why) throw new ContextError(why, 'STALE')
      const at = now()
      const { reply: recorded, candidate, ...rest } = run
      const id = crypto.randomUUID()
      const adopted: Run = {
        ...rest,
        id,
        ...(candidate?.paragraphs
          ? { paragraphs: candidate.paragraphs.map(({ cites, ...p }) => ({ text: p.text, mark: markFor(p, (ref) => ({ run: id, ...cites.find((c) => c.ref === ref)! })) })) }
          : {}),
        run: run.id,
        adoptedAt: at,
        base: { hash: sha(node.conclusion.trim()) },
        result: { hash: sha(pending) },
        windows: [...run.windows, recorded],
        ...(node.evidenceIds?.length ? { prev: node.evidenceIds.at(-1) } : {})
      }
      store.runs[adopted.id] = adopted
      // An unreferenced record is harmless. The tree write below commits both.
      await context.writeLocked(tree, store)
      const accepted = acceptPendingConclusion(tree, nodeId, at)
      const next: MindTree = {
        ...accepted,
        nodes: {
          ...accepted.nodes,
          [nodeId]: { ...accepted.nodes[nodeId], evidenceIds: [...(node.evidenceIds ?? []), adopted.id] }
        }
      }
      if (!host.saveTree) throw new Error('保存接口不可用。')
      await host.saveTree(next)
      return next
    })
  }

  /** Drop what belongs to a removed tree, or to removed nodes. Called with the lock held. */
  async function forgetLocked(tree: MindTree, nodeIds?: readonly string[]) {
    const key = keyFor(tree)
    if (nodeIds) {
      if (!nodeIds.length) return
      for (const id of nodeIds) jobs.delete(key + ':' + id)
      return context.removeNodesLocked(tree, nodeIds)
    }
    for (const id of jobs.keys()) if (id.startsWith(key + ':')) jobs.delete(id)
    await storage.delete(key)
    await context.remove(tree)
  }
  async function summary(tree: MindTree) {
    const doc = (await storage.get(keyFor(tree))) as PlanDoc | undefined
    return typeof doc?.summary === 'string' ? doc.summary : ''
  }
  return {
    handle,
    acceptRun,
    distillRun,
    isSourced,
    openLegacy,
    checkLegacy,
    confirmLegacy,
    fenceFor,
    endRunsLocked,
    readAfterRounds,
    voidNodes,
    // Creation dialogs validate sources before the node exists.
    normalizeSources: (raw: unknown) => {
      requireLocal()
      return context.normalize(raw)
    },
    attachSources: context.attachLocked,
    forgetLocked,
    remove: (tree: MindTree) => serialize(() => forgetLocked(tree)),
    applyTurnLocked,
    summary,
    dispose: () => {
      clearInterval(expiryTimer)
      jobs.clear()
    }
  }
}
