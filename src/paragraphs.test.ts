// Paragraph evidence: what a Bot may cite, what may be called a decision, and which
// paragraph keeps which evidence after edits.
import { assert, describe, test } from 'orca/testing'
import { payloadOf } from './context.fixture.ts'
import type { RecordLine } from './core/context.ts'
import { follow, parseParagraphs, textPrint, type Marked, type ParagraphMark } from './core/paragraphs.ts'
import { checkList } from './core/refs.ts'
import { pick, rejects, T, world } from './review.fixture.ts'

const at = (id: string, role: 'user' | 'assistant', text: string, minute: number): RecordLine => ({ id, role, text, at: T + minute * 60_000, nontext: 0 })
const material = (w: any) => {
  w.a.lines = [at('a1', 'user', '我决定采用滴灌', 1), at('a2', 'assistant', '建议先试两周', 2), at('a3', 'user', '预算先不定', 3)]
  w.b.lines = [at('b1', 'user', '我确认预算上限三千', 4), at('b2', 'assistant', '建议缩小面积', 5)]
}
// What the synthetic Bot quotes for a decision. Only these two messages confirm anything.
const QUOTES: Record<string, string> = { 'S1-U1': '我决定采用滴灌', 'S2-U1': '我确认预算上限三千' }
const para = (text: string, status: string, ...refs: string[]) => {
  const from = status === '决策' ? refs.find((ref) => QUOTES[ref]) : undefined
  return { text, status, refs, ...(from ? { quote: QUOTES[from], quoteRef: from } : {}) }
}
const H = para('# 方案', '标题')
const paragraphs = (...rows: object[]) => (body: string) => JSON.stringify({ request: payloadOf(body).request, paragraphs: [H, ...rows] })
const items = (...rows: object[]) => (body: string) => JSON.stringify({ request: payloadOf(body).request, items: rows })
const change = (target: string, status: string, text: string, ref: string, quote: string, refs?: unknown) => ({ target, status, text, ref, quote, ...(refs === undefined ? {} : { refs }) })
const adopt = (w: any, r: any, selected?: object[]) => w.plan('adopt', {
  request: r.request, selected: selected ?? r.candidate.map((c: any, index: number) => ({ index, confirmed: true, text: c.text }))
}, w.root)
const paras = async (w: any, node = w.root) => (await w.ctx(node)).paragraphs.filter((p: any) => p.kind !== 'heading')
const brief = (list: any[]) => list.map((p) => [p.kind, p.status, p.cites.map((c: any) => c.ref).join()])
const audit = async (w: any, node = w.root) => (await w.plan('audit', { paragraphs: true }, node)).paragraphs
const root = async (w: any, reply: (body: string) => string, sources = [pick(1), pick(2)]) => {
  if (!(await w.ctx(w.root)).selection.sources.length) await w.set(sources, false, w.root)
  w.orca.reply = reply
  return w.run(w.root)
}
const state = async (w: any) => JSON.stringify(await Promise.all((await w.storage.keys()).sort().map(async (k: string) => [k, await w.storage.get(k)])))
const text = async (w: any) => (await w.plan('read', {}, w.root)).doc.markdown

const mark = (id: string, status = '决策'): ParagraphMark => ({
  kind: 'cited', status, cites: [{ run: 'r', ref: 'S1-U' + id, mark: ['m' + id, 1, 'U', 'h' + id] }], print: ''
})
const doc = (...rows: [string, ParagraphMark][]): Marked[] => rows.map(([text, m]) => ({ text, mark: m.kind === 'cited' ? { ...m, print: textPrint(text) } : m }))
const seen = (marks: ParagraphMark[]) => marks.map((m) => m.kind + ':' + (m.cites ?? []).map((c) => c.ref.slice(4)).join('+'))

describe('段落对应', () => {
  const A = '采用滴灌方案，先在东侧空地试两周。'
  const B = '预算上限为三千元，超过须重新确认。'
  const C = '水压数据尚未测量，需要补测后再定。'
  const base = doc([A, mark('1')], [B, mark('2')], [C, mark('3')])
  test('未变的保留，调换顺序跟着文字走，删除不影响其他段', () => {
    assert.deepEqual(seen(follow(base, [A, B, C])), ['cited:1', 'cited:2', 'cited:3'])
    assert.deepEqual(seen(follow(base, [C, A, B])), ['cited:3', 'cited:1', 'cited:2'])
    assert.deepEqual(seen(follow(base, [C])), ['cited:3'])
    assert.deepEqual(seen(follow(base, [A + '\r\n', B])), ['cited:1', 'cited:2'])
  })
  test('改动的标待复核并保留原依据，改回原文恢复，全新段落无来源', () => {
    const edited = follow(base, [A.replace('两周', '三周'), '另外联系物业确认施工时间。', B])
    assert.deepEqual(seen(edited), ['edited:1', 'manual:', 'cited:2'])
    const next = [A.replace('两周', '三周'), B].map((text, i) => ({ text, mark: [edited[0], edited[2]][i] }))
    assert.deepEqual(seen(follow(next, [A.replace('两周', '四周'), B])), ['edited:1', 'cited:2'])
    assert.deepEqual(seen(follow(next, [A, B])), ['cited:1', 'cited:2'])
    assert.deepEqual(seen(follow(next, next.map((n) => n.text))), ['edited:1', 'cited:2'])
  })
  test('拆分与合并只留供参考的依据', () => {
    assert.deepEqual(seen(follow(base, ['采用滴灌方案，', '先在东侧空地试两周。', B, C])), ['edited:1', 'edited:1', 'cited:2', 'cited:3'])
    assert.deepEqual(seen(follow(base, [A + B, C])), ['edited:1+2', 'cited:3'])
  })
  test('相同文字不同依据：中间有没动过的唯一段落才保留，否则待复核', () => {
    const X = '同一句话在两处出现。'
    const twice = doc([A, mark('1')], [X, mark('8')], [B, mark('2')], [X, mark('9')])
    assert.deepEqual(seen(follow(twice, [A, X, B, X])), ['cited:1', 'cited:8', 'cited:2', 'cited:9'])
    assert.deepEqual(seen(follow(twice, [B, X, A, X])), ['cited:2', 'unsure:', 'cited:1', 'unsure:'])
    assert.deepEqual(seen(follow(twice, [X])), ['unsure:'])
    assert.deepEqual(seen(follow(twice, [C, X, C + '再测', X])).filter((_, i) => i % 2), ['unsure:', 'unsure:'])
    assert.deepEqual(seen(follow(twice, [X, X])), ['unsure:', 'unsure:'])
    assert.deepEqual(seen(follow(twice, ['全新的第一段。', X, '毫不相干的第二段。', X])).filter((_, i) => i % 2), ['unsure:', 'unsure:'])
    // 分隔段还在：改别处几个字、插入新段、删掉不相干的段落都保留
    assert.deepEqual(seen(follow(twice, [A.replace('两周', '三周'), X, B, X])), ['edited:1', 'cited:8', 'cited:2', 'cited:9'])
    assert.deepEqual(seen(follow(twice, [A, X, C, B, X])), ['cited:1', 'cited:8', 'manual:', 'cited:2', 'cited:9'])
    assert.deepEqual(seen(follow(twice, [X, B, X, C])), ['cited:8', 'cited:2', 'cited:9', 'manual:'])
    // 分隔段改过、被删、重复、挪到一侧，或只剩标题，都不算
    for (const next of [[A, X, B.replace('三千', '四千'), X, C], [A, X, X], [A, X, B, X, B], [A, B, X, X], [X, X, A, B]])
      assert.deepEqual(seen(follow(twice, next)).filter((_, i) => next[i] === X), ['unsure:', 'unsure:'], next.join('|'))
    const titled = doc(['## 甲', { kind: 'heading' }], [X, mark('8')], ['## 乙', { kind: 'heading' }], [X, mark('9')])
    assert.deepEqual(seen(follow(titled, ['## 甲', X, '## 乙', X])), ['heading:', 'cited:8', 'heading:', 'cited:9'])
    assert.deepEqual(seen(follow(titled, ['## 甲', X, '## 乙', X, C])), ['heading:', 'unsure:', 'heading:', 'unsure:', 'manual:'])
    // 每一对都要隔开
    const three = doc([X, mark('8')], [B, mark('2')], [X, mark('9')], [X, mark('7')])
    assert.deepEqual(seen(follow(three, [X, B, X, X, C])), ['unsure:', 'cited:2', 'unsure:', 'unsure:', 'manual:'])
    // 相近的两节对调又改字：不能当成原位改字
    const near = doc(['东侧空地采用滴灌，先试两周。', mark('1')], [X, mark('8')], ['西侧空地采用滴灌，先试两周。', mark('2')], [X, mark('9')])
    assert.deepEqual(seen(follow(near, ['西侧空地采用滴灌，先试三周。', X, '东侧空地采用滴灌，先试三周。', X])).filter((_, i) => i % 2), ['unsure:', 'unsure:'])
    // 曾是同一句的段落已不在，剩下的那条可能是它改回来的
    const once = doc([X + '改', { ...mark('8'), kind: 'edited' }], [X, mark('9')])
    once[0].mark.print = textPrint(X)
    assert.deepEqual(seen(follow(once, [C, X, A])), ['manual:', 'unsure:', 'manual:'])
    assert.deepEqual(seen(follow(once, [X + '改', X, A])), ['edited:8', 'cited:9', 'manual:'])
    const both = doc([A, mark('1')], [X, mark('8')], [B, mark('2')], [A, mark('1')], [X, mark('9')], [C, mark('3')])
    assert.deepEqual(seen(follow(both, [A, X])), ['cited:1', 'unsure:'])
    assert.deepEqual(seen(follow(twice, [A, X, A, X])), ['cited:1', 'unsure:', 'cited:1', 'unsure:'])
    const same = doc([X, mark('8')], [A, mark('1')], [X, mark('8')])
    assert.deepEqual(seen(follow(same, [X, A, X, X])), ['cited:8', 'cited:1', 'cited:8', 'cited:8'])
  })
  test('两个相近的段落都被改动：不猜', () => {
    const near = doc(['东侧空地采用滴灌，试两周。', mark('1')], ['西侧空地采用滴灌，试两周。', mark('2')])
    assert.deepEqual(seen(follow(near, ['空地采用滴灌，试两周。'])), ['unsure:'])
  })
  test('没有记录的旧段落被改动后不获得依据；标题不带依据', () => {
    const old = doc([A, { kind: 'unrecorded' }], ['# 标题', { kind: 'heading' }])
    assert.deepEqual(seen(follow(old, [A, '# 新标题'])), ['unrecorded:', 'heading:'])
    assert.deepEqual(seen(follow(old, [A.replace('两周', '三周')])), ['manual:'])
  })
})

describe('编号校验', () => {
  test('说明原因：越段、来源中没有、更早一轮、无此来源、格式', () => {
    const all = ['S2-U1', 'S2-A2', 'S3-U1']
    const why = (ref: string) => { try { checkList([ref], { allowed: ['S2-U1'], material: all }); return '' } catch (e) { return (e as Error).message } }
    assert.equal(why('S2-U1'), '')
    assert.match(why('S2-A2'), /没有的编号（S2-A2），未采用。原因：不在这一段的材料内/)
    assert.match(why('S2-U9'), /该来源中没有这条/)
    assert.match(why('S1-U1'), /属于更早一轮的来源/)
    assert.match(why('S9-U1'), /没有这个来源/)
    assert.match(why('第 1 段笔记'), /不是有效编号/)
  })
  test('格式不完整、类别不认识、正文编号未列入依据：整份拒绝', () => {
    const run = (row: object) => () => parseParagraphs([row], { allowed: ['S1-U1'], material: ['S1-U1'], lines: [{ ref: 'S1-U1', role: 'user', text: '我决定采用滴灌。' }] }, { count: 2, text: 100 })
    for (const row of [{ text: 'x', status: '决策' }, para('x', '确定'), para('', '决策', 'S1-U1'), para('一\n\n二', '决策', 'S1-U1'), { text: 'x', status: '决策', refs: [1] }, para('见 S1-U1', '待核实')])
      assert.throws(run(row))
    assert.equal(run(para('x', '决策', 'S1-U1'))()[0].status, '决策')
  })
})

describe('主线：首次、逐段采纳、增量', () => {
  test('首次结果逐段带依据，同一次写入保存，重启后恢复，可逐段采纳', () =>
    world(false, async (w) => {
      material(w)
      const r = await root(w, paragraphs(para('采用滴灌。', '决策', 'S1-U1'), para('先试两周。', '助手建议', 'S1-A2'), para('预算上限三千。', '决策', 'S2-U1', 'S1-U3')))
      assert.deepEqual(r.cites.map((c: any) => [c.ref, c.role, c.chatId.slice(-1), c.id]), [['S1-U1', 'user', '1', 'a1'], ['S1-A2', 'assistant', '1', 'a2'], ['S2-U1', 'user', '2', 'b1'], ['S1-U3', 'user', '1', 'a3']])
      const { doc: saved } = await adopt(w, r, [{ index: 0, confirmed: true, keep: [0, 1, 3] }])
      assert.equal(saved.markdown, '# 方案\n\n采用滴灌。\n\n预算上限三千。')
      const want = [['cited', '决策', 'S1-U1'], ['cited', '决策', 'S2-U1,S1-U3']]
      assert.deepEqual(brief(await paras(w)), want)
      await w.restart()
      const again = await paras(w)
      assert.deepEqual(brief(again), want)
      assert.deepEqual([again[1].cites[0].botName, again[1].cites[0].at, again[1].cites[0].chatTitle], ['评审助手', T + 4 * 60_000, '同名'])
      const key = (await w.storage.keys()).find((k: string) => k.startsWith('mindtree.plan.'))
      const raw = await w.storage.get(key)
      assert.ok(raw.marks.length === 3 && raw.markdown && raw.evidence.length === 1)
      assert.ok(!JSON.stringify(raw).includes('我决定采用滴灌') && !JSON.stringify(raw.marks).includes('先试两周'))
    }))

  test('逐段勾选无效时零写入；改过文字的段落标待复核', () =>
    world(false, async (w) => {
      material(w)
      const r = await root(w, paragraphs(para('采用滴灌方案并试两周。', '决策', 'S1-U1'), para('预算上限三千元整。', '决策', 'S2-U1')))
      const before = await state(w)
      for (const keep of [[], [9], [0, 0], 'all']) assert.ok(await rejects(adopt(w, r, [{ index: 0, confirmed: true, keep }])))
      assert.equal(await state(w), before)
      await adopt(w, r, [{ index: 0, confirmed: true, text: r.candidate[0].text.replace('两周', '三周') }])
      assert.deepEqual(brief(await paras(w)), [['edited', '决策', 'S1-U1'], ['cited', '决策', 'S2-U1']])
    }))

  test('增量：未改段落保留原依据，被替换段落换新依据，前后批次关系保留', () =>
    world(false, async (w) => {
      material(w)
      await adopt(w, await root(w, paragraphs(para('采用滴灌。', '决策', 'S1-U1'), para('预算上限三千。', '决策', 'S2-U1'))))
      const [one] = (await w.ctx(w.root)).evidence
      w.b.lines.push(at('b3', 'user', '我决定预算改为五千', 6))
      const r = await root(w, items(
        change('D3', '决策', '预算上限五千。', 'S4-U3', '我决定预算改为五千', ['S4-U3', 'S4-U1']),
        change('NEW', '助手建议', '缩小面积。', 'S4-A2', '建议缩小面积')))
      await adopt(w, r)
      assert.equal(await text(w), '# 方案\n\n采用滴灌。\n\n预算上限五千。\n\n【助手建议】缩小面积。')
      const list = await paras(w)
      assert.deepEqual(brief(list), [['cited', '决策', 'S1-U1'], ['cited', '决策', 'S4-U3,S4-U1'], ['cited', '助手建议', 'S4-A2']])
      const { evidence } = await w.ctx(w.root)
      assert.deepEqual([evidence[1].prev, list[0].cites[0].run, list[1].cites[0].run], [one.id, one.id, evidence[1].id])
      // 手改与新增：各段各自判断
      await w.plan('save', { markdown: '# 方案\n\n预算上限五千。\n\n采用滴灌。\n\n联系物业确认时间。' }, w.root)
      assert.deepEqual(brief(await paras(w)), [['cited', '决策', 'S4-U3,S4-U1'], ['cited', '决策', 'S1-U1'], ['manual', undefined, '']])
    }))

  test('只勾选一项增量：未采纳的不留下依据', () =>
    world(false, async (w) => {
      material(w)
      await w.plan('save', { markdown: '# 旧方案\n\n早前写的一段。' }, w.root)
      const r = await root(w, items(change('NEW', '决策', '采用滴灌。', 'S1-U1', '我决定采用滴灌'), change('NEW', '助手建议', '缩小面积。', 'S2-A2', '建议缩小面积')))
      await adopt(w, r, [{ index: 1, confirmed: true, text: '缩小一半面积。' }])
      assert.deepEqual(brief(await paras(w)), [['manual', undefined, ''], ['edited', '助手建议', 'S2-A2']])
    }))
})

describe('引用被拒：零写入，不多发', () => {
  const bad = [['不存在', 'S1-U9'], ['跨窗编号', 'S2-U3'], ['无此来源', 'S7-U1'], ['笔记序号', '第1段笔记']]
  test('首次与增量', () =>
    world(false, async (w) => {
      material(w)
      await w.set([pick(1), pick(2)], false, w.root)
      let sent = 0
      const refuse = async (reply: (body: string) => string) => {
        const before = await state(w)
        w.orca.reply = reply
        const said = await rejects(w.run(w.root))
        assert.match(said, /没有的编号|依据列表/)
        assert.equal(w.orca.sent.length, ++sent)
        assert.equal(await state(w), before)
      }
      for (const [, ref] of bad) await refuse(paragraphs(para('采用滴灌。', '决策', 'S1-U1'), para('坏引用。', '待核实', ref)))
      await refuse(paragraphs(para('正文写了 S1-U9。', '待核实', 'S1-U1')))
      await refuse(paragraphs(para('正文写了 S1-U3。', '待核实', 'S1-U1')))
      await w.plan('save', { markdown: '# 正文' }, w.root)
      for (const [, ref] of bad) await refuse(items(change('NEW', '决策', '采用滴灌。', 'S1-U1', '我决定采用滴灌', ['S1-U1', ref])))
      await refuse(items(change('NEW', '决策', '采用滴灌。', 'S1-U1', '我决定采用滴灌', ['S1-U3'])))
      await refuse(items(change('NEW', '决策', '采用滴灌（S1-U3）。', 'S1-U1', '我决定采用滴灌', ['S1-U1'])))
    }))

  test('跨轮：第二轮不能引用第一轮的编号', () =>
    world(false, async (w) => {
      material(w)
      await adopt(w, await root(w, paragraphs(para('采用滴灌。', '决策', 'S1-U1'))))
      const said = await rejects(root(w, items(change('NEW', '决策', '预算三千。', 'S4-U1', '我确认预算上限三千', ['S4-U1', 'S1-U1']))))
      assert.match(said, /S1-U1.*更早一轮/)
      assert.equal(await text(w), '# 方案\n\n采用滴灌。')
    }))

  test('分段笔记越段、汇总引用笔记里没有的编号：停在当次；合格笔记把原始编号带到汇总', () =>
    world(false, async (w) => {
      w.a.lines = [0, 1, 2].map((n) => at('L' + n, n === 1 ? 'assistant' : 'user', n + '绿'.repeat(10000), n))
      await w.set([pick(1)], false, w.root)
      const notes = (...rows: object[][]) => (body: string) => {
        const p = payloadOf(body)
        return JSON.stringify(p.mode === 'notes' ? { request: p.request, notes: rows[p.index - 1] } : { request: p.request, paragraphs: [H, ...rows.at(-1)!] })
      }
      // 第 1 段只含 L0、L1
      w.orca.reply = notes([para('越段', '待核实', 'S1-U3')], [], [])
      assert.match(await rejects(w.run(w.root)), /S1-U3.*不在这一段的材料内/)
      assert.equal(w.orca.sent.length, 1)
      const good = [[para('要点一', '待核实', 'S1-U1')], [para('要点二', '待核实', 'S1-U3')]]
      w.orca.reply = notes(...good, [para('汇总引用没进笔记的消息', '助手建议', 'S1-A2')])
      assert.match(await rejects(w.run(w.root)), /S1-A2.*不在这一段的材料内/)
      assert.equal(w.orca.sent.length, 4)
      w.orca.reply = notes(...good, [para('合并两点', '待核实', 'S1-U1', 'S1-U3')])
      await adopt(w, await w.run(w.root))
      assert.deepEqual(payloadOf(w.orca.sent.at(-1).body).notes, good.flat())
      assert.equal(w.orca.sent.length, 7)
      assert.deepEqual((await paras(w))[0].cites.map((c: any) => [c.ref, c.id]), [['S1-U1', 'L0'], ['S1-U3', 'L2']])
    }))

  test('回复后采纳前，被引用的消息删除或改写：不写入', () =>
    world(false, async (w) => {
      for (const change of [() => w.a.lines.shift(), () => { w.a.lines[0].text = '改写' }]) {
        material(w)
        const r = await root(w, paragraphs(para('采用滴灌。', '决策', 'S1-U1')))
        change()
        assert.ok(await rejects(adopt(w, r)))
        assert.equal(await text(w), '')
      }
    }))
})

describe('用户决策须有用户证据', () => {
  test('首次：只有助手、没有依据、混合依据', () =>
    world(false, async (w) => {
      material(w)
      const r = await root(w, paragraphs(para('只有助手。', '决策', 'S1-A2'), para('没有依据。', '决策'), para('混合依据。', '决策', 'S1-A2', 'S1-U1'), para('用户的话当建议。', '助手建议', 'S1-U1'), para('冒充标题的正文', '标题'), para('没有依据的观察。', '实验观察')))
      await adopt(w, r)
      const list = await paras(w)
      assert.deepEqual(list.map((p: any) => [p.text, p.status, p.why ?? '']), [
        ['【待核实】只有助手。', '待核实', '只有助手消息作依据，不能作为用户决策'], ['【待核实】没有依据。', '待核实', '没有给出依据编号'],
        ['混合依据。', '决策', ''], ['用户的话当建议。', '待核实', '标为助手建议，但依据里没有助手消息'], ['冒充标题的正文', '待核实', 'Bot 把正文标成了标题，未说明类别'], ['没有依据的观察。', '待核实', '没有给出依据编号']
      ])
    }))

  test('增量：助手原话不能替换已保存段落，降为文末待核实', () =>
    world(false, async (w) => {
      material(w)
      await w.plan('save', { markdown: '# 正文\n\n原段落。' }, w.root)
      const r = await root(w, items(
        change('D2', '决策', '改用助手说法。', 'S1-A2', '建议先试两周'),
        change('NEW', '决策', '混合但原话来自助手。', 'S1-A2', '建议先试两周', ['S1-A2', 'S1-U1'])))
      assert.deepEqual(r.candidate.map((c: any) => [c.target, c.status]), [['NEW', '待核实'], ['NEW', '待核实']])
      assert.match(r.candidate[0].why, /只有助手消息作依据.*不替换原段/)
      assert.match(r.candidate[1].why, /没有给出用户原话/)
      await adopt(w, r)
      assert.equal(await text(w), '# 正文\n\n原段落。\n\n【待核实】改用助手说法。\n\n【待核实】混合但原话来自助手。')
    }))

  test('没有逐段依据的回复：照常可用，但全部待核实', () =>
    world(false, async (w) => {
      material(w)
      const r = await root(w, (body) => JSON.stringify({ request: payloadOf(body).request, markdown: '# 方案\n\n已确认采用滴灌（S1-U1）。\n\n没有编号的一段。' }))
      await adopt(w, r)
      assert.deepEqual(brief(await paras(w)), [['cited', '待核实', 'S1-U1'], ['cited', '待核实', '']])
    }))
})

describe('支线：回复与原消息分开', () => {
  const branch = async (w: any, reply: string, model: object | string) => {
    material(w)
    await w.set([pick(1), pick(2)])
    w.orca.reply = () => reply
    await w.run()
    w.hooks.model = async () => (typeof model === 'string' ? model : JSON.stringify(model))
    return w.distill()
  }
  const one = (text: string, status: string, ...refs: string[]) => ({ items: [para(text, status, ...refs)] })
  test('可引用回复本身和回复引用过的原消息；助手转述不算用户原话', () =>
    world(false, async (w) => {
      const reply = '按 S1-U1 采用滴灌，S1-A2 建议先试两周。'
      assert.equal((await branch(w, reply, { items: [para('采用滴灌。', '决策', 'R-A1', 'S1-U1'), para('用户同意先试两周。', '决策', 'R-A1', 'S1-A2')] })).status, 200)
      const prompt = payloadOf(w.prompts.at(-1))
      assert.deepEqual([prompt.replyIds, prompt.reply], [['R-A1'], [reply]])
      const { waiting } = await w.ctx()
      assert.deepEqual(brief(waiting.paragraphs), [['cited', '决策', 'R-A1,S1-U1'], ['cited', '待核实', 'R-A1,S1-A2']])
      assert.equal((await w.accept()).status, 200)
      assert.equal((await w.node()).conclusion, '采用滴灌。\n\n【待核实】用户同意先试两周。')
      await w.restart()
      const list = await paras(w, w.branch)
      assert.deepEqual(list[0].cites.map((c: any) => [c.ref, c.reply, c.role, c.botName]), [['R-A1', true, 'assistant', '执行助手'], ['S1-U1', false, 'user', '研究助手']])
      assert.equal(list[1].why, '只有助手消息作依据，不能作为用户决策')
      assert.equal((await audit(w, w.branch)).every((p: any) => p.state === 'ok'), true)
    }))

  test('提炼结果的坏引用：零写入，模型只调用一次', async () => {
    for (const [ref, why] of [['R-A2', /不存在的回复编号/], ['S2-U1', /回复没有引用过/], ['S1-U9', /没有的编号/], ['S9-U1', /没有的编号/]] as const)
      await world(false, async (w) => {
        const said = await branch(w, '按 S1-U1 采用滴灌。', one('采用滴灌。', '待核实', 'R-A1', ref))
        assert.equal(said.status === 200, false)
        assert.match(said.error, why)
        assert.equal((await w.node()).distillMeta?.pendingAutoConclusion, undefined)
        assert.equal((await w.node()).conclusion, '')
        assert.equal(w.prompts.length, 1)
      })
    await world(false, async (w) => {
      assert.match((await branch(w, '按 S1-U1 采用。', '{"items":[{"text":"截断')).error, /格式无效/)
      assert.equal((await w.node()).conclusion, '')
    })
  })

  test('派发回复引用本轮没有的编号：不提炼', () =>
    world(false, async (w) => {
      const said = await branch(w, '依据 S1-U8 继续。', one('继续。', '待核实', 'R-A1'))
      assert.match(said.error, /S1-U8/)
      assert.equal(w.prompts.length, 0)
    }))

  test('不指向回复的决策降为待核实；普通文本按原句对应回复', () =>
    world(false, async (w) => {
      await branch(w, '按 S1-U1 采用滴灌。', one('采用滴灌。', '决策', 'S1-U1'))
      assert.deepEqual((await w.ctx()).waiting.paragraphs.map((p: any) => [p.status, p.why]), [['待核实', '没有指向本轮回复']])
      await branch(w, '最终采用绿色车道并在周五进行验证。其余再议。', '最终采用绿色车道并在周五进行验证。')
      assert.deepEqual(brief((await w.ctx()).waiting.paragraphs), [['cited', '助手建议', 'R-A1']])
    }))

  test('整树保存：手改后依据不串位，记录不能伪造', () =>
    world(false, async (w) => {
      await branch(w, '按 S1-U1 采用滴灌，先试两周再看。', { items: [para('采用滴灌方案，先试两周。', '决策', 'R-A1', 'S1-U1'), para('另行测量东侧空地的水压。', '待核实', 'R-A1')] })
      await w.accept()
      const edit = async (change: (n: any) => void) => {
        const s = await w.backend().loadState()
        change(s.trees[0].nodes[w.branch])
        return rejects(w.rpc('mindtree.saveState', s))
      }
      assert.equal(await edit((n) => { n.conclusion = '另行测量东侧空地的水压。\n\n采用滴灌方案，先试三周。' }), '')
      assert.deepEqual(brief(await paras(w, w.branch)), [['cited', '待核实', 'R-A1'], ['edited', '决策', 'R-A1,S1-U1']])
      assert.match(await edit((n) => { n.evidenceIds = ['forged'] }), /不能直接改写/)
      assert.equal(await edit((n) => { n.paragraphs = [{ text: 'x', mark: { kind: 'cited', status: '决策' } }] }), '')
      assert.deepEqual(brief(await paras(w, w.branch)), [['cited', '待核实', 'R-A1'], ['edited', '决策', 'R-A1,S1-U1']])
    }))
})

describe('失效与旧数据', () => {
  test('只有引用它的段落失效；读不到与已失效分开；正文不变；打开节点不读聊天', () =>
    world(false, async (w) => {
      material(w)
      await adopt(w, await root(w, paragraphs(para('采用滴灌。', '决策', 'S1-U1'), para('先试两周。', '助手建议', 'S1-A2'), para('预算三千。', '决策', 'S2-U1'), para('没有依据。', '待核实'))))
      const states = async () => (await audit(w)).slice(1).map((p: any) => p.state)
      const before = await text(w)
      w.orca.reads.length = 0
      await w.ctx(w.root)
      assert.equal(w.orca.reads.length, 0)
      assert.deepEqual(await states(), ['ok', 'ok', 'ok', 'none'])
      assert.deepEqual([...new Set(w.orca.reads)].length, w.orca.reads.length)
      w.a.lines[0].text = '改写'
      assert.deepEqual(await states(), ['invalid', 'ok', 'ok', 'none'])
      w.a.lines = [w.a.lines[2]]
      assert.deepEqual(await states(), ['invalid', 'invalid', 'ok', 'none'])
      w.b.unreadable = true
      assert.deepEqual(await states(), ['invalid', 'invalid', 'unreadable', 'none'])
      w.b.unreadable = false
      Object.assign(w.b, { lines: [], cleared: true })
      assert.deepEqual(await states(), ['invalid', 'invalid', 'invalid', 'none'])
      w.orca.bots.find((b: any) => b.id === 'bot-b').id = 'gone'
      assert.equal((await audit(w))[3].state, 'unreadable')
      assert.equal(await text(w), before)
    }))

  test('旧文档与 旧版批次依据：照常显示，不倒推段落；改动后不获得依据', () =>
    world(false, async (w) => {
      material(w)
      const key = async () => (await w.storage.keys()).find((k: string) => k.startsWith('mindtree.plan.'))
      await w.plan('save', { markdown: '# 旧\n\n早前写的方案，要用滴灌。' }, w.root)
      const strip = async (fix: (d: any) => void = () => {}) => {
        const d: any = await w.storage.get(await key())
        delete d.marks
        delete d.marked
        fix(d)
        await w.storage.set(await key(), d)
      }
      await strip()
      assert.deepEqual(brief(await paras(w)), [['unrecorded', undefined, '']])
      assert.equal((await w.ctx(w.root)).unrecorded, true)
      await adopt(w, await root(w, items(change('NEW', '决策', '采用滴灌。', 'S1-U1', '我决定采用滴灌'))))
      assert.deepEqual(brief(await paras(w)), [['unrecorded', undefined, ''], ['cited', '决策', 'S1-U1']])
      // 旧版写入会丢掉段落标记：只剩批次
      await strip((d) => { d.revision++ })
      await w.plan('read', {}, w.root)
      const ctx = await w.ctx(w.root)
      assert.equal(ctx.evidence.length, 1)
      assert.deepEqual(brief(await paras(w)), [['unrecorded', undefined, ''], ['unrecorded', undefined, '']])
    }))

  test('未选来源的旧流程：新段落只有批次，已有段落的记录不变', () =>
    world(false, async (w) => {
      await w.plan('save', { markdown: '# 正文\n\n今天手写的一段。' }, w.root)
      w.orca.reply = (body: string) => {
        const p = payloadOf(body)
        const e = p.evidence.find((x: any) => x.role === 'assistant')
        return JSON.stringify({ request: p.request, items: [change('NEW', '助手建议', '甲项建议。', e.id, e.text), change('NEW', '助手建议', '乙项建议。', e.id, e.text)] })
      }
      const r = await w.run(w.root, { withChat: true })
      await adopt(w, r, [{ index: 0, confirmed: true, text: '甲项建议。' }, { index: 1, confirmed: true, text: '改写后的乙项。' }])
      assert.deepEqual(brief(await paras(w)), [['manual', undefined, ''], ['batch', undefined, ''], ['manual', undefined, '']])
    }))

  test('标记与正文不符时不使用', () =>
    world(false, async (w) => {
      material(w)
      await adopt(w, await root(w, paragraphs(para('采用滴灌。', '决策', 'S1-U1'))))
      const key = (await w.storage.keys()).find((k: string) => k.startsWith('mindtree.plan.'))
      const d: any = await w.storage.get(key)
      await w.storage.set(key, { ...d, markdown: '# 方案\n\n别的内容。' })
      assert.deepEqual(brief(await paras(w)), [['unrecorded', undefined, '']])
    }))

  test('旧版已采纳的支线结论：仅有批次依据，手改后来源未记录', () =>
    world(false, async (w) => {
      material(w)
      await w.set([pick(1)])
      await w.run()
      await w.distill()
      await w.accept()
      const key = (await w.storage.keys()).find((k: string) => k.startsWith('mindtree.context.'))
      const s: any = await w.storage.get(key)
      for (const r of Object.values(s.runs) as any[]) delete r.paragraphs
      await w.storage.set(key, s)
      assert.deepEqual(brief(await paras(w, w.branch)), [['batch', undefined, '']])
      const node = await w.node()
      await w.post('nodes/update', { patch: { conclusion: '改过的结论' }, base: { conclusion: node.conclusion } })
      assert.deepEqual(brief(await paras(w, w.branch)), [['unrecorded', undefined, '']])
    }))
})
