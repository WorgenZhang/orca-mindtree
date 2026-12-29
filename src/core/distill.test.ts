import { assert, describe, test } from 'orca/testing'
import { buildDistillPrompt, createAiAssist } from '../ai.ts'
import {
  buildDistillLineageContext,
  cleanDistillSentence,
  cleanSubtreeItemSummary,
  extractLeadingNodeScope,
  formatSubtreeContextForPrompt,
  isIncompleteDistillFragment,
  isNoisyDistillSentence,
  isSupersededHistoricalEntry,
  mergeDistilledConclusions,
  normalizeDistilledConclusion,
  normalizeSingleNodeConclusion,
  sanitizeChatHistoryMessage,
  trimSentenceCleanly
} from './distill.ts'
import { distillConclusionHeuristic } from './heuristics.ts'
import { buildDispatchPayload } from './prompts.ts'
import { addChildNode, createTree, decideNode, rejectNode } from './tree.ts'

const LABELED_LINE_RE = /^(\d+)\. ([\u4e00-\u9fff]{2,4})：(.+)$/

function assertCleanLabeledLines(text: string, minLines = 1, maxLines = 24): string[] {
  const lines = text.split('\n').filter(Boolean)
  assert.ok(
    lines.length >= minLines && lines.length <= maxLines,
    `期望 ${minLines}～${maxLines} 条，实际 ${lines.length} 条：\n${text}`
  )
  lines.forEach((line, idx) => {
    const match = line.match(LABELED_LINE_RE)
    assert.ok(match, `必须符合「序号. 2~4字中文标签：正文」，实际：${line}`)
    assert.equal(Number(match[1]), idx + 1, `序号必须从 1 连续递增：${line}`)
    const label = match[2]
    const body = match[3]
    assert.ok(!/^\d+[.)、]/.test(body), `严禁双重序号：${line}`)
    assert.ok(!body.startsWith(`${label}：`) && !body.startsWith(`${label}:`), `严禁双重标签：${line}`)
    assert.ok(!line.includes('**'), `不应残留加粗标记：${line}`)
    assert.ok(!line.includes('###'), `不应残留 Markdown 标题：${line}`)
    assert.ok(!line.includes('---'), `不应残留 Markdown 分隔线：${line}`)
    assert.ok(!isIncompleteDistillFragment(body), `严禁出现截断残句或无谓语半句：${line}`)
  })
  return lines
}

function assertSingleNodePlainLine(text: string, maxChars = 132): string {
  const lines = text.split('\n').filter(Boolean)
  assert.equal(lines.length, 1, `单节点必须严格只输出 1 条结论，实际 ${lines.length} 条：\n${text}`)
  const line = lines[0].trim()
  assert.ok(line.length >= 6, `单节点结论不应为空或过短：${line}`)
  assert.ok(line.length <= maxChars, `单节点结论应极简克制（<= ${maxChars} 字），实际 ${line.length} 字：${line}`)
  assert.ok(!/^\d+[.)、．]\s*/.test(line), `单节点结论不应带序号前缀：${line}`)
  assert.ok(
    !/^(?:结论|定论|核心结论|方案|改动|改动点|原因|建议|留意|注意|下一步|背景|现状|进展|取舍)[：:]/.test(
      line
    ),
    `单节点结论不应带标签前缀：${line}`
  )
  assert.ok(!/^[-*•·]\s+/.test(line), `单节点结论不应带项目符号：${line}`)
  assert.ok(!line.includes('**'), `不应残留加粗标记：${line}`)
  assert.ok(!line.includes('###'), `不应残留 Markdown 标题：${line}`)
  assert.ok(!line.includes('---'), `不应残留 Markdown 分隔线：${line}`)
  assert.ok(!isIncompleteDistillFragment(line), `严禁出现截断残句或无谓语半句：${line}`)
  return line
}

describe('脉络提炼质量专项（Item 395）：语义抓取、过程话术剥离、残句拦截与多子节点公平覆盖', () => {
  test('精准剥离拍板代号、交付热更与合入套话（1A + 2B + 3A / 一A二B / 方案A / 热更新到本机插件），完整保留实质改动点', () => {
    const mixedInput =
      '按你拍板的 1A + 2B + 3A，新增了父节点自底向上级联重炼和手改冲突保护，已经全部落地并热更新到本机插件，你现在开着的大视图已经可以直接用上。'
    const cleaned = cleanDistillSentence(mixedInput)
    assert.equal(cleaned, '新增了父节点自底向上级联重炼和手改冲突保护。')

    assert.equal(
      cleanDistillSentence('已按你拍板的方案一和方案二改好了：新增多选项批量拆叉，并支持同 Bot 串行派发。'),
      '新增多选项批量拆叉，并支持同 Bot 串行派发。'
    )
    assert.equal(
      cleanDistillSentence('改好了！点击节点后自动平滑居中聚焦并锁定最小可读缩放下限。'),
      '点击节点后自动平滑居中聚焦并锁定最小可读缩放下限。'
    )

    const multiVariantRaw = [
      '1. 改动点：按你拍板的 一A二B，选中外框改为亮紫色并保留原有状态色边框，已安全合入主分支并已热更生效。',
      '2. 方案：拍板了：选用方案 A（SSE 单向流），放弃有状态 WebSocket 集群，原地更新好了本机插件。',
      '3. 改动点：按你的要求，走方案一：关闭子聊窗改为非阻塞收尾，本机插件也已经热更新生效，单测全部通过。'
    ].join('\n')

    const normalized = normalizeDistilledConclusion(multiVariantRaw)
    const lines = assertCleanLabeledLines(normalized, 3, 3)

    assert.match(lines[0], /选中外框改为亮紫色并保留原有状态色边框/)
    assert.match(lines[1], /选用\s*SSE 单向流，放弃有状态 WebSocket 集群/)
    assert.match(lines[2], /关闭子聊窗改为非阻塞收尾/)

    for (const forbidden of [
      '按你拍板的',
      '拍板了',
      '按你的要求',
      '1A',
      '2B',
      '3A',
      '一A二B',
      '方案 A',
      '方案一',
      '合入主分支',
      '热更生效',
      '本机插件',
      '大视图已经可以直接用上',
      '单测全部通过',
      '全部落地'
    ]) {
      assert.ok(!normalized.includes(forbidden), `提炼结果不应残留「${forbidden}」：\n${normalized}`)
    }

    // Local heuristic fallback on the exact same noisy child reply keeps only core substance in strictly 1 line
    const heuristicRes = distillConclusionHeuristic(mixedInput, '自动级联提炼')
    assertSingleNodePlainLine(heuristicRes, 100)
    assert.match(heuristicRes, /新增了父节点自底向上级联重炼和手改冲突保护/)
    assert.ok(!heuristicRes.includes('1A'))
    assert.ok(!heuristicRes.includes('热更新'))
    assert.ok(!heuristicRes.includes('大视图已经可以直接用上'))
  })

  test('跳过 Markdown 标题与工具/过程前缀（改好了：已按你的要求用 Antigravity 的 Gemini 模型…… --- ### ✨ 改了什么 …），直抓核心改动与根因', () => {
    const multiLineReply = [
      '✅ **改好了**：已按你的要求用 Antigravity 的 Gemini 模型跑了一轮分析，并原地更新好了本机插件，你现在开着的大视图已经可以直接用上。',
      '',
      '---',
      '',
      '### ✨ 改了什么',
      '- **修复点击聚焦失真**：点击节点后平滑居中并锁定最小可读缩放下限，避免缩成一团看不清文字。',
      '- **扣除右侧栏遮挡**：聚焦计算自动减去右侧详情面板宽度，防止卡片被遮挡。',
      '',
      '### 🧪 测得怎样',
      '94 条单测全部通过。'
    ].join('\n')

    const fromMultiLine = distillConclusionHeuristic(multiLineReply, '点击节点自动聚焦')
    assertSingleNodePlainLine(fromMultiLine, 100)
    assert.match(fromMultiLine, /平滑居中并锁定最小可读缩放下限/)
    assert.match(fromMultiLine, /扣除右侧|减去右侧详情面板宽度/)
    assert.ok(!fromMultiLine.includes('Antigravity'))
    assert.ok(!fromMultiLine.includes('Gemini'))
    assert.ok(!fromMultiLine.includes('改好了'))
    assert.ok(!fromMultiLine.includes('改了什么'))
    assert.ok(!fromMultiLine.includes('94 条单测'))

    // Single-line flattened variant with inline ` --- ` and ` ### ✨ 改了什么 `
    const flattenedReply =
      '改好了：已按你的要求用 Antigravity 的 Gemini 模型完成排查，已经彻底解决并热更新到本机插件。 --- ### ✨ 改了什么 - 修复了同 Bot 并发派发导致聊窗 ID 串绑的根因，改为同 Bot 严格串行派发。'
    const fromFlattened = distillConclusionHeuristic(flattenedReply, '修复并发派发串绑')
    assertSingleNodePlainLine(fromFlattened, 100)
    assert.match(fromFlattened, /修复了同 Bot 并发派发导致聊窗 ID 串绑的根因/)
    assert.ok(!fromFlattened.includes('Antigravity'))
    assert.ok(!fromFlattened.includes('Gemini'))
    assert.ok(!fromFlattened.includes('改了什么'))
    assert.ok(!fromFlattened.includes('已经彻底解决'))
  })

  test('严格拦截无谓语条件残句与截断半句，且长句裁剪绝不产生半句硬截断', () => {
    // 1. Fragment detection
    assert.equal(
      isIncompleteDistillFragment(
        '不管是分叉聊完自动沉淀、你手动点『提炼定论』，还是断网走本地兜底。'
      ),
      true
    )
    assert.equal(
      isIncompleteDistillFragment(
        '不管是分叉聊完自动沉淀、你手动点「提炼定论」，还是断网走本地兜底。'
      ),
      true
    )
    assert.equal(isIncompleteDistillFragment('插件会自动去'), true)
    assert.equal(isIncompleteDistillFragment('插件会自动去。'), true)
    assert.equal(isIncompleteDistillFragment('如果父节点尚未锁定。'), true)
    assert.equal(isIncompleteDistillFragment('点击节点时会平滑聚焦到「目标卡片'), true)
    assert.equal(isNoisyDistillSentence('不管是 A、B，还是 C。'), true)
    assert.equal(isNoisyDistillSentence('插件会自动去'), true)

    // Complete counterparts MUST NOT be flagged
    assert.equal(
      isIncompleteDistillFragment(
        '不管是自动沉淀、手动提炼，还是断网走本地兜底，都会遵守同一套语义清洗规则。'
      ),
      false
    )
    assert.equal(
      isIncompleteDistillFragment('插件会自动去重并保留每个子节点的核心改动点。'),
      false
    )

    // 2. Heuristic & post-processor skip incomplete fragments and pick real core conclusions
    const replyWithFragments = [
      '不管是分叉聊完自动沉淀、你手动点『提炼定论』，还是断网走本地兜底。',
      '插件会自动去',
      '三条提炼路径统一走同一套语义抓取与去噪规则，父节点自动覆盖所有有效子节点的核心改动与方案选择。'
    ].join('\n')

    const heuristicClean = distillConclusionHeuristic(replyWithFragments, '统一提炼口径')
    assertSingleNodePlainLine(heuristicClean, 100)
    assert.match(heuristicClean, /三条提炼路径统一走同一套语义抓取与去噪规则/)
    assert.ok(!heuristicClean.includes('不管是分叉聊完'))
    assert.ok(!heuristicClean.includes('插件会自动去'))

    const postClean = normalizeDistilledConclusion(replyWithFragments)
    assertCleanLabeledLines(postClean, 1, 2)
    assert.match(postClean, /三条提炼路径统一走同一套语义抓取与去噪规则/)
    assert.ok(!postClean.includes('不管是分叉聊完'))
    assert.ok(!postClean.includes('插件会自动去'))

    // 3. Long sentence trimming cuts cleanly at a complete clause boundary without leaving dangling tails
    const longSentence =
      '父节点在综合多个已定案子节点时，会先逐个清理子聊窗的过程话术与局部代号，再按角色和语义信号抽取每个节点最核心的改动点与方案选择，避免前面一两个节点把整个汇总篇幅占满导致后排节点被截断丢失。'
    const trimmed = trimSentenceCleanly(longSentence, 72)
    assert.ok(trimmed.length <= 84)
    assert.equal(isIncompleteDistillFragment(trimmed), false)
    assert.ok(!trimmed.endsWith('把…') && !trimmed.endsWith('去…'))
  })

  test('父节点下挂 6 个不同主题已锁定/已否决子节点：AI 提示词、AI 后处理与本地兜底三条路径均公平覆盖全部有效子节点且无过程废话', async () => {
    let tree = createTree({
      title: '脉络插件体验与稳定性总升级',
      rootBotName: '架构助手',
      now: 1000
    })

    const childrenSpecs: Array<{
      id: string
      role: 'implement' | 'decision' | 'explore'
      title: string
      status: 'decided' | 'rejected'
      summary: string
    }> = [
      {
        id: 'c1',
        role: 'implement',
        title: '点击节点自动聚焦',
        status: 'decided',
        summary:
          '按你拍板的 1A + 2B + 3A，新增点击节点平滑居中聚焦并锁定最小可读缩放下限，已经全部落地并热更新到本机插件，你现在开着的大视图已经可以直接用上。'
      },
      {
        id: 'c2',
        role: 'decision',
        title: '实时推送协议选型',
        status: 'decided',
        summary:
          '拍板了：选用方案 A（SSE 单向流加 HTTP 上行），运维简单且天然支持断线续传，已安全合入主分支。'
      },
      {
        id: 'c3',
        role: 'implement',
        title: '并发派发串绑修复',
        status: 'decided',
        summary:
          '改好了：已按你的要求用 Antigravity 的 Gemini 模型排查完毕。 --- ### ✨ 改了什么\n- 修复同 Bot 并发派发导致聊窗 ID 串绑的根因，改为同 Bot 严格串行派发、跨 Bot 并行。'
      },
      {
        id: 'c4',
        role: 'explore',
        title: '旧页签不刷新根因排查',
        status: 'decided',
        summary: [
          '1. 背景：之前插件更新后老用户偶尔看不到新按钮。',
          '2. 原因：定位到已打开的大视图页签命中浏览器强缓存且 URL 缺少资源版本号。',
          '3. 留意：首次升级后老页签需要重连一次。'
        ].join('\n')
      },
      {
        id: 'c5',
        role: 'implement',
        title: '父节点手改保护机制',
        status: 'decided',
        summary: [
          '不管是分叉聊完自动沉淀、你手动点『提炼定论』，还是断网走本地兜底。',
          '手改过的核心记录不会被自动提炼静默覆盖，改为暂存新版并由用户选择采用或忽略。',
          '94 条单测全部通过，本机插件也已经热更新生效。'
        ].join('\n')
      },
      {
        id: 'c6',
        role: 'decision',
        title: '自研二进制通信协议',
        status: 'rejected',
        summary: '研发和维护成本过高，收益不匹配'
      }
    ]

    let ts = 1100
    for (const spec of childrenSpecs) {
      const added = addChildNode(tree, tree.rootId, {
        id: spec.id,
        role: spec.role,
        title: spec.title,
        now: ts
      })
      tree = added.tree
      ts += 10
      if (spec.status === 'decided') {
        tree = decideNode(tree, spec.id, spec.summary, ts)
      } else {
        tree = rejectNode(tree, spec.id, spec.summary, ts)
      }
      ts += 10
    }

    const lineage = buildDistillLineageContext(tree, tree.rootId)

    // 1. Subtree context cleaning + AI prompt construction
    const subtreeContext = formatSubtreeContextForPrompt(lineage)
    assert.match(subtreeContext, /平滑居中聚焦/)
    assert.match(subtreeContext, /SSE 单向流/)
    assert.match(subtreeContext, /同 Bot 严格串行派发/)
    assert.match(subtreeContext, /命中浏览器强缓存/)
    assert.match(subtreeContext, /手改过的核心记录不会被自动提炼静默覆盖/)
    assert.match(subtreeContext, /研发和维护成本过高/)
    for (const noise of [
      '1A + 2B + 3A',
      'Antigravity',
      'Gemini',
      '热更新到本机插件',
      '大视图已经可以直接用上',
      '已安全合入主分支',
      '94 条单测',
      '不管是分叉聊完'
    ]) {
      assert.ok(!subtreeContext.includes(noise), `父节点子树上下文不应残留噪音「${noise}」：\n${subtreeContext}`)
    }

    const prompt = buildDistillPrompt({
      nodeTitle: tree.title,
      lastSaid: '',
      messages: [],
      lineage
    })
    assert.match(prompt, /不设 3～4 条硬上限|不强行压到 3～4 条/)
    assert.match(prompt, /公平覆盖/)

    // 2. AI path: 5+ lines covering all 5 decided children + 1 rejected tradeoff MUST NOT be truncated to 4 lines
    const ai = createAiAssist({
      invokeModel: async () =>
        [
          '1. 改动点：按你拍板的 1A + 2B + 3A，新增点击节点平滑居中聚焦并锁定最小可读缩放下限，本机插件已热更新生效。',
          '2. 方案：选用方案 A（SSE 单向流加 HTTP 上行），运维简单且支持断线续传。',
          '3. 改动点：修复同 Bot 并发派发导致聊窗 ID 串绑的根因，改为同 Bot 严格串行派发。',
          '4. 原因：定位到旧页签命中浏览器强缓存且 URL 缺少资源版本号。',
          '5. 保护：手改过的核心记录改为暂存新版供确认，不再被自动提炼静默覆盖。',
          '6. 取舍：已排除研发维护成本过高的自研二进制通信协议。'
        ].join('\n')
    })
    const aiResult = await ai.distillConclusion({
      nodeTitle: tree.title,
      lastSaid: '',
      messages: [],
      lineage,
      enableAi: true
    })
    assert.equal(aiResult.source, 'ai')
    const aiLines = assertCleanLabeledLines(aiResult.conclusion, 6, 6)
    assert.match(aiResult.conclusion, /平滑居中聚焦/)
    assert.match(aiResult.conclusion, /SSE 单向流/)
    assert.match(aiResult.conclusion, /同 Bot 严格串行派发/)
    assert.match(aiResult.conclusion, /浏览器强缓存/)
    assert.match(aiResult.conclusion, /手改过的核心记录/)
    assert.match(aiResult.conclusion, /自研二进制通信协议/)
    assert.ok(!aiResult.conclusion.includes('1A + 2B + 3A'))
    assert.ok(!aiResult.conclusion.includes('方案 A'))
    assert.ok(!aiResult.conclusion.includes('热更新生效'))
    assert.equal(aiLines.length, 6)

    // 3. Local heuristic fallback path (Item 407 1-leaf-1-line × Item 395):
    // Strictly 1 core line per bottom-most leaf (5 decided + 1 rejected = 6 lines),
    // picks c4's core `原因` (dropping both background framing and secondary caveat), and skips c5's fragment.
    const heuristicResult = distillConclusionHeuristic('', tree.title, [], lineage)
    const heuristicLines = assertCleanLabeledLines(heuristicResult, 6, 6)
    assert.match(heuristicLines[0], /平滑居中聚焦并锁定最小可读缩放下限/)
    assert.match(heuristicLines[1], /SSE 单向流加 HTTP 上行/)
    assert.match(heuristicLines[2], /同 Bot 严格串行派发/)
    assert.match(heuristicLines[3], /定位到已打开的大视图页签命中浏览器强缓存/)
    assert.ok(!heuristicResult.includes('之前插件更新后老用户'), '应抓取 c4 的核心原因而非纯背景铺垫句')
    assert.match(heuristicLines[4], /手改过的核心记录不会被自动提炼静默覆盖/)
    assert.match(heuristicLines[5], /已否决「自研二进制通信协议」.*研发和维护成本过高/)

    for (const noise of [
      '1A',
      '2B',
      '3A',
      '拍板了',
      '方案 A',
      'Antigravity',
      'Gemini',
      '热更新',
      '主分支',
      '大视图已经可以直接用上',
      '不管是分叉聊完',
      '94 条单测'
    ]) {
      assert.ok(
        !heuristicResult.includes(noise),
        `父节点本地兜底不应残留噪音「${noise}」：\n${heuristicResult}`
      )
    }
  })

  test('防误杀校验：当节点本身功能就是「本机插件热更新机制」「方案锁定校验」「主分支冲突检测」或含 2B/3D/4K 业务词时完整保留', () => {
    const businessLines = [
      '1. 改动点：实现了本机插件热更新机制，插件更新后自动刷新已打开的旧页签。',
      '2. 改动点：新增方案锁定校验，当任意子节点未进入终态时禁止锁定或否决父节点。',
      '3. 方案：支持主分支合并前冲突检测，避免多人并行改动相互覆盖。',
      '4. 结论：面向 2B 客户场景启用 3D 画布预览与 4K 导出能力。'
    ].join('\n')

    const normalized = normalizeDistilledConclusion(businessLines)
    const lines = assertCleanLabeledLines(normalized, 4, 4)
    assert.match(lines[0], /实现了本机插件热更新机制，插件更新后自动刷新已打开的旧页签/)
    assert.match(lines[1], /新增方案锁定校验，当任意子节点未进入终态时禁止锁定或否决父节点/)
    assert.match(lines[2], /支持主分支合并前冲突检测，避免多人并行改动相互覆盖/)
    assert.match(lines[3], /面向 2B 客户场景启用 3D 画布预览与 4K 导出能力/)

    // Even when a genuine hot-reload feature reply ALSO has trailing delivery boilerplate, strip ONLY the delivery boilerplate!
    const mixedFeatureAndBoilerplate =
      '✅ **改好了**：实现了本机插件热更新机制，支持资源版本指纹校验，并原地热更新了本机插件，你现在开着的大视图已经可以直接用上。'
    const cleaned = cleanDistillSentence(mixedFeatureAndBoilerplate)
    assert.equal(cleaned, '实现了本机插件热更新机制，支持资源版本指纹校验。')

    const childSummary = cleanSubtreeItemSummary(mixedFeatureAndBoilerplate, 'decided')
    assert.match(childSummary, /实现了本机插件热更新机制，支持资源版本指纹校验/)
    assert.ok(!childSummary.includes('原地热更新了本机插件'))
    assert.ok(!childSummary.includes('大视图已经可以直接用上'))
  })

  test('紧预算子树上下文与混合父节点模式：核心结论优先于背景且 5+ 子节点公平覆盖不饿死后排', () => {
    let tree = createTree({
      title: '多子节点公平覆盖专项验证',
      rootBotName: '架构助手',
      now: 2000
    })

    const topics = [
      { id: 'f1', title: '缓存穿透防护', core: '上线布隆过滤器拦截非法主键请求。' },
      { id: 'f2', title: '网关限流策略', core: '改用令牌桶按租户配额动态限流。' },
      { id: 'f3', title: '慢查询治理', core: '补齐订单表联合索引将 P99 降至 30ms 内。' },
      { id: 'f4', title: '灰度发布开关', core: '新增按尾号百分比放量与一键回滚开关。' },
      { id: 'f5', title: '告警收敛降噪', core: '同一故障窗口内按服务维度合并重复告警。' }
    ]

    let ts = 2100
    for (const t of topics) {
      const added = addChildNode(tree, tree.rootId, {
        id: t.id,
        role: 'implement',
        title: t.title,
        now: ts
      })
      tree = decideNode(
        added.tree,
        t.id,
        `1. 背景：之前线上高峰期经常触发抖动，需要排查并梳理多个历史模块的遗留逻辑与依赖关系。\n2. 改动点：${t.core}`,
        ts + 5
      )
      ts += 10
    }

    const lineage = buildDistillLineageContext(tree, tree.rootId)

    // Even under a tight 520-char budget, fair per-child allocation + core-first ordering keeps ALL 5 children's core changes!
    const tightPromptBlock = formatSubtreeContextForPrompt(lineage, 520)
    assert.ok(tightPromptBlock.length <= 520)
    for (const t of topics) {
      assert.ok(
        tightPromptBlock.includes(t.title),
        `紧预算子树上下文不应饿死后排子节点「${t.title}」：\n${tightPromptBlock}`
      )
      assert.ok(
        tightPromptBlock.includes(t.core.slice(0, 8)),
        `紧预算子树上下文应优先保留「${t.title}」的核心改动而非开头背景：\n${tightPromptBlock}`
      )
    }

    // Mixed parent mode (own dialogue + 5 decided children) keeps 1 own sentence + all 5 decided children
    const mixedResult = distillConclusionHeuristic(
      '整体上线按低峰时段分批灰度推进，保留实时指标观察。',
      tree.title,
      [{ role: 'assistant', text: '整体上线按低峰时段分批灰度推进，保留实时指标观察。' }],
      lineage
    )
    const mixedLines = assertCleanLabeledLines(mixedResult, 6, 6)
    assert.match(mixedLines[0], /低峰时段分批灰度推进/)
    for (const t of topics) {
      assert.ok(
        mixedResult.includes(t.core.slice(0, 8)),
        `混合父节点本地兜底不应截断丢失子节点「${t.title}」：\n${mixedResult}`
      )
    }
  })

  test('融合集成验证（Item 410 × Item 392/395）：纯父节点清理旧无归属历史残余、无截断 1 对 1 列出全部 12 个含噪音子节点且去重幂等', async () => {
    let tree = createTree({
      title: '脉络核心能力融合总览',
      rootBotName: '架构助手',
      now: 3000
    })

    // 10 decided children + 2 rejected children (> old 8~10 hard cap) with heavy process clutter
    const decidedSpecs = [
      {
        id: 'm1',
        role: 'implement' as const,
        title: '节点点击聚焦',
        summary:
          '按你拍板的 1A + 2B + 3A，新增点击节点平滑居中聚焦并锁定最小可读缩放下限，已热更新到本机插件，你现在开着的大视图已经可以直接用上。'
      },
      {
        id: 'm2',
        role: 'decision' as const,
        title: '实时推送选型',
        summary:
          '拍板了：选用方案 A（SSE 单向流加 HTTP 上行），运维简单且天然支持断线续传，已安全合入主分支。'
      },
      {
        id: 'm3',
        role: 'implement' as const,
        title: '并发派发修复',
        summary:
          '改好了：已按你的要求用 Antigravity 的 Gemini 模型排查完毕。 --- ### ✨ 改了什么\n- 修复同 Bot 并发派发导致聊窗 ID 串绑，改为同 Bot 严格串行派发。'
      },
      {
        id: 'm4',
        role: 'explore' as const,
        title: '旧页签缓存根因',
        summary: '定位到旧页签命中强缓存且 URL 缺少资源版本号，本机插件已热更新生效。'
      },
      {
        id: 'm5',
        role: 'implement' as const,
        title: '手改冲突保护',
        summary:
          '不管是分叉聊完自动沉淀、你手动点『提炼定论』，还是断网走本地兜底。\n手改过的核心记录改为暂存新版待确认，不再被后台提炼静默覆盖。'
      },
      {
        id: 'm6',
        role: 'implement' as const,
        title: '父节点自动解锁',
        summary: '在已锁定节点下新增子节点时沿祖先链自动解除锁定状态并保留原草稿。'
      },
      {
        id: 'm7',
        role: 'implement' as const,
        title: '当前节点直派',
        summary: '派发弹窗移除目标分叉选择区，固定直接派发当前选中节点本身。'
      },
      {
        id: 'm8',
        role: 'implement' as const,
        title: '无限子树汇总',
        summary: '解除父节点子树汇总的条数与字数硬截断，递归保留全部层级子孙改动点。'
      },
      {
        id: 'm9',
        role: 'implement' as const,
        title: '卡片高度防重叠',
        summary: '长结论画布卡片启用定高裁剪展示，避免 30 条以上结论撑爆同列布局。'
      },
      {
        id: 'm10',
        role: 'implement' as const,
        title: '空结果落盘保护',
        summary: '手动与自动提炼遇到空结果或超时时绝不清空覆盖已有核心记录。'
      }
    ]

    let ts = 3100
    for (const spec of decidedSpecs) {
      const added = addChildNode(tree, tree.rootId, {
        id: spec.id,
        role: spec.role,
        title: spec.title,
        now: ts
      })
      tree = decideNode(added.tree, spec.id, spec.summary, ts + 5)
      ts += 10
    }

    const r1 = addChildNode(tree, tree.rootId, {
      id: 'rej_a',
      role: 'decision',
      title: '自研二进制协议',
      now: ts++
    })
    tree = rejectNode(r1.tree, 'rej_a', '维护成本过高', ts++)
    const r2 = addChildNode(tree, tree.rootId, {
      id: 'rej_b',
      role: 'decision',
      title: '轮询拉取状态',
      now: ts++
    })
    tree = rejectNode(r2.tree, 'rej_b', '延迟高且浪费连接资源', ts++)

    const lineage = buildDistillLineageContext(tree, tree.rootId)

    // Parent already has 3 historical conclusions (including a handwritten config file note!)
    const parentHistory = [
      '1. 方案：本地状态持久化采用单文件 JSON 原子写入，禁止直接覆盖损坏数据。',
      '2. 留意：灰度开关白名单继续统一写在 config.json 里由运维维护。',
      '3. 结论：首期仅服务本机 Orca 宿主环境，不引入远端中心服务器。'
    ].join('\n')

    const expectedHistoricalTokens = [
      '单文件 JSON 原子写入',
      'config.json',
      '不引入远端中心服务器'
    ]
    const expectedChildTokens = [
      '平滑居中聚焦并锁定最小可读缩放下限',
      'SSE 单向流加 HTTP 上行',
      '同 Bot 严格串行派发',
      '旧页签命中强缓存',
      '暂存新版待确认',
      '沿祖先链自动解除锁定状态',
      '固定直接派发当前选中节点本身',
      '解除父节点子树汇总的条数与字数硬截断',
      '长结论画布卡片启用定高裁剪展示',
      '绝不清空覆盖已有核心记录',
      '已否决「自研二进制协议」',
      '已否决「轮询拉取状态」'
    ]
    const forbiddenNoise = [
      '1A + 2B + 3A',
      '拍板了',
      '方案 A',
      'Antigravity',
      'Gemini',
      '热更新到本机插件',
      '热更新生效',
      '大视图已经可以直接用上',
      '已安全合入主分支',
      '不管是分叉聊完'
    ]

    // 1. Prompt path: pure parent ignores legacy unscoped bloat & lists all 12 current leaves with zero hard cap
    const prompt = buildDistillPrompt({
      nodeTitle: tree.title,
      lastSaid: '',
      messages: [],
      lineage,
      previousConclusion: parentHistory
    })
    assert.match(prompt, /纯父节点综合归纳模式/)
    assert.match(prompt, /不设总条数硬上限、不设总字数上限/)
    for (const token of [
      ...expectedChildTokens.slice(0, 10),
      '自研二进制协议',
      '维护成本过高',
      '轮询拉取状态',
      '延迟高且浪费连接资源'
    ]) {
      assert.ok(prompt.includes(token), `融合 Prompt 不得丢失「${token}」`)
    }
    for (const stale of expectedHistoricalTokens) {
      assert.ok(!prompt.includes(stale), `父节点 Prompt 不应把旧无归属历史残余「${stale}」喂给模型诱导膨胀`)
    }

    // 2. AI path: strictly converges to 12 current leaves (10 decided + 2 rejected, zero noise, zero legacy unscoped bloat)
    const ai = createAiAssist({
      invokeModel: async () =>
        [
          '1. 改动点：按你拍板的 1A + 2B + 3A，「节点点击聚焦」新增点击节点平滑居中聚焦并锁定最小可读缩放下限，已热更新到本机插件。',
          '2. 方案：拍板了：「实时推送选型」选用方案 A（SSE 单向流加 HTTP 上行），运维简单且天然支持断线续传。',
          '3. 改动点：「并发派发修复」修复同 Bot 并发派发导致聊窗 ID 串绑，改为同 Bot 严格串行派发。',
          '4. 原因：「旧页签缓存根因」定位到旧页签命中强缓存且 URL 缺少资源版本号。',
          '5. 保护：「手改冲突保护」手改过的核心记录改为暂存新版待确认，不再被静默覆盖。',
          '6. 改动点：「父节点自动解锁」在已锁定节点下新增子节点时沿祖先链自动解除锁定状态。',
          '7. 改动点：「当前节点直派」固定直接派发当前选中节点本身。',
          '8. 改动点：「无限子树汇总」解除父节点子树汇总的条数与字数硬截断。',
          '9. 改动点：「卡片高度防重叠」长结论画布卡片启用定高裁剪展示。',
          '10. 保护：「空结果落盘保护」提炼遇到空结果时绝不清空覆盖已有核心记录。',
          '11. 取舍：已否决「自研二进制协议」（维护成本过高）。',
          '12. 取舍：已否决「轮询拉取状态」（延迟高且浪费连接资源）。'
        ].join('\n')
    })

    const aiMerged = await ai.distillConclusion({
      nodeTitle: tree.title,
      lastSaid: '',
      messages: [],
      lineage,
      previousConclusion: parentHistory,
      enableAi: true
    })
    assert.equal(aiMerged.source, 'ai')
    const aiLines = assertCleanLabeledLines(aiMerged.conclusion, 12, 12)
    assert.equal(aiLines.length, 12, '纯父节点必须严格收敛为 10 条已定案 + 2 条已否决 = 精确 12 条，清除旧无归属残余')
    for (const token of expectedChildTokens) {
      assert.ok(aiMerged.conclusion.includes(token), `AI 收敛结果缺失「${token}」：\n${aiMerged.conclusion}`)
    }
    for (const stale of expectedHistoricalTokens) {
      assert.ok(!aiMerged.conclusion.includes(stale), `AI 收敛结果不得保留旧无归属残余「${stale}」：\n${aiMerged.conclusion}`)
    }
    for (const noise of forbiddenNoise) {
      assert.ok(!aiMerged.conclusion.includes(noise), `AI 收敛结果残留过程噪音「${noise}」：\n${aiMerged.conclusion}`)
    }

    // Repeated AI distill on the converged result stays strictly idempotent (still 12 lines, zero duplicates)
    const aiRepeated = await ai.distillConclusion({
      nodeTitle: tree.title,
      lastSaid: '',
      messages: [],
      lineage,
      previousConclusion: aiMerged.conclusion,
      enableAi: true
    })
    assert.equal(aiRepeated.conclusion, aiMerged.conclusion, '父节点带子树重复增量提炼必须严格幂等无重复')

    // 3. Local heuristic fallback path: also strictly converges to all 12 current leaf points with zero noise & zero legacy bloat
    const heuristicMerged = distillConclusionHeuristic('', tree.title, [], lineage, parentHistory)
    const heuristicLines = assertCleanLabeledLines(heuristicMerged, 12, 12)
    assert.equal(heuristicLines.length, 12)
    for (const token of expectedChildTokens) {
      assert.ok(
        heuristicMerged.includes(token),
        `本地兜底收敛结果缺失「${token}」：\n${heuristicMerged}`
      )
    }
    for (const stale of expectedHistoricalTokens) {
      assert.ok(
        !heuristicMerged.includes(stale),
        `本地兜底收敛结果不得保留旧无归属残余「${stale}」：\n${heuristicMerged}`
      )
    }
    for (const noise of forbiddenNoise) {
      assert.ok(
        !heuristicMerged.includes(noise),
        `本地兜底收敛结果残留过程噪音「${noise}」：\n${heuristicMerged}`
      )
    }

    const heuristicRepeated = distillConclusionHeuristic(
      '',
      tree.title,
      [],
      lineage,
      heuristicMerged
    )
    assert.equal(heuristicRepeated, heuristicMerged, '本地兜底带子树重复提炼必须严格幂等')
  })

  test('Item 407 · 单节点严格 1 条精简验证：15～20 条长对话叶子节点经 AI 话痨输出后处理、本地兜底与多轮增量合并均严格 1 条极简大白话', async () => {
    const longPoints = Array.from(
      { length: 18 },
      (_, i) => `- **改动项${i + 1}**：完成了第 ${i + 1} 个子模块的接口参数校验与错误兜底优化。`
    )
    const longReply = ['### ✨ 改了什么', ...longPoints].join('\n')
    const longMessages = [
      { role: 'user' as const, text: '帮我梳理这轮改动的所有要点并总结定论。' },
      { role: 'assistant' as const, text: longReply }
    ]

    // 1. Prompt explicitly restricts single nodes to strictly 1 concise plain-language line
    const prompt = buildDistillPrompt({
      nodeTitle: '接口校验专项优化',
      lastSaid: longReply,
      messages: longMessages
    })
    assert.match(prompt, /严格只输出 1 条单行极简大白话/)

    // 2. Local heuristic fallback on 18-point single node strictly converges to 1 concise line
    const localRes = distillConclusionHeuristic(longReply, '接口校验专项优化', longMessages)
    assertSingleNodePlainLine(localRes, 100)

    // 3. AI path guardrail: even if talkative model outputs all 18 lines, post-processing strictly converges to 1 line
    const verboseModelOutput = Array.from(
      { length: 18 },
      (_, i) => `${i + 1}. 改动点：完成了第 ${i + 1} 个子模块的接口参数校验与错误兜底优化。`
    ).join('\n')
    const aiTalkative = createAiAssist({
      invokeModel: async () => verboseModelOutput
    })
    const aiFresh = await aiTalkative.distillConclusion({
      nodeTitle: '接口校验专项优化',
      lastSaid: longReply,
      messages: longMessages,
      enableAi: true
    })
    assert.equal(aiFresh.source, 'ai')
    assertSingleNodePlainLine(aiFresh.conclusion, 100)

    // 4. Multi-round single-node incremental merge stays strictly 1 concise line (no snowballing) and idempotent
    let prev = aiFresh.conclusion
    for (let round = 1; round <= 3; round += 1) {
      const roundText = [
        `第 ${round} 轮补充决定采用统一错误码结构返回前端。`,
        `第 ${round} 轮新增网关层熔断降级保护阈值。`
      ].join('\n')
      const aiMerged = await aiTalkative.distillConclusion({
        nodeTitle: '接口校验专项优化',
        lastSaid: roundText,
        messages: [{ role: 'assistant', text: roundText }],
        previousConclusion: prev,
        enableAi: true
      })
      assertSingleNodePlainLine(aiMerged.conclusion, 132)
      prev = aiMerged.conclusion
    }

    const localMerged1 = distillConclusionHeuristic(
      '补充支持灰度环境独立配置开关与超时告警阈值。',
      '接口校验专项优化',
      [{ role: 'assistant', text: '补充支持灰度环境独立配置开关与超时告警阈值。' }],
      undefined,
      localRes
    )
    assertSingleNodePlainLine(localMerged1, 132)
    const localMergedRepeat = distillConclusionHeuristic(
      '补充支持灰度环境独立配置开关与超时告警阈值。',
      '接口校验专项优化',
      [{ role: 'assistant', text: '补充支持灰度环境独立配置开关与超时告警阈值。' }],
      undefined,
      localMerged1
    )
    assert.equal(localMergedRepeat, localMerged1, '单节点本地兜底增量合并重复触发必须严格幂等')
  })

  test('Item 407 · 多层父节点严格 1 叶子 = 1 条（3 层 3 中间层 12 叶子各含 3~4 条结论 -> 精确 12 条，24 叶子不截断，AI 话痨拆条兜底）', async () => {
    let tree = createTree({
      title: '全链路系统升级总脉络',
      rootBotName: '架构助手',
      now: 4000
    })

    const midTitles = ['网关层改造', '存储层升级', '可观测治理']
    let ts = 4100
    const leafTitles: string[] = []
    const leafPrimaryCores: string[] = []

    for (let m = 0; m < midTitles.length; m += 1) {
      const midId = `mid_${m + 1}`
      tree = addChildNode(tree, tree.rootId, {
        id: midId,
        role: 'implement',
        title: midTitles[m],
        now: ts++
      }).tree

      for (let l = 0; l < 4; l += 1) {
        const leafId = `leaf_${m + 1}_${l + 1}`
        const leafTitle = `${midTitles[m]}子项${l + 1}`
        const coreLine = `落地第${m + 1}组第${l + 1}项核心协议升级与自动容错。`
        leafTitles.push(leafTitle)
        leafPrimaryCores.push(coreLine)

        tree = addChildNode(tree, midId, {
          id: leafId,
          role: 'implement',
          title: leafTitle,
          now: ts++
        }).tree
        // Each leaf carries 4 distinct lines -> old behavior exploded into 48+ lines!
        tree = decideNode(
          tree,
          leafId,
          [
            `1. 背景：此前第${m + 1}组第${l + 1}项存在偶发超时抖动。`,
            `2. 改动点：${coreLine}`,
            `3. 留意：老版本客户端需要在下个窗口期平滑切换。`,
            `4. 下一步：继续观察一周高峰指标曲线。`
          ].join('\n'),
          ts++
        )
      }

      // Lock intermediate node with its own summary -> MUST NOT be double-counted alongside its 4 leaves!
      tree = decideNode(
        tree,
        midId,
        `1. 结论：${midTitles[m]}整体汇总已完成全部 4 项子改造。`,
        ts++
      )
    }

    const lineage = buildDistillLineageContext(tree, tree.rootId)
    assert.equal(lineage.descendants.length, 12, '必须精确只取 12 个最底层叶子，绝不重复计入 3 个中间层')
    assert.equal(lineage.totalDecidedCount, 12)
    for (const midTitle of midTitles) {
      assert.ok(
        !lineage.descendants.some((d) => d.title === midTitle),
        `中间层节点「${midTitle}」下面有有效叶子时绝不能混入 descendants`
      )
    }

    // 1. Local heuristic fallback: strictly 12 lines (NOT 36~48, NOT 15!)
    const localParent = distillConclusionHeuristic('', tree.title, [], lineage)
    const localLines = assertCleanLabeledLines(localParent, 12, 12)
    assert.equal(localLines.length, 12)
    for (let i = 0; i < 12; i += 1) {
      assert.ok(localParent.includes(`「${leafTitles[i]}」`), `缺少底层叶子「${leafTitles[i]}」`)
      assert.ok(localParent.includes(leafPrimaryCores[i].slice(0, 12)), `应抓取叶子核心结论：${leafPrimaryCores[i]}`)
    }
    assert.ok(!localParent.includes('整体汇总已完成全部 4 项子改造'), '绝不能重复拼接中间层汇总文本')

    // 2. AI path guardrail: model talks too much and splits each of the 12 leaves into 3 lines (36 lines total)
    //    AND uses 【节点标题】 format -> post-processing MUST enforce strictly 12 lines (1 per leaf) & keep titles!
    const talkativeParentRaw = leafTitles
      .flatMap((title, idx) => [
        `${idx * 3 + 1}. 改动点：【${title}】${leafPrimaryCores[idx]}`,
        `${idx * 3 + 2}. 留意：【${title}】老版本客户端需要平滑切换。`,
        `${idx * 3 + 3}. 下一步：【${title}】继续观察一周高峰指标。`
      ])
      .join('\n')

    const aiParent = createAiAssist({
      invokeModel: async () => talkativeParentRaw
    })
    const aiParentRes = await aiParent.distillConclusion({
      nodeTitle: tree.title,
      lastSaid: '',
      messages: [],
      lineage,
      enableAi: true
    })
    assert.equal(aiParentRes.source, 'ai')
    const aiLines = assertCleanLabeledLines(aiParentRes.conclusion, 12, 12)
    assert.equal(aiLines.length, 12, '模型把每个叶子拆成 3 条时，后处理护栏必须收紧回精确 12 条（1 叶子 = 1 条）')
    for (const title of leafTitles) {
      assert.ok(aiParentRes.conclusion.includes(`「${title}」`), `【${title}】归属标识必须保留并规范化`)
    }

    // 3. Mixed parent with own dialogue (3 own sentences) -> at most 1 own sentence + 12 leaves = 13 lines
    const ownLongDialogue = [
      '1. 方案：全链路发布采用按业务线分批灰度推进。',
      '2. 留意：灰度期间需要安排值班人盯紧核心告警群。',
      '3. 背景：之前单批全量发布风险偏高。'
    ].join('\n')
    const mixedLocal = distillConclusionHeuristic(
      ownLongDialogue,
      tree.title,
      [{ role: 'assistant', text: ownLongDialogue }],
      lineage
    )
    const mixedLines = assertCleanLabeledLines(mixedLocal, 13, 13)
    assert.equal(mixedLines.length, 13, '有独立对话的父节点最多只精简补 1 条自身核心信息 + 12 条底层叶子')

    // 4. 24 bottom-most leaves MUST NOT be capped at 3~4 lines
    let bigTree = createTree({ title: '24 叶子无硬上限验收', rootBotName: '架构助手', now: 5000 })
    for (let i = 0; i < 24; i += 1) {
      const lid = `big_leaf_${i + 1}`
      bigTree = addChildNode(bigTree, bigTree.rootId, {
        id: lid,
        role: 'implement',
        title: `末端模块${i + 1}`,
        now: 5100 + i
      }).tree
      bigTree = decideNode(
        bigTree,
        lid,
        `1. 改动点：第${i + 1}个独立末端能力已完成上线验证。\n2. 留意：第${i + 1}个模块需关注内存水位。`,
        5200 + i
      )
    }
    const bigLineage = buildDistillLineageContext(bigTree, bigTree.rootId)
    assert.equal(bigLineage.descendants.length, 24)
    const bigLocal = distillConclusionHeuristic('', bigTree.title, [], bigLineage)
    const bigLines = assertCleanLabeledLines(bigLocal, 24, 24)
    assert.equal(bigLines.length, 24, '24 个底层叶子必须完整输出 24 条，绝不被 3~4 条上限截断')
  })

  test('Item 407 · 中间节点作有效末端兜底 + 父节点增量更新按叶子身份就地替换不叠成 2 条', async () => {
    let tree = createTree({
      title: '有效末端兜底与就地替换验证',
      rootBotName: '架构助手',
      now: 6000
    })

    // Branch A: intermediate node decided, children below it are empty/unlocked -> intermediate acts as effective leaf (1 line)
    tree = addChildNode(tree, tree.rootId, {
      id: 'mid_empty_branch',
      role: 'decision',
      title: '鉴权方案分支',
      now: 6010
    }).tree
    tree = addChildNode(tree, 'mid_empty_branch', {
      id: 'blank_child_1',
      role: 'explore',
      title: '空白待调研子项',
      now: 6020
    }).tree
    // Simulate intermediate decided with conclusion while child has no substantive conclusion (e.g. reset child or legacy data)
    tree = decideNode(tree, 'blank_child_1', '临时占位', 6025)
    tree = decideNode(
      tree,
      'mid_empty_branch',
      '1. 方案：鉴权统一采用短生命周期 JWT 加无感刷新。',
      6030
    )
    tree.nodes['blank_child_1'] = {
      ...tree.nodes['blank_child_1'],
      status: 'todo',
      conclusion: ''
    }

    // Branch B: intermediate node decided AND has 2 decided leaves -> only the 2 leaves are collected, NOT intermediate
    tree = addChildNode(tree, tree.rootId, {
      id: 'mid_active_branch',
      role: 'implement',
      title: '存储方案分支',
      now: 6040
    }).tree
    tree = addChildNode(tree, 'mid_active_branch', {
      id: 'leaf_b1',
      role: 'decision',
      title: '热消息缓冲',
      now: 6050
    }).tree
    tree = addChildNode(tree, 'mid_active_branch', {
      id: 'leaf_b2',
      role: 'implement',
      title: '冷数据归档',
      now: 6060
    }).tree
    tree = decideNode(tree, 'leaf_b1', '1. 方案：首期采用本地内存队列缓冲热消息。', 6070)
    tree = decideNode(tree, 'leaf_b2', '1. 改动点：每小时定时批量归档到 MySQL。', 6080)
    tree = decideNode(tree, 'mid_active_branch', '1. 结论：存储层已完成汇总。', 6090)

    const lineage1 = buildDistillLineageContext(tree, tree.rootId)
    assert.deepEqual(
      lineage1.descendants.map((d) => d.nodeId),
      ['mid_empty_branch', 'leaf_b1', 'leaf_b2'],
      '下级空白的中间节点应作有效末端保留 1 条；下级有有效叶子的中间节点绝不重复计入'
    )

    const v1 = distillConclusionHeuristic('', tree.title, [], lineage1)
    const v1Lines = assertCleanLabeledLines(v1, 3, 3)
    assert.match(v1Lines[0], /「鉴权方案分支」.*短生命周期 JWT/)
    assert.match(v1Lines[1], /「热消息缓冲」.*本地内存队列/)
    assert.match(v1Lines[2], /「冷数据归档」.*MySQL/)

    // Now update leaf_b1's conclusion WITHOUT explicit revision keywords ("改用/替代") ->
    // incremental merge MUST replace 「热消息缓冲」 IN PLACE instead of stacking 2 lines!
    tree = {
      ...tree,
      nodes: {
        ...tree.nodes,
        leaf_b1: {
          ...tree.nodes['leaf_b1'],
          conclusion: '1. 方案：上线 Redis Stream 持久化保存 24 小时热消息。'
        }
      }
    }
    const lineage2 = buildDistillLineageContext(tree, tree.rootId)
    const v2Local = distillConclusionHeuristic('', tree.title, [], lineage2, v1)
    const v2LocalLines = assertCleanLabeledLines(v2Local, 3, 3)
    assert.equal(v2LocalLines.length, 3, '同一叶子结论更新时必须按节点身份就地替换，严禁叠成 4 条')
    assert.match(v2Local, /「热消息缓冲」.*Redis Stream/)
    assert.ok(!v2Local.includes('本地内存队列'), '旧的「热消息缓冲」结论必须被就地替换')
    assert.match(v2Local, /「鉴权方案分支」.*短生命周期 JWT/)
    assert.match(v2Local, /「冷数据归档」.*MySQL/)

    // Change leaf_b2 from decided -> rejected -> still replaces 「冷数据归档」 in place (still 3 lines!)
    tree = {
      ...tree,
      nodes: {
        ...tree.nodes,
        leaf_b2: {
          ...tree.nodes['leaf_b2'],
          status: 'rejected',
          rejectReason: '改为对象存储直写，无需 MySQL 归档'
        }
      }
    }
    const lineage3 = buildDistillLineageContext(tree, tree.rootId)
    const v3Local = distillConclusionHeuristic('', tree.title, [], lineage3, v2Local)
    const v3Lines = assertCleanLabeledLines(v3Local, 3, 3)
    assert.equal(v3Lines.length, 3, '叶子由定案转为否决时同样就地替换，严禁叠成 2 条')
    assert.match(v3Local, /已否决「冷数据归档」.*对象存储直写/)
    assert.ok(!v3Local.includes('每小时定时批量归档到 MySQL'))

    // AI incremental path also replaces same leaf in place and preserves untouched historical leaf
    const aiUpdate = createAiAssist({
      invokeModel: async () => '1. 方案：「热消息缓冲」采用 Kafka 分区集群支撑百万级吞吐。'
    })
    const v4Ai = await aiUpdate.distillConclusion({
      nodeTitle: tree.title,
      lastSaid: '',
      messages: [],
      lineage: lineage3,
      previousConclusion: v3Local,
      enableAi: true
    })
    assert.equal(v4Ai.source, 'ai')
    const v4Lines = assertCleanLabeledLines(v4Ai.conclusion, 3, 3)
    assert.equal(v4Lines.length, 3)
    assert.match(v4Ai.conclusion, /「热消息缓冲」.*Kafka 分区集群/)
    assert.ok(!v4Ai.conclusion.includes('Redis Stream'))
    assert.match(v4Ai.conclusion, /「鉴权方案分支」.*短生命周期 JWT/)
    assert.match(v4Ai.conclusion, /已否决「冷数据归档」/)
  })

  test('Item 410 · 单节点多轮迭代真合并（V1 → V2 → V3 + 早期独立结论 B）：AI 合并、mergeDistilledConclusions 与本地兜底均淘汰 V1/V2 仅留 V3 + B 且严格 1 条', async () => {
    const turn1 = [
      '鉴权层统一采用短生命周期 JWT 搭配无感刷新令牌。',
      '缓存策略采用本地内存 LRU，过期时间设为 5 分钟。'
    ].join('\n')
    const turn2 = '缓存策略改为 SQLite 本地持久化，过期时间调整为 15 分钟。'
    const turn3 = '缓存策略最终改用 Redis 分布式集群，过期时间定为 30 分钟，不再使用本地 SQLite。'

    const multiTurnMessages = [
      { role: 'user' as const, text: '定一下鉴权和缓存首版方案。' },
      { role: 'assistant' as const, text: turn1 },
      { role: 'user' as const, text: '内存丢数据，换个持久化方案。' },
      { role: 'assistant' as const, text: turn2 },
      { role: 'assistant' as const, text: 'API Error: 503 [9gemini/gemini-4-neon] [429]: {"message":"API rate limit exceeded","request_id":"req_abc"}' },
      { role: 'user' as const, text: '多实例需要共享缓存，再定最终版。' },
      { role: 'assistant' as const, text: turn3 }
    ]

    // 1. 本地兜底：全量多轮首提炼 -> 淘汰 V1(内存 LRU / 5 分钟) 与 V2(SQLite / 15 分钟)，仅留 V3(Redis / 30 分钟) + 早期独立结论 B(JWT)，严格 1 条
    const freshLocal = distillConclusionHeuristic(turn3, '缓存与鉴权设计', multiTurnMessages)
    assertSingleNodePlainLine(freshLocal, 100)
    assert.match(freshLocal, /短生命周期 JWT/, '未被推翻的早期独立结论 B 必须完整保留')
    assert.match(freshLocal, /Redis 分布式集群.*30 分钟/, '必须保留最终版本 V3')
    assert.ok(!freshLocal.includes('本地内存 LRU'), '被取代的中间版本 V1 必须淘汰')
    assert.ok(!freshLocal.includes('5 分钟'), '被取代的 V1 参数必须淘汰')
    assert.ok(!freshLocal.includes('SQLite 本地持久化'), '被取代的中间版本 V2 必须淘汰')
    assert.ok(!freshLocal.includes('15 分钟'), '被取代的 V2 参数必须淘汰')
    assert.ok(!freshLocal.includes('API Error'), '上游 429/503 报错噪声必须过滤')

    // 2. 本地兜底：逐轮增量提炼（R1 -> R2 -> R3），每轮都严格去旧留新、始终保持严格 1 条
    const incR1 = distillConclusionHeuristic(turn1, '缓存与鉴权设计', [{ role: 'assistant', text: turn1 }])
    assertSingleNodePlainLine(incR1, 100)
    const incR2 = distillConclusionHeuristic(
      turn2,
      '缓存与鉴权设计',
      [
        { role: 'assistant', text: turn1 },
        { role: 'assistant', text: turn2 }
      ],
      undefined,
      incR1
    )
    assertSingleNodePlainLine(incR2, 132)
    assert.match(incR2, /短生命周期 JWT/)
    assert.match(incR2, /SQLite 本地持久化.*15 分钟/)
    assert.ok(!incR2.includes('本地内存 LRU'), 'R2 增量合并必须淘汰 V1')

    const incR3 = distillConclusionHeuristic(turn3, '缓存与鉴权设计', multiTurnMessages, undefined, incR2)
    assertSingleNodePlainLine(incR3, 132)
    assert.match(incR3, /短生命周期 JWT/, 'R3 后独立结论 B 仍须完整保留')
    assert.match(incR3, /Redis 分布式集群.*30 分钟/, 'R3 后必须以最终版 V3 为准')
    assert.ok(!incR3.includes('本地内存 LRU'))
    assert.ok(!incR3.includes('SQLite 本地持久化'))

    // 重复触发严格幂等
    const incR3Repeat = distillConclusionHeuristic(turn3, '缓存与鉴权设计', multiTurnMessages, undefined, incR3)
    assert.equal(incR3Repeat, incR3)

    // 3. 历史上旧版「只追加不合并」已堆积 [V1, V2, B] -> 迎来 V3 时 1 条新结论同时淘汰 V1 和 V2（多对一淘汰）并收敛为严格 1 条
    const legacyAppendOnlyHistory = [
      '1. 方案：缓存策略采用本地内存 LRU，过期时间设为 5 分钟。',
      '2. 方案：缓存策略改为 SQLite 本地持久化，过期时间调整为 15 分钟。',
      '3. 方案：鉴权层统一采用短生命周期 JWT 搭配无感刷新令牌。'
    ].join('\n')

    const mergedDirect = mergeDistilledConclusions(
      legacyAppendOnlyHistory,
      '1. 方案：缓存策略最终采用 Redis 分布式集群，过期时间定为 30 分钟。',
      { preferIncomingOnMatch: true }
    )
    assertSingleNodePlainLine(mergedDirect, 132)
    assert.match(mergedDirect, /Redis 分布式集群.*30 分钟/)
    assert.match(mergedDirect, /短生命周期 JWT/)
    assert.ok(!mergedDirect.includes('本地内存 LRU'))
    assert.ok(!mergedDirect.includes('SQLite'))

    // 4. AI 路径增量真合并：即便模型吐出多条或用新措辞重写 V3 并保留 B，后处理均严格收口为 1 条且绝不把 V1/V2 从历史捞回来
    let capturedPrompt = ''
    const aiConsolidate = createAiAssist({
      invokeModel: async (prompt) => {
        capturedPrompt = prompt
        return [
          '1. 方案：鉴权层统一采用短生命周期 JWT 搭配无感刷新令牌。',
          '2. 方案：缓存最终落地为 Redis 分布式集群并统一设 30 分钟过期。'
        ].join('\n')
      }
    })
    const aiRes = await aiConsolidate.distillConclusion({
      nodeTitle: '缓存与鉴权设计',
      lastSaid: turn3,
      messages: multiTurnMessages,
      previousConclusion: legacyAppendOnlyHistory,
      enableAi: true
    })
    assert.equal(aiRes.source, 'ai')
    assert.match(capturedPrompt, /单节点增量真合并铁律|去旧留新/)
    assertSingleNodePlainLine(aiRes.conclusion, 132)
    assert.match(aiRes.conclusion, /短生命周期 JWT/)
    assert.match(aiRes.conclusion, /Redis 分布式集群/)
    assert.ok(!aiRes.conclusion.includes('本地内存 LRU'))
    assert.ok(!aiRes.conclusion.includes('SQLite'))

    // 5. 防误杀边界：无显式「改为」动词的同主语迭代可识别，但并列编号实体（第1模块 vs 第2模块）绝不误覆盖
    assert.equal(
      isSupersededHistoricalEntry(
        { body: '单节点提炼最多保留 10 条历史结论。' },
        { body: '单节点提炼严格控制在 2～3 条（硬上限 4 条）。' }
      ),
      true
    )
    assert.equal(
      isSupersededHistoricalEntry(
        { body: '完成了第 1 个子模块的接口参数校验优化。' },
        { body: '完成了第 2 个子模块的接口参数校验优化。' }
      ),
      false,
      '不同编号并列模块绝不能互相误判为覆盖'
    )
  })

  test('Item 410 · 父节点 64 条历史残余彻底收敛（含无前缀旧条、中间层残余、同叶子多倍重复与嵌套「」标题）：纯父精确 N 条、混合父精确 N+1 条', async () => {
    let tree = createTree({
      title: '64 条历史膨胀彻底收敛专项验证',
      rootBotName: '架构助手',
      now: 7000
    })

    const nestedTitle = '已锁定「点击节点自动聚焦」定论（关窗提示优化）'
    const leafSpecs: Array<{
      id: string
      title: string
      role: 'implement' | 'decision' | 'explore'
      status: 'decided' | 'rejected'
      summary: string
    }> = [
      ...Array.from({ length: 9 }, (_, i) => ({
        id: `conv_leaf_${i + 1}`,
        title: `核心功能点${i + 1}`,
        role: 'implement' as const,
        status: 'decided' as const,
        summary: `1. 改动点：完成核心功能点${i + 1}的稳定性改造与边界保护。\n2. 留意：核心功能点${i + 1}需关注监控指标。`
      })),
      {
        id: 'conv_leaf_nested',
        title: nestedTitle,
        role: 'implement',
        status: 'decided',
        summary: '1. 改动点：聊窗被 Orca 按规则保留时直接用大白话提示保留原因，不再弹出命令行报错。'
      },
      {
        id: 'conv_rej_1',
        title: '废弃轮询同步',
        role: 'decision',
        status: 'rejected',
        summary: '空轮询开销过高'
      },
      {
        id: 'conv_rej_2',
        title: '手工配置端口',
        role: 'decision',
        status: 'rejected',
        summary: '重启易冲突且增加用户负担'
      }
    ]

    let ts = 7100
    for (const spec of leafSpecs) {
      tree = addChildNode(tree, tree.rootId, {
        id: spec.id,
        role: spec.role,
        title: spec.title,
        now: ts++
      }).tree
      if (spec.status === 'decided') {
        tree = decideNode(tree, spec.id, spec.summary, ts++)
      } else {
        tree = rejectNode(tree, spec.id, spec.summary, ts++)
      }
    }

    // 构造正好 64 条真实形态的历史脏数据：30 条无前缀老条目 + 10 条旧中间层/无效前缀 + 24 条同叶子重复堆叠
    const bloated64Lines: string[] = []
    for (let i = 1; i <= 30; i += 1) {
      bloated64Lines.push(`${bloated64Lines.length + 1}. 结论：历史无归属老版结论第${i}项需要被彻底清理。`)
    }
    const staleMidScopes = [
      '旧中间层汇总A',
      '旧中间层汇总B',
      '支持取消锁定方案。',
      '问个明白',
      '脉络',
      '脉络 · MindTree',
      '已锁定「点击节点自动聚焦',
      '已解锁旧分叉1',
      '已解锁旧分叉2',
      '已删除旧分叉3'
    ]
    for (const sc of staleMidScopes) {
      bloated64Lines.push(`${bloated64Lines.length + 1}. 改动点：「${sc}」历史旧中间层或截断前缀残余内容。`)
    }
    // 6 个当前叶子各堆叠 4 条重复老条目 = 24 条（30 + 10 + 24 = 64 条）
    for (let i = 0; i < 6; i += 1) {
      const targetTitle = i === 5 ? nestedTitle : `核心功能点${i + 1}`
      for (let dup = 1; dup <= 4; dup += 1) {
        bloated64Lines.push(
          `${bloated64Lines.length + 1}. 改动点：「${targetTitle}」旧版重复堆叠条目第${dup}次残留。`
        )
      }
    }
    assert.equal(bloated64Lines.length, 64, '测试前置历史膨胀必须精确为 64 条')
    const bloated64 = bloated64Lines.join('\n')

    // 验证嵌套「」标题的 scope 提取不再提前截断
    assert.equal(
      extractLeadingNodeScope(`「${nestedTitle}」聊窗按规则保留时用大白话提示。`),
      nestedTitle.toLowerCase()
    )

    const lineage = buildDistillLineageContext(tree, tree.rootId)
    assert.equal(lineage.descendants.length, 12)

    // 1. 本地兜底：纯父节点（无自身对话）从 64 条精准收敛为 12 条
    const localPure = distillConclusionHeuristic('', tree.title, [], lineage, bloated64)
    const localPureLines = assertCleanLabeledLines(localPure, 12, 12)
    assert.equal(localPureLines.length, 12, '纯父节点必须从 64 条精准收敛为 12 条（每叶子严格 1 条）')
    assert.ok(!localPure.includes('历史无归属老版结论'), '30 条无前缀老条目必须彻底清除')
    assert.ok(!localPure.includes('旧中间层或截断前缀'), '10 条旧中间层/截断残余必须彻底清除')
    assert.ok(!localPure.includes('旧版重复堆叠条目'), '24 条同叶子重复残余必须彻底清除')
    assert.ok(localPure.includes(`「${nestedTitle}」`), '嵌套「」标题叶子必须精准保留且仅 1 条')
    assert.equal(
      localPureLines.filter((l) => l.includes(`「${nestedTitle}」`)).length,
      1,
      '嵌套「」标题叶子严禁重复多条'
    )

    // 2. 本地兜底：混合父节点（有独立自身对话）从 64 条精准收敛为 13 条（1 条自身 + 12 叶子）
    const ownChat = '整体发版按灰度批次推进，保留一键回滚开关。'
    const localMixed = distillConclusionHeuristic(
      ownChat,
      tree.title,
      [{ role: 'assistant', text: ownChat }],
      lineage,
      bloated64
    )
    const localMixedLines = assertCleanLabeledLines(localMixed, 13, 13)
    assert.equal(localMixedLines.length, 13, '混合父节点必须从 64 条精准收敛为 13 条（1 条自身 + 12 叶子）')
    assert.match(localMixed, /一键回滚开关/)

    // 3. AI 路径极限护栏：即使模型复读了旧无前缀条、旧中间层条，并把每个叶子拆成 2 条，护栏仍精准收敛为 12 条（纯父）和 13 条（混合父）
    const noisyModelOutput = [
      '1. 结论：历史无归属老版结论第1项需要被彻底清理。',
      '2. 改动点：「旧中间层汇总A」历史旧中间层或截断前缀残余内容。',
      ...leafSpecs.flatMap((spec, idx) =>
        spec.status === 'decided'
          ? [
              `${idx * 2 + 3}. 改动点：「${spec.title}」已落地第${idx + 1}项核心稳定改造。`,
              `${idx * 2 + 4}. 留意：「${spec.title}」拆出的多余第二条应该被护栏拦掉。`
            ]
          : [
              `${idx * 2 + 3}. 取舍：已否决「${spec.title}」（${spec.summary}）。`,
              `${idx * 2 + 4}. 留意：已否决「${spec.title}」的多余重复解释。`
            ]
      )
    ].join('\n')

    const aiParent = createAiAssist({
      invokeModel: async () => noisyModelOutput
    })
    const aiPureRes = await aiParent.distillConclusion({
      nodeTitle: tree.title,
      lastSaid: '',
      messages: [],
      lineage,
      previousConclusion: bloated64,
      enableAi: true
    })
    assert.equal(aiPureRes.source, 'ai')
    const aiPureLines = assertCleanLabeledLines(aiPureRes.conclusion, 12, 12)
    assert.equal(aiPureLines.length, 12, 'AI 纯父节点路径面对 64 条历史与话痨输出仍必须精准收敛为 12 条')
    assert.ok(!aiPureRes.conclusion.includes('历史无归属老版结论'))
    assert.ok(!aiPureRes.conclusion.includes('旧中间层汇总A'))
    assert.ok(!aiPureRes.conclusion.includes('多余第二条'))

    const aiMixed = createAiAssist({
      invokeModel: async () =>
        `1. 方案：整体发版按灰度批次推进并保留一键回滚开关。\n${noisyModelOutput}`
    })
    const aiMixedRes = await aiMixed.distillConclusion({
      nodeTitle: tree.title,
      lastSaid: ownChat,
      messages: [{ role: 'assistant', text: ownChat }],
      lineage,
      previousConclusion: bloated64,
      enableAi: true
    })
    const aiMixedLines = assertCleanLabeledLines(aiMixedRes.conclusion, 13, 13)
    assert.equal(aiMixedLines.length, 13, 'AI 混合父节点路径必须精准收敛为 13 条（1 条自身 + 12 叶子）')
    assert.match(aiMixedRes.conclusion, /一键回滚开关/)
  })

  test('Item 410 · 4 层决策树（含已定案中间层、空白下级有效末端、已否决分支与多条结论叶子）：零中间层重复累加且单叶子绝不拆多条', async () => {
    let tree = createTree({
      title: '四层架构升级总脉络',
      rootBotName: '架构助手',
      now: 8000
    })

    // L1: 两个大域（域A、域B）
    tree = addChildNode(tree, tree.rootId, { id: 'l1_a', role: 'implement', title: '域A-交互层', now: 8010 }).tree
    tree = addChildNode(tree, tree.rootId, { id: 'l1_b', role: 'decision', title: '域B-内核层', now: 8020 }).tree

    // L2 under 域A: 两个已定案中间层，每个下挂 3 个 L3 多条结论叶子（共 6 个 L3 叶子）
    let ts = 8100
    const l3Titles: string[] = []
    for (const mid of [
      { id: 'l2_a1', title: '画布导航模块' },
      { id: 'l2_a2', title: '详情面板模块' }
    ]) {
      tree = addChildNode(tree, 'l1_a', { id: mid.id, role: 'implement', title: mid.title, now: ts++ }).tree
      for (let k = 1; k <= 3; k += 1) {
        const lid = `${mid.id}_leaf_${k}`
        const lTitle = `${mid.title}子能力${k}`
        l3Titles.push(lTitle)
        tree = addChildNode(tree, mid.id, { id: lid, role: 'implement', title: lTitle, now: ts++ }).tree
        tree = decideNode(
          tree,
          lid,
          [
            `1. 背景：此前${lTitle}存在体验卡顿。`,
            `2. 改动点：落地${lTitle}的核心平滑渲染与状态同步。`,
            `3. 留意：${lTitle}旧页签首次需要刷新。`
          ].join('\n'),
          ts++
        )
      }
      tree = decideNode(tree, mid.id, `1. 结论：${mid.title}中间层已汇总全部 3 项子能力。`, ts++)
    }
    tree = decideNode(tree, 'l1_a', '1. 结论：域A-交互层一级汇总已完成。', ts++)

    // L2 under 域B:
    // - l2_b1: 已定案中间层，下挂 2 个 L3 叶子
    // - l2_b2: 已定案中间层，下级全为空白未锁定草稿 -> 自身作为该分支有效末端（1 条）
    // - l2_b3: 已否决中间层，内部藏有 1 个已定案 L3 节点 -> 只算 1 条否决，绝不穿透内部
    tree = addChildNode(tree, 'l1_b', { id: 'l2_b1', role: 'decision', title: '提炼引擎模块', now: ts++ }).tree
    for (let k = 1; k <= 2; k += 1) {
      const lid = `l2_b1_leaf_${k}`
      const lTitle = `提炼规则${k}`
      l3Titles.push(lTitle)
      tree = addChildNode(tree, 'l2_b1', { id: lid, role: 'implement', title: lTitle, now: ts++ }).tree
      tree = decideNode(tree, lid, `1. 改动点：完成${lTitle}的去旧留新合并与 1 对 1 收口。\n2. 留意：补充${lTitle}边界单测。`, ts++)
    }
    tree = decideNode(tree, 'l2_b1', '1. 结论：提炼引擎模块二级汇总完成。', ts++)

    tree = addChildNode(tree, 'l1_b', { id: 'l2_b2', role: 'decision', title: '无下级定论的有效末端', now: ts++ }).tree
    tree = addChildNode(tree, 'l2_b2', { id: 'l3_blank', role: 'explore', title: '空白待调研子项', now: ts++ }).tree
    tree = decideNode(tree, 'l3_blank', '占位', ts++)
    tree = decideNode(tree, 'l2_b2', '1. 方案：该分支统一沿用单文件本地 JSON 原子落盘。', ts++)
    tree.nodes['l3_blank'] = { ...tree.nodes['l3_blank'], status: 'todo', conclusion: '' }

    tree = addChildNode(tree, 'l1_b', { id: 'l2_b3', role: 'decision', title: '废弃远端同步服务', now: ts++ }).tree
    tree = addChildNode(tree, 'l2_b3', { id: 'l3_inside_rej', role: 'implement', title: '远端鉴权代理', now: ts++ }).tree
    tree = decideNode(tree, 'l3_inside_rej', '1. 改动点：远端代理草案绝不能被采纳提升。', ts++)
    tree = rejectNode(tree, 'l2_b3', '纯本机运行无需远端服务', ts++)

    // 总有效最底层叶子 = 6 (域A L3) + 2 (域B L3) + 1 (l2_b2 有效末端) + 1 (l2_b3 已否决) = 10 条
    const rootLineage = buildDistillLineageContext(tree, tree.rootId)
    assert.equal(rootLineage.descendants.length, 10, '4 层决策树必须精确收集 10 个有效最底层叶子')

    const localRoot = distillConclusionHeuristic('', tree.title, [], rootLineage)
    const localRootLines = assertCleanLabeledLines(localRoot, 10, 10)
    assert.equal(localRootLines.length, 10)
    for (const title of l3Titles) {
      assert.equal(
        localRootLines.filter((l) => l.includes(`「${title}」`)).length,
        1,
        `底层叶子「${title}」在根节点必须严格出现且仅出现 1 次`
      )
    }
    assert.match(localRoot, /「无下级定论的有效末端」.*单文件本地 JSON/)
    assert.match(localRoot, /已否决「废弃远端同步服务」.*纯本机运行无需远端服务/)
    assert.ok(!localRoot.includes('域A-交互层一级汇总已完成'), 'L1 已定案中间层绝不重复累加')
    assert.ok(!localRoot.includes('中间层已汇总全部 3 项子能力'), 'L2 已定案中间层绝不重复累加')
    assert.ok(!localRoot.includes('二级汇总完成'), 'L2 已定案中间层绝不重复累加')
    assert.ok(!localRoot.includes('远端代理草案'), '已否决分支内部节点绝不穿透')
  })

  test('自动提炼防串味：sanitizeChatHistoryMessage 彻底剥离「## 📎 附带参考会话」区块且保留原有「已有已锁定定论」与任务正文规则', () => {
    let tree = createTree({
      title: '消息网关升级主线',
      rootBotName: '架构助手',
      rootChatId: '00000000-0000-4000-8000-000000000000',
      now: 100
    })
    const locked = addChildNode(tree, tree.rootId, {
      id: 'n_locked',
      role: 'decision',
      title: '传输协议选型',
      now: 110
    })
    tree = decideNode(locked.tree, 'n_locked', '1. 方案：统一采用 SSE 单向推送并支持断线补发。', 120)

    const refNode = addChildNode(tree, tree.rootId, {
      id: 'n_ref',
      role: 'explore',
      title: '历史压测排查记录',
      now: 130
    })
    tree = refNode.tree
    tree.nodes['n_ref'].chatId = '99999999-9999-4999-8999-999999999999'
    tree.nodes['n_ref'].botName = '性能专家Bot'
    tree.nodes['n_ref'].chatClosed = true

    const cur = addChildNode(tree, tree.rootId, {
      id: 'n_cur',
      role: 'implement',
      title: '落地心跳保活机制',
      prompt: '每隔 25 秒发送注释帧防止代理断连',
      now: 140
    })
    tree = cur.tree

    const dispatchPayload = buildDispatchPayload(tree, 'n_cur', '后端助手', ['n_ref', tree.rootId])
    const wrappedTransportMsg = [
      '──── From: plugin:mindtree (chat) ────',
      `Subject: ${dispatchPayload.subject}`,
      '',
      dispatchPayload.body
    ].join('\n')

    const sanitized = sanitizeChatHistoryMessage('user', wrappedTransportMsg)
    assert.ok(sanitized.includes('落地心跳保活机制'), '必须完整保留本次分叉任务正文')
    assert.ok(sanitized.includes('每隔 25 秒发送注释帧防止代理断连'), '必须保留任务说明')
    assert.ok(!sanitized.includes('已有已锁定定论'), '原有「已有已锁定定论」剥离规则必须继续生效')
    assert.ok(!sanitized.includes('SSE 单向推送'), '已锁定定论正文不应泄漏')
    assert.ok(!sanitized.includes('附带参考会话'), '必须彻底剥离「## 📎 附带参考会话」标题')
    assert.ok(!sanitized.includes('历史压测排查记录'), '附带参考节点标题绝不能串味进入提炼上下文')
    assert.ok(!sanitized.includes('orca_session_id:99999999'), '附带会话 ID 必须被剥离')
    assert.ok(!sanitized.includes('orca agent read'), '读取指引命令必须被剥离')
    assert.ok(!sanitized.includes('期望回复方式'), '原有「期望回复方式」剥离规则必须继续生效')
  })

  test('专项：子节点严格单条极简大白话（AI 多条收敛、剔除背景留意次要项、本地兜底去噪、父节点兼容新格式单条子节点 1 对 1 汇总）', async () => {
    // ① 即便 AI 无视 Prompt 吐出 4 条含背景/核心/留意/下一步的编号列表，单节点后处理严格剔除次要项并收敛为 1 条极简大白话
    const talkativeAi = createAiAssist({
      invokeModel: async () =>
        [
          '1. 背景：之前插件更新后老用户偶尔看不到新按钮，我们排查了缓存机制。',
          '2. 原因：定位到已打开的大视图页签命中浏览器强缓存且 URL 缺少资源版本号。',
          '3. 留意：首次升级后老页签需要重连一次。',
          '4. 下一步：后续可以再观察一周用户反馈。'
        ].join('\n')
    })

    const singleAiRes = await talkativeAi.distillConclusion({
      nodeTitle: '旧页签不刷新根因',
      lastSaid: '定位到已打开的大视图页签命中浏览器强缓存且 URL 缺少资源版本号。',
      messages: [
        { role: 'assistant', text: '定位到已打开的大视图页签命中浏览器强缓存且 URL 缺少资源版本号。' }
      ],
      enableAi: true
    })
    assert.equal(singleAiRes.source, 'ai')
    const singleLine = assertSingleNodePlainLine(singleAiRes.conclusion, 100)
    assert.match(singleLine, /命中浏览器强缓存且 URL 缺少资源版本号/)
    assert.ok(!singleLine.includes('之前插件更新后'), '次要背景铺垫应被剔除')
    assert.ok(!singleLine.includes('首次升级后老页签需要重连一次'), '次要留意边角应被剔除')
    assert.ok(!singleLine.includes('观察一周'), '次要下一步应被剔除')

    // 显式调用 normalizeSingleNodeConclusion / normalizeDistilledConclusion({ singleNode: true }) 行为完全一致
    const directSingle = normalizeSingleNodeConclusion(
      '1. 背景：先对比了三种方案。\n2. 结论：选中外框已改成亮紫色，不再和「聊着呢」撞色。\n3. 留意：记得刷新页签。'
    )
    assert.equal(
      directSingle,
      normalizeDistilledConclusion(
        '1. 背景：先对比了三种方案。\n2. 结论：选中外框已改成亮紫色，不再和「聊着呢」撞色。\n3. 留意：记得刷新页签。',
        { singleNode: true }
      )
    )
    assert.equal(directSingle, '选中外框已改成亮紫色，不再和「聊着呢」撞色。')

    // ② 本地启发式兜底遇到含背景铺垫 + 核心结论 + 次要留意/下一步的多段回复：严格输出 1 条且过滤无关内容
    const noisySingleReply = [
      '### 背景说明',
      '经过压测对比，我们看了三种缓存结构和五套监控面板。',
      '### 最终方案',
      '- 选定 ClickHouse 存行为日志并按天分区，查询延迟降到毫秒级。',
      '### 留意',
      '- 后续上线前别忘了通知值班同学观察一周。'
    ].join('\n')
    const localSingle = distillConclusionHeuristic(noisySingleReply, '日志存储选型', [
      { role: 'assistant', text: noisySingleReply }
    ])
    assertSingleNodePlainLine(localSingle, 100)
    assert.match(localSingle, /选定 ClickHouse 存行为日志并按天分区/)
    assert.ok(!localSingle.includes('经过压测对比'), '本地兜底应过滤纯铺垫背景')
    assert.ok(!localSingle.includes('通知值班同学'), '本地兜底应过滤次要留意事项')

    // ③ 父节点汇总多个采用「新格式单条纯大白话（无 1. 结论：前缀）」的子节点：仍严格 1 叶子 1 条多行汇总不被误伤
    let parentTree = createTree({
      title: '前端体验升级总脉络',
      rootBotName: '架构助手',
      now: 9000
    })
    const plainLeafSpecs: Array<{
      id: string
      role: 'implement' | 'decision' | 'explore'
      title: string
      conclusion: string
    }> = [
      {
        id: 'pl_1',
        role: 'implement',
        title: '选中外框配色',
        conclusion: '选中外框改成亮紫色，不再和「聊着呢」状态色撞色。'
      },
      {
        id: 'pl_2',
        role: 'decision',
        title: '推送通道选型',
        conclusion: '推送通道选用 SSE 单向流加 HTTP 上行，运维简单且天然支持断线续传。'
      },
      {
        id: 'pl_3',
        role: 'explore',
        title: '老页签缓存根因',
        conclusion: '定位到旧页签命中强缓存且 URL 缺少资源版本号导致未加载新版。'
      }
    ]
    let ts = 9100
    for (const spec of plainLeafSpecs) {
      parentTree = addChildNode(parentTree, parentTree.rootId, {
        id: spec.id,
        role: spec.role,
        title: spec.title,
        now: ts++
      }).tree
      parentTree = decideNode(parentTree, spec.id, spec.conclusion, ts++)
    }
    parentTree = addChildNode(parentTree, parentTree.rootId, {
      id: 'pl_rej',
      role: 'decision',
      title: '长轮询方案',
      now: ts++
    }).tree
    parentTree = rejectNode(parentTree, 'pl_rej', '空转请求过多', ts++)

    const parentLineage = buildDistillLineageContext(parentTree, parentTree.rootId)
    assert.equal(parentLineage.descendants.length, 4)

    const parentPrompt = buildDistillPrompt({
      nodeTitle: parentTree.title,
      lastSaid: '',
      messages: [],
      lineage: parentLineage
    })
    assert.match(parentPrompt, /不设总条数硬上限、不设总字数上限/)
    assert.match(parentPrompt, /选中外框改成亮紫色/)
    assert.match(parentPrompt, /SSE 单向流加 HTTP 上行/)

    const parentLocal = distillConclusionHeuristic('', parentTree.title, [], parentLineage)
    const parentLines = assertCleanLabeledLines(parentLocal, 4, 4)
    assert.equal(parentLines.length, 4, '父节点汇总 4 个新格式单条子节点必须仍完整保留 4 条 1 叶子 1 条')
    assert.match(parentLocal, /「选中外框配色」.*亮紫色/)
    assert.match(parentLocal, /「推送通道选型」.*SSE 单向流/)
    assert.match(parentLocal, /「老页签缓存根因」.*强缓存/)
    assert.match(parentLocal, /已否决「长轮询方案」（空转请求过多）/)
  })
})

