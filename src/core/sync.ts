// Version base for clients that save whole trees.
//
// Every load signs what it hands out: each tree and node carries a stamp with the number of
// the save that added it, a print of every field group, and the number of the load itself.
// Clients pass stamps back without knowing about them, so a save can be compared field by
// field with what that client was given. Nothing is concluded from clocks. What cannot be
// told apart is refused as a whole.
import crypto from 'node:crypto'
import { ContextError } from './context.ts'
import { validateNodeCanFinalize } from './tree.ts'
import type { MindNode, MindTree, UserPrefs } from './types.ts'

/** Kept with the trees in one stored value. */
export type SyncState = {
  key: string
  // Number of the last save.
  seq: number
  // First number after an upgrade. 0 if this store has been numbered from the start.
  since: number
  // Ids removed by a save, with its number. A tree's entry covers all of its nodes.
  gone: Record<string, number>
  // Highest number dropped from `gone`. Loads older than this cannot vouch for new ids.
  pruned: number
  // Signed number of this save, for requests that carry no stamped tree.
  base: string
}
/** Stored on trees and nodes: the save that added them and the last one that changed them. */
type Mark = { a: number; v: number }
type Stamp = { a: number; n?: number; f: Record<string, string>; s: string }
export type TreeIdentity = Pick<MindTree, 'id' | 'rootId' | 'createdAt'>
export type ClientSave = { trees: MindTree[]; prefs?: Partial<UserPrefs>; base?: unknown; removed?: TreeIdentity }
export const MAX_GONE = 500

const refuse = (code: string, message: string) => new ContextError(message, code)
const reload = '本次保存未写入，请刷新后重试。'
const noBase = () => refuse('BASE_REQUIRED', '这次保存没有可核对的版本基准，无法判断哪些是你的改动。' + reload)
const deleted = (title: string) => refuse('DELETED', '「' + title + '」已在别处删除，你对它的改动无法保存。' + reload)
const conflict = (title: string) => refuse('CONFLICT', '「' + title + '」的内容已在别处更新，与你的改动冲突。' + reload)

const stable = (value: unknown): string =>
  JSON.stringify(value ?? null, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).sort(([x], [y]) => (x < y ? -1 : 1)))
      : v
  )
const print = (value: unknown) => crypto.createHash('sha256').update(stable(value)).digest('hex').slice(0, 12)
const sign = (key: string, parts: unknown[]) =>
  crypto.createHmac('sha256', key).update(stable(parts)).digest('hex').slice(0, 24)
const sameTree = (x: TreeIdentity, y: TreeIdentity) => x.id === y.id && x.rootId === y.rootId && x.createdAt === y.createdAt
const has = Object.hasOwn as (o: object, k: string) => boolean

// Fields a client may edit, each compared on its own.
const OWN = ['title', 'prompt', 'role', 'status', 'conclusion', 'rejectReason', 'parentId', 'childrenOrder', 'distillMeta'] as const
// Written by dispatch and adoption only. Text and its evidence must never part.
const LOCKED = [
  'evidenceIds', 'versionId', 'draft', 'restored', 'contextRunId', 'contextFence', 'contextFenceAfter', 'dispatchCount', 'dispatchHistory',
  'dispatchedAt', 'dispatchBaselineVersion', 'dispatchRefNodeIds', 'createdAt', 'id'
] as const
const NOISE = ['stamp', 'updatedAt', 'rev']
type Fields = Record<string, unknown>
const pick = (o: object, keys: readonly string[]) => Object.fromEntries(keys.filter((k) => has(o, k)).map((k) => [k, (o as Fields)[k]]))
const without = (o: object, keys: readonly string[]) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)))
const nodeRest = (n: MindNode) => without(n, [...OWN, ...LOCKED, ...NOISE])
const TREE_LINK = ['rootBotName', 'rootChatId', 'rootChatTitle']
const TREE_KNOWN = ['id', 'rootId', 'createdAt', 'nodes', 'title', 'merges', ...TREE_LINK, ...NOISE]
const treeGroups = (t: MindTree): Fields => ({
  title: t.title, link: pick(t, TREE_LINK), merges: t.merges, rest: without(t, TREE_KNOWN)
})
const nodeGroups = (n: MindNode): Fields => ({
  ...Object.fromEntries(OWN.map((k) => [k, n[k]])), locked: pick(n, LOCKED), rest: nodeRest(n)
})
const PREFS = ['viewMode', 'closeChildChatOnDecide', 'activeTreeId'] as const
const prints = (groups: Fields) => Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, print(v)]))
const plainNode = (n: MindNode) => stable(without(n, NOISE))
const plainTree = (t: MindTree) =>
  stable({ ...without(t, NOISE), nodes: Object.fromEntries(Object.entries(t.nodes).map(([k, n]) => [k, without(n, NOISE)])) })
const unstamped = <T extends MindTree | MindNode>(o: T): T => without(o, ['stamp']) as unknown as T
const bareTree = (t: MindTree): MindTree => ({
  ...unstamped(t), nodes: Object.fromEntries(Object.entries(t.nodes).map(([k, n]) => [k, unstamped(n)]))
})

export const newKey = () => crypto.randomBytes(24).toString('base64url')
/** The state before the first numbered save. Depends only on what is stored. */
export function firstSync(key: string, trees: readonly MindTree[]): SyncState {
  const seq = trees.length ? 1 : 0
  return { key, seq, since: seq, gone: {}, pruned: 0, base: seq + '.' + sign(key, ['base', seq]) }
}
export function readSync(raw: unknown): SyncState | undefined {
  const s = raw as SyncState | undefined
  return s && typeof s.key === 'string' && s.key && Number.isSafeInteger(s.seq) && Number.isSafeInteger(s.since) &&
    Number.isSafeInteger(s.pruned) && s.gone && typeof s.gone === 'object' && typeof s.base === 'string' ? s : undefined
}
const markOf = (o: { stamp?: unknown }, sync: SyncState): Mark => {
  const m = o.stamp as Mark | undefined
  return m && Number.isSafeInteger(m.a) && Number.isSafeInteger(m.v) ? { a: m.a, v: m.v } : { a: sync.since, v: sync.since }
}

/** Number one save: mark what it added or changed, and remember what it removed. */
export function advance(before: readonly MindTree[], after: readonly MindTree[], sync: SyncState): { trees: MindTree[]; sync: SyncState } {
  const seq = sync.seq + 1
  const gone = { ...sync.gone }
  const trees = after.map((tree) => {
    const old = before.find((t) => sameTree(t, tree))
    const nodes: Record<string, MindNode> = {}
    for (const [id, node] of Object.entries(tree.nodes)) {
      const was = old?.nodes[id]
      const mark = was && markOf(was, sync)
      nodes[id] = { ...node, stamp: mark && plainNode(was) === plainNode(node) ? mark : { a: mark?.a ?? seq, v: seq } }
    }
    for (const id of Object.keys(old?.nodes ?? {})) if (!nodes[id]) gone[tree.id + '/' + id] = seq
    const mark = old && markOf(old, sync)
    return { ...tree, nodes, stamp: { a: mark?.a ?? seq, v: mark && stable(treeGroups(old)) === stable(treeGroups(tree)) ? mark.v : seq } }
  })
  for (const old of before) {
    if (after.some((t) => sameTree(t, old))) continue
    for (const id of Object.keys(gone)) if (id.startsWith(old.id + '/')) delete gone[id]
    gone[old.id] = seq
  }
  let { pruned } = sync
  const entries = Object.entries(gone).sort(([, x], [, y]) => x - y)
  if (entries.length > MAX_GONE)
    for (const [id, at] of entries.slice(0, entries.length - MAX_GONE / 2)) {
      delete gone[id]
      pruned = Math.max(pruned, at)
    }
  return { trees, sync: { ...sync, seq, gone, pruned, base: seq + '.' + sign(sync.key, ['base', seq]) } }
}

const treeParts = (t: TreeIdentity, s: Stamp) => ['tree', t.id, t.rootId, t.createdAt, s.a, s.n, s.f]
const nodeParts = (t: TreeIdentity, id: string, s: Stamp) => ['node', t.id, t.rootId, t.createdAt, id, s.a, s.f]
/** What a client is given: the stored state with signed stamps instead of marks. */
export function present<P extends { trees: MindTree[]; prefs: UserPrefs }>(state: P, sync: SyncState): P & { base: string } {
  const issue = (a: number, groups: Fields, parts: (s: Stamp) => unknown[], n?: number): Stamp => {
    const s: Stamp = { a, ...(n === undefined ? {} : { n }), f: prints(groups), s: '' }
    return { ...s, s: sign(sync.key, parts(s)) }
  }
  const trees = state.trees.map((tree) => ({
    ...tree,
    stamp: issue(markOf(tree, sync).a, treeGroups(tree), (s) => treeParts(tree, s), sync.seq),
    nodes: Object.fromEntries(
      Object.entries(tree.nodes).map(([id, node]) => [
        id, { ...node, stamp: issue(markOf(node, sync).a, nodeGroups(node), (s) => nodeParts(tree, id, s)) }
      ])
    )
  }))
  const prefs = { ...state.prefs, stamp: issue(0, pick(state.prefs, PREFS), (s) => ['prefs', s.n, s.f], sync.seq) }
  return { ...state, trees, prefs, base: sync.base }
}

function readStamp(raw: unknown, key: string, parts: (s: Stamp) => unknown[]): Stamp | undefined {
  const s = raw as Stamp | undefined
  return s && typeof s === 'object' && s.f && typeof s.f === 'object' && typeof s.s === 'string' && sign(key, parts(s)) === s.s ? s : undefined
}
/** The load a request-level base was issued for. A base that does not check out is refused. */
function readBase(raw: unknown, sync: SyncState): number | undefined {
  if (raw === undefined) return undefined
  const seq = Number(String(raw).split('.')[0])
  if (!Number.isSafeInteger(seq) || raw !== seq + '.' + sign(sync.key, ['base', seq])) throw noBase()
  return seq
}
const changed = (now: Fields, s: Stamp) => Object.entries(now).filter(([k, v]) => print(v) !== s.f[k]).map(([k]) => k)

/** Refuse an id that is not provably new. */
function checkNew(id: string, title: string, loaded: number | undefined, sync: SyncState) {
  const at = sync.gone[id]
  if (at !== undefined && (loaded === undefined || loaded < at)) throw deleted(title)
  if (sync.pruned > 0 && (loaded === undefined || loaded < sync.pruned)) throw noBase()
}
function checkShape(tree: MindTree) {
  const bad = () => refuse('INVALID', '脉络数据不完整，本次保存未写入。')
  if (!tree || typeof tree.id !== 'string' || !tree.id || typeof tree.title !== 'string' || !tree.nodes || !Array.isArray(tree.merges)) throw bad()
  if (!has(tree.nodes, tree.rootId)) throw bad()
  for (const [id, node] of Object.entries(tree.nodes))
    if (!node || node.id !== id || !Array.isArray(node.childrenOrder) || (id === tree.rootId ? node.parentId !== null : !has(tree.nodes, node.parentId ?? ''))) throw bad()
  for (const id of Object.keys(tree.nodes)) if (!reachesRoot(tree.nodes, id, tree.rootId)) throw bad()
}
function reachesRoot(nodes: Record<string, MindNode>, id: string, rootId: string): boolean {
  const seen = new Set<string>()
  for (let at: string | null = id; at && !seen.has(at); at = nodes[at]?.parentId ?? null) {
    if (at === rootId) return true
    seen.add(at)
  }
  return false
}
/** Records of dispatches and adoptions exist only for trees and nodes already stored. */
const carriesRecords = (n: MindNode) => Boolean(n.evidenceIds?.length || n.versionId || n.draft || n.restored || n.contextRunId || n.distillMeta?.pendingRunId)

/**
 * Accept a tree the client made itself. Returns undefined if it is stored already.
 * `verb` marks a request that says "create" instead of just containing the tree.
 */
export function admitTree(tree: MindTree, stored: readonly MindTree[], sync: SyncState, loaded: number | undefined, verb = false): MindTree | undefined {
  checkShape(tree)
  const live = stored.find((t) => t.id === tree.id)
  if (live) {
    // The same request once more, for example after a lost answer.
    if (plainTree(live) === plainTree(tree)) return undefined
    throw verb ? refuse('CONFLICT', '「' + tree.title + '」已存在，未重复新建。' + reload) : noBase()
  }
  if (Object.entries(tree.nodes).some(([id, n]) => carriesRecords(n) || readStamp(n.stamp, sync.key, (s) => nodeParts(tree, id, s)))) throw noBase()
  checkNew(tree.id, tree.title, loaded, sync)
  if (!verb && loaded === undefined && sync.since > 0) throw noBase()
  return bareTree(tree)
}

/** Merge one tree the client loaded earlier with the tree as it is now. */
function mergeTree(live: MindTree, tree: MindTree, stamp: Stamp, sync: SyncState): MindTree {
  const loaded = stamp.n!
  if (!has(tree.nodes, tree.rootId)) throw refuse('INVALID', '主线节点缺失，本次保存未写入。')
  const nodes: Record<string, MindNode> = {}
  const touched = new Set<string>()
  const reordered = new Map<string, string[]>()
  let edited = false
  const touch = (id: string | null | undefined) => { if (id) touched.add(id) }

  for (const [id, now] of Object.entries(live.nodes)) {
    const mark = markOf(now, sync)
    const node = has(tree.nodes, id) ? tree.nodes[id] : undefined
    if (!node) {
      // Added after this client loaded: it cannot mean to delete it.
      if (mark.a > loaded) nodes[id] = now
      else if (mark.v > loaded) throw conflict(now.title)
      else { edited = true; touch(now.parentId) }
      continue
    }
    if (node.id !== id || !Array.isArray(node.childrenOrder)) throw refuse('INVALID', '节点数据不完整，本次保存未写入。')
    const s = readStamp(node.stamp, sync.key, (x) => nodeParts(tree, id, x))
    if (!s || s.a !== mark.a) {
      if (plainNode(node) !== plainNode(now)) throw noBase()
      nodes[id] = now
      continue
    }
    const mine = changed(nodeGroups(node), s)
    if (!mine.length) { nodes[id] = now; continue }
    if (mine.includes('locked')) throw refuse('READ_ONLY', '派发记录和提炼依据不能直接改写，本次保存未写入。')
    const theirs = changed(nodeGroups(now), s)
    const next = { ...now } as MindNode & Fields
    for (const group of mine) {
      if (group === 'childrenOrder') { reordered.set(id, node.childrenOrder); touch(id); continue }
      const [a, b] = group === 'rest' ? [nodeRest(node), nodeRest(now)] : [node[group as 'title'], now[group as 'title']]
      if (theirs.includes(group) && print(a) !== print(b)) throw conflict(now.title)
      if (group === 'rest') {
        for (const k of Object.keys(b as Fields)) delete next[k]
        Object.assign(next, a)
      } else if (has(node, group)) next[group] = a
      else delete next[group]
      if (group === 'parentId') { touch(now.parentId); touch(node.parentId) }
    }
    // Deciding locks the text on screen. It must still be that text.
    if (mine.includes('status') && theirs.includes('conclusion') && print(node.conclusion) !== print(now.conclusion)) throw conflict(now.title)
    next.rev = (now.rev ?? 0) + 1
    next.updatedAt = Math.max(now.updatedAt, node.updatedAt)
    nodes[id] = next
    edited = true
  }

  for (const [id, node] of Object.entries(tree.nodes)) {
    if (has(live.nodes, id)) continue
    if (!node || node.id !== id || !Array.isArray(node.childrenOrder)) throw refuse('INVALID', '节点数据不完整，本次保存未写入。')
    const s = readStamp(node.stamp, sync.key, (x) => nodeParts(tree, id, x))
    if (s) {
      // It was stored once and is gone. It never comes back, and an edit of it is not hidden.
      if (changed(nodeGroups(node), s).some((k) => k !== 'childrenOrder')) throw deleted(node.title)
      continue
    }
    if (carriesRecords(node)) throw noBase()
    checkNew(tree.id + '/' + id, node.title, loaded, sync)
    nodes[id] = unstamped(node)
    edited = true
    touch(node.parentId)
  }

  for (const [id, node] of Object.entries(nodes)) {
    if (id === live.rootId) continue
    if (has(nodes, node.parentId ?? '')) continue
    const parent = tree.nodes[node.parentId ?? ''] ?? live.nodes[node.parentId ?? '']
    // Removed here with something new under it elsewhere, or the other way round.
    throw has(live.nodes, node.parentId ?? '') ? conflict(parent?.title ?? node.title) : deleted(parent?.title ?? node.title)
  }
  for (const id of touched) {
    const parent = nodes[id]
    if (!parent) continue
    const now = live.nodes[id]?.childrenOrder ?? []
    const mine = reordered.get(id) ?? (live.nodes[id] ? now : parent.childrenOrder)
    const isChild = (c: string) => nodes[c]?.parentId === id
    const theirsMoved = live.nodes[id] && reordered.has(id) &&
      print(now) !== readStamp(tree.nodes[id].stamp, sync.key, (x) => nodeParts(tree, id, x))!.f.childrenOrder
    const common = (list: string[], other: string[]) => list.filter((c) => isChild(c) && other.includes(c)).join()
    if (theirsMoved && common(mine, now) !== common(now, mine)) throw conflict(parent.title)
    const lead = theirsMoved ? now : mine
    const order = [...new Set([...lead, ...mine, ...now, ...Object.keys(nodes)])].filter(isChild)
    if (order.join() !== parent.childrenOrder.join()) nodes[id] = { ...parent, childrenOrder: order }
  }
  for (const id of Object.keys(nodes)) if (!reachesRoot(nodes, id, live.rootId)) throw conflict(nodes[id].title)

  const mine = changed(treeGroups(tree), stamp)
  const theirs = changed(treeGroups(live), stamp)
  const next = { ...live, nodes } as MindTree & Fields
  for (const group of mine) {
    if (theirs.includes(group) && print(treeGroups(tree)[group]) !== print(treeGroups(live)[group])) throw conflict(live.title)
    const keys = group === 'link' ? TREE_LINK : group === 'rest' ? Object.keys(treeGroups(live).rest as Fields) : [group]
    for (const k of keys) delete next[k]
    Object.assign(next, group === 'link' ? pick(tree, TREE_LINK) : group === 'rest' ? treeGroups(tree).rest : { [group]: (tree as unknown as Fields)[group] })
    edited = true
  }
  if (!edited) return live
  next.updatedAt = Math.max(live.updatedAt, tree.updatedAt)
  for (const [id, node] of Object.entries(nodes)) {
    const before = live.nodes[id]
    if (!before || node.status === before.status || (node.status !== 'decided' && node.status !== 'rejected')) continue
    // Closed by the client while something under it changed that it has not seen.
    const open = validateNodeCanFinalize(next, id, node.status === 'decided' ? 'decide' : 'reject').incompleteDescendants
    if (open.some((n) => live.nodes[n.id] && markOf(live.nodes[n.id], sync).v > loaded)) throw conflict(node.title)
  }
  return next
}

/** Whether the client changed anything about a tree that is no longer there. */
function editedCopy(tree: MindTree, stamp: Stamp, sync: SyncState): boolean {
  if (changed(treeGroups(tree), stamp).length) return true
  return Object.entries(tree.nodes).some(([id, node]) => {
    const s = readStamp(node.stamp, sync.key, (x) => nodeParts(tree, id, x))
    return !s || changed(nodeGroups(node), s).length > 0
  })
}

/**
 * Apply a whole-state save. Returns the state to store, or throws without any effect.
 * `hasPrefs` tells whether preferences have been stored before.
 */
export function mergeClient(
  stored: { trees: MindTree[]; prefs: UserPrefs }, sync: SyncState, save: ClientSave, hasPrefs: boolean
): { trees: MindTree[]; prefs: UserPrefs; changed: boolean } {
  if (!Array.isArray(save.trees)) throw refuse('INVALID', '缺少脉络数据，本次保存未写入。')
  if (new Set(save.trees.map((t) => t?.id)).size !== save.trees.length) throw refuse('INVALID', '脉络 ID 重复，本次保存未写入。')
  const removed = save.removed
  if (removed && save.trees.some((t) => sameTree(t, removed)))
    throw refuse('INVALID', '同一脉络既要保存又要删除，本次保存未写入。')
  const stamps = new Map<MindTree, Stamp>()
  for (const tree of save.trees) {
    const s = readStamp(tree?.stamp, sync.key, (x) => treeParts(tree, x))
    if (s) stamps.set(tree, s)
  }
  const prefs = (save.prefs ?? {}) as Partial<UserPrefs> & { stamp?: unknown }
  const prefStamp = readStamp(prefs.stamp, sync.key, (x) => ['prefs', x.n, x.f])
  // The latest load this request proves.
  const known = [readBase(save.base, sync), prefStamp?.n, ...[...stamps.values()].map((s) => s.n)].filter((n) => n !== undefined)
  const loaded = known.length ? Math.max(...known) : undefined

  const next = new Map(stored.trees.map((t) => [t.id, t]))
  const fresh: MindTree[] = []
  if (removed) for (const t of stored.trees) if (sameTree(t, removed)) next.delete(t.id)
  for (const tree of save.trees) {
    const stamp = stamps.get(tree)
    const live = stored.trees.find((t) => t.id === tree?.id)
    if (!stamp) {
      const made = admitTree(tree, stored.trees, sync, loaded)
      if (made) fresh.push(made)
    } else if (!live || !sameTree(live, tree) || markOf(live, sync).a !== stamp.a) {
      if (editedCopy(tree, stamp, sync)) throw deleted(tree.title)
    } else next.set(live.id, mergeTree(live, tree, stamp, sync))
  }
  for (const t of stored.trees) {
    if (!next.has(t.id) || save.trees.some((x) => x.id === t.id)) continue
    if (loaded !== undefined && markOf(t, sync).a > loaded) continue
    throw refuse('REMOVAL', '请求里没有「' + t.title + '」。删除脉络须明确说明，不能靠省略。' + reload)
  }

  const nextPrefs = { ...stored.prefs }
  for (const k of PREFS) {
    const value = prefs[k]
    if (prefStamp ? print(value) === prefStamp.f[k] || (value === undefined && prefStamp.f[k] === undefined) : value === undefined) continue
    if (print(value) === print(nextPrefs[k])) continue
    // Handed out with a stamp, so without one next to stamped trees they were set on purpose.
    if (!prefStamp && hasPrefs && loaded === undefined) throw noBase()
    if (value === undefined) delete nextPrefs[k]
    else Object.assign(nextPrefs, { [k]: value })
  }
  const trees = [...fresh, ...next.values()]
  return {
    trees, prefs: nextPrefs,
    changed: fresh.length > 0 || trees.length !== stored.trees.length || stored.trees.some((t) => next.get(t.id) !== t) ||
      stable(nextPrefs) !== stable(stored.prefs)
  }
}
/** The load named by a request that only carries a base. */
export const loadedAt = readBase
