import { assert, describe, test } from 'orca/testing'
import { canonical, checkList, checkText, looseIn, refsIn, scan } from './refs.ts'

const allowed = ['S1-U1', 'S1-A2', 'S1-U3', 'R-A1']
const said = (work: () => unknown) => { try { work(); return '' } catch (e) { return (e as Error).message } }
describe('编号扫描与校验', () => {
  test('各种写法都认得', () => {
    for (const [text, want] of [
      ['依据 S1-U3。', 'S1-U3'], ['依据 ｓ１－ｕ３。', 'S1-U3'], ['s1 - u 03', 'S1-U3'], ['S1—U3', 'S1-U3'], ['**S1**-U3', 'S1-U3'], ['S1\u200b-U3', 'S1-U3'],
      ['Ｒ－Ａ９９', 'R-A99'], ['r - a1', 'R-A1'], ['[R-U2]', 'R-U2'], ['S1-U1、U3', 'S1-U1,S1-U3'], ['S1-U1/A2', 'S1-U1,S1-A2'],
      ['S1-U1~A4', 'S1-U1,S1-A4'], ['S1-U1 至 S1-U5', 'S1-U1,S1-U5'], ['S1-U1、S2-A2', 'S1-U1,S2-A2']
    ]) assert.equal(refsIn(text).join(), want, text)
    assert.deepEqual(scan('S1-U1～U4').spans.map((s) => [s.tag, s.from, s.to]), [['S1', 1, 4]])
    assert.deepEqual(scan('见第 2 段笔记和第三条分段笔记').notes, ['第 2 段笔记', '第三条分段笔记'])
  })
  test('恰好像编号的内容不当成引用', () => {
    for (const text of ['型号 S1-U盘 与 A4 纸', 'USB-A1 接口', 'MR-A1 设备', '第二段笔记本电脑清单', '周五 S1 赛季', 'r-a 相关', 'class-A1'])
      assert.deepEqual([refsIn(text), scan(text).doubtful, scan(text).notes], [[], [], []], text)
    for (const text of ['S1U3', 'S1 U3', 'S1_U3', '型号 S1-U3B', 'S1-U3-7', '代码 `S1-U3`', '```\nS9-U9\n```', 'RA1', 'R1-A2', 'S1-用户3', '见 U3', '分段笔记 1'])
      assert.ok(!refsIn(text).length && scan(text).doubtful.length, text)
  })
  test('生成内容：不允许的编号整份拒绝，疑似的只降级，材料原文里就有的同形文字不算伪造', () => {
    const scope = { allowed, material: allowed }
    for (const text of ['见 S1-U9', '见 Ｓ９－Ｕ１', '见 R-A2', '见 S1-U1~U5', '见第 1 段笔记']) assert.match(said(() => checkText(text, scope)), /没有的编号/, text)
    assert.deepEqual(checkText('见 S1-U1~U3', scope).refs, ['S1-U1', 'S1-U3', 'S1-A2'])
    assert.match(said(() => checkText('见 S1-U1~U3', scope, ['S1-U1', 'S1-U3'])), /S1-A2，但依据列表没有列出/)
    assert.match(said(() => checkText('见 S1-U1~U3', { allowed: ['S1-U1', 'S1-U3'], material: allowed })), /没有的编号（S1-U1~U3）/)
    assert.deepEqual(checkText('代码 `S9-U9`', scope).doubtful, ['S9-U9'])
    assert.match(said(() => checkText('水泵 S1-U300', scope)), /S1-U300/)
    assert.deepEqual(checkText('水泵 S1-U300', { ...scope, literal: () => ['我买了 S1-U300 水泵'] }), { refs: [], doubtful: ['S1-U300'] })
  })
  test('依据列表的每一项都要是允许的编号', () => {
    assert.deepEqual(checkList(['s1-u1', 'S1－A2', 'S1-U1'], { allowed }), ['S1-U1', 'S1-A2'])
    for (const entry of ['S1-U1~U3', 'S1-U1、U3', 'S1-U1 等', 'S1', '第1段笔记', 'R-A9', '']) assert.match(said(() => checkList([entry], { allowed })), /没有的编号/, entry)
    assert.equal(canonical('S1-U1 和 S1-U3'), undefined)
  })
  test('已存正文里没有挂上依据的编号', () => {
    assert.deepEqual(looseIn('见 S1-U1 与 S77-U77，另见 R-A99、`S1-U1`', ['S1-U1']), ['S77-U77', 'R-A99', 'S1-U1'])
    assert.deepEqual(looseIn('见 S1-U1~U3', ['S1-U1', 'S1-U3']), ['S1-U1~U3'])
    assert.deepEqual(looseIn('普通文字', []), [])
  })
})
