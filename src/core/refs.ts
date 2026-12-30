// The one place that finds and checks message numbers, in whatever way they are written.
//
//   S1-U3   message 3 of source 1, by the user (U) or an assistant (A)
//   R-A1    message 1 of the reply to a branch dispatch
//
// `refs` are certain. `doubtful` only look like numbers: S1U3, a model name with a suffix,
// anything inside code. Generated text with a certain number that is not allowed is refused.
// Doubtful ones are never taken as evidence, they lower the paragraph instead.
import { ContextError } from './context.ts'

/** Full-width letters, odd dashes, invisible characters and Markdown emphasis removed. */
export const plain = (text: string) =>
  text.normalize('NFKC').replace(/[\u00ad\u200b-\u200f\u2060\ufeff*]/g, '').replace(/\\(?=[-_[\]])/g, '').replace(/[‐‑‒–—―−﹣]/g, '-')

type Found = { ref: string; raw: string }
/** `S1-U1~U4` names everything in between as well. */
type Span = { tag: string; from: number; to: number; raw: string }
export type Scan = { refs: Found[]; spans: Span[]; notes: string[]; doubtful: string[] }
const HEAD = /(?<![A-Za-z0-9])(S[ \t]*\d+|R)[ \t]*-[ \t]*([UA])[ \t]*(\d+)/gi
const TAIL = /[ \t]*(-|~|至|到|\.{2,3}|、|\/)[ \t]*(?:(S[ \t]*\d+|R)[ \t]*-[ \t]*)?([UA])[ \t]*(\d+)/iy
const NOTE = /第[ \t]*[0-9一二三四五六七八九十百两]+[ \t]*(?:段|条|份|篇|个|则)?[ \t]*的?[ \t]*(?:分段)?笔记(?!本)/g
const DOUBT = [
  /(?<![A-Za-z0-9])S[ \t]*\d+[ \t]*[_:/.·| ]?[ \t]*[UA][ \t]*\d+/gi,
  /(?<![A-Za-z0-9])R[ \t]*\d+[ \t]*-[ \t]*[UA][ \t]*\d+/gi,
  /(?<![A-Za-z0-9])R[ \t]*[_:.]?[ \t]*A[ \t]*\d+/gi,
  /(?<![A-Za-z0-9])(?:S[ \t]*\d+|R)[ \t]*-[ \t]*(?:用户|助手)[ \t]*\d+/gi,
  /(?:依据|根据|参见|见|引用|来源)[ \t:]*[[(]?[UA]\d+(?![A-Za-z0-9])/g,
  /笔记[ \t]*#?[ \t]*\d+/g,
  /\bnotes?[ \t]*#?[ \t]*\d+/gi
]
const tagOf = (tag: string) => tag.replace(/\s/g, '').toUpperCase().replace(/^S0*(?=\d)/, 'S')

export function scan(source: string): Scan {
  const found: Scan = { refs: [], spans: [], notes: [], doubtful: [] }
  // What stands in code is more likely an example or an identifier than a citation.
  const code: string[] = []
  let text = plain(source).replace(/```[\s\S]*?(?:```|$)|`[^`\n]+`/g, (c) => { code.push(c); return ' '.repeat(c.length) })
  const blank = (at: number, raw: string) => { text = text.slice(0, at) + ' '.repeat(raw.length) + text.slice(at + raw.length) }
  for (const m of [...text.matchAll(HEAD)]) {
    let end = m.index + m[0].length
    let tag = tagOf(m[1])
    let last = Number(m[3])
    // S1-U3B, S1-U3.5 and S1-U3-7 are more than a number.
    if (/^(?:[A-Za-z0-9_]|\.\d|-\d)/.test(text.slice(end))) continue
    const refs = [{ ref: tag + '-' + m[2].toUpperCase() + last, raw: m[0] }]
    const spans: Span[] = []
    for (;;) {
      TAIL.lastIndex = end
      const t = TAIL.exec(text)
      if (!t || /^[A-Za-z0-9_]/.test(text.slice(TAIL.lastIndex))) break
      const next = t[2] ? tagOf(t[2]) : tag
      const n = Number(t[4])
      if (!/[、/]/.test(t[1]) && next === tag && n - last > 1) spans.push({ tag, from: last, to: n, raw: m[0] + t[0] })
      tag = next
      last = n
      end = TAIL.lastIndex
      refs.push({ ref: tag + '-' + t[3].toUpperCase() + n, raw: t[0].trim() })
    }
    found.refs.push(...refs)
    found.spans.push(...spans)
    blank(m.index, text.slice(m.index, end))
  }
  for (const m of [...text.matchAll(NOTE)]) { found.notes.push(m[0]); blank(m.index, m[0]) }
  for (const piece of [text, ...code])
    for (const rule of [HEAD, ...DOUBT]) for (const m of piece.matchAll(rule)) found.doubtful.push(m[0].trim())
  const once = <T>(list: T[], key: (x: T) => string) => list.filter((x, i) => list.findIndex((y) => key(y) === key(x)) === i)
  return { refs: once(found.refs, (r) => r.ref), spans: found.spans, notes: [...new Set(found.notes)], doubtful: [...new Set(found.doubtful)] }
}
/** Every certain number a text cites. */
export const refsIn = (text: string): string[] => scan(text).refs.map((r) => r.ref)
/** One entry of an evidence list in its usual form, or nothing if it is not a number at all. */
export function canonical(entry: string): string | undefined {
  const { refs, spans } = scan(entry)
  const m = /^\s*(?:S\s*\d+|R)\s*-\s*[UA]\s*\d+\s*$/i.test(plain(entry))
  return m && refs.length === 1 && !spans.length ? refs[0].ref : undefined
}

export type Scope = {
  // Numbers this text may use.
  allowed: readonly string[]
  // Everything this execution was sent, to say what is wrong with a number.
  material?: readonly string[]
  // Text of the messages. A model name quoted from there is not a forged citation.
  literal?: () => readonly string[]
  explain?: (ref: string) => string | undefined
}
export function whyBad(ref: string, { material = [], explain }: Scope): string {
  const own = explain?.(ref)
  if (own) return own
  if (/^R-/.test(ref)) return '这里没有回复编号'
  const tag = /^S(\d+)-/.exec(ref)
  if (!tag) return '不是有效编号'
  if (material.includes(ref)) return '不在这一段的材料内'
  const tags = [...new Set(material.map((r) => Number(/^S(\d+)-/.exec(r)?.[1] ?? 0)))].filter(Boolean)
  if (tags.includes(Number(tag[1]))) return '该来源中没有这条'
  return tags.length && Number(tag[1]) < Math.min(...tags) ? '属于更早一轮的来源' : '没有这个来源'
}
function refuse(bad: readonly string[], scope: Scope): void {
  if (!bad.length) return
  throw new ContextError(
    'Bot 回复引用了本段材料中没有的编号（' + bad.slice(0, 3).map((ref) => ref.slice(0, 40)).join('、') + '），未采用。' +
      (scope.material?.length ? '原因：' + [...new Set(bad.map((ref) => whyBad(ref, scope)))].join('；') + '。' : ''),
    'REFS'
  )
}
/** The entries of an evidence list, or a refusal of the whole reply. */
export function checkList(entries: readonly string[], scope: Scope): string[] {
  const known = entries.map((e) => canonical(e) ?? e)
  refuse(known.filter((ref) => !scope.allowed.includes(ref)), scope)
  return [...new Set(known)]
}
const missingIn = ({ tag, from, to }: Span, refs: readonly string[]) => {
  const have = new Set(refs.flatMap((r) => (r.startsWith(tag + '-') ? [Number(/\d+$/.exec(r)![0])] : [])))
  for (let n = from; n <= to; n++) if (!have.has(n)) return true
  return false
}
/**
 * Check generated text. Throws if it cites anything that is not allowed, or, with `listed`,
 * anything its own evidence list leaves out. Returns the numbers it uses and the doubtful ones.
 */
export function checkText(text: string, scope: Scope, listed?: readonly string[], where = ''): { refs: string[]; doubtful: string[] } {
  const found = scan(text)
  let quoted: string[] | undefined
  const literal = (raw: string) => (quoted ??= (scope.literal?.() ?? []).map(plain)).some((t) => t.includes(raw))
  const doubtful = [...found.doubtful]
  const bad: string[] = []
  const judge = (raw: string, name: string, ok: boolean) => { if (!ok) (literal(raw) ? doubtful : bad).push(name) }
  for (const { ref, raw } of found.refs) judge(raw, ref, scope.allowed.includes(ref))
  for (const span of found.spans) judge(span.raw, span.raw, !missingIn(span, scope.allowed))
  for (const note of found.notes) judge(note, note, false)
  refuse([...new Set(bad)], scope)
  const inside = found.spans.flatMap((s) => scope.allowed.filter((r) => r.startsWith(s.tag + '-') && Number(/\d+$/.exec(r)![0]) > s.from && Number(/\d+$/.exec(r)![0]) < s.to))
  const refs = [...new Set([...found.refs.map((r) => r.ref).filter((r) => scope.allowed.includes(r)), ...inside])]
  const missing = listed ? refs.filter((ref) => !listed.includes(ref)) : []
  if (missing.length)
    throw new ContextError('Bot 回复' + where + '正文写了 ' + missing.slice(0, 3).join('、') + '，但依据列表没有列出，未采用。', 'REFS')
  return { refs, doubtful }
}
/** Numbers in a saved text that none of its linked messages stand for. For any text, typed or generated. */
export function looseIn(text: string, linked: readonly string[]): string[] {
  const found = scan(text)
  return [...new Set([
    ...found.refs.filter((r) => !linked.includes(r.ref)).map((r) => r.ref),
    ...found.spans.filter((s) => missingIn(s, linked)).map((s) => s.raw), ...found.notes, ...found.doubtful
  ])]
}
