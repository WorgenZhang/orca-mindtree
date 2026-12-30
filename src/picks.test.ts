// Single-message choices: what is saved is what is sent, and nothing widens it quietly.
import { assert, describe, test } from 'orca/testing'
import { chatId, payloadOf } from './context.fixture.ts'
import type { RecordLine } from './core/context.ts'
import { deferred, pick, rejects, T, world } from './review.fixture.ts'

const at = (id: string, role: 'user' | 'assistant', text: string, minute: number): RecordLine => ({ id, role, text, at: T + minute * 60_000, nontext: 0 })
const sel = async (w: any, node = w.branch) => (await w.ctx(node)).selection
const list = async (w: any, extra: object = {}, node = w.branch, i = 0) =>
  (await w.plan('messages', { sourceId: (await sel(w, node)).sources[i].id, ...extra }, node)).messages
/** Tick by id. The hash comes from the list, as on screen. */
async function choose(w: any, mode: string, ids: string[], node = w.branch, i = 0) {
  const { sources, revision } = await sel(w, node)
  const { keys } = await list(w, { all: 'range' }, node, i)
  const items = ids.map((id) => keys.find((k: string[]) => k[0] === id) ?? [id, '0'.repeat(16)])
  return (await w.plan('pick', { sourceId: sources[i].id, selectionRevision: revision, mode, items }, node)).selection
}
const sentLines = (w: any, n = -1) => payloadOf(w.orca.sent.at(n).body).lines.map((l: any) => l.text)
/** Everything of the reference sources as stored. */
const stored = async (w: any): Promise<any> => {
  const key = (await w.storage.keys()).find((k: string) => k.startsWith('mindtree.context.'))
  return w.storage.get(key)
}
const six = (w: any) => { w.a.lines = [1, 2, 3, 4, 5, 6].map((n) => at('a' + n, n % 2 ? 'user' : 'assistant', n === 5 ? '同文' : 'M' + n + ' 灌溉', n)) }
const range = (from: number, to: number) => ({
  ...pick(1), mode: 'range', startWall: new Date(T + from * 60_000).toISOString().slice(0, 16), endWall: new Date(T + to * 60_000).toISOString().slice(0, 16)
})

describe('选消息：保存的就是发送的', () => {
  test('仅所选：支线派发、续派、主线首次和增量都只发这些，重启后照旧', () =>
    world(false, async (w) => {
      six(w)
      await w.set([pick(1)])
      await choose(w, 'only', ['a2', 'a5'])
      const first = await w.run()
      assert.deepEqual(sentLines(w), ['M2 灌溉', '同文'])
      assert.ok(first.source.includes('2 条（仅所选）'))
      await w.restart()
      assert.deepEqual((await sel(w)).sources[0].pick.count, 2)
      await w.run()
      assert.deepEqual(sentLines(w), ['M2 灌溉', '同文'])
      await w.set([pick(1)], false, w.root)
      await choose(w, 'only', ['a1', 'a4'], w.root)
      const root = await w.run(w.root)
      assert.deepEqual(sentLines(w), ['M1 灌溉', 'M4 灌溉'])
      await w.plan('adopt', { request: root.request, selected: [{ index: 0, confirmed: true, text: root.candidate[0].text }] }, w.root)
      await choose(w, 'only', ['a6'], w.root)
      await w.run(w.root)
      assert.equal(payloadOf(w.orca.sent.at(-1).body).mode, 'changes')
      assert.deepEqual(sentLines(w), ['M6 灌溉'])
    }))

  test('排除：其余全部发送，新到的只计提示，不并入已冻结的执行', () =>
    world(false, async (w) => {
      six(w)
      await w.set([pick(1)])
      await choose(w, 'except', ['a1', 'a5'])
      const { request, source } = await w.plan('prepare', { botId: 'bot-x' })
      assert.ok(source.includes('4 条（已排除 2 条）'))
      w.a.lines.push(at('new', 'user', 'OUT_NEW', 60 * 24 * 365 * 50))
      await w.plan('send', { request })
      assert.deepEqual(sentLines(w), ['M2 灌溉', 'M3 灌溉', 'M4 灌溉', 'M6 灌溉'])
      const { cards } = (await w.plan('inspect')).inspection
      assert.equal(cards[0].updates, 1)
      assert.equal(cards[0].excluded, 2)
      // 保存排除项之后到来、但在下次执行之前的消息会列明数量
      w.a.lines.splice(-1, 1, at('late', 'user', 'LATE', (Date.now() - T) / 60_000))
      await new Promise((r) => setTimeout(r, 5))
      const again = (await w.plan('inspect')).inspection.cards[0]
      assert.equal(again.fresh, 1)
    }))

  test('清空后为零条：不能发送，也不退回范围内全部', () =>
    world(false, async (w) => {
      six(w)
      await w.set([pick(1), pick(2)])
      await choose(w, 'only', [])
      assert.match(await rejects(w.plan('prepare', { botId: 'bot-x' })), /没有选中任何消息，未发送/)
      const { cards } = (await w.plan('inspect')).inspection
      assert.deepEqual([cards[0].ok, cards[0].code, cards[1].ok], [false, 'EMPTY', true])
      await choose(w, 'only', ['a1'])
      await choose(w, 'only', [])
      await w.restart()
      assert.deepEqual((await sel(w)).sources[0].pick.count, 0)
      assert.match(await rejects(w.plan('prepare', { botId: 'bot-x' })), /没有选中任何消息/)
      assert.match(await rejects(choose(w, 'except', [])), /没有排除任何消息/)
      await choose(w, 'except', ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'])
      assert.match(await rejects(w.plan('prepare', { botId: 'bot-x' })), /排除后没有剩余消息/)
      assert.equal(w.orca.sent.length, 0)
      const all = await choose(w, 'all', [])
      assert.equal(all.sources[0].pick, undefined)
      assert.equal(all.sources[0].mode, 'all')
    }))

  test('两窗同文、同一 ID 出现在两窗、同窗同文不同 ID 都分清', () =>
    world(false, async (w) => {
      w.a.lines = [at('same', 'user', '同文', 1), at('x', 'user', '同文', 2), at('y', 'user', 'A 独有', 3)]
      w.b.lines = [at('same', 'user', '同文', 1), at('z', 'user', 'B 独有', 2)]
      await w.set([pick(1), pick(2)])
      await choose(w, 'only', ['x'], w.branch, 0)
      await choose(w, 'only', ['same'], w.branch, 1)
      await w.run()
      const { lines } = payloadOf(w.orca.sent.at(-1).body)
      assert.deepEqual(lines.map((l: any) => [l.id, l.text]), [['S2-U1', '同文'], ['S1-U1', '同文']])
      const windows = Object.values((await stored(w)).runs).flatMap((r: any) => r.windows)
      assert.deepEqual(windows.map((x: any) => [x.chatId, x.messages.map((m: any) => m[0])]), [[chatId(1), ['x']], [chatId(2), ['same']]])
    }))

  test('已选消息被删、改写或无法唯一定位时停止并指明是哪一条', () =>
    world(false, async (w) => {
      const start = () => { six(w) }
      for (const [change, why] of [
        [() => w.a.lines.splice(1, 1), '已删除、清空或不可见'],
        [() => { w.a.lines[1].text = '改写' }, '内容或时间已变化'],
        [() => w.a.lines.push({ ...w.a.lines[1] }), '无法唯一定位']
      ] as const)
        for (const mode of ['only', 'except']) {
          start()
          await w.set([pick(1)])
          await choose(w, mode, ['a2'])
          const { request } = await w.plan('prepare', { botId: 'bot-x' })
          change()
          const said = await rejects(w.plan('send', { request }))
          assert.ok(said.includes(why) && said.includes('12:02') && said.includes('助手消息') && said.includes('00000001'), said)
          assert.ok((await rejects(w.plan('prepare', { botId: 'bot-x' }))).includes(why))
        }
      assert.equal(w.orca.sent.length, 0)
    }))

  test('第一段之后改写已选消息：停在 1 次；未选消息的变化不影响', () =>
    world(false, async (w) => {
      w.a.lines = [0, 1, 2, 3].map((n) => at('L' + n, 'user', n + '绿'.repeat(10000), n))
      await w.set([pick(1)])
      await choose(w, 'only', ['L0', 'L1', 'L2'])
      let { request } = await w.plan('prepare', { botId: 'bot-x' })
      await w.plan('send', { request })
      w.a.lines[3].text = '未选的改写'
      await w.plan('result', { request })
      assert.equal(w.orca.sent.length, 2)
      w.a.lines[2].text = '已选的改写'
      assert.match(await rejects(w.plan('result', { request })), /内容或时间已变化/)
      assert.equal(w.orca.sent.length, 2)
      assert.equal((await w.node()).contextRunId, undefined)
    }))

  test('没有唯一编号的消息不能单独勾选；唯一的无编号消息可以', () =>
    world(false, async (w) => {
      const bare = (text: string, minute: number): RecordLine => ({ role: 'user', text, at: T + minute * 60_000, nontext: 0 })
      w.a.lines = [bare('重复', 1), bare('重复', 1), bare('唯一', 2)]
      await w.set([pick(1)])
      const { items } = await list(w)
      assert.deepEqual(items.map((i: any) => i.why), ['没有唯一编号，无法单独选择', '没有唯一编号，无法单独选择', ''])
      const { keys, skipped } = await list(w, { all: 'range' })
      assert.deepEqual([keys.length, skipped], [1, 2])
      assert.match(await rejects(choose(w, 'only', [items[0].key])), /没有唯一编号/)
      await choose(w, 'only', [items[2].key])
      await w.run()
      assert.deepEqual(sentLines(w), ['唯一'])
    }))

  test('同一聊窗的另一个来源包含了被排除的消息：停止并说明', () =>
    world(false, async (w) => {
      six(w)
      await w.set([pick(1), range(1, 3)])
      await choose(w, 'except', ['a2'])
      assert.match(await rejects(w.plan('prepare', { botId: 'bot-x' })), /排除了 .*12:02:00 的助手消息，但同一聊窗的另一个来源包含它/)
      assert.equal(w.orca.sent.length, 0)
    }))

  test('勾选时消息已变化：不保存；选择过期：不保存', () =>
    world(false, async (w) => {
      six(w)
      await w.set([pick(1)])
      const { sources, revision } = await sel(w)
      const { keys } = await list(w, { all: 'range' })
      const save = (extra: object) => w.plan('pick', { sourceId: sources[0].id, selectionRevision: revision, mode: 'only', items: [keys[0]], ...extra })
      w.a.lines[0].text = '改写'
      assert.match(await rejects(save({})), /在你查看之后已变化/)
      assert.match(await rejects(save({ items: [keys[1], keys[1]] })), /重复/)
      assert.match(await rejects(save({ items: ['a2'] })), /格式无效/)
      assert.match(await rejects(save({ selectionRevision: revision - 1, items: [keys[1]] })), /已在别处修改/)
      assert.match(await rejects(save({ mode: 'whatever' })), /请选择发送/)
      assert.equal((await sel(w)).revision, revision)
    }))
})

describe('选消息：范围、列表和翻页', () => {
  test('改动范围：落在外面的选择要先由用户处理', () =>
    world(false, async (w) => {
      six(w)
      await w.set([pick(1)])
      await choose(w, 'only', ['a2', 'a5'])
      const { sources, revision } = await sel(w)
      const save = (extra: object) => w.plan('sources', { sources: [{ ...range(1, 3), id: sources[0].id, ...extra }], selectionRevision: revision })
      const said = await rejects(save({}))
      assert.match(said, /不包含原来选中的 1 条消息（.*12:05:00 的用户消息）/)
      assert.equal((await sel(w)).revision, revision)
      const { selection } = await save({ dropPicks: true })
      assert.deepEqual([selection.sources[0].mode, selection.sources[0].pick.count], ['range', 1])
      await w.run()
      assert.deepEqual(sentLines(w), ['M2 灌溉'])
      // 换聊窗：旧选择不适用，也不变成全部
      const now = await sel(w)
      const other = { ...pick(2), id: now.sources[0].id }
      assert.match(await rejects(w.plan('sources', { sources: [other], selectionRevision: now.revision })), /换了聊窗/)
      const moved = (await w.plan('sources', { sources: [{ ...other, dropPicks: true }], selectionRevision: now.revision })).selection
      assert.deepEqual([moved.sources[0].pick.mode, moved.sources[0].pick.count], ['only', 0])
    }))

  test('排除项全部落在新范围外：说明移除后会发送全部', () =>
    world(false, async (w) => {
      six(w)
      await w.set([pick(1)])
      await choose(w, 'except', ['a5'])
      const { sources, revision } = await sel(w)
      const save = (extra: object) => w.plan('sources', { sources: [{ ...range(1, 3), id: sources[0].id, ...extra }], selectionRevision: revision })
      assert.match(await rejects(save({})), /排除的 1 条消息.*将发送新范围内的全部消息/)
      await save({ dropPicks: true })
      await w.run()
      assert.equal(sentLines(w).length, 3)
    }))

  test('扩大范围保留原选择，不扩选', () =>
    world(false, async (w) => {
      six(w)
      await w.set([range(1, 3)])
      await choose(w, 'only', ['a2'])
      const { sources, revision } = await sel(w)
      await w.plan('sources', { sources: [{ ...pick(1), id: sources[0].id }], selectionRevision: revision })
      await w.run()
      assert.deepEqual(sentLines(w), ['M2 灌溉'])
    }))

  test('打开节点和核对之前不读聊天；列表只给片段，单条可展开', () =>
    world(false, async (w) => {
      w.a.lines = [at('long', 'user', '开头' + '长'.repeat(500) + '关键词' + '尾'.repeat(500), 1)]
      await w.set([pick(1)])
      w.orca.reads.length = 0
      await w.ctx()
      assert.equal(w.orca.reads.length, 0)
      const all = await list(w)
      assert.ok(all.items[0].text.length <= 82 && all.items[0].length === 1005)
      const hit = await list(w, { q: '关键词' })
      assert.ok(hit.items[0].text.includes('关键词') && hit.items[0].text.length <= 82)
      const { message } = await w.plan('message', { sourceId: (await sel(w)).sources[0].id, key: 'long' })
      assert.equal(message.text.length, 1005)
      assert.match(await rejects(w.plan('message', { sourceId: (await sel(w)).sources[0].id, key: 'none' })), /已不在/)
    }))

  test('角色和关键词筛选；全选分清筛选结果与整个范围；内部信件不列出', () =>
    world(false, async (w) => {
      six(w)
      w.a.lines.push({ ...at('mail', 'user', '内部信', 7), mail: ['m1'] })
      await w.set([pick(1)])
      const some = await list(w, { role: 'user', q: '灌溉' })
      assert.deepEqual([some.total, some.matched, some.hidden, some.items.map((i: any) => i.key).join()], [6, 2, 1, 'a1,a3'])
      assert.deepEqual((await list(w, { role: 'user', q: '灌溉', all: 'filter' })).keys.map((k: any) => k[0]), ['a1', 'a3'])
      assert.equal((await list(w, { role: 'user', q: '灌溉', all: 'range' })).keys.length, 6)
      // 筛选本身不改变已保存的选择
      await choose(w, 'only', ['a2'])
      await list(w, { role: 'user' })
      assert.equal((await sel(w)).sources[0].pick.count, 1)
      assert.deepEqual((await list(w, { role: 'user' })).picked.map((k: any) => k[0]), ['a2'])
    }))

  test('翻页：不重复不遗漏，途中新增、删除或游标失效都有明确提示', () =>
    world(false, async (w) => {
      const fill = () => { w.a.lines = Array.from({ length: 25 }, (_, n) => at('p' + n, n % 2 ? 'assistant' : 'user', '第' + n, n)) }
      fill()
      await w.set([pick(1)])
      for (const order of ['asc', 'desc']) {
        const seen: string[] = []
        let cursor: any
        do {
          const page = await list(w, { order, limit: 4, cursor, role: 'user' })
          assert.equal(page.moved, false)
          seen.push(...page.items.map((i: any) => i.key))
          cursor = page.next
        } while (cursor)
        const want = Array.from({ length: 13 }, (_, n) => 'p' + n * 2)
        assert.deepEqual(seen, order === 'asc' ? want : want.reverse())
      }
      const page = await list(w, { limit: 5 })
      w.a.lines.push(at('tail', 'user', '后到', 99))
      assert.equal((await list(w, { limit: 5, cursor: page.next })).moved, false)
      w.a.lines.splice(2, 0, at('mid', 'user', '补录', 1))
      const after = await list(w, { limit: 5, cursor: page.next })
      assert.deepEqual([after.moved, after.items[0].key], [true, 'p5'])
      fill()
      w.a.lines.splice(1, 1)
      assert.equal((await list(w, { limit: 5, cursor: page.next })).moved, true)
      fill()
      w.a.lines.splice(4, 1)
      assert.match(await rejects(list(w, { limit: 5, cursor: page.next })), /重新加载列表/)
    }))

  test('重开选择面板时列出已失效的选择', () =>
    world(false, async (w) => {
      six(w)
      await w.set([pick(1)])
      await choose(w, 'only', ['a1', 'a2', 'a3'])
      w.a.lines[0].text = '改写'
      w.a.lines.splice(1, 1)
      const { lost, picked } = await list(w)
      assert.deepEqual(lost.map((l: any) => [l.key, l.why]), [['a1', '内容或时间已变化'], ['a2', '已删除、清空或不可见']])
      assert.equal(picked.length, 3)
    }))
})

describe('选消息：保护与兼容', () => {
  test('改选使进行中的执行和旧候选失效', () =>
    world(false, async (w) => {
      six(w)
      await w.set([pick(1)])
      await choose(w, 'only', ['a1'])
      const { request } = await w.plan('prepare', { botId: 'bot-x' })
      await choose(w, 'only', ['a2'])
      assert.match(await rejects(w.plan('send', { request })), /失效/)
      assert.equal(w.orca.sent.length, 0)
      await w.run()
      await w.distill()
      assert.ok((await w.node()).distillMeta.pendingAutoConclusion)
      await choose(w, 'only', ['a3'])
      assert.equal((await w.node()).distillMeta?.pendingAutoConclusion, undefined)
      assert.notEqual((await w.accept()).status, 200)
      assert.equal((await w.node()).conclusion, '')
    }))

  test('发送前最后一刻改选或改写已选消息：零发送', () =>
    world(false, async (w) => {
      for (const change of [() => choose(w, 'only', ['a2']), async () => { w.a.lines[0].text = '最后改写' }]) {
        six(w)
        await w.set([pick(1)])
        await choose(w, 'only', ['a1'])
        const { request } = await w.plan('prepare', { botId: 'bot-x' })
        const gate = deferred<void>()
        let done = false
        w.orca.before = async (args: string[]) => {
          if (done || args[1] !== 'chats') return
          done = true
          await Promise.race([change(), gate.promise])
        }
        assert.ok(await rejects(w.plan('send', { request })))
        w.orca.before = undefined
        gate.resolve()
      }
      assert.equal(w.orca.sent.length, 0)
    }))

  test('来源保存、新建节点和旧预挂接口都不能带入逐条选择', () =>
    world(false, async (w) => {
      const sneaky = { ...pick(1), pick: { mode: 'only', items: [] } }
      assert.match(await rejects(w.set([sneaky])), /选消息/)
      assert.match(await rejects(w.plan('draft', { sources: [sneaky] })), /选消息/)
      assert.match(await rejects(w.rpc('mindtree.attachSources', { treeId: w.tree.id, rootId: w.root, createdAt: w.tree.createdAt, nodeId: w.branch, sources: [sneaky] })), /选消息|CONFLICT|来源/)
      assert.equal((await sel(w)).revision, 0)
    }))

  test('旧版读到逐条选择时没有可发的消息，不会当成整个范围', () =>
    world(false, async (w) => {
      six(w)
      await w.set([pick(1)])
      await choose(w, 'only', ['a1'])
      const store = await stored(w)
      const source = store.nodes[w.branch].sources[0]
      const old = (s: any, t: number) => s.mode === 'all' || (t >= s.start && t < s.end)
      assert.equal(w.a.lines.some((l: any) => old(source, l.at)), false)
      assert.deepEqual(source.pick.range, { mode: 'all' })
      assert.ok(!JSON.stringify(store).includes('灌溉'))
    }))

  test('两万条：全部勾选、保存和翻页可用', () =>
    world(false, async (w) => {
      w.a.lines = Array.from({ length: 20_000 }, (_, n) => at('00000000-0000-4000-8000-' + String(n).padStart(12, '0'), n % 2 ? 'assistant' : 'user', '第 ' + n + ' 条', n / 60))
      await w.set([pick(1)])
      const { keys } = await list(w, { all: 'range' })
      const { sources, revision } = await sel(w)
      const res = await w.post('plan', { action: 'pick', rootId: w.root, sourceId: sources[0].id, selectionRevision: revision, mode: 'only', items: keys })
      assert.equal(res.status, 200)
      assert.equal(res.result.selection.sources[0].pick.count, 20_000)
      const page = await list(w, { order: 'desc', q: '第 19' })
      assert.equal(page.matched, 1111)
    }))
})
