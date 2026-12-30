// Paragraph evidence: what each paragraph of an adopted text rests on, and what is left
// of that after hand edits. Text and marks are kept apart: a mark never moves to another
// paragraph unless the text shows that it is the same one.
import crypto from 'node:crypto'
import { ContextError, type MessageMark } from './context.ts'
import { judgeDecision, type Spoken } from './decide.ts'
import { splitParagraphs } from './plan.ts'
import { checkList, checkText, looseIn, type Scope } from './refs.ts'

export const STATUSES = ['决策', '助手建议', '实验观察', '已废弃', '待核实'] as const
export const HEADING = '标题'
/** Where in its message the quote behind a decision stands, and which rule let it pass. The words stay in the chat. */
export type Said = { ref: string; start: number; length: number; why: string }
/** What a Bot returns for one paragraph, after the checks below. */
export type DraftParagraph = {
  text: string; status: string; refs: string[]; why?: string
  quote?: string; quoteRef?: string; said?: Said
  // Tells this paragraph from others with the same text, from the candidate to the saved text.
  id?: string
}
/** One message a paragraph rests on: the adopted run, its number there, and the message itself. */
export type Cite = { run: string; ref: string; mark: MessageMark }
export type ParagraphMark = {
  // cited: unchanged since adoption. edited: changed by hand, old evidence for reference only.
  // unsure: cannot be told which evidence belongs to it. manual: no source. batch: only the
  // batch it came with is known. unrecorded: older than any record. note: written by this plugin.
  kind: 'cited' | 'edited' | 'unsure' | 'manual' | 'batch' | 'unrecorded' | 'note' | 'heading'
  id?: string
  status?: string
  why?: string
  cites?: Cite[]
  said?: Said
  // Hash of the text as it was adopted.
  print?: string
}
export type Marked = { text: string; mark: ParagraphMark }
/** What generated text may cite, and the messages a decision is checked against. */
export type Reading = Scope & { lines: readonly Spoken[] }

export const newId = () => crypto.randomUUID().slice(0, 13)
export const normal = (text: string) => text.replace(/\r\n/g, '\n').trim()
export const textPrint = (text: string) => crypto.createHash('sha256').update(normal(text)).digest('hex').slice(0, 24)
export const isHeading = (text: string) => /^#{1,6}\s+\S.*$/.test(text.trim())
export const isAssistantRef = (ref: string) => /-A\d+$/.test(ref)

const CLAIM = /^【[^】]*(?:决策|决定|已确认)[^】]*】/
export const lower = (item: DraftParagraph, why: string): DraftParagraph => {
  const { said: _, ...rest } = item
  return {
    ...rest, status: '待核实', why,
    // The text can sit under a heading such as 已确认决策, so it has to say so itself.
    text: CLAIM.test(item.text) ? item.text.replace(CLAIM, '【待核实】')
      : item.status === '决策' && !item.text.startsWith('【待核实】') ? '【待核实】' + item.text : item.text
  }
}
/** The category a paragraph may carry, as far as fixed rules can tell. */
export function settleStatus(item: DraftParagraph, lines: readonly Spoken[] = []): DraftParagraph {
  if (isHeading(item.text)) return { text: item.text, status: HEADING, refs: item.refs }
  if (item.status === HEADING) return lower(item, 'Bot 把正文标成了标题，未说明类别')
  if (!item.refs.length) return lower(item, '没有给出依据编号')
  if (item.status === '决策') {
    const verdict = judgeDecision(lines, item.refs, item.quote, item.quoteRef)
    if (!verdict.ok) return lower(item, verdict.why)
    const { ok: _, ...said } = verdict
    return { ...item, said }
  }
  if (CLAIM.test(item.text)) return lower(item, 'Bot 在正文里写成决策，但没有按决策给出依据')
  if (item.status === '助手建议' && !item.refs.some(isAssistantRef)) return lower(item, '标为助手建议，但依据里没有助手消息')
  return item
}
export const doubtText = (doubtful: readonly string[]) => '正文里的「' + doubtful.slice(0, 3).join('、') + '」像编号，无法确认指向哪条消息'

const badShape = (what: string) => new ContextError('Bot 回复的段落格式无效（' + what + '），未采用。', 'SHAPE')
/** Check a structured reply. Any bad number refuses the whole reply, nothing is dropped quietly. */
export function parseParagraphs(rows: unknown, reading: Reading, limits: { count: number; text: number; line?: boolean }): DraftParagraph[] {
  if (!Array.isArray(rows) || !rows.length || rows.length > limits.count) throw badShape('段落数')
  return rows.map((row, i) => {
    const at = '第 ' + (i + 1) + ' 段'
    const text = typeof row?.text === 'string' ? normal(row.text) : ''
    if (!text || text.length > limits.text) throw badShape(at + '正文为空或过长')
    if (/\n[ \t]*\n/.test(text) || (limits.line && /\n/.test(text))) throw badShape(at + '含空行或换行')
    if (row.status !== HEADING && !(STATUSES as readonly string[]).includes(row.status)) throw badShape(at + '类别')
    if (!Array.isArray(row.refs) || row.refs.length > 20 || row.refs.some((r: unknown) => typeof r !== 'string')) throw badShape(at + '依据列表')
    const refs = checkList(row.refs, reading)
    const { doubtful } = checkText(text, reading, refs, at)
    const { quote, quoteRef } = row
    if ((quote !== undefined && (typeof quote !== 'string' || quote.length > 300)) || (quoteRef !== undefined && typeof quoteRef !== 'string')) throw badShape(at + '原话')
    if (quoteRef) checkList([quoteRef], reading)
    // Words taken from a message are its own. Anything else in here is the Bot's text.
    if (quote && !reading.lines.some((l) => l.text.includes(quote))) checkText(quote, reading)
    const item = settleStatus({
      text, status: row.status, refs, ...(quote ? { quote } : {}), ...(quoteRef ? { quoteRef: checkList([quoteRef], reading)[0] } : {})
    }, reading.lines)
    return doubtful.length && item.status !== HEADING ? lower(item, doubtText(doubtful)) : item
  })
}
/** A reply without paragraph evidence. Numbers written in the text are all it declares. */
export const undeclared = (markdown: string, scope: Scope): DraftParagraph[] =>
  splitParagraphs(markdown).map(({ text }) => {
    const { refs, doubtful } = checkText(text, scope)
    if (isHeading(text)) return { text, status: HEADING, refs: [] }
    return lower({ text, status: '待核实', refs }, doubtful.length ? doubtText(doubtful) : refs.length ? 'Bot 未标明类别' : '没有给出依据编号')
  })

export function markFor(item: DraftParagraph, cite: (ref: string) => Cite | undefined): ParagraphMark {
  const id = item.id ? { id: item.id } : {}
  if (item.status === HEADING) return { kind: 'heading', ...id }
  const cites = item.refs.map((ref) => {
    const found = cite(ref)
    if (!found) throw new ContextError('段落依据 ' + ref + ' 找不到对应消息，未写入。', 'REFS')
    return found
  })
  return {
    kind: 'cited', ...id, status: item.status, ...(item.why ? { why: item.why } : {}), cites,
    ...(item.said ? { said: item.said } : {}), print: textPrint(item.text)
  }
}
/** What a mark must not claim, read off the text itself each time it is shown or checked. */
export function shown({ text, mark }: Marked): ParagraphMark & { loose?: string[]; old?: boolean } {
  if (mark.kind === 'note') return mark
  const loose = looseIn(text, (mark.cites ?? []).map((c) => c.ref))
  if (loose.length) {
    const { status: _, said: _s, ...rest } = mark
    return { ...rest, kind: mark.kind === 'cited' || mark.kind === 'heading' ? 'unsure' : mark.kind, loose, why: '正文提到的编号没有对应依据（' + loose.slice(0, 3).join('、') + '）' }
  }
  return mark.kind === 'cited' && mark.status === '决策' && !mark.said ? { ...mark, old: true } : mark
}

function grams(text: string) {
  const plain = [...normal(text).replace(/^【[^】]{2,6}】/, '').replace(/\s+/g, '')]
  const found = new Map<string, number>()
  for (let i = 0; i < Math.max(1, plain.length - 1); i++) {
    const g = plain.slice(i, i + 2).join('')
    found.set(g, (found.get(g) ?? 0) + 1)
  }
  return { found, size: Math.max(1, plain.length - 1) }
}
type Grams = ReturnType<typeof grams>
function compare(a: Grams, b: Grams) {
  let shared = 0
  for (const [g, n] of a.found) shared += Math.min(n, b.found.get(g) ?? 0)
  return { dice: (2 * shared) / (a.size + b.size), inA: shared / b.size, inB: shared / a.size }
}
const LONG = 5

const evidenceOf = ({ id: _, ...mark }: ParagraphMark) => JSON.stringify(mark)
const closeness = (a: Grams, b: Grams) => {
  const c = compare(a, b)
  return { ...c, near: c.dice >= 0.5 || (Math.min(a.size, b.size) >= LONG && Math.max(c.inA, c.inB) >= 0.75) }
}
export const alike = (a: string, b: string) => closeness(grams(a), grams(b))
/** The mark of a paragraph whose text was changed, given the one or several it came from. */
function changedMark(from: readonly ParagraphMark[], text: string): ParagraphMark {
  const print = textPrint(text)
  if (from.length === 1 && from[0].print === print && from[0].cites) return { ...from[0], kind: 'cited' }
  if (from.some((m) => m.kind === 'unsure')) return { kind: 'unsure', why: '原段落的依据已无法确定' }
  if (!from.some((m) => m.kind === 'cited' || m.kind === 'edited')) return { kind: 'manual' }
  const cites = from.flatMap((m) => m.cites ?? []).filter((c, i, all) => all.findIndex((x) => x.run === c.run && x.ref === c.ref) === i)
  const statuses = [...new Set(from.map((m) => m.status).filter(Boolean))]
  const { id, print: was, said } = from[0]
  return {
    kind: 'edited', ...(statuses.length === 1 ? { status: statuses[0] } : {}), cites,
    ...(from.length === 1 ? { ...(id ? { id } : {}), ...(was ? { print: was } : {}), ...(said ? { said } : {}) } : {})
  }
}

/**
 * Carry marks over to an edited text.
 *
 * Every paragraph in its place, some of them reworded: position decides.
 * Otherwise same text means same mark. Paragraphs that share their text but not their evidence
 * keep it only if none was added or dropped and each two of them still have one and the same
 * untouched paragraph between them, whose text is found nowhere else. Order alone proves nothing,
 * they may have been moved. Neighbours on one side and headings are not enough either.
 * Changed text keeps the evidence of the one paragraph it clearly came from, marked as edited.
 * Everything else has no source.
 */
export function follow(old: readonly Marked[], next: readonly string[]): ParagraphMark[] {
  const was = old.map((o) => normal(o.text))
  const now = next.map(normal)
  const before = was.map(grams)
  const after = now.map(grams)
  const done = (marks: ParagraphMark[]) => {
    const seen = new Set<string>()
    return marks.map((mark, i): ParagraphMark => {
      const m: ParagraphMark = isHeading(now[i]) ? { kind: 'heading', ...(mark.kind === 'heading' && mark.id ? { id: mark.id } : {}) } : mark
      // Made from the text, so reading the same text again gives the same ids.
      let id = m.id && !seen.has(m.id) ? m.id : 'n' + textPrint(now[i]).slice(0, 12) + '-' + i
      while (seen.has(id)) id += '+'
      seen.add(id)
      return { ...m, id }
    })
  }
  // Reworded means closer to what stood there than to any other old paragraph.
  const reworded = (i: number) => {
    const own = closeness(after[i], before[i])
    return own.near && was.every((t, j) => j === i || t === was[i] || compare(after[i], before[j]).dice < own.dice)
  }
  const inPlace = was.length === now.length && now.every((text, i) =>
    text === was[i] || (old[i].mark.print === textPrint(text) && Boolean(old[i].mark.cites)) || (!was.includes(text) && reworded(i)))
  if (inPlace) return done(now.map((text, i) => (text === was[i] ? old[i].mark : changedMark([old[i].mark], text))))

  const unsure = (why: string): ParagraphMark => ({ kind: 'unsure', why })
  const result: (ParagraphMark | undefined)[] = now.map(() => undefined)
  const places = (list: string[], text: string) => list.flatMap((t, i) => (t === text ? [i] : []))
  // Untouched paragraphs that occur exactly once before and after, by both positions.
  const posts = was.flatMap((t, i) => (!isHeading(t) && places(was, t).length === 1 && places(now, t).length === 1 ? [[i, now.indexOf(t)]] : []))
  const apart = (from: number[], to: number[]) => from.slice(1).every((_, k) =>
    posts.some(([a, b]) => a > from[k] && a < from[k + 1] && b > to[k] && b < to[k + 1]))
  // Old paragraphs that are gone, and texts some of whose paragraphs are gone without saying which.
  const free = old.flatMap((o, i) => (now.includes(was[i]) || isHeading(was[i]) ? [] : [{ mark: o.mark as ParagraphMark | undefined, grams: before[i] }]))
  for (const text of new Set(now)) {
    const from = places(was, text)
    const to = places(now, text)
    if (!from.length || isHeading(text)) continue
    const same = new Set(from.map((i) => evidenceOf(old[i].mark))).size === 1
    // Other paragraphs once had this wording. Unless they are still there as they were, one of
    // them may have been turned back into it.
    const print = textPrint(text)
    const twins = was.filter((t, i) => t !== text && old[i].mark.print === print)
    if (from.length === to.length && (same ? twins.every((t) => now.includes(t)) : apart(from, to))) to.forEach((n, i) => { result[n] = old[from[i]].mark })
    else if (same && !twins.length) for (const n of to) result[n] = old[from[0]].mark
    else for (const n of to) result[n] = unsure('有文字相同的段落，无法确定对应哪一份依据')
    if (to.length < from.length) free.push({ mark: same ? old[from[0]].mark : undefined, grams: grams(text) })
  }
  now.forEach((text, n) => {
    if (result[n]) return
    const near = free.map((f) => ({ ...f, ...closeness(after[n], f.grams) })).filter((f) => f.near)
    // Back to the adopted wording, if a single paragraph ever had it.
    const back = free.filter((f) => f.mark?.print === textPrint(text) && f.mark.cites)
    if (back.length === 1) return void (result[n] = changedMark([back[0].mark!], text))
    if (!near.length) return void (result[n] = { kind: 'manual' })
    const twins = near.some((a, i) => near.some((b, j) => j > i && compare(a.grams, b.grams).dice >= 0.5))
    const ranked = [...near].sort((a, b) => b.dice - a.dice)
    const merged = near.length > 1 && !twins && near.every((f) => f.inA >= 0.75)
    if (!merged && near.length > 1 && ranked[0].dice - ranked[1].dice < 0.2)
      return void (result[n] = unsure('改动后与原来多个段落相近，无法确定对应哪一段'))
    const from = merged ? near : ranked.slice(0, 1)
    if (from.some((f) => !f.mark)) return void (result[n] = unsure('有文字相同的段落，无法确定对应哪一份依据'))
    result[n] = changedMark(from.map((f) => f.mark!), text)
  })
  return done(result as ParagraphMark[])
}

/** Paragraphs of a stored text with their marks. Marks that do not fit the text are not used. */
export function withMarks(markdown: string, marks: readonly ParagraphMark[] | undefined, print?: string): Marked[] {
  const texts = splitParagraphs(markdown).map((p) => p.text)
  const fits = marks?.length === texts.length && print === textPrint(markdown)
  return texts.map((text, i) => ({ text, mark: fits ? marks![i] : { kind: isHeading(text) ? 'heading' : 'unrecorded' } }))
}
