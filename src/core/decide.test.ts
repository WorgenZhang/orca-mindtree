// The reference table of the decision rules. `pass` may be called a decision.
import { assert, describe, test } from 'orca/testing'
import { judgeDecision, type Spoken } from './decide.ts'

const pass: [string, string, string?][] = [
  ['直接决定', '我决定采用方案甲。'],
  ['带对象的同意', '同意采用方案甲。'],
  ['我们确认', '我们确认先试滴灌两周。'],
  ['现在决定', '好的，现在确认使用方案甲。'],
  ['命令式', '采用方案甲。'],
  ['句首应答后的命令', '好的，采用方案甲'],
  ['定为', '方案甲我同意，按周五执行。', '方案甲我同意'],
  ['同意对方建议并说明内容', '同意你的建议，采用方案甲。', '采用方案甲'],
  ['先否定后肯定，分两句', '方案乙我不用。我决定采用方案甲。', '我决定采用方案甲'],
  ['长消息中间的决定', '昨天看了场地。水压够用。我决定采用方案甲。记得联系物业。', '我决定采用方案甲'],
  ['后一句是约束', '确认采用方案甲。预算不要超过三千。', '确认采用方案甲'],
  ['结论冒号', '最终结论：采用方案甲', '采用方案甲'],
  ['只含无害的“不”字', '确认使用不锈钢水管。'],
  ['英文决定', 'We decided to use plan A.'],
  ['英文确认', 'Confirmed, go with drip irrigation.', 'go with drip irrigation'],
  ['英文命令', "Let's use plan B for the east side."],
  ['英文同意', 'I agree to the three week trial.']
]
const fail: [string, string, RegExp, string?][] = [
  ['提问', '能否采用方案甲？', /提问/],
  ['提问，截取', '能否采用方案甲？', /提问/, '采用方案甲'],
  ['无问号的提问', '是否采用方案甲', /提问/],
  ['反问', '难道要采用方案甲。', /提问/, '采用方案甲'],
  ['助手建议加未同意，截取', '助手建议采用方案甲，我还没有同意。', /否定/, '采用方案甲'],
  ['助手建议加引号', '助手建议“采用方案甲”，我还没有同意。', /引号/, '采用方案甲'],
  ['转述', '张三说采用方案甲。', /转述/, '采用方案甲'],
  ['第三人决定', '张三决定采用方案甲。', /谁做的决定/],
  ['冒号引出他人', '张三：采用方案甲', /冒号/, '采用方案甲'],
  ['引用行', '> 我决定采用方案甲', /引用/, '我决定采用方案甲'],
  ['前一句引出', '助手的原话如下。采用方案甲。', /前一句/, '采用方案甲'],
  ['反对', '我反对采用方案甲。', /否定/, '采用方案甲'],
  ['不同意', '我不同意采用方案甲。', /否定/, '同意采用方案甲'],
  ['双重否定', '我不是不同意采用方案甲。', /否定/, '同意采用方案甲'],
  ['先否定后肯定，同一句', '方案乙不用，我决定采用方案甲。', /否定/, '我决定采用方案甲'],
  ['条件同意', '如果预算够，我同意采用方案甲。', /条件/, '我同意采用方案甲'],
  ['等待条件', '等测完水压后，确认采用方案甲。', /请人确认|条件/, '确认采用方案甲'],
  ['犹豫', '我可能同意采用方案甲。', /犹豫/],
  ['意向', '我想采用方案甲。', /犹豫/, '采用方案甲'],
  ['请人确认', '请确认采用方案甲。', /请人确认/, '确认采用方案甲'],
  ['过去的决定', '我之前决定采用方案甲。', /过去/, '决定采用方案甲'],
  ['同一条内撤回', '我决定采用方案甲。等等，算了。', /撤回|作废/, '我决定采用方案甲'],
  ['隔一句撤回', '我决定采用方案甲。昨天开会了。刚才那条作废。', /撤回/, '我决定采用方案甲'],
  ['后一句反问', '确认采用方案甲。可以吗？', /后一句/, '确认采用方案甲'],
  ['后一句转折', '确认采用方案甲。不过先等我消息。', /后一句/, '确认采用方案甲'],
  ['简短同意', '同意', /看不出同意的是什么/],
  ['简短同意二', '就这么办。', /看不出同意的是什么/],
  ['指代不明', '同意上面的方案。', /看不出同意的是什么/],
  ['只是陈述', '预算上限三千。', /没有明确的确认/],
  ['话题而非决定', '采用方案甲的成本比较高。', /评价或陈述/, '采用方案甲'],
  ['列出选项', '1. 采用方案甲\n2. 采用方案乙', /没有明确的确认/, '采用方案甲'],
  ['英文提问', 'Should we use plan A?', /提问/, 'use plan A'],
  ['英文否定', "I don't agree to plan A.", /否定/, 'agree to plan A'],
  ['英文条件', 'I agree to plan A if the budget holds.', /条件/, 'I agree to plan A'],
  ['英文转述', 'He said we agreed to plan A.', /转述/, 'we agreed to plan A'],
  ['英文简短', 'Sounds good.', /没有明确的确认|看不出/],
  ['英文犹豫', 'Maybe we use plan A.', /犹豫/, 'use plan A']
]
// Sentences that carry a confirming word without confirming anything to do.
const NEAR = [
  '我们确认采用方案甲，很合适。',
  '群里都在传我们决定采用方案甲。', '投票结果：采用方案甲 3 票', '采用方案甲，嗯……',
  '老张同意采用方案甲。',
  '王总已经批准采用方案甲。',
  '昨天的会决定采用方案甲。',
  '假装我同意采用方案甲。',
  '这句话的意思是我决定采用方案甲。',
  '只要你同意采用方案甲就行。',
  '我同意采用方案甲才怪。',
  '谁同意采用方案甲谁负责。',
  '我决定采用方案甲，才怪。',
  '测试一下：我决定采用方案甲',
  '例如：我决定采用方案甲',
  '标题写成“我决定采用方案甲”。',
  '我决定采用方案甲，除非下雨。',
  '轮到我决定采用哪种方案。',
  '采用方案甲的话，周五开始。',
  '执行方案甲期间断水。',
  '选择方案甲以后要通知物业。',
  '用户手册写着使用方案甲。',
  '我快决定采用方案甲了。',
  '我差点同意采用方案甲。',
  '他们逼我同意采用方案甲。',
  '我原则上同意采用方案甲。',
  '我勉强同意采用方案甲。',
  'I almost agreed to use plan A.',
  'I was told we agreed to use plan A.',
  'Imagine we decided to use plan A.',
  'Use plan A as an example.',
  'We agreed to use plan A last year.',
  'Let\'s use plan A as a baseline for comparison.',
  '采用方案甲举例说明。',
  '按方案甲举个例子。',
  '我决定采用方案甲（待老板批）。',
  '我同意采用方案甲 哈哈哈哈',
  '我确认收到方案甲。',
  '我确定方案甲有风险。',
  '我确认方案甲成本高。',
  '决定很难。',
  '批准流程太慢。',
  '就这么简单。',
  '采用方案甲会更贵。',
  '采用方案甲，成本高。',
  'Use of plan A is costly.',
  'We decided nothing.',
  'I confirm receipt of plan A.',
  'I agree plan A is expensive.',
  '我同意方案甲成本高。',
  '我决定过采用方案甲。',
  '我们决定采用方案甲这件事很蠢。',
  '让我决定采用方案甲还是方案乙。',
  '我决定采用方案甲或方案乙。',
  '我决定明天讨论方案甲。',
  '我后悔决定采用方案甲。',
  '你决定采用方案甲。',
  '就按钮颜色提意见。',
  '确认方案甲的参数。',
  '我同意参加会议讨论方案甲。',
  '使用方案甲有个坑。',
  '按计划采用方案甲要花三个月。',
  '执行方案甲需要三个人。',
  '选择方案甲是合理的。',
  '好的，方案甲收到。',
  '好，我看看方案甲。',
  'OK, plan A noted.',
  'I accepted a call about plan A.',
  '我已经同意见面聊方案甲。',
  '我确认一遍方案甲。',
  '决定：待补充',
  '确认事项：方案甲',
  '我批准了张三的假。',
  '我采纳意见前要看方案甲。',
  '我同意先了解方案甲。'
]
// Known limits of fixed rules, kept here so that a change of them is noticed.
const MISSED = ['我同意采用方案甲的前半部分。', '决定采用方案甲：小王', '采用方案甲 A 组，采用方案乙 B 组', '做完这一步，采用方案甲', 'We confirm we use plan A in the 2024 report.']
const LOWERED = ['我决定不再讨论，直接采用方案甲。', '同意采用成本较低的方案甲。', '我觉得可以，采用方案甲。', '决定了，方案甲。', '行，方案甲。', '方案乙不用，我决定采用方案甲。']
const PLAIN = [
  '就采用方案甲。',
  '我拍板，用方案甲。',
  '好，就按方案甲做。',
  '同意，采用方案甲。',
  '我们最终决定改用喷灌。',
  '确认：下周一开始施工。',
  '我正式批准方案乙。',
  '确认停用旧水泵。',
  '决定买两台水泵。',
  'OK, use plan B.',
  'We\'ve decided to go with drip irrigation.',
  'I approve option 2.',
  'Approved: start the trial on Monday.',
  '就这么定，采用方案甲。',
  '可以，按方案甲执行。',
  '我决定采用方案甲。',
  '我们决定下周开始施工。',
  '同意采用滴灌方案。',
  '确认采用方案甲。',
  '确定用方案甲。',
  '批准方案甲。',
  '就按方案甲执行。',
  '就用方案甲。',
  '我确认预算上限三千。',
  '采用方案甲，周五开始。',
  '最终选择滴灌。',
  '改用方案乙。',
  '我批准购买两台水泵。',
  'I approve plan A.',
  'We agreed to use drip irrigation.',
  'Go with plan A.',
  'I confirm we use plan A.',
  'Decision: use plan A.',
  '方案甲就这么定了。',
  '拍板：用滴灌。'
]
// A decision, then a later message of the same chat. `DOWN` takes it back, `KEEP` does not.
const CHOICES = { D: '我决定采用方案甲。', DG: '我决定采用滴灌。', E: 'We decided to use plan A.' }
type Later = Record<keyof typeof CHOICES, string[]>
const DOWN: Later = {
  D: [
    '方案甲不行，停。', '甲方案先停掉。', '方案甲有问题，别做了。', '甲不行。', '方案甲换成喷灌。',
    '先别上方案甲。', '方案甲叫停。', '方案甲否了，用方案乙。', '改用方案乙。', '不做方案甲了。',
    '方案甲作罢。', '不行，停。', '这个不要了。', '刚才那个方案停掉。', '方案甲不用了。',
    '除方案甲外都按计划。', '方案甲以外的都做。', 'plan A is off.', 'Drop plan A.', '我没同意方案甲。',
    '别用方案甲。', '方案甲暂停。', '方案甲先放一放。', '方案甲黄了。', '方案甲就算了。',
    '把方案甲撤了。', '换方案乙。', '用方案乙代替方案甲。', '方案甲我收回。', '方案甲取消。',
    '方案甲不要继续了。', '我改主意了，不做甲。', '甲方案停一下。', '方案甲不对劲，先停。', '方案甲作废。',
    'Plan A isn\'t happening.', 'We should ditch plan A.', '方案甲效果太差。', '方案甲我后来觉得不妥。', '别按方案甲来。',
    '方案甲没批下来。', 'Hold off on plan A.', '计划有变，用方案乙。'
  ],
  DG: [
    '滴灌不行，停。', '滴灌别做了。', '滴灌换成喷灌。', '滴灌有问题。', '不要滴灌了。'
  ],
  E: [
    'plan A is off.', 'Plan A won\'t work.', 'Stop plan A.', 'Let\'s switch to plan B instead.', 'Don\'t use plan A.',
    'Plan A is dead.', 'We\'re not doing plan A.', 'Scrap plan A.', 'Call off plan A.'
  ]
}
const KEEP: Later = {
  D: [
    '方案乙不行，停。', '乙方案先停掉。', '方案乙有问题，别做了。', '方案甲周五开工。', '方案甲的预算不要超过三千。',
    '方案甲别超过两周。', '方案甲不用等物业。', '方案甲没问题。', '方案甲施工时注意停水。', '别忘了通知物业。',
    '预算不要超过三千。', '水压没测。', '方案甲的水管换成铜管。', '方案乙不用考虑了。', '方案甲不用买水泵了。',
    '方案甲先装东侧，西侧别装太密。', '用方案甲时少用塑料管。', 'plan B is off.', '停车场那边先扫一下。', '周五不行，改周六。',
    '方案甲执行前关闭水泵。', '方案甲周三验收。', '方案甲找老李施工。', '方案甲用铜管。', '方案甲分两期做。',
    '记得给方案甲拍照。', '方案甲第二期不急。', '方案甲做的时候别踩草坪。', '方案丙先不考虑。', '水泵不用买新的。',
    '物业那边没回复。', 'Plan A needs two pumps.', 'Don\'t forget the pump for plan A.', '方案甲由小王负责。', '方案甲第一步先测水压。',
    '方案甲下雨天不施工。', '方案甲不含油漆。', '方案甲做完再考虑方案乙。', '按方案甲把旧管拆掉。'
  ],
  DG: [
    '滴灌周五装好。', '滴灌不要超过两小时。', '喷灌不行。', '喷灌停掉。', '滴灌管买两卷。'
  ],
  E: [
    'Plan B is off.', 'Plan A starts on Monday.', 'Turn off the valve when running plan A.', 'Plan A must cost no more than 3000.', 'Plan B won\'t work.'
  ]
}
const EXCEPT = [
    '除方案甲外，我都同意采用。', '除了方案甲，我都同意采用。', '除方案甲，其余我同意采用。', '我同意采用全部方案，方案甲除外。', '我同意采用方案甲以外的方案。',
    'I agree to use everything except plan A.', 'We agreed to use all plans other than plan A.', 'I approve all options but not option 2.', '我同意采用这些，唯独方案甲另说。', '我同意采用方案甲，水泵另算。',
    '除去西侧，我决定采用方案甲。', '我同意采用方案甲，仅限东侧。', 'I agree to use plan A minus the pump.'
  ]
const LATER_MISSED = [
    '方案甲看来走不下去。', '方案甲得缓。', '对方案甲我持保留态度。', 'Plan A is a mess.'
  ]
const LATER_LOWERED = [
    '方案甲的水泵有问题。', '方案甲的水管不要了。', '不行。'
  ]
const say = (text: string, n = 1): Spoken => ({ ref: 'S1-U' + n, role: 'user', text })

describe('决策措辞规则', () => {
  for (const [name, text, quote] of pass)
    test('可标决策：' + name, () => {
      const v = judgeDecision([say(text)], ['S1-U1'], quote ?? text)
      assert.ok(v.ok, JSON.stringify(v))
      assert.equal(text.slice(v.start, v.start + v.length), quote ?? text)
      assert.match(v.why, /写了「.+」/)
    })
  for (const [name, text, why, quote] of fail)
    test('降为待核实：' + name, () => {
      const v = judgeDecision([say(text)], ['S1-U1'], quote ?? text)
      assert.equal(v.ok, false)
      assert.match(v.why, why)
    })
  test('带确认字样、但不是确认要做某事的句子都降级', () => {
    assert.deepEqual(NEAR.filter((text) => judgeDecision([say(text)], ['S1-U1'], text).ok), [])
  })
  test('常见的直接决定不误降', () => {
    assert.deepEqual(PLAIN.filter((text) => !judgeDecision([say(text)], ['S1-U1'], text).ok), [])
  })
  test('已知误判：这几句会漏过，那几句会误降', () => {
    assert.deepEqual(MISSED.filter((text) => !judgeDecision([say(text)], ['S1-U1'], text).ok), [])
    assert.deepEqual(LOWERED.filter((text) => judgeDecision([say(text)], ['S1-U1'], text).ok), [])
  })
  test('原话必须逐字出现在所引用的用户消息里', () => {
    const lines: Spoken[] = [say('我决定采用方案甲。'), { ref: 'S1-A2', role: 'assistant', text: '用户决定采用方案乙。' }]
    const why = (refs: string[], quote?: unknown, ref?: unknown) => judgeDecision(lines, refs, quote, ref).why
    assert.match(why(['S1-U1']), /没有给出用户原话/)
    assert.match(why(['S1-U1'], '我决定采用方案乙'), /不在所引用/)
    assert.match(why(['S1-U1', 'S1-A2'], '用户决定采用方案乙'), /不在所引用/)
    assert.match(why(['S1-U1', 'S1-A2'], '我决定采用方案甲', 'S1-A2'), /来自助手/)
    assert.match(why(['S1-A2'], '用户决定采用方案乙'), /只有助手/)
    assert.match(why([], '我决定采用方案甲'), /没有给出依据编号/)
    assert.equal(judgeDecision(lines, ['S1-U1'], '我决定采用方案甲').ok, true)
  })
  test('同窗后面的撤回、改用和否定使它降级，别窗和更早的不影响', () => {
    const first = say('我决定采用方案甲。')
    const after = (text: string, ref = 'S1-U3') => judgeDecision([first, { ref, role: 'user', text }], ['S1-U1'], '我决定采用方案甲')
    for (const text of ['算了，刚才的决定作废。', '改用方案乙。', '不要采用方案甲了。', 'Never mind that.', '我撤回。']) {
      const v = after(text)
      assert.equal(v.ok, false, text)
      assert.match(v.why, /S1-U3/)
    }
    for (const text of ['预算不要超过三千。', '取消周五的会议安排通知。', '水压还没有测。', '谢谢。']) assert.equal(after(text).ok, true, text)
    assert.equal(after('算了，刚才的决定作废。', 'S2-U3').ok, true)
    assert.equal(judgeDecision([say('改用方案乙。', 0), first], ['S1-U1'], '我决定采用方案甲').ok, true)
  })
  const after = (choice: string, text: string) => judgeDecision([say(choice), say(text, 3)], ['S1-U1'], choice)
  const wrong = (table: Later, ok: boolean) =>
    (Object.keys(table) as (keyof Later)[]).flatMap((k) => table[k].filter((text) => after(CHOICES[k], text).ok !== ok).map((text) => k + ' ' + text))
  test('后文否定、叫停或换掉同一方案：降级，并指明是哪一条', () => {
    assert.deepEqual(wrong(DOWN, false), [])
    assert.match(after('我决定采用方案甲。', '方案甲不行，停。').why, /S1-U3.*撤回、否定或改变/)
    const same = '我决定采用方案甲。水压测过了。方案甲不行，停。'
    assert.match(judgeDecision([say(same)], ['S1-U1'], '我决定采用方案甲').why, /同一条消息后面/)
  })
  test('后文只是执行细节，或否定的是另一个方案：不误降', () => assert.deepEqual(wrong(KEEP, true), []))
  test('带排除说法的同意降级，字面含“除”的普通动作不受影响', () => {
    for (const text of EXCEPT) assert.match(judgeDecision([say(text)], ['S1-U1'], text).why, /排除|没有明确的确认|谁做的决定|否定/, text)
    assert.deepEqual(EXCEPT.filter((text) => judgeDecision([say(text)], ['S1-U1'], text).ok), [])
    assert.match(judgeDecision([say('除方案甲外，我都同意采用。')], ['S1-U1'], '我都同意采用').why, /排除了一部分/)
    for (const text of ['我决定开始拆除旧棚外墙。', '确认开始清除杂草。', '我决定采用除草机。']) assert.equal(judgeDecision([say(text)], ['S1-U1'], text).ok, true, text)
  })
  test('后文的已知误判：这几句会漏过，那几句会误降', () => {
    assert.deepEqual(LATER_MISSED.filter((text) => !after('我决定采用方案甲。', text).ok), [])
    assert.deepEqual(LATER_LOWERED.filter((text) => after('我决定采用方案甲。', text).ok), [])
  })
  test('同一句原话出现多次时，每一处都要成立', () => {
    assert.equal(judgeDecision([say('采用方案甲。助手也说采用方案甲。')], ['S1-U1'], '采用方案甲').ok, false)
    assert.equal(judgeDecision([say('采用方案甲。'), say('他说采用方案甲。', 2)], ['S1-U1', 'S1-U2'], '采用方案甲').ok, false)
  })
})
