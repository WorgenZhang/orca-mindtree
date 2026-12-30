import { assert, describe, test } from 'orca/testing'
import { payloadOf } from './context.fixture.ts'
import type { RecordLine } from './core/context.ts'
import { pick, rejects, T, world } from './review.fixture.ts'

const at = (id: string, role: 'user' | 'assistant', text: string, minute: number): RecordLine => ({ id, role, text, at: T + minute * 60_000, nontext: 0 })
const P = (text: string, status: string, refs: string[], quote?: string, quoteRef?: string) => ({ text, status, refs, ...(quote ? { quote } : {}), ...(quoteRef ? { quoteRef } : {}) })
const H = P('# 计划', '标题', [])
const first = (...rows: object[]) => (body: string) => JSON.stringify({ request: payloadOf(body).request, paragraphs: [H, ...rows] })
const items = (...rows: object[]) => (body: string) => JSON.stringify({ request: payloadOf(body).request, items: rows })
const NEW = (text: string, status: string, ref: string, quote: string, refs = [ref]) => ({ target: 'NEW', text, status, ref, quote, refs })
const sel = async (w: any, node: string) => (await w.ctx(node)).selection
const shown = async (w: any, node: string) => { const s = await sel(w, node); return { selectionRevision: s.revision, selectionPrint: s.print } }
const paras = async (w: any, node = w.root) => (await w.ctx(node)).paragraphs.filter((p: any) => p.kind !== 'heading')
const audit = async (w: any, node = w.root) => (await w.plan('audit', { paragraphs: true }, node)).paragraphs
const text = async (w: any) => (await w.plan('read', {}, w.root)).doc.markdown
const state = async (w: any) => JSON.stringify(await Promise.all((await w.storage.keys()).sort().map(async (k: string) => [k, await w.storage.get(k)])))
const adopt = (w: any, r: any, row: object = {}) => w.plan('adopt', { request: r.request, selected: [{ index: 0, confirmed: true, ...row }] }, w.root)
async function choose(w: any, node: string, ids: string[], i = 0, mode = 'only') {
  const { sources, revision } = await sel(w, node)
  const { keys } = (await w.plan('messages', { sourceId: sources[i].id, all: 'range' }, node)).messages
  return w.plan('pick', { sourceId: sources[i].id, selectionRevision: revision, mode, items: keys.filter((k: string[]) => ids.includes(k[0])) }, node)
}

describe('所见即所发：服务端核对页面显示的选择', () => {
  const seed = (w: any) => { w.a.lines = [at('a1', 'user', '甲一', 1), at('a2', 'assistant', '甲二', 2)] }
  test('准备和发送缺少或不符都拒绝，零发送；相符时主线、支线和续派都能发', () =>
    world(false, async (w) => {
      seed(w)
      for (const node of [w.root, w.branch]) {
        await w.set([pick(1)], false, node)
        await choose(w, node, ['a1'])
        const now = await shown(w, node)
        const from = w.orca.sent.length
        const bad = [{ selectionPrint: undefined }, { ...now, selectionRevision: undefined }, { ...now, selectionPrint: 'x' }, { ...now, selectionRevision: now.selectionRevision - 1 }]
        for (const extra of bad) assert.match(await rejects(w.plan('prepare', { botId: 'bot-x', ...extra }, node)), /未发送|重新核对/)
        const { request } = await w.plan('prepare', { botId: 'bot-x' }, node)
        for (const extra of bad) assert.match(await rejects(w.plan('send', { request, ...{ selectionRevision: undefined, selectionPrint: undefined }, ...extra }, node)), /未发送|重新核对/)
        assert.equal(w.orca.sent.length, from)
        await w.plan('send', { request }, node)
        assert.deepEqual(payloadOf(w.orca.sent.at(-1).body).lines.map((l: any) => l.text), ['甲一'])
      }
      await w.run()
      assert.equal(w.orca.sent.length, 3)
    }))

  test('确认框打开期间另一页改选，或改了又改回：旧请求作废', () =>
    world(false, async (w) => {
      seed(w)
      for (const node of [w.root, w.branch])
        for (const back of [false, true]) {
          await w.set([pick(1)], false, node)
          await choose(w, node, ['a1'])
          const { request } = await w.plan('prepare', { botId: 'bot-x' }, node)
          await choose(w, node, ['a2'])
          if (back) await choose(w, node, ['a1'])
          assert.ok(await rejects(w.plan('send', { request }, node)))
          assert.ok(await rejects(w.plan('send', { request, ...(await shown(w, node)) }, node)))
        }
      assert.equal(w.orca.sent.length, 0)
    }))

  test('页面显示有来源而别处已移除：不改走默认绑定', () =>
    world(false, async (w) => {
      seed(w)
      await w.set([pick(1)], false, w.root)
      const old = await shown(w, w.root)
      await w.set([], false, w.root)
      const { origin } = await w.plan('origin', {}, w.root)
      assert.match(await rejects(w.plan('prepare', { botId: 'bot-x', historyHash: origin.hash, ...old }, w.root)), /已变化/)
      assert.equal(w.orca.sent.length, 0)
    }))

  test('重试也要带同一份选择', () =>
    world(false, async (w) => {
      seed(w)
      await w.set([pick(1)], false, w.root)
      const now = await shown(w, w.root)
      const { request } = await w.plan('prepare', { botId: 'bot-x' }, w.root)
      w.orca.outcome = 'failure'
      await w.plan('send', { request }, w.root)
      assert.ok(await rejects(w.plan('result', { request }, w.root)))
      w.orca.outcome = 'success'
      assert.match(await rejects(w.plan('retry', { request, ...now, selectionPrint: 'x' }, w.root)), /未发送/)
      assert.equal(w.orca.sent.length, 1)
      await w.plan('retry', { request }, w.root)
      assert.equal(w.orca.sent.length, 2)
    }))

  test('勾选凭据包含时间：展示后到保存前时间变化要重选', () =>
    world(false, async (w) => {
      seed(w)
      await w.set([pick(1)])
      const { sources, revision } = await sel(w, w.branch)
      const [item] = (await w.plan('messages', { sourceId: sources[0].id })).messages.items
      w.a.lines[0].at! += 60_000
      const save = () => w.plan('pick', { sourceId: sources[0].id, selectionRevision: revision, mode: 'only', items: [[item.key, item.hash]] })
      assert.match(await rejects(save()), /在你查看之后已变化，未保存/)
      assert.equal((await sel(w, w.branch)).revision, revision)
    }))
})

describe('同文段落各自保留自己的窗', () => {
  const SAME = '同文。'
  const twin = async (w: any) => {
    w.a.lines = [at('shared', 'user', '一样的话', 1)]
    w.b.lines = [at('shared', 'user', '一样的话', 1)]
    await w.set([pick(1), pick(2)], false, w.root)
    w.orca.reply = first(P(SAME, '待核实', ['S1-U1']), P(SAME, '待核实', ['S2-U1']))
    return w.run(w.root)
  }
  /** Which window each paragraph rests on, and what breaks when either original goes. */
  const check = async (w: any, want: string[], node = w.root) => {
    await w.restart()
    assert.deepEqual((await paras(w, node)).map((p: any) => p.cites.filter((c: any) => !c.reply).map((c: any) => c.chatId.slice(-1)).join() || '-'), want)
    for (const [chat, name] of [[w.a, '1'], [w.b, '2']]) {
      const kept = chat.lines
      chat.lines = []
      const keys = (await paras(w, node)).map((p: any) => p.key)
      const got = (await audit(w, node)).filter((p: any) => keys.includes(p.key)).map((p: any) => p.state)
      chat.lines = kept
      assert.deepEqual(got.map((s: string) => s === 'invalid'), want.map((x) => x.includes(name)), '删除第 ' + name + ' 窗')
    }
  }
  test('逐段采纳：只留第一条、只留第二条、都留、只改其一', async () => {
    for (const [take, want, kinds] of [
      [(p: any[]) => [{ id: p[0].id }, { id: p[1].id }], ['1'], ['cited']], [(p: any[]) => [{ id: p[0].id }, { id: p[2].id }], ['2'], ['cited']],
      [(p: any[]) => p.map(({ id }) => ({ id })), ['1', '2'], ['cited', 'cited']],
      [(p: any[]) => [{ id: p[0].id }, { id: p[1].id, text: '完全改写成别的内容' }, { id: p[2].id }], ['1', '2'], ['edited', 'cited']],
      [(p: any[]) => [{ id: p[0].id }, { id: p[1].id }, { id: p[2].id, text: '拆开的前半\n\n拆开的后半' }], ['1', '2', '2'], ['cited', 'edited', 'edited']]
    ] as const)
      await world(false, async (w) => {
        const r = await twin(w)
        await adopt(w, r, { parts: take(r.candidate[0].paragraphs) })
        await check(w, [...want])
        assert.deepEqual((await paras(w)).map((p: any) => p.kind), kinds)
      })
  })

  test('旧请求只有正文：整份未改可用，有歧义就待复核、不挂依据', () =>
    world(false, async (w) => {
      const r = await twin(w)
      const before = await state(w)
      const [, , p] = r.candidate[0].paragraphs
      for (const parts of [[], [{ id: 'none' }], [{ id: p.id }, { id: p.id }], [{ id: p.id, text: ' ' }]]) assert.ok(await rejects(adopt(w, r, { parts })))
      assert.ok(await rejects(adopt(w, r, { parts: [{ id: p.id }], text: 'x' })))
      assert.equal(await state(w), before)
      await adopt(w, r, { text: '# 计划\n\n' + SAME })
      assert.deepEqual((await paras(w)).map((x: any) => [x.kind, x.cites.length]), [['unsure', 0]])
    }))
  test('旧请求整份未改：两段各归各窗', () =>
    world(false, async (w) => {
      const r = await twin(w)
      await adopt(w, r, { text: r.candidate[0].text })
      await check(w, ['1', '2'])
    }))

  const EDITS: [string, string[][], string[]][] = [
    ['插入无关段落', [['新写的一段说明文字。', SAME, SAME]], ['-', '-', '-']],
    ['两段之间插入', [[SAME, '新写的一段说明文字。', SAME]], ['-', '-', '-']],
    ['重新保存，一字未改', [[SAME, SAME]], ['1', '2']],
    ['删除其一：分不清剩下哪条', [[SAME]], ['-']],
    ['多写一条相同的', [[SAME, SAME, SAME]], ['-', '-', '-']],
    ['合并', [[SAME + SAME]], ['-']],
    ['多次保存：先插入，再删除插入的', [[SAME, '新写的一段说明文字。', SAME], [SAME, SAME]], ['-', '-']],
    ['先删其一，再写回一条：不恢复', [[SAME], [SAME, SAME]], ['-', '-']]
  ]
  for (const [name, saves, want] of EDITS)
    test('主线两条相邻的同文段落：' + name, () =>
      world(false, async (w) => {
        const r = await twin(w)
        await adopt(w, r, { parts: r.candidate[0].paragraphs.map(({ id }: any) => ({ id })) })
        for (const rows of saves) await w.plan('save', { markdown: ['# 计划', ...rows].join('\n\n') }, w.root)
        await check(w, want)
      }))

  const FORE = '东侧空地先试滴灌两周，再看水压。'
  const WALL = '预算上限三千元，超过须重新确认。'
  /** Main line with other paragraphs around the two equal ones, all kept from one candidate. */
  const laid = async (w: any, rows: string[]) => {
    await twin(w)
    let n = 0
    w.orca.reply = first(...rows.map((t) => t.startsWith('#') ? P(t, '标题', []) : P(t, '待核实', t === SAME ? ['S' + ++n + '-U1'] : [])))
    const r = await w.run(w.root)
    await adopt(w, r, { parts: r.candidate[0].paragraphs.map(({ id }: any) => ({ id })) })
  }
  const save = (w: any, rows: string[]) => w.plan('save', { markdown: ['# 计划', ...rows].join('\n\n') }, w.root)
  const APART: [string, string[][], string[]][] = [
    ['一字未改', [[FORE, SAME, WALL, SAME]], ['-', '1', '-', '2']],
    ['只改无关段落的几个字', [[FORE.replace('两周', '三周'), SAME, WALL, SAME]], ['-', '1', '-', '2']],
    ['分隔段仍在时插入新段', [[FORE, SAME, '新写的一段说明文字。', WALL, SAME]], ['-', '1', '-', '-', '2']],
    ['多次保存：插入，再改几个字', [[FORE, SAME, WALL, SAME, '新写的一段说明文字。'], [FORE.replace('两周', '三周'), SAME, WALL, SAME, '新写的一段说明文字。']], ['-', '1', '-', '2', '-']],
    ['其余段落全部重写', [['完全不同的开头内容。', SAME, '联系物业确认施工时间。', SAME]], ['-', '-', '-', '-']],
    ['其余段落全部删除', [[SAME, SAME]], ['-', '-']],
    ['其余段落全部删除后写回：不恢复', [[SAME, SAME], [FORE, SAME, WALL, SAME]], ['-', '-', '-', '-']],
    ['只删分隔段', [[FORE, SAME, SAME]], ['-', '-', '-']],
    ['分隔段挪到前面', [[FORE, WALL, SAME, SAME]], ['-', '-', '-', '-']]
  ]
  for (const [name, saves, want] of APART)
    test('主线中间有分隔段的同文段落：' + name, () =>
      world(false, async (w) => {
        await laid(w, [FORE, SAME, WALL, SAME])
        for (const rows of saves) await save(w, rows)
        await check(w, want)
        // 再增量一段，已有各段的归属不变
        w.orca.reply = items(NEW('补充说明。', '待核实', 'S4-U1', '一样的话'))
        await adopt(w, await w.run(w.root), { text: '补充说明。' })
        await check(w, [...want, '2'])
      }))

  test('标题不能用来定归属：只有标题隔开时，插入新段、删去一节或两节对调都待复核', async () => {
    for (const [rows, want] of [
      [['## 甲', SAME, '## 乙', SAME], ['1', '2']], [['## 甲', SAME, '## 乙', SAME, '新写的一段说明文字。'], ['-', '-', '-']],
      [['## 乙', SAME], ['-']], [['## 乙', SAME, '## 甲', SAME], ['-', '-']]
    ])
      await world(false, async (w) => {
        await laid(w, ['## 甲', SAME, '## 乙', SAME])
        await save(w, rows)
        await check(w, want)
      })
  })

  const LONG = '两窗都写着同样的一句比较长的结论。'
  test('原位改其一：另一条不受影响，改回原文恢复各自依据', () =>
    world(false, async (w) => {
      w.a.lines = [at('shared', 'user', '一样的话', 1)]
      w.b.lines = [at('shared', 'user', '一样的话', 1)]
      await w.set([pick(1), pick(2)], false, w.root)
      w.orca.reply = first(P(LONG, '待核实', ['S1-U1']), P(LONG, '待核实', ['S2-U1']))
      const r = await w.run(w.root)
      await adopt(w, r, { parts: r.candidate[0].paragraphs.map(({ id }: any) => ({ id })) })
      const save = (...rows: string[]) => w.plan('save', { markdown: ['# 计划', ...rows].join('\n\n') }, w.root)
      await save(LONG.replace('同样', '类似'), LONG)
      assert.deepEqual((await paras(w)).map((p: any) => p.kind), ['edited', 'cited'])
      await check(w, ['1', '2'])
      const before = structuredClone(await w.storage.get((await w.storage.keys()).find((k: string) => k.startsWith('mindtree.plan.'))))
      const kept = await text(w)
      await save(LONG, LONG, '新写的一段说明文字。')
      await check(w, ['-', '-', '-'])
      // 重新来过：只在原位改回
      const key = (await w.storage.keys()).find((k: string) => k.startsWith('mindtree.plan.'))
      assert.equal(kept, ['# 计划', LONG.replace('同样', '类似'), LONG].join('\n\n'))
      await w.storage.set(key, { ...before, revision: (await w.storage.get(key)).revision })
      await save(LONG, LONG)
      assert.deepEqual((await paras(w)).map((p: any) => p.kind), ['cited', 'cited'])
      await check(w, ['1', '2'])
      // 增量只加一段，两条仍各归各窗
      w.b.lines.push(at('b9', 'assistant', '补充一条建议', 9))
      w.orca.reply = items(NEW('补充建议。', '助手建议', 'S4-A2', '补充一条建议'))
      await adopt(w, await w.run(w.root), { text: '补充建议。' })
      await check(w, ['1', '2', '2'])
    }))

  test('支线相邻的同文结论：采纳后各归各窗，插入或删除其一待复核，重启一致', () =>
    world(false, async (w) => {
      w.a.lines = [at('shared', 'user', '一样的话', 1)]
      w.b.lines = [at('shared', 'user', '一样的话', 1)]
      await w.set([pick(1), pick(2)])
      w.orca.reply = () => '对照 S1-U1 和 S2-U1。'
      await w.run()
      w.hooks.model = async () => JSON.stringify({ items: [P(SAME, '待核实', ['R-A1', 'S1-U1']), P(SAME, '待核实', ['R-A1', 'S2-U1'])] })
      assert.equal((await w.distill()).status, 200)
      assert.equal((await w.accept()).status, 200)
      await check(w, ['1', '2'], w.branch)
      const edit = async (conclusion: string) => {
        const node = await w.node()
        assert.equal((await w.post('nodes/update', { patch: { conclusion }, base: { conclusion: node.conclusion } })).status, 200)
      }
      await edit([SAME, '新写的一段说明文字。', SAME].join('\n\n'))
      await check(w, ['-', '-', '-'], w.branch)
      await edit(SAME)
      await check(w, ['-'], w.branch)
    }))

  test('支线中间有分隔段的同文结论：改几个字和插入保留，其余重写或删除待复核，再续派采纳后归新依据', () =>
    world(false, async (w) => {
      await twin(w)
      await w.set([pick(1), pick(2)])
      const answer = async (one: string, two: string) => {
        w.orca.reply = () => '对照 ' + one + ' 和 ' + two + '。'
        await w.run()
        w.hooks.model = async () => JSON.stringify({ items: [P(SAME, '待核实', ['R-A1', one]), P(WALL, '待核实', ['R-A1']), P(SAME, '待核实', ['R-A1', two])] })
        assert.equal((await w.distill()).status, 200)
        assert.equal((await w.accept()).status, 200)
      }
      await answer('S1-U1', 'S2-U1')
      await check(w, ['1', '-', '2'], w.branch)
      for (const [rows, want] of [
        [[SAME, WALL.replace('三千', '四千'), SAME], ['1', '-', '2']], [[SAME, WALL, '新写的一段说明文字。', SAME], ['1', '-', '-', '2']],
        [[SAME, '联系物业确认施工时间。', SAME], ['-', '-', '-']], [[SAME, SAME], ['-', '-']]
      ]) {
        const node = await w.node()
        assert.equal((await w.post('nodes/update', { patch: { conclusion: rows.join('\n\n') }, base: { conclusion: node.conclusion } })).status, 200)
        await check(w, want, w.branch)
      }
      await answer('S3-U1', 'S4-U1')
      await check(w, ['1', '-', '2'], w.branch)
    }))
})

describe('无效编号不混入', () => {
  const seed = (w: any) => { w.a.lines = [at('a1', 'user', '讨论灌溉方式', 1), at('a2', 'user', '讨论预算', 2), at('a3', 'assistant', '建议先测水压', 3)] }
  const BAD = ['R-A99', 'Ｒ－Ａ９９', 'r - a99', 'S1-U99', 'ｓ１－ｕ９９', 'S1—U99', 'S1-U1~U9', '第 1 段笔记']
  const refuse = async (w: any, node: string, label: string) => {
    const before = await state(w)
    const from = w.orca.sent.length
    assert.match(await rejects(w.run(node)), /没有的编号/, label)
    assert.equal(w.orca.sent.length, from + 1, label)
    assert.equal(await state(w), before, label)
  }
  test('主线首次：结构化、依据列表、原话和普通文本都拒绝，零写入', () =>
    world(false, async (w) => {
      seed(w)
      await w.set([pick(1)], false, w.root)
      for (const bad of BAD) {
        w.orca.reply = first(P('按 ' + bad + ' 执行。', '待核实', ['S1-U1']))
        await refuse(w, w.root, '正文 ' + bad)
        w.orca.reply = first(P('执行。', '待核实', ['S1-U1', bad]))
        await refuse(w, w.root, '列表 ' + bad)
        w.orca.reply = first(P('执行。', '决策', ['S1-U1'], '见 ' + bad))
        await refuse(w, w.root, '原话 ' + bad)
        w.orca.reply = (body: string) => JSON.stringify({ request: payloadOf(body).request, markdown: '# 计划\n\n按 ' + bad + ' 执行。' })
        await refuse(w, w.root, '普通文本 ' + bad)
      }
    }))

  test('支线提炼：回复没引用过的和不存在的回复编号都拒绝，普通文本也不静默过滤', async () => {
    for (const bad of [...BAD, 'S1-U2', 'S1-A3', 'R-A2'])
      for (const plain of [false, true])
        await world(false, async (w) => {
          seed(w)
          await w.set([pick(1)])
          w.orca.reply = () => '只讨论 S1-U1。'
          await w.run()
          w.hooks.model = async () => (plain ? '依据 ' + bad + ' 先做小范围试验。' : JSON.stringify({ items: [P('依据 ' + bad + ' 先做试验。', '待核实', ['R-A1', 'S1-U1'])] }))
          const said = await w.distill()
          assert.notEqual(said.status, 200, bad)
          assert.match(said.error, /没有的编号/)
          assert.equal((await w.node()).distillMeta?.pendingAutoConclusion, undefined)
          assert.equal(w.prompts.length, 1)
        })
  })
  test('支线合法引用不误拒：本轮回复编号和它引用过的消息', () =>
    world(false, async (w) => {
      seed(w)
      await w.set([pick(1)])
      w.orca.reply = () => '按 S1-U1 讨论，S1-A3 建议测水压。'
      await w.run()
      w.hooks.model = async () => JSON.stringify({ items: [P('先测水压（s1-a3、Ｒ－Ａ１）。', '助手建议', ['R-A1', 'S1-A3'])] })
      assert.equal((await w.distill()).status, 200)
      assert.equal((await w.accept()).status, 200)
      assert.deepEqual((await audit(w, w.branch)).map((p: any) => p.state), ['ok'])
    }))

  test('分段笔记和汇总', () =>
    world(false, async (w) => {
      w.a.lines = [0, 1, 2].map((n) => at('L' + n, 'user', n + '绿'.repeat(10000), n))
      await w.set([pick(1)], false, w.root)
      const answer = (note: string, last: string) => (body: string) => {
        const p = payloadOf(body)
        const own = 'S1-U' + (p.index === 1 ? 1 : 3)
        return JSON.stringify(p.mode === 'notes' ? { request: p.request, notes: [P(note || '要点', '待核实', [own])] } : { request: p.request, paragraphs: [H, P(last, '待核实', ['S1-U1'])] })
      }
      w.orca.reply = answer('依据 R-A9 整理', '汇总')
      assert.match(await rejects(w.run(w.root)), /R-A9/)
      assert.equal(w.orca.sent.length, 1)
      w.orca.reply = answer('', '依据第 2 段笔记')
      assert.match(await rejects(w.run(w.root)), /第 2 段笔记/)
      assert.equal(w.orca.sent.length, 4)
      w.orca.reply = answer('', '汇总')
      await adopt(w, await w.run(w.root), { text: '# 计划\n\n汇总' })
      assert.ok((await text(w)).includes('汇总'))
    }))

  test('增量不能借用正文里的旧编号；手改的编号标待复核，内容保留', () =>
    world(false, async (w) => {
      seed(w)
      await w.set([pick(1)], false, w.root)
      w.orca.reply = first(P('首轮讨论灌溉，见 S1-U1。', '待核实', ['S1-U1']))
      const r = await w.run(w.root)
      await adopt(w, r, { parts: r.candidate[0].paragraphs.map(({ id }: any) => ({ id })) })
      const typed = '# 计划\n\n首轮讨论灌溉，见 S77-U77。'
      await w.plan('save', { markdown: typed }, w.root)
      const [p] = await paras(w)
      assert.deepEqual([p.kind, p.status, p.loose], ['edited', undefined, ['S77-U77']])
      assert.match(p.why, /正文提到的编号没有对应依据/)
      assert.equal((await audit(w))[1].state, 'unlinked')
      for (const old of ['S77-U77', 'S1-U1']) {
        w.orca.reply = items(NEW('据 ' + old + ' 执行。', '待核实', 'S2-U1', '讨论灌溉方式'))
        await refuse(w, w.root, old)
      }
      assert.equal(await text(w), typed)
      w.orca.reply = items(NEW('据 S2-U1 执行。', '待核实', 'S2-U1', '讨论灌溉方式'))
      await adopt(w, await w.run(w.root), { text: '据 S2-U1 执行。' })
      assert.equal((await audit(w))[2].state, 'ok')
    }))

  test('采纳前由用户改字：按用户内容保存，编号对不上时不带决策', () =>
    world(false, async (w) => {
      w.a.lines = [at('a1', 'user', '我决定采用滴灌', 1)]
      await w.plan('save', { markdown: '# 计划' }, w.root)
      await w.set([pick(1)], false, w.root)
      w.orca.reply = items(NEW('采用滴灌。', '决策', 'S1-U1', '我决定采用滴灌'))
      const r = await w.run(w.root)
      assert.equal(r.candidate[0].status, '决策')
      await adopt(w, r, { text: '采用滴灌，见 R-A5。' })
      assert.equal(await text(w), '# 计划\n\n【待核实】采用滴灌，见 R-A5。')
      const [p] = await paras(w)
      assert.deepEqual([p.kind, p.status, p.loose], ['edited', undefined, ['R-A5']])
      // 首次候选里改字同理
      await w.plan('save', { markdown: '' }, w.root)
      w.orca.reply = first(P('采用滴灌。', '决策', ['S2-U1'], '我决定采用滴灌', 'S2-U1'))
      const again = await w.run(w.root)
      const [h, own] = again.candidate[0].paragraphs
      await adopt(w, again, { parts: [{ id: h.id }, { id: own.id, text: '采用滴灌，见 S9-U9。' }] })
      const [q] = await paras(w)
      assert.deepEqual([q.kind, q.status, q.loose], ['edited', undefined, ['S9-U9']])
    }))

  test('像编号的普通内容：不拒绝；拿不准时待核实，不算已核验', () =>
    world(false, async (w) => {
      w.a.lines = [at('a1', 'assistant', '建议买 S1-U300 水泵，配 A4 说明书', 1)]
      await w.set([pick(1)], false, w.root)
      w.orca.reply = first(P('用 S1-U盘 存资料，打印 A4 说明书。', '助手建议', ['S1-A1']), P('买 S1-U300 水泵。', '助手建议', ['S1-A1']), P('代码 `S9-U9` 仅作示例。', '助手建议', ['S1-A1']))
      const r = await w.run(w.root)
      await adopt(w, r, { parts: r.candidate[0].paragraphs.map(({ id }: any) => ({ id })) })
      assert.deepEqual((await paras(w)).map((p: any) => [p.kind, p.status]), [['cited', '助手建议'], ['unsure', undefined], ['unsure', undefined]])
      assert.deepEqual((await audit(w)).map((p: any) => p.state), ['none', 'ok', 'unlinked', 'unlinked'])
    }))
})

describe('决策要有用户的明确原话', () => {
  const lines = (w: any) => {
    w.a.lines = [at('a1', 'user', '能否采用方案甲？', 1), at('a2', 'user', '助手建议采用方案甲，我还没有同意。', 2), at('a3', 'assistant', '用户决定采用方案甲。', 3), at('a4', 'user', '我决定先做滴灌试验。', 4)]
  }
  const CASES: [string, string[], string | undefined, string | undefined, string, RegExp | undefined][] = [
    ['真正的决定', ['S1-U4'], '我决定先做滴灌试验', 'S1-U4', '决策', undefined],
    ['没有原话', ['S1-U4'], undefined, undefined, '待核实', /没有给出用户原话/],
    ['原话不在消息里', ['S1-U4'], '我决定采用方案乙', 'S1-U4', '待核实', /不在所引用/],
    ['提问', ['S1-U1'], '采用方案甲', 'S1-U1', '待核实', /提问/],
    ['截取半句', ['S1-U2'], '采用方案甲', 'S1-U2', '待核实', /否定/],
    ['助手转述', ['S1-U4', 'S1-A3'], '用户决定采用方案甲', 'S1-A3', '待核实', /来自助手/]
  ]
  test('首次：逐条核对，不拒绝整份结果，原话可以查看', () =>
    world(false, async (w) => {
      lines(w)
      await w.set([pick(1)], false, w.root)
      w.orca.reply = first(...CASES.map(([name, refs, quote, ref]) => P(name + '。', '决策', refs, quote, ref)))
      const r = await w.run(w.root)
      await adopt(w, r, { parts: r.candidate[0].paragraphs.map(({ id }: any) => ({ id })) })
      const list = await paras(w)
      CASES.forEach(([name, , , , status, why], i) => {
        assert.equal(list[i].status, status, name)
        if (why) assert.match(list[i].why, why, name)
        assert.equal(list[i].text, (why ? '【待核实】' : '') + name + '。')
      })
      assert.match(list[0].said.why, /决定/)
      await w.restart()
      const { quote } = await w.plan('quote', { paragraph: list[0].id }, w.root)
      assert.equal(quote.text, '我决定先做滴灌试验')
      assert.ok(await rejects(w.plan('quote', { paragraph: list[1].id }, w.root)))
      assert.ok(!(await state(w)).includes('我决定先做滴灌试验'))
      w.a.lines[3].text = '改写'
      assert.match(await rejects(w.plan('quote', { paragraph: list[0].id }, w.root)), /变化/)
    }))

  test('增量：同样的规则，截取半句和提问降为文末待核实', () =>
    world(false, async (w) => {
      lines(w)
      await w.plan('save', { markdown: '# 计划\n\n原段。' }, w.root)
      await w.set([pick(1)], false, w.root)
      w.orca.reply = items(
        { ...NEW('截取。', '决策', 'S1-U2', '采用方案甲'), target: 'D2' }, NEW('提问。', '决策', 'S1-U1', '采用方案甲'), NEW('做试验。', '决策', 'S1-U4', '我决定先做滴灌试验'))
      const { candidate } = await w.run(w.root)
      assert.deepEqual(candidate.map((c: any) => [c.target, c.status]), [['NEW', '待核实'], ['NEW', '待核实'], ['NEW', '决策']])
      assert.match(candidate[0].why, /否定.*不替换原段/)
      assert.match(candidate[2].said.why, /决定/)
    }))

  test('支线：用户原话成立才算，助手转述不算', () =>
    world(false, async (w) => {
      lines(w)
      await w.set([pick(1)])
      w.orca.reply = () => 'S1-U1 在问方案甲，S1-U4 决定做试验，S1-A3 说用户已决定。'
      await w.run()
      w.hooks.model = async () => JSON.stringify({ items: [
        P('先做试验。', '决策', ['R-A1', 'S1-U4'], '我决定先做滴灌试验', 'S1-U4'), P('采用甲。', '决策', ['R-A1', 'S1-U1'], '采用方案甲', 'S1-U1'), P('用户已决定。', '决策', ['R-A1', 'S1-A3'], '用户决定采用方案甲', 'S1-A3')
      ] })
      assert.equal((await w.distill()).status, 200)
      const { waiting } = await w.ctx()
      assert.deepEqual(waiting.paragraphs.map((p: any) => p.status), ['决策', '待核实', '待核实'])
      assert.equal((await w.plan('quote', { paragraph: waiting.paragraphs[0].id, waiting: true })).quote.text, '我决定先做滴灌试验')
      assert.equal((await w.accept()).status, 200)
      const [p] = await paras(w, w.branch)
      assert.equal((await w.plan('quote', { paragraph: p.id })).quote.text, '我决定先做滴灌试验')
      assert.ok(!(await state(w)).includes('我决定先做滴灌试验'))
    }))

  test('笔记和汇总各自核对：上一级的决策不沿用，后段的撤回会影响前段', async () => {
    const long = (n: number, said: string) => at('L' + n, 'user', said + '\n' + '绿'.repeat(10000), n)
    const answer = (last: object) => (body: string) => {
      const p = payloadOf(body)
      if (p.mode === 'notes') return JSON.stringify({ request: p.request, notes: p.index === 1 ? [P('采用甲。', '决策', ['S1-U1'], '我决定采用方案甲', 'S1-U1')] : [P('其余。', '待核实', ['S1-U3'])] })
      return JSON.stringify({ request: p.request, paragraphs: [H, last] })
    }
    const good = P('采用甲。', '决策', ['S1-U1'], '我决定采用方案甲', 'S1-U1')
    for (const [third, last, note, final] of [
      ['水压还没有测。', good, '决策', '决策'], ['水压还没有测。', P('采用甲。', '决策', ['S1-U1']), '决策', '待核实'], ['方案甲作废，刚才的决定撤回。', good, '待核实', '待核实']
    ] as const)
      await world(false, async (w) => {
        w.a.lines = [long(1, '我决定采用方案甲。'), long(2, '场地看过了。'), long(3, third)]
        await w.set([pick(1)], false, w.root)
        w.orca.reply = answer(last)
        const r = await w.run(w.root)
        assert.equal(w.orca.sent.length, 3)
        const [sent] = payloadOf(w.orca.sent.at(-1).body).notes
        assert.deepEqual([sent.status, sent.quote, sent.quoteRef], [note, '我决定采用方案甲', 'S1-U1'])
        assert.equal(r.candidate[0].paragraphs[1].status, final)
      })
  })

  test('首次、增量、支线：后文否定同一方案或原话带排除时降级，否定另一方案时照常', async () => {
    for (const [said, later, quote, status, why] of [
      ['我决定采用方案甲。', '方案甲不行，停。', '我决定采用方案甲', '待核实', /S\d-U2/], ['除方案甲外，我都同意采用。', '水压测过了。', '我都同意采用', '待核实', /排除了一部分/],
      ['我决定采用方案甲。', '方案乙不行，停。', '我决定采用方案甲', '决策', undefined], ['我决定采用方案甲。', '方案甲周五开工，预算不要超过三千。', '我决定采用方案甲', '决策', undefined]
    ] as const)
      await world(false, async (w) => {
        w.a.lines = [at('a1', 'user', said, 1), at('a2', 'user', later, 2)]
        await w.set([pick(1)], false, w.root)
        w.orca.reply = first(P('采用甲。', '决策', ['S1-U1'], quote, 'S1-U1'))
        const r = await w.run(w.root)
        await adopt(w, r, { parts: r.candidate[0].paragraphs.map(({ id }: any) => ({ id })) })
        w.orca.reply = items(NEW('仍用甲。', '决策', 'S2-U1', quote))
        const next = await w.run(w.root)
        await adopt(w, next, { text: next.candidate[0].text })
        await w.set([pick(1)])
        w.orca.reply = () => '按 S1-U1 执行。'
        await w.run()
        w.hooks.model = async () => JSON.stringify({ items: [P('采用甲。', '决策', ['R-A1', 'S1-U1'], quote, 'S1-U1')] })
        assert.equal((await w.distill()).status, 200)
        assert.equal((await w.accept()).status, 200)
        const all = [...(await paras(w)), ...(await paras(w, w.branch))]
        assert.deepEqual(all.map((p: any) => p.status), [status, status, status], later)
        if (why) for (const p of all) assert.match(p.why, why)
      })
  })

  test('已采纳的旧决策不改类别，标明未核对原话', () =>
    world(false, async (w) => {
      lines(w)
      await w.set([pick(1)], false, w.root)
      w.orca.reply = first(P('做试验。', '决策', ['S1-U4'], '我决定先做滴灌试验', 'S1-U4'))
      const r = await w.run(w.root)
      await adopt(w, r, { parts: r.candidate[0].paragraphs.map(({ id }: any) => ({ id })) })
      const key = (await w.storage.keys()).find((k: string) => k.startsWith('mindtree.plan.'))
      const d: any = await w.storage.get(key)
      for (const m of d.marks) { delete m.said; delete m.id }
      await w.storage.set(key, d)
      const [p] = await paras(w)
      assert.deepEqual([p.kind, p.status, p.old, p.said], ['cited', '决策', true, undefined])
    }))
})
