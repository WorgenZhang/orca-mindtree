// History of one text: what a version is, when two are the same, and how two differ.
// No storage here. See ../versions.ts for the order in which things are written.
import crypto from 'node:crypto'
import { alike, isHeading, normal, shown, textPrint, type Cite, type Marked, type ParagraphMark } from './paragraphs.ts'
import { splitParagraphs } from './plan.ts'

/**
 * manual: typed by the user. adopted: a proposal taken as it was. adopted-edited: taken with
 * the user's changes. auto: written by an unsourced distillation, never adopted by anyone.
 * restored: an earlier version again. existing: was there before versions were kept.
 * external: changed by an older plugin version or another writer. import: came with a new node.
 */
export type VersionKind = 'manual' | 'adopted' | 'adopted-edited' | 'auto' | 'restored' | 'existing' | 'external' | 'import'
export type Origin = {
  kind: VersionKind
  // The entry it came through, for people to read.
  via?: string
  bot?: { id: string; name: string }
  // The dispatch, and the batch of evidence that was adopted.
  run?: string
  batch?: string
  from?: string
  // Typed text that is still being typed. It becomes a version when the user is done.
  draft?: boolean
}
/** Everything a version is about. Titles, summaries, status and sources are not. */
export type Content = { text: string; marks: ParagraphMark[]; batches: string[]; source?: string }
export type Delta = {
  added: number; removed: number; changed: number; sources: number
  // Differences the counts do not show: only the order, only blank lines or spaces between
  // paragraphs, or only the batches behind the text.
  moved?: number
  blank?: true
  batch?: true
}
export type VersionMeta = Omit<Origin, 'draft'> & {
  id: string
  parent: string | null
  // When it was written. For `existing` and `external` only when it was noticed.
  at: number
  since?: number
  key: string
  chars: number
  bytes: number
  // Batches of evidence it needs, its own and those its paragraphs cite.
  needs: string[]
  // The text is that of the version before, only its evidence differs.
  sameText?: true
  delta: Delta
}
export type Version = VersionMeta & { chain: string; content: Content }
export type Draft = { since: number; at: number; print: string; via?: string }

const sha = (value: unknown) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24)
/** Same key, same version. Paragraph ids are names, not content. */
export const contentKey = ({ text, marks, batches }: Content, derived = false) =>
  // The marks of a branch follow from its text and batches, so they are not compared again.
  sha([text, batches, derived ? null : marks.map(({ kind, status, why, cites, print, said }) => [kind, status ?? null, why ?? null, cites ?? [], print ?? null, said ?? null])])
export const markedOf = ({ text, marks }: Content): Marked[] =>
  splitParagraphs(text).map((p, i) => ({ text: p.text, mark: marks[i] ?? { kind: 'unrecorded' } }))

/** Where a cited message is. `undefined` when its batch is gone. */
export type Where = (cite: Cite) => { chatId: string; name: string } | undefined
export type SourceChange = {
  what: 'added' | 'removed' | 'window' | 'batch' | 'status' | 'kind' | 'said'
  before?: string
  after?: string
  cites?: Cite[]
}
export type Piece = [-1 | 0 | 1, string]
export type Row = {
  // unclear: the same words stand on both sides, but which one became which cannot be told.
  state: 'same' | 'changed' | 'added' | 'removed' | 'unclear'
  side?: 'before' | 'after'
  before?: Marked
  after?: Marked
  pieces?: Piece[]
  sources?: SourceChange[]
  moved?: true
}

const cited = (m: ParagraphMark) => m.cites ?? []
const sameEvidence = (a: ParagraphMark, b: ParagraphMark) =>
  JSON.stringify([a.kind, a.status, cited(a), a.said]) === JSON.stringify([b.kind, b.status, cited(b), b.said])
/** What the evidence of a paragraph became. Messages are compared by chat, id, time and words. */
export function sourceChanges(before: Marked, after: Marked, where: Where): SourceChange[] {
  const [a, b] = [shown(before), shown(after)]
  const id = (c: Cite) => (where(c)?.chatId ?? '?' + c.run + c.ref.split('-')[0]) + '|' + c.mark.join('|')
  const gone = cited(a).filter((c) => !cited(b).some((x) => id(x) === id(c)))
  const come = cited(b).filter((c) => !cited(a).some((x) => id(x) === id(c)))
  const changes: SourceChange[] = []
  // The same words by the same person at the same time, now taken from another chat.
  for (const c of [...gone]) {
    const twin = come.find((x) => x.mark[3] === c.mark[3] && x.mark[2] === c.mark[2] && where(x)?.chatId !== where(c)?.chatId)
    if (!twin) continue
    gone.splice(gone.indexOf(c), 1)
    come.splice(come.indexOf(twin), 1)
    changes.push({ what: 'window', before: where(c)?.name, after: where(twin)?.name, cites: [c, twin] })
  }
  if (come.length) changes.push({ what: 'added', cites: come })
  if (gone.length) changes.push({ what: 'removed', cites: gone })
  const kept = cited(b).filter((c) => cited(a).some((x) => id(x) === id(c)))
  if (!changes.length && kept.some((c) => !cited(a).some((x) => id(x) === id(c) && x.run === c.run))) changes.push({ what: 'batch', cites: kept })
  if (a.kind !== b.kind) changes.push({ what: 'kind', before: a.kind, after: b.kind })
  if (a.status !== b.status) changes.push({ what: 'status', before: a.status, after: b.status })
  if (Boolean(a.said) !== Boolean(b.said) && a.status === '决策' && b.status === '决策') changes.push({ what: 'said', before: a.said ? 'checked' : 'old', after: b.said ? 'checked' : 'old' })
  return changes
}

const LIMIT = 400
/** What changed inside a paragraph, by characters or words. Very different texts are not cut up. */
export function pieces(before: string, after: string): Piece[] {
  const cut = (t: string): string[] => t.match(/[A-Za-z0-9]+|\s+|[\s\S]/gu) ?? []
  let a = cut(before)
  let b = cut(after)
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const start = a.slice(0, head).join('')
  const end = tail ? a.slice(a.length - tail).join('') : ''
  a = a.slice(head, a.length - tail)
  b = b.slice(head, b.length - tail)
  const out: Piece[] = []
  const put = (kind: -1 | 0 | 1, text: string) => {
    if (!text) return
    const last = out.at(-1)
    if (last?.[0] === kind) last[1] += text
    else out.push([kind, text])
  }
  put(0, start)
  // Myers, greedy. `LIMIT` edits at most, so a rewritten paragraph costs no more than a short one.
  const trace: Int32Array[] = []
  const size = Math.min(LIMIT, a.length + b.length)
  const v = new Int32Array(2 * size + 3)
  let found = -1
  search: for (let d = 0; d <= size; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      const i = k + size + 1
      let x = k === -d || (k !== d && v[i - 1] < v[i + 1]) ? v[i + 1] : v[i - 1] + 1
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x++
      v[i] = x
      if (x >= a.length && x - k >= b.length) { found = d; break search }
    }
  }
  if (found < 0) {
    put(-1, a.join(''))
    put(1, b.join(''))
  } else {
    const back: Piece[] = []
    let x = a.length
    let y = b.length
    for (let d = found; d > 0; d--) {
      const w = trace[d]
      const k = x - y
      const i = k + size + 1
      const down = k === -d || (k !== d && w[i - 1] < w[i + 1])
      const from = down ? k + 1 : k - 1
      const px = w[from + size + 1]
      const py = px - from
      while (x > px && y > py && x > 0 && y > 0 && a[x - 1] === b[y - 1]) { back.push([0, a[--x]]); y-- }
      if (down) back.push([1, b[--y]])
      else back.push([-1, a[--x]])
    }
    while (x > 0) { back.push([0, a[--x]]); y-- }
    for (const [kind, text] of back.reverse()) put(kind, text)
  }
  put(0, end)
  return out
}

/** Longest run of pairs whose order did not change. The others have moved. */
function steady(list: number[]): Set<number> {
  const tails: number[] = []
  const prev = list.map(() => -1)
  list.forEach((v, i) => {
    let lo = 0
    let hi = tails.length
    while (lo < hi) { const mid = (lo + hi) >> 1; if (list[tails[mid]] < v) lo = mid + 1; else hi = mid }
    if (lo) prev[i] = tails[lo - 1]
    tails[lo] = i
  })
  const keep = new Set<number>()
  for (let i = tails.at(-1) ?? -1; i >= 0; i = prev[i]) keep.add(i)
  return keep
}

/**
 * Two contents, paragraph by paragraph. The same instance first, then the same words with the
 * same evidence. Equal words with other evidence are one paragraph whose source changed only if
 * a single one is left on each side. Several are reported as such and never paired by order.
 */
export function compareContents(a: Content, b: Content, where: Where): Row[] {
  const before = markedOf(a)
  const after = markedOf(b)
  const pair = new Map<number, number>()
  const used = new Set<number>()
  const join = (i: number, j: number) => { pair.set(i, j); used.add(j) }
  const freeA = () => before.flatMap((_, i) => (pair.has(i) ? [] : [i]))
  const freeB = () => after.flatMap((_, j) => (used.has(j) ? [] : [j]))
  // Ids made from a text say nothing about which paragraph it was.
  const lasting = (m: Marked) => (m.mark.id && !/^n[0-9a-f]{12}-/.test(m.mark.id) ? m.mark.id : undefined)
  const byId = new Map(after.flatMap((m, j) => (lasting(m) ? [[lasting(m)!, j] as const] : [])))
  before.forEach((m, i) => {
    const j = lasting(m) === undefined ? undefined : byId.get(lasting(m)!)
    if (j !== undefined && !used.has(j) && isHeading(m.text) === isHeading(after[j].text)) join(i, j)
  })
  const groups = (index: number[], list: Marked[]) => {
    const map = new Map<string, number[]>()
    for (const i of index) map.set(normal(list[i].text), [...(map.get(normal(list[i].text)) ?? []), i])
    return map
  }
  const unclear = new Set<string>()
  const right = groups(freeB(), after)
  for (const [text, left] of groups(freeA(), before)) {
    const to = right.get(text)
    if (!to) continue
    const spare = [...to]
    const rest = left.filter((i) => {
      const at = spare.findIndex((j) => sameEvidence(before[i].mark, after[j].mark))
      if (at < 0) return true
      join(i, spare.splice(at, 1)[0])
      return false
    })
    if (rest.length === 1 && spare.length === 1) join(rest[0], spare[0])
    else if (rest.length && spare.length) unclear.add(text)
  }
  // Reworded: the one clearly closest paragraph that is left.
  const leftA = freeA().filter((i) => !unclear.has(normal(before[i].text)))
  const leftB = freeB().filter((j) => !unclear.has(normal(after[j].text)))
  if (leftA.length * leftB.length <= 40_000)
    for (const i of leftA) {
      const near = leftB.filter((j) => !used.has(j) && isHeading(before[i].text) === isHeading(after[j].text))
        .map((j) => ({ j, ...alike(before[i].text, after[j].text) })).filter((x) => x.near).sort((x, y) => y.dice - x.dice)
      if (near.length && (near.length === 1 || near[0].dice - near[1].dice >= 0.1)) join(i, near[0].j)
    }
  const pairs = [...pair].sort((x, y) => x[0] - y[0])
  const still = steady(pairs.map(([, j]) => j))
  const stay = new Set(pairs.filter((_, n) => still.has(n)).map(([i]) => i))
  const from = new Map(pairs.map(([i, j]) => [j, i]))
  const rows: Row[] = []
  let next = 0
  const drop = (until: number) => {
    for (; next < until; next++)
      if (!pair.has(next)) rows.push(unclear.has(normal(before[next].text)) ? { state: 'unclear', side: 'before', before: before[next] } : { state: 'removed', before: before[next] })
  }
  after.forEach((m, j) => {
    const i = from.get(j)
    if (i === undefined) return void rows.push(unclear.has(normal(m.text)) ? { state: 'unclear', side: 'after', after: m } : { state: 'added', after: m })
    if (stay.has(i)) drop(i)
    const sources = sourceChanges(before[i], m, where)
    const same = normal(before[i].text) === normal(m.text)
    const moved = stay.has(i) ? {} : { moved: true as const }
    rows.push({
      state: same && !sources.length && stay.has(i) ? 'same' : 'changed', before: before[i], after: m, ...moved,
      ...(same ? {} : { pieces: pieces(before[i].text, m.text) }), ...(sources.length ? { sources } : {})
    })
  })
  drop(before.length)
  return rows
}
export const deltaOf = (rows: readonly Row[]): Delta => ({
  added: rows.filter((r) => r.state === 'added' || (r.state === 'unclear' && r.side === 'after')).length,
  removed: rows.filter((r) => r.state === 'removed' || (r.state === 'unclear' && r.side === 'before')).length,
  changed: rows.filter((r) => r.state === 'changed' && r.pieces).length,
  sources: rows.filter((r) => r.sources?.length).length
})
export const needsOf = (c: Content) => [...new Set([...c.batches, ...c.marks.flatMap((m) => (m.cites ?? []).map((x) => x.run))])]
export const emptyContent = (): Content => ({ text: '', marks: [], batches: [] })
export { textPrint }

/** `deltaOf`, with what the paragraphs do not show, so two versions are never said to be equal when they are not. */
export function differenceOf(a: Content, b: Content, rows: readonly Row[], derived = false): Delta {
  const delta = deltaOf(rows)
  if (delta.added || delta.removed || delta.changed) return delta
  const moved = rows.filter((r) => r.moved).length
  if (moved) return { ...delta, moved }
  if (a.text !== b.text) return { ...delta, blank: true }
  return !delta.sources && contentKey(a, derived) !== contentKey(b, derived) ? { ...delta, batch: true } : delta
}
