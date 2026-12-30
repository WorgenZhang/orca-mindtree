// Whether a quoted user message clearly confirms something.
//
// Fixed rules over wording, not understanding. A decision needs a verbatim quote from a user
// message whose sentence has an explicit confirmation by the user and no sign of a question,
// negation, retelling, condition, hesitation or withdrawal. Whatever is ambiguous fails, and
// the result says which rule decided. Wrongly failing is expected and harmless. The table in
// decide.test.ts is the reference for what passes.
import { plain } from './refs.ts'

export type Spoken = { ref: string; role: 'user' | 'assistant'; text: string }
export type Verdict = { ok: true; ref: string; start: number; length: number; why: string } | { ok: false; why: string }

const RULES: [string, RegExp][] = [
  ['是提问或征求意见', /[?]|还是|或(?!许)|二选一|\bor\b|吗|呢|么$|是否|能否|可否|能不能|可不可以|要不要|是不是|行不行|好不好|对不对|难道|岂|何必|何不|如何|怎么|怎样|哪个|哪种|哪些|为什么|为何|多少|谁|\b(?:should|could|can|shall|do|does|did|is|are|would|will) (?:we|i|you|it|this|that)\b|\b(?:whether|why|how|which|what)\b/i],
  ['是在请人确认，还没有确认', /(?:需要?|要|请|等|待|麻烦|帮我|让|求)[^,]{0,6}(?:确认|决定|同意|批准|确定|拍板)|(?:确认|确定)(?:一下|下)|\b(?:please|need to|needs? to|to be) (?:confirm|decide|approve|agree)/i],
  ['排除了一部分，看不出确认的范围', /(?<![拆删清解免扫消去])除[^,]{1,14}(?:外|,?(?:其余|剩下|都|全))|(?<![拆删清解免扫消去])除(?:了|去|开|却)|除外|以外|之外|例外|唯独|排除|不包括|不含|仅限|只限|另算|另说|另议|\b(?:except(?:ing)?|excluding|other than|apart from|aside from|besides|minus|but not|(?:all|everything|anything) but)\b/i],
  ['含有否定或反对', /不|没|未|别|勿|无|非|否|拒绝|反对|禁止|错|有问题|太差|糟|\b(?:not|no|never|cannot|without|reject\w*|against|disagree\w*|neither|nor|wrong|refuse\w*)\b|n't\b/i],
  ['有撤回、暂停或作废的意思', /撤回|收回|取消|作废|算了|改主意|反悔|推翻|放弃|重新考虑|暂停|暂缓|停止|开玩笑|后悔|假装|才怪|反话|哈哈|呵呵|\b(?:withdraw\w*|cancel\w*|revert\w*|undo|scrap|never ?mind|changed? my mind|second thought|on hold|kidding)\b/i],
  ['带有条件、假设，或只是举例', /期间|以后|之后|时候|举例|例子|例如|比如|示例|如果|假如|假设|假使|要是|倘若|倘|若|万一|除非|只要|只有|前提|条件是|的话|否则|取决|视情况|看情况|等[^,]{1,14}(?:后|再)|待[^,]{1,14}(?:后|再)|(?:通过|批准|到位|完成|确认)(?:之?后|以后)|\b(?:imagine|suppose|pretend|example|baseline|comparison|if|unless|provided|once|assum\w+|depend\w*|when|until|subject to|in case)\b/i],
  ['语气犹豫或只是意向', /\.{3}|可能|也许|大概|或许|应该|应当|似乎|好像|倾向|考虑|打算|想|觉得|认为|估计|暂时|暂定|初步|待定|吧|再(?:说|看|定|议|想|考虑|讨论|商量|决定)|先(?:这样|这么|看)|差不多|试试看|\b(?:may|maybe|might|perhaps|probably|likely|leaning|consider\w*|tentative\w*|think|guess|seems?|would|could|sort of|for now)\b/i],
  ['是在评价或陈述，不是确认要做', /很|太|更|较|贵|便宜|成本|风险|蠢|坑|难(?!道)|容易|导致|意味|合理|需要|花(?!园|坛|盆|卉)|会(?!议|场)|高(?!度|处|压)|低(?!处|压)|慢|快|是(?!的)|有|\b(?:is|are|was|were|be|costs?|costly|expensive|means?|has|have to|risks?|risky|nothing|nobody|none)\b/i],
  ['说的是讨论、收到或了解，不是确认要做', /讨论|研究|评估|了解|商量|聊|会议|开会|收到|看|无误|一遍|参数|事项|意见|流程|手续|\b(?:receipt|received?|noted|calls?|meetings?|discuss\w*|review\w*|look\w*)\b/i],
  ['说的是过去的情况', /(?:决定|同意|确认|批准|采用|使用)过|原来|原先|原本|之前|此前|曾|当初|以前|上次|\b(?:previously|originally|used to|last (?:year|month|week|time)|earlier|back then)\b/i],
  ['像是转述或引用他人的话', /在传|投票|\d票|说|称|表示|建议|提议|推荐|提到|提出|转述|据|听|引用|原话|助手|机器人|他|她|对方|老板|领导|同事|客户|用户|有人|别人|大家|会上|文中|文档|\b(?:said|says?|suggest\w*|recommend\w*|according|told|he|she|they|assistant|bot|user|client|boss|proposed?|quote\w*)\b/i]
]
const ruleOf = (name: string) => RULES.find(([n]) => n === name)![1]
const EXCLUDED = ruleOf('排除了一部分，看不出确认的范围')
const NEGATED = ruleOf('含有否定或反对')
const WITHDRAWN = ruleOf('有撤回、暂停或作废的意思')
// Harmless words that contain a sign, and agreeing with a suggestion, which is not retelling it.
const HARMLESS = /不仅|不但|不错|不锈钢|不同(?!意)|未来|非常|无线|无人机|分别|特别|区别|类别|级别|若干|据此|用户端|用户界面|其他|其它|(?:同意|采纳|接受)(?:了)?(?:你|您|助手|上述|这个|该)?(?:的)?(?:建议|提议)/g
const STRONG = /决定|确定|确认|同意|批准|拍板|敲定|定了|定为|采纳|就用|就按(?!钮|键)|就选|就这么(?:办|定|做|执行|安排)/
// What was confirmed has to be something to do, or a named plan. Otherwise it may be anything.
const ACT = /^.{0,10}?(?:采用|使用|选|用|改为|改成|换成|按|执行|实施|开始|启动|开工|施工|买|采购|订|做|试|装|铺|建|停用|进行|推进|交给|(?:预算|上限|下限|期限|日期|数量|截止).*[\d一二三四五六七八九十百千万两])/
const PLAN = /(?:方案|选项|计划|提案|版本)\s*[\p{L}\p{N}]{1,2}$/u
const ACT_EN = /\b(?:use|using|go(?:ing)? with|adopt|choose|proceed|start|buy|switch|run|try|install|build|order|trial|(?:plan|option) [a-z0-9]{1,2})\b/i
const STRONG_EN = /\b(?:i|we)(?:'ve| have| hereby| both| all)?(?: now| finally| fully)? (?:decided?|approved?|agreed?|confirm(?:ed)?|accept(?:ed)?|chose|choose|have chosen)\b|^(?:confirmed|approved|agreed|decision)\b/i
// An order at the start of a sentence. Elsewhere, or with 的, it may just name a topic.
const ORDER = /^(?:采用|使用|选用|选择|改用|执行|启用|按)/
const ORDER_EN = /^(?:let's |please )?(?:go with|use|adopt|choose|proceed with|switch to)\b(?! of\b)/i
const LEAD = /^(?:(?:好的?|行|可以|嗯+|对|是的?|没问题|ok(?:ay)?|yes|great|fine|sure|alright|那么?|所以|因此|综上|经过?讨论后?|讨论后|现在|目前|今天|最终|最后|正式|一致|明确|再次|在此|这次|这边|已经?|完全|也|都|就|统一|直接|我们?|咱们?|本人)[,!\s]*)*/i
const SPEAKER = /(?:我|我们|咱们|本人)(?:已经?|最终|现在|正式|完全|明确|也|都|就|再次|一致)*$/
const NOUN = /(?:决定|确认|同意|批准|确定)(?:的|权|书|因素|函|单|人)/
// What is left when agreement, pointing words and fillers are gone is what was agreed to.
const EMPTY = /决定|确定|确认|同意|批准|拍板|敲定|定了|定为|采纳|采用|使用|选用|选择|改用|执行|启用|就用|就按|就选|就这么|这么|按照?|照|这个|那个|这样|那样|上面|上述|以上|前面|刚才|方案|建议|提议|意见|做法|说法|计划|安排|内容|所?说|来|办|做|定|好|行|可以|嗯|对|是|没问题|了|的|吧|啊|呀|哦|就|也|都|我|们|咱|你|您|它|此|该|把|将|现在|最终|正式|完全|明确|已经?|\b(?:i|we|ve|have|now|finally|fully|decided?|approved?|agreed?|confirm(?:ed)?|accept(?:ed)?|chose|choose|chosen|decision|go|ahead|with|let'?s|please|use|adopt|proceed|switch|to|yes|ok(?:ay)?|great|fine|sure|alright|sounds|good|do|it|this|that|the|your|plan|proposal|suggestion|on|all|lgtm)\b|[^\p{L}\p{N}]/giu

type Sentence = { start: number; end: number; text: string }
function sentences(text: string): Sentence[] {
  const list: Sentence[] = []
  let start = 0
  for (const m of text.matchAll(/[。！？!?；;\n]+|(?<!\b\d{1,2})\.(?=\s|$)/g)) {
    const end = m.index + m[0].length
    if (text.slice(start, end).trim()) list.push({ start, end, text: text.slice(start, end) })
    start = end
  }
  if (text.slice(start).trim()) list.push({ start, end: text.length, text: text.slice(start) })
  return list
}
const clean = (text: string) => plain(text).replace(/[’‘]/g, "'").trim()
const strip = (text: string) => text.replace(HARMLESS, ' ')
const sign = (text: string, skip: readonly string[] = []) => RULES.find(([name, rule]) => !skip.includes(name) && rule.test(strip(text)))?.[0]
/** Whether a position stands inside quotation marks. */
function inQuotes(text: string, at: number): boolean {
  for (const [open, close] of ['“”', '「」', '『』', '‘’', '《》'].map((p) => [p[0], p[1]])) {
    const from = text.lastIndexOf(open, at)
    if (from >= 0 && !text.slice(from, at).includes(close)) return true
  }
  return (text.slice(0, at).split('"').length - 1) % 2 === 1
}
const grams = (text: string) => {
  const s = text.replace(EMPTY, '')
  const plainText = text.replace(/[^\p{L}\p{N}]/gu, '')
  const pairs = new Set<string>()
  for (let i = 0; i + 1 < plainText.length; i++) pairs.add(plainText.slice(i, i + 2))
  return { core: s, pairs }
}

const BRIEF = '只有简短同意，看不出同意的是什么'
/** One sentence, or the sentences a quote runs across, with the rest of its message. */
function readSentence(raw: string, before: Sentence | undefined, after: Sentence | undefined, rest: string): { why: string; ok: boolean } {
  const no = (why: string) => ({ ok: false, why })
  if (/^\s*>/.test(raw)) return no('原话所在的一行是引用')
  // The words that confirm must be the user's own, not something in quotation marks.
  const own = raw.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/g, '')
  if (own !== raw && (STRONG.test(raw) || STRONG_EN.test(raw)) && !STRONG.test(own) && !STRONG_EN.test(own)) return no('原话在引号里，像是引用他人的话')
  const text = clean(raw).replace(/^#+\s*/, '')
  const listed = /^(?:[-•+]|\d+[.、)]|[a-z][.)])\s*/i.test(text)
  const line = text.replace(/^(?:[-•+]|\d+[.、)]|[a-z][.)])\s*/i, '').replace(/[。.!;]+$/, '')
  // With its ending: a trailing … is hesitation too.
  const bad = sign(text)
  if (bad) return no('原话所在的句子' + bad)
  // Where the confirmation stands, and who gives it.
  const clauses = line.split(/[,、:]/)
  let word = ''
  for (const [i, part] of clauses.entries()) {
    const clause = part.trim()
    const strong = STRONG.exec(clause)
    if (strong && !NOUN.test(clause)) {
      const lead = clause.slice(0, strong.index)
      const rest = clause.slice(strong.index + strong[0].length).replace(/^了/, '').trim()
      const named = PLAN.test(lead.replace(SPEAKER, '').trim())
      if (lead.replace(LEAD, '') && !SPEAKER.test(lead) && !(named && /^(?:就这么|定了)/.test(strong[0]))) return no('看不出是谁做的决定')
      if (!line.replace(EMPTY, '')) return no(BRIEF)
      const next = (clauses[i + 1] ?? '').trim()
      const does = ACT.test(rest) || PLAN.test(rest) || (/^(?:就用|就按|就选|定为)/.test(strong[0]) && rest) || (!rest && (named || ACT.test(next)))
      if (!does) return no('没有写明确认要做的是什么')
      word = strong[0]
    } else {
      word = STRONG_EN.exec(clause)?.[0] ?? ''
      if (word && !line.replace(EMPTY, '')) return no(BRIEF)
      if (word && !ACT_EN.test(line)) return no('没有写明确认要做的是什么')
    }
    const order = clause.replace(LEAD, '')
    if (!word && !listed && !/的/.test(order)) word = (ORDER.exec(order) ?? ORDER_EN.exec(order))?.[0] ?? ''
    if (!word) continue
    const lead = line.slice(0, line.indexOf(part)).trim()
    if (/:$/.test(lead) && !/(?:决定|结论|结果|确认|定论|最终方案|decision)\s*:$/i.test(lead) && i) return no('原话前面有冒号，像是引用他人的话')
    break
  }
  if (!word) return no('原话所在的句子没有明确的确认措辞')
  if (!line.replace(EMPTY, '')) return no(BRIEF)
  if (before && /(?:说|建议|认为|提议|原话|转述|引用|如下|观点|问|said|says|suggested|wrote)[^。]{0,8}[:。.]?\s*$/i.test(clean(before.text))) return no('前一句像是在引出他人的话')
  if (after) {
    const next = clean(after.text)
    const doubt = sign(next, ['含有否定或反对', '像是转述或引用他人的话', '说的是过去的情况', '语气犹豫或只是意向', '是在评价或陈述，不是确认要做', '说的是讨论、收到或了解，不是确认要做'])
    if (doubt) return no('后一句' + doubt)
    if (/^(?:不过|但|可是|只是|然而|however|but)/i.test(next)) return no('后一句有转折')
  }
  if (WITHDRAWN.test(strip(clean(rest)))) return no('同一条消息后面有撤回、暂停或作废的意思')
  return { ok: true, why: word.trim() }
}

// A named plan: 方案甲, 甲方案, plan A. Only the label is kept.
const LABEL = '[A-Za-z0-9]{1,2}(?![A-Za-z0-9])|[甲乙丙丁戊己庚辛一二三四五六七八九十]'
const NAMED = new RegExp(`(?:方案|选项|计划|版本|提案|\\b(?:plan|option)\\s)\\s*(${LABEL})|(?<![A-Za-z0-9])(${LABEL})\\s*(?:方案|选项|计划|版本|提案)`, 'gi')
// 方案甲 and plan A are taken as one. Wrongly lowering a decision is the harmless side.
const SAME: Record<string, string> = { a: '甲', b: '乙', c: '丙', d: '丁' }
const labelsIn = (text: string) => [...new Set([...text.matchAll(NAMED)].map((m) => (m[1] ?? m[2]).toLowerCase()).map((l) => SAME[l] ?? l))]
/** Whether a sentence names a plan, also by its bare label: 甲不行. */
const names = (text: string, label: string) =>
  labelsIn(text).includes(label) || (/^[甲乙丙丁戊己庚辛]$/.test(label) && new RegExp(label + '(?!方(?!案)|板|醇|醛|级|等)').test(text))
// Limits and other details of carrying a plan out, which reject nothing.
const DETAIL = /不(?:要|得|能|可|许|应)?(?:超过|超出|多于|少于|低于|高于|晚于|早于|大于|小于)|不用等|不变|不含|不包括|别忘了?|别超过?|别晚于|没(?:有)?(?:问题|意见)|无误|\b(?:no (?:more|less|later) than|not exceed|don't forget|no problem)\b/gi
const END = '(?=\\s*(?:了|啦|吧|$|[,。.!;]))'
/** Said of a plan itself: it does not work, it is called off, it is not to be done. */
const REJECT = new RegExp([
  '不行', '不可行', '不合适', '不妥', '不好', '不理想', '不满意', '不划算', '不值得?', '不现实', '(?:太|很|更|比较|效果)差(?!不多)', '免了', '打住', '冻结', '重做', '重来', '推倒', '再等等', '等一等', '再议', '(?:不|别)(?:再)?按', '没批', '不成', '不通', '不对', '不同意', '不赞成', '不靠谱', '没戏', '没法', '无法', '有(?:大|很大|些|点)?(?:问题|毛病)', '出(?:了)?问题', '反对', '否决', '否了', '毙', '拒绝', '作罢', '免谈', '搁置', '搁一搁', '放一放', '缓一缓', '先放(?!水|线|样)', '黄了', '泡汤', '叫停', '先别', '行不通', '走不通', '到此为止',
  '(?:不|别|勿|甭)(?:再|要|想|准备|打算|能|用|必)?(?:采用|使用|选用|选择|选|用|做|要|干|搞|弄|上|执行|推进|继续|考虑)?' + END, '(?:不|别|勿)(?:再|要|想|准备|打算)*(?:采用|使用|选用|选择|选|用|做|搞|执行|推进|考虑)\\s*(?:方案|选项|计划|plan|option|[甲乙丙丁](?!方(?!案)))',
  '没(?:有)?(?:同意|决定|确认|答应|批准|通过)', '停(?:掉|下|下来|止|工|手|做|一停|一下)?' + END, '砍(?:掉|了)', '撤(?:掉|了|下)', '丢掉', '扔掉',
  "\\b(?:is|are|was|'s|call(?:ed)?(?: it)?|calling(?: it)?)\\s+off\\b", '\\boff the table\\b', '\\b(?:is|are) (?:out|dead|cancell?ed|rejected|over)\\b', '\\b(?:drop(?:ped|ping)?|scrap\\w*|kill\\w*|stop(?:ped|ping)?|halt\\w*|abandon\\w*|reject\\w*|ditch\\w*|shelve\\w*|forget)\\b', "\\b(?:won't|doesn't|does not|will not|isn't|is not|not) (?:work\\w*|happen\\w*|going|doing|using|do|use)\\b", "\\bdon't (?:use|do|go|start|proceed)\\b", '\\bno longer\\b', '\\bno go\\b', '\\bis a no\\b', '\\bhold (?:off|on)\\b', '\\bnot go(?:ing)? (?:with|ahead)\\b'
].join('|'), 'i')
// 不要滴灌了 rejects 滴灌, 不用买水泵了 only the pump. What stands between is looked at.
const REJECT_IT = /(?:不|别)(?:再|想|打算)?(?:要|用|做|搞|采用|选用|选择|选|装|上)([^,。.!;]{1,12}?)了\s*(?:$|[,。.!;])/
const SWAP = /(?:计划|情况)有变|改(?:用|为|成|选|回)|换(?:成|回|掉|了|个|一个|别的|方案|[甲乙丙丁])|代替|取代|还是用|另选|替换|\b(?:instead|switch(?:ed|ing)? to|go back|replaced?)\b/i

/** The first later message of the same person in the same chat that seems to take the decision back. */
function undone(sentence: string, later: readonly Spoken[]): string | undefined {
  const said = clean(sentence)
  const own = grams(said)
  const labels = labelsIn(said)
  // What was decided on, when it has no label: 滴灌试验 in 我决定先做滴灌试验.
  const core = grams(own.core)
  const about = (text: string) => {
    if (labels.length) return labels.some((l) => names(text, l))
    if (own.core.length < 2) return false
    const { pairs } = grams(text)
    return core.pairs.size > 0 && [...core.pairs].filter((g) => pairs.has(g)).length / core.pairs.size >= 0.5
  }
  for (const l of later)
    for (const s of sentences(l.text)) {
      const text = strip(clean(s.text)).replace(DETAIL, ' ').trim()
      const back = WITHDRAWN.test(text)
      const swap = SWAP.exec(text)
      const it = REJECT_IT.exec(text)
      const reject = REJECT.test(text) || Boolean(it && about(it[1]))
      const deny = NEGATED.test(text)
      if (!back && !swap && !reject && !deny && !EXCLUDED.test(text)) continue
      const named = about(text)
      const others = labels.length > 0 && !named && labelsIn(text).length > 0
      // Only another plan is named: that one is rejected, unless it takes the place of ours.
      if (others) {
        if (swap && labelsIn(text.slice(swap.index)).length) return l.ref
        continue
      }
      const pairs = grams(text).pairs
      const share = [...own.pairs].filter((g) => pairs.has(g)).length / Math.max(1, own.pairs.size)
      const pointing = /刚才|上面|之前|前面|那个|这个|这事|那事|决定|方案|\b(?:it|that|this)\b/i.test(text) || text.length <= 8
      // 方案甲的水管换成铜管 changes a part. 方案甲换成喷灌 replaces the plan.
      const part = swap && /[的里中]/.test(text.slice(0, swap.index))
      if (named && (back || reject || (swap && !part) || EXCLUDED.test(text))) return l.ref
      // 不行，停。 or 这个不要了 can only mean what was said before. 喷灌不行 names something else.
      if (!named && reject && /^(?:先|就|都|还是|那|这|它|刚才|上面|之前|前面|决定|方案|(?:it|that|this)\b)/i.test(text)) return l.ref
      if (!named && REJECT.exec(text)?.index === 0) return l.ref
      if (back && (pointing || share >= 0.3)) return l.ref
      if (swap && !part && (share >= 0.2 || pointing)) return l.ref
      if (deny && (share >= 0.5 || (/决定|同意|确认/.test(text) && /不|没|撤/.test(text)))) return l.ref
    }
  return undefined
}

/**
 * Judge a quote against the messages of this execution, in order. `ref` is the message the
 * quote is said to be from. Without it, every cited user message that has the quote counts,
 * and all of them must hold.
 */
export function judgeDecision(lines: readonly Spoken[], refs: readonly string[], quote: unknown, ref?: unknown): Verdict {
  const no = (why: string): Verdict => ({ ok: false, why })
  if (!refs.length) return no('没有给出依据编号')
  const users = lines.filter((l) => l.role === 'user' && refs.includes(l.ref))
  if (!users.length) return no('只有助手消息作依据，不能作为用户决策')
  if (typeof quote !== 'string' || quote.trim().length < 2) return no('没有给出用户原话，无法核对')
  const said = quote.trim()
  if (ref !== undefined && !users.some((l) => l.ref === ref)) return no('引用的原话来自助手，没有给出用户原话')
  const from = users.filter((l) => (ref === undefined || l.ref === ref) && l.text.includes(said))
  if (!from.length) return no('给出的原话不在所引用的用户消息里')
  let result: Verdict | undefined
  for (const message of from) {
    const all = sentences(message.text)
    for (let at = message.text.indexOf(said); at >= 0; at = message.text.indexOf(said, at + said.length)) {
      const first = all.findIndex((s) => s.end > at)
      let last = first
      while (last + 1 < all.length && all[last + 1].start < at + said.length) last++
      const start = all[first].start
      const end = all[last].end
      const sentence = message.text.slice(start, end)
      if (inQuotes(sentence, at - start) || inQuotes(message.text, at)) return no('原话在引号里，像是引用他人的话')
      for (let i = first; i <= last; i++) {
        const one = readSentence(all[i].text, all[i - 1], all[i + 1], message.text.slice(all[i].end))
        if (!one.ok) return no(one.why)
        result ??= { ok: true, ref: message.ref, start: at, length: said.length, why: '用户原话所在的句子写了「' + one.why + '」，没有发现疑问、否定、转述、条件、犹豫或撤回的措辞' }
      }
      const tag = message.ref.split('-')[0] + '-'
      const later = lines.slice(lines.indexOf(message) + 1).filter((l) => l.role === 'user' && l.ref.startsWith(tag))
      if (undone(sentence, [{ ...message, text: message.text.slice(end) }])) return no('同一条消息后面否定、叫停或换掉了它')
      const back = undone(sentence, later)
      if (back) return no('同一聊窗后面的用户消息（' + back + '）可能撤回、否定或改变了它')
    }
  }
  return result!
}
