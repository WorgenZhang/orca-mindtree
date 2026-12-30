// Stored history of the texts of one tree.
//
// Each version has its own entry with its whole content. It is written before the text it
// describes and nothing points to it yet. The text and the pointer to its version are one value
// (the main line's document, or the node inside the state), so they change together: that write
// is the moment a version comes to exist. The index only lists versions for reading. It is
// written last and rebuilt from the pointer when that failed.
//
//   1. mindtree.version.<tree>.<id>   content, never changed again
//   2. document or state              text + pointer
//   3. mindtree.versions.<tree>       index
//
// A version entry that no pointer or index knows belongs to a write that never happened. It is
// not shown and is swept away.
//
// Removing goes by the entries themselves, each of which names its text, and never by the index
// alone: the index may miss a version whose third step failed.
import crypto from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { ContextError } from './core/context.ts'
import { textPrint } from './core/paragraphs.ts'
import {
  compareContents, contentKey, differenceOf, emptyContent, needsOf, type Content, type Draft, type Origin, type Version, type VersionMeta, type Where
} from './core/versions.ts'
import type { MindNode, MindTree } from './core/types.ts'
import { treeDigest } from './context.ts'

type Chain = {
  head: string | null
  items: VersionMeta[]
  // Removed by the user: how many, and when last.
  cleared?: { count: number; at: number }
}
type Index = {
  v: 1
  chains: Record<string, Chain>
  // Content entries of cleared versions that are still to be deleted.
  trash?: string[]
}
/** The text as stored now, with the version it says it is. */
export type Current = { content: Content; pointer?: string; draft?: Draft; derived: boolean }
export type State = 'recorded' | 'empty' | 'draft' | 'existing' | 'external'
export type Prepared = { tree: MindTree; chain: string; pointer?: string; versions: Version[] }

export const DOC = 'doc'
const PREFIX = 'mindtree.version'
/** A node made again under an old id has another creation time, so it starts anew. */
export const chainOf = (node: Pick<MindNode, 'id' | 'createdAt'>) => node.id + '@' + node.createdAt
const clean = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const damaged = () => new ContextError('版本历史存储异常，请先备份。', 'HISTORY')

export function createVersionStore(storage: OrcaWorkerApi['storage'], now: () => number, log: (text: string) => void = () => {}, leftover: () => void = () => {}) {
  const indexKey = (digest: string) => PREFIX + 's.' + digest
  const valueKey = (digest: string, id: string) => PREFIX + '.' + digest + '.' + id

  async function loadIndex(tree: MindTree): Promise<Index> {
    const raw = (await storage.get(indexKey(treeDigest(tree)))) as Index | null | undefined
    if (raw == null) return { v: 1, chains: {} }
    if (raw.v !== 1 || !raw.chains) throw damaged()
    return structuredClone(raw)
  }
  const saveIndex = (tree: MindTree, index: Index) => storage.set(indexKey(treeDigest(tree)), clean(index) as never)
  async function read(tree: MindTree, id: string): Promise<Version> {
    const raw = (await storage.get(valueKey(treeDigest(tree), id))) as unknown as Version | null
    if (!raw?.content || typeof raw.content.text !== 'string') throw new ContextError('这个版本的内容已清理或无法读取。', 'GONE')
    return raw
  }
  const metaOf = ({ content: _, chain: _c, ...meta }: Version): VersionMeta => meta

  /** The chain as it really is: what the index lists, plus what the pointer proves was written since. */
  async function chainFor(tree: MindTree, chain: string, pointer: string | undefined, index: Index): Promise<Chain> {
    const known = index.chains[chain] ?? { head: null, items: [] }
    if (!pointer) return known
    const missing: VersionMeta[] = []
    for (let id: string | null = pointer; id && !known.items.some((m) => m.id === id);) {
      // Only a version that is gone ends the walk. A failed read must not make the rest look unused.
      const version: Version | undefined = await read(tree, id).catch((e) => { if (e instanceof ContextError) return undefined; throw e })
      if (!version || version.chain !== chain) break
      missing.unshift(metaOf(version))
      id = version.parent
    }
    return missing.length || known.head !== pointer
      ? { ...known, head: known.items.some((m) => m.id === pointer) || missing.length ? pointer : known.head, items: [...known.items, ...missing] }
      : known
  }
  const headOf = (chain: Chain) => chain.items.find((m) => m.id === chain.head)
  const keyOf = (c: Current) => contentKey(c.content, c.derived)
  function stateOf(chain: Chain, current: Current): State {
    const head = headOf(chain)
    if (!head) return current.content.text.trim() ? (validDraft(current) ? 'draft' : 'existing') : 'empty'
    if (head.key === keyOf(current)) return 'recorded'
    return validDraft(current) ? 'draft' : 'external'
  }
  const validDraft = (c: Current) => Boolean(c.draft && c.draft.print === textPrint(c.content.text))

  /**
   * Write the versions a change needs, without pointing to them yet. The text that is about to
   * be replaced is kept first if no version has it: typed text that was not finished, text from
   * before versions, or text another writer left.
   */
  async function prepareLocked(tree: MindTree, chain: string, before: Current, next: Content | undefined, origin: Origin, where: Where): Promise<Prepared> {
    const history = await chainFor(tree, chain, before.pointer, await loadIndex(tree))
    const head = headOf(history)
    const versions: Version[] = []
    let last: { id: string; key: string; content?: Content } | undefined = head && { id: head.id, key: head.key }
    const at = now()
    const add = async (content: Content, o: Origin, extra: { since?: number } = {}) => {
      const key = contentKey(content, before.derived)
      if (last?.key === key) return
      const previous = last ? last.content ?? (await read(tree, last.id).then((v) => v.content, emptyContent)) : emptyContent()
      const { draft: _, ...from } = o
      const version: Version = {
        ...from, ...extra, id: crypto.randomUUID(), chain, parent: last?.id ?? null, at, key,
        chars: content.text.length, bytes: 0, needs: needsOf(content), ...(last && previous.text === content.text ? { sameText: true as const } : {}),
        delta: differenceOf(previous, content, compareContents(previous, content, where), before.derived), content: clean(content)
      }
      version.bytes = JSON.stringify(version).length
      versions.push(version)
      last = { id: version.id, key, content: version.content }
    }
    const state = stateOf(history, before)
    // Nothing about the text changes, so there is nothing to record before it.
    if (next && state !== 'draft' && contentKey(next, before.derived) === keyOf(before)) return { tree, chain, pointer: before.pointer, versions }
    if (state === 'draft') await add(before.content, { kind: 'manual', ...(before.draft!.via ? { via: before.draft!.via } : {}) }, { since: before.draft!.since })
    if (state === 'existing') await add(before.content, { kind: 'existing' })
    if (state === 'external') await add(before.content, { kind: 'external' })
    if (next && (next.text.trim() || last)) await add(next, origin)
    const digest = treeDigest(tree)
    try {
      for (const v of versions) await storage.set(valueKey(digest, v.id), clean(v) as never)
    } catch (error) {
      await discard({ tree, chain, versions })
      throw error
    }
    return { tree, chain, pointer: last?.id ?? before.pointer, versions }
  }
  /** The text was not written after all. */
  async function discard({ tree, versions }: Pick<Prepared, 'tree' | 'chain' | 'versions'>) {
    for (const v of versions) await storage.delete(valueKey(treeDigest(tree), v.id)).catch(() => undefined)
  }
  /** After the text is written. A failure here loses nothing, the pointer leads to the versions. */
  async function publishLocked(prepared: readonly Prepared[]) {
    for (const digest of new Set(prepared.map((p) => treeDigest(p.tree)))) {
      const own = prepared.filter((p) => treeDigest(p.tree) === digest && p.versions.length)
      if (!own.length) continue
      const { tree } = own[0]
      try {
        const index = await loadIndex(tree)
        for (const p of own) index.chains[p.chain] = await chainFor(tree, p.chain, p.pointer, index)
        await saveIndex(tree, index)
        await emptyTrash(tree, index)
      } catch (error) {
        log('版本索引未写入，下次会按正文补上：' + (error instanceof Error ? error.message : String(error)))
      }
    }
  }

  /**
   * Forget earlier versions. The index stops listing them first, then their content goes, so an
   * interruption leaves whole versions or none. Returns what is still referenced.
   */
  async function clearLocked(tree: MindTree, chain: string, pointer: string | undefined, ids: readonly string[]) {
    const index = await loadIndex(tree)
    const history = await chainFor(tree, chain, pointer, index)
    const gone = history.items.filter((m) => ids.includes(m.id) && m.id !== history.head).map((m) => m.id)
    index.chains[chain] = {
      ...history, items: history.items.filter((m) => !gone.includes(m.id)),
      cleared: { count: (history.cleared?.count ?? 0) + gone.length, at: now() }
    }
    // Contents of this text that nothing lists or points to go as well.
    const kept = new Set([...Object.values(index.chains).flatMap((c) => c.items.map((m) => m.id)), ...gone])
    index.trash = [...new Set([...(index.trash ?? []), ...gone, ...(await looseIn(tree, kept, (c) => c === chain))])]
    await saveIndex(tree, index)
    await emptyTrash(tree, index)
    return gone.length
  }
  /** Contents of the wanted texts that are not among `known`. */
  async function looseIn(tree: MindTree, known: ReadonlySet<string>, wanted: (chain: string) => boolean): Promise<string[]> {
    const own = PREFIX + '.' + treeDigest(tree) + '.'
    const found: string[] = []
    for (const key of await storage.keys()) {
      const id = key.slice(own.length)
      if (!key.startsWith(own) || known.has(id)) continue
      const raw = (await storage.get(key)) as unknown as Partial<Version> | null
      if (typeof raw?.chain === 'string' && wanted(raw.chain)) found.push(id)
    }
    return found
  }
  /** The list of what is still to be deleted stays in the index until all of it is. */
  async function emptyTrash(tree: MindTree, index: Index): Promise<boolean> {
    if (!index.trash?.length) return true
    try {
      for (const id of index.trash) await storage.delete(valueKey(treeDigest(tree), id))
      const { trash: _, ...rest } = index
      if (Object.keys(rest.chains).length) await saveIndex(tree, rest)
      else await storage.delete(indexKey(treeDigest(tree)))
      return true
    } catch (error) {
      leftover()
      log('已清理的版本还有残留，稍后自动再删：' + (error instanceof Error ? error.message : String(error)))
      return false
    }
  }

  /**
   * Whatever belongs to removed nodes, or to the whole tree, listed or not. Throws unless all of
   * it is gone. May be repeated.
   */
  async function removeLocked(tree: MindTree, nodeIds?: readonly string[]) {
    const digest = treeDigest(tree)
    if (!nodeIds) {
      const own = (await storage.keys()).filter((k) => k.startsWith(PREFIX + '.' + digest + '.') || k === indexKey(digest))
      for (const key of own) await storage.delete(key)
      return
    }
    const of = (chain: string) => chain !== DOC && nodeIds.includes(chain.slice(0, chain.lastIndexOf('@')))
    const index = await loadIndex(tree).catch((e) => { if (e instanceof ContextError) return undefined; throw e })
    // A damaged index is left for a backup, the texts go all the same.
    if (!index) {
      for (const id of await looseIn(tree, new Set(), of)) await storage.delete(valueKey(digest, id))
      return
    }
    const gone = Object.keys(index.chains).filter(of)
    const listed = gone.flatMap((c) => index.chains[c].items.map((m) => m.id))
    const loose = await looseIn(tree, new Set(Object.values(index.chains).flatMap((c) => c.items.map((m) => m.id))), of)
    if (!gone.length && !loose.length && !index.trash?.length) return
    index.trash = [...new Set([...(index.trash ?? []), ...listed, ...loose])]
    for (const c of gone) delete index.chains[c]
    if (!index.trash.length) delete index.trash
    if (index.trash) await saveIndex(tree, index)
    if (!(await emptyTrash(tree, index))) throw new Error('版本内容未删完')
  }

  /**
   * At start: entries of trees and nodes that are gone, for example because an older version of
   * this plugin removed them, and entries of writes that never happened.
   */
  async function sweepLocked(trees: readonly MindTree[], pointersOf: (tree: MindTree) => Promise<{ chain: string; pointer?: string }[]>) {
    const keys = (await storage.keys()).filter((k) => k.startsWith(PREFIX + '.') || k.startsWith(PREFIX + 's.'))
    if (!keys.length) return
    const live = new Map(trees.map((t) => [treeDigest(t), t]))
    const digestOf = (key: string) => key.split('.')[2]
    for (const key of keys) if (!live.has(digestOf(key))) await storage.delete(key)
    for (const [digest, tree] of live) {
      const own = keys.filter((k) => digestOf(k) === digest)
      if (!own.length) continue
      const index = await loadIndex(tree).catch((e) => { if (e instanceof ContextError) return undefined; throw e })
      if (!index) continue
      const pointers = await pointersOf(tree)
      const before = JSON.stringify(index)
      for (const { chain, pointer } of pointers) if (pointer || index.chains[chain]) index.chains[chain] = await chainFor(tree, chain, pointer, index)
      for (const chain of Object.keys(index.chains)) if (!pointers.some((p) => p.chain === chain)) delete index.chains[chain]
      delete index.trash
      const known = new Set(Object.values(index.chains).flatMap((c) => c.items.map((m) => m.id)))
      // Contents first: until they are gone, the stored index still says what is to be deleted.
      for (const key of own) if (key.startsWith(PREFIX + '.') && !known.has(key.split('.')[3])) await storage.delete(key)
      if (JSON.stringify(index) !== before) await saveIndex(tree, index)
    }
  }

  const history = async (tree: MindTree, chain: string, current: Current) => {
    const found = await chainFor(tree, chain, current.pointer, await loadIndex(tree))
    return { ...found, state: stateOf(found, current), key: keyOf(current) }
  }
  const saveOrder = { indexKey, valueKey }
  return { ...saveOrder, stateOf, read, history, prepareLocked, discard, publishLocked, clearLocked, removeLocked, sweepLocked }
}
export type VersionStore = ReturnType<typeof createVersionStore>
