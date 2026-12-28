import { assert, describe, test } from 'orca/testing'
import {
  formatReplyPreviewCompact,
  formatReplyPreviewInline,
  parseReplyPreview,
  renderReplyPreviewHtml
} from '../mainview/replyPreview.js'
import { startMainViewServer, type FullStatePayload, type MainViewBackend } from '../server.ts'
import { computeMindMapLayout } from './layout.ts'
import { addChildNode, createTree, updateNode } from './tree.ts'
import type { MindTree, UserPrefs } from './types.ts'

describe('最新回复预览结构化清洗与安全渲染（replyPreview）', () => {
  test('多行 Markdown 全面解析：标题、加粗/斜体/删除线、分隔线、无序/有序/任务列表、链接、引用与代码块', () => {
    const md = [
      '### ✨ 核心结论',
      '',
      '主通道推荐采用 **SSE + HTTP/2**，支持 *原生断线续传*，不再使用 ~~长轮询~~。',
      '',
      '---',
      '',
      '## 具体落地要点',
      '',
      '- **网关配置**：无需特殊升级，详见 [Nginx SSE 指南](https://example.com/sse)',
      '- [x] 完成 `Last-Event-ID` 续传验证',
      '- [ ] 灰度开关上线',
      '',
      '1. 先切 10% 流量观察',
      '2. 监控 `p99_latency` 指标 ![监控趋势](https://example.com/chart.png)',
      '',
      '> 注：弱网环境需配合客户端退避重试。',
      '',
      '```ts',
      '// ### 代码里的注释不应被当成标题',
      'const retries = 2 * 3',
      '```',
      '',
      '***'
    ].join('\n')

    const parsed = parseReplyPreview(md)
    assert.deepEqual(
      parsed.blocks.map((b) => b.type),
      ['heading', 'paragraph', 'heading', 'list', 'list', 'quote', 'code']
    )

    // No raw markdown syntax leaks in non-code plain lines (code block comment keeps its literal text)
    const nonCodePlain = parsed.plainLines.slice(0, -1).join('\n')
    assert.equal(/###|##|\*\*|---|```|\[Nginx|https:\/\/example\.com/.test(nonCodePlain), false)
    assert.ok(parsed.plainText.includes('✨ 核心结论'))
    assert.ok(parsed.plainText.includes('SSE + HTTP/2'))
    assert.ok(parsed.plainText.includes('Nginx SSE 指南'))
    assert.ok(parsed.plainText.includes('☑ 完成 Last-Event-ID 续传验证'))
    assert.ok(parsed.plainText.includes('☐ 灰度开关上线'))
    assert.ok(parsed.plainText.includes('1. 先切 10% 流量观察'))
    assert.ok(parsed.plainText.includes('监控趋势'))

    // Drawer rich HTML renders semantic elements without raw syntax
    const drawerHtml = renderReplyPreviewHtml(md, { variant: 'drawer' })
    assert.match(drawerHtml, /<div class="mv-rp-heading">✨ 核心结论<\/div>/)
    assert.match(drawerHtml, /<strong class="mv-rp-strong">SSE \+ HTTP\/2<\/strong>/)
    assert.match(drawerHtml, /<em class="mv-rp-em">原生断线续传<\/em>/)
    assert.match(drawerHtml, /<del class="mv-rp-del">长轮询<\/del>/)
    assert.match(drawerHtml, /<code class="mv-rp-code">Last-Event-ID<\/code>/)
    assert.match(
      drawerHtml,
      /<span class="mv-rp-link" title="https:\/\/example\.com\/sse">Nginx SSE 指南<\/span>/
    )
    assert.match(drawerHtml, /<blockquote class="mv-rp-quote">/)
    assert.match(drawerHtml, /<pre class="mv-rp-codeblock"><code>/)
    assert.ok(drawerHtml.includes('// ### 代码里的注释不应被当成标题'))
    assert.equal(/<hr|<a\s+href=/.test(drawerHtml), false)
  })

  test('回归防卡死：超长截断 Markdown 链接/图片、URL 嵌套括号与极端回溯样本均在毫秒级线性完成', () => {
    // 1. Exact real-world 200-char truncated GitHub link that previously triggered O(2^n) ReDoS freeze
    const realRepro =
      '✅ **发上去了**：「脉络 · MindTree」已经正式开源发布到你的 GitHub 公开仓库。 --- ### ✨ 做成了什么 - **公开仓库已上线**：[WorgenZhang/orca-mindtree](https://github.com/WorgenZhang/orca-'

    const t0 = performance.now()
    const parsedRepro = parseReplyPreview(realRepro)
    const htmlRepro = renderReplyPreviewHtml(realRepro, { variant: 'card', maxLines: 3 })
    const reproElapsed = performance.now() - t0
    assert.ok(reproElapsed < 100, `真实截断链接解析耗时过长: ${reproElapsed.toFixed(1)}ms`)
    assert.ok(parsedRepro.plainText.includes('WorgenZhang/orca-mindtree'))
    assert.equal(/https:\/\/github\.com|\]\(/.test(parsedRepro.plainText), false)
    assert.ok(htmlRepro.includes('WorgenZhang/orca-mindtree'))

    // 2. Balanced parentheses inside URL, quoted title, linked image badge, and truncated image
    const complexLinks = [
      '参考 [决策树词条](https://en.wikipedia.org/wiki/Decision_tree_(computing) "Wiki") 与 [![CI](https://img.shields.io/badge.svg)](https://github.com/WorgenZhang/orca-mindtree)。',
      '附图 ![架构图](https://cdn.example.com/very/long/path/without/closing/paren/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    ].join('\n')
    const parsedComplex = parseReplyPreview(complexLinks)
    assert.ok(parsedComplex.plainText.includes('决策树词条'))
    assert.ok(parsedComplex.plainText.includes('CI'))
    assert.ok(parsedComplex.plainText.includes('架构图'))
    assert.equal(/https?:\/\/|\]\(/.test(parsedComplex.plainText), false)

    const complexHtml = renderReplyPreviewHtml(complexLinks, { variant: 'drawer' })
    assert.match(
      complexHtml,
      /<span class="mv-rp-link" title="https:\/\/en\.wikipedia\.org\/wiki\/Decision_tree_\(computing\)">决策树词条<\/span>/
    )
    assert.match(
      complexHtml,
      /<span class="mv-rp-link" title="https:\/\/github\.com\/WorgenZhang\/orca-mindtree">CI<\/span>/
    )

    // 3. Adversarial ReDoS payloads must stay strictly linear-time
    const adversarialInputs = [
      `[超长截断链接](https://example.com/${'a'.repeat(5000)}`,
      `![超长截断图片](https://example.com/${'b'.repeat(5000)}`,
      `${'['.repeat(4000)}](${'c'.repeat(4000)}`,
      `${'[x](a '.repeat(1500)})`
    ]
    const tAdv = performance.now()
    for (const sample of adversarialInputs) {
      const p = parseReplyPreview(sample)
      assert.ok(typeof p.plainText === 'string')
    }
    const advElapsed = performance.now() - tAdv
    assert.ok(advElapsed < 200, `极端样本解析耗时过长: ${advElapsed.toFixed(1)}ms`)
  })

  test('历史已压成单行的旧预览与 200 字截断文本：温和恢复标题/分段/列表/表格并清理残缺标记', () => {
    const legacyFlattened =
      '✅ **改好并热更生效了**：分叉节点已经统一改成 **「🔍 问明白 / ⚖️ 定方案 / 🛠️ 改功能」** 这 3 种，本机插件也已经热更新到位。 --- ### ✨ 改了什么 - **全套换新成 3 种类型**：大视图与抽屉同步换新。 - **派发口径对齐**：自动区分三类引导语，全部换成了 **🔍 问明白 / ⚖️ 定方'

    const parsed = parseReplyPreview(legacyFlattened)
    assert.equal(parsed.blocks[0].type, 'paragraph')
    assert.equal(parsed.blocks[1].type, 'heading')
    assert.equal(parsed.blocks[2].type, 'list')
    assert.equal(parsed.blocks[2].type === 'list' ? parsed.blocks[2].items.length : 0, 2)
    assert.equal(/---|###|\*\*/.test(parsed.plainText), false)
    assert.ok(parsed.plainText.includes('✨ 改了什么'))
    assert.ok(parsed.plainText.includes('🔍 问明白 / ⚖️ 定方'))

    // Flattened Markdown table + unclosed trailing bold
    const tableFlattened =
      '**释放 36 GiB。** ## 本次与今日累计对比 | 指标 | 今日扫描前 | 本次完成后 | |---|---|---| | 已用空间 | 825 Gi | **716 G'
    const parsedTable = parseReplyPreview(tableFlattened)
    assert.deepEqual(
      parsedTable.blocks.map((b) => b.type),
      ['paragraph', 'heading', 'list']
    )
    assert.equal(/\|---|\*\*|##/.test(parsedTable.plainText), false)
    assert.ok(parsedTable.plainText.includes('已用空间：825 Gi · 716 G'))

    // Truncated trailing inline code & truncated link
    const truncated =
      '本次播报**未能执行**： ### 执行回执 - **预期窗口**：`00:00` – `17:30` - **回执**：**未发送**（`identit - 查看 [详细文档](https://example.co'
    const parsedTrunc = parseReplyPreview(truncated)
    assert.equal(/###|\*\*|`|\[详细文档\]\(https:/.test(parsedTrunc.plainText), false)
    assert.ok(parsedTrunc.plainText.includes('00:00 – 17:30'))
    assert.ok(parsedTrunc.plainText.includes('未发送（identit'))
    assert.ok(parsedTrunc.plainText.includes('详细文档'))

    // Chinese full-width ordered numbering on a single line (like demo rootLastSaid)
    const chineseOrdered =
      '整体看有三大关键议题：1）推送通道选 WebSocket 还是 SSE；2）离线消息存储用 Redis Stream 还是 MySQL 队列；3）移动端断线重连补偿机制怎么设计。'
    const parsedOrdered = parseReplyPreview(chineseOrdered)
    assert.deepEqual(
      parsedOrdered.blocks.map((b) => b.type),
      ['paragraph', 'list']
    )
    assert.equal(parsedOrdered.blocks[1].type === 'list' ? parsedOrdered.blocks[1].ordered : false, true)
    assert.equal(parsedOrdered.blocks[1].type === 'list' ? parsedOrdered.blocks[1].items.length : 0, 3)

    // Dense plain Chinese prose wall gently splits into readable paragraphs
    const densePlain =
      '结论：建议采用「Redis Stream 热缓冲（24 小时）+ MySQL 异步落盘（30 天归档）」。纯 Redis 内存成本过高，纯 MySQL 高峰写入抖动明显，双写异步落盘最稳妥。'
    const parsedPlain = parseReplyPreview(densePlain)
    assert.equal(parsedPlain.blocks.length, 2)
    assert.equal(parsedPlain.blocks[0].type, 'paragraph')
    assert.equal(parsedPlain.blocks[1].type, 'paragraph')
  })

  test('严禁误伤正常标点、算式、型号、标识符与行内代码内的符号', () => {
    const technical =
      '⚠️ **`bot:架构助手` 核验完成**：在 C# 与 v1.2.3 版本中，计算 2 * 3 = 6，参数 `sample_id_foo_bar`、authorized-projects 以及 issue #42 均正常；清理 `###`、`**`、`---` 仅针对 Markdown 语法。'

    const parsed = parseReplyPreview(technical)
    assert.equal(parsed.blocks.length, 1, '行内代码里的 ### 和 --- 绝不应错误拆段')
    assert.ok(parsed.plainText.includes('C#'))
    assert.ok(parsed.plainText.includes('v1.2.3'))
    assert.ok(parsed.plainText.includes('2 * 3 = 6'))
    assert.ok(parsed.plainText.includes('sample_id_foo_bar'))
    assert.ok(parsed.plainText.includes('authorized-projects'))
    assert.ok(parsed.plainText.includes('issue #42'))
    assert.ok(parsed.plainText.includes('清理 ###、**、--- 仅针对 Markdown 语法'))

    // Nested inline code inside bold renders both <strong> and <code>
    const html = renderReplyPreviewHtml(technical, { variant: 'drawer' })
    assert.match(
      html,
      /<strong class="mv-rp-strong"><code class="mv-rp-code">bot:架构助手<\/code> 核验完成<\/strong>/
    )
    assert.match(html, /<code class="mv-rp-code">###<\/code>/)
    assert.match(html, /<code class="mv-rp-code">\*\*<\/code>/)
    assert.match(html, /<code class="mv-rp-code">---<\/code>/)
    assert.equal(/<em class="mv-rp-em">/.test(html), false)
  })

  test('严格防 XSS 转义：拦截 script、img onerror、javascript 链接与属性逃逸', () => {
    const xssPayload = [
      '### <script>alert("xss")</script>',
      '',
      '正常文本 **<img src=x onerror=alert(1)>** 与 [点我](javascript:alert(1)) 以及 `" onmouseover="alert(2)`。'
    ].join('\n')

    for (const variant of ['drawer', 'outline', 'card'] as const) {
      const html = renderReplyPreviewHtml(xssPayload, { variant })
      assert.equal(/<script\b/i.test(html), false)
      assert.equal(/<img\b/i.test(html), false)
      assert.equal(/<a\b/i.test(html), false)
      assert.equal(/<[^>]*\bon\w+\s*=/i.test(html), false)
      assert.equal(/javascript:/i.test(html), false)
      assert.equal(/<span class="mv-rp-link">点我<\/span>\)/.test(html), false)
      assert.ok(html.includes('&lt;script&gt;'))
      assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'))
      assert.ok(html.includes('&quot; onmouseover=&quot;alert(2)'))
      assert.ok(html.includes('点我'))
    }
  })

  test('画布卡片与单行摘要严格限高/限行，并与 computeMindMapLayout 保持零重叠', () => {
    const longReply = [
      '### 方案总览',
      '第一段详细说明背景与当前瓶颈，包含大量上下文信息。',
      '- 要点一：支持高并发写入与自动归档',
      '- 要点二：断线重连后自动按位点补偿',
      '- 要点三：支持灰度开关一键回滚',
      '- 要点四：完善监控告警与慢查询采样',
      '- 要点五：补齐压测报告与上线检查单'
    ].join('\n')

    const compact = formatReplyPreviewCompact(longReply, { maxLines: 3, maxChars: 140 })
    const compactLines = compact.split('\n').filter(Boolean)
    assert.ok(compactLines.length <= 3)
    assert.ok(compact.length <= 142)

    const cardHtml = renderReplyPreviewHtml(longReply, { variant: 'card', maxLines: 3 })
    const cardLineMatches = cardHtml.match(/class="mv-rp-card-line\b/g) ?? []
    assert.equal(cardLineMatches.length, 3, '画布卡片预览最多渲染 3 行结构项')

    const inline = formatReplyPreviewInline(longReply, 60)
    assert.ok(inline.length <= 60)
    assert.equal(/\n|###|·\s*•/.test(inline), false)

    // Verify layout engine keeps zero vertical overlap when multiple sibling waiting nodes have structured replies
    let tree = createTree({ title: '预览排版压测', rootBotName: '架构助手', now: 1000 })
    for (let i = 0; i < 4; i += 1) {
      const added = addChildNode(tree, tree.rootId, {
        role: 'decision',
        title: `分叉议题 ${i + 1}：长标题折行兼容性验证`,
        now: 1100 + i
      })
      tree = updateNode(
        added.tree,
        added.node.id,
        {
          status: 'waiting',
          botName: '架构助手',
          chatId: `chat-${i}`,
          lastSaid: i % 2 === 0 ? longReply : '简短单行回复。'
        },
        1200 + i
      )
    }

    const layout = computeMindMapLayout(tree)
    const depth1 = layout.nodes.filter((n) => n.depth === 1).sort((a, b) => a.y - b.y)
    assert.equal(depth1.length, 4)
    // Multi-line structured waiting node receives taller height budget than single-line waiting node
    assert.ok(depth1[0].height > depth1[1].height)
    assert.ok(depth1[0].height <= 196)
    for (let i = 1; i < depth1.length; i += 1) {
      assert.ok(depth1[i].y >= depth1[i - 1].y + depth1[i - 1].height)
    }
  })

  test('MainView 服务安全提供 /assets/replyPreview.js 静态模块且计入 assetVersion', async () => {
    const emptyState: FullStatePayload = {
      trees: [],
      prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false },
      settings: { closeChildChatOnDecide: false, enableLocalAiAssist: true }
    }
    const backend: MainViewBackend = {
      async loadState() {
        return emptyState
      },
      async saveState(trees: MindTree[], prefs: UserPrefs) {
        return { ...emptyState, trees, prefs }
      },
      async listBots() {
        return []
      },
      async listChats() {
        return []
      },
      async openChat() {},
      async closeChat() {
        return { closed: true }
      },
      async splitBranches() {
        return { candidates: [], source: 'heuristic', contextPreview: '' }
      },
      async dispatchNodes(treeId) {
        return { tree: createTree({ id: treeId, title: 't', rootBotName: 'b' }), results: [] }
      },
      async refreshChatting() {
        return { changedNodeIds: [] }
      },
      async distillConclusion() {
        return { conclusion: '', source: 'heuristic', lastSaid: '' }
      },
      async mergeToMain(treeId) {
        return { tree: createTree({ id: treeId, title: 't', rootBotName: 'b' }), botName: 'b' }
      }
    }

    const server = await startMainViewServer(backend)
    try {
      const unauth = await fetch(`${server.baseUrl}/assets/replyPreview.js`)
      assert.equal(unauth.status, 401)

      const okRes = await fetch(`${server.baseUrl}/assets/replyPreview.js`, {
        headers: { Authorization: `Bearer ${server.token}` }
      })
      assert.equal(okRes.status, 200)
      assert.match(okRes.headers.get('content-type') ?? '', /javascript/)
      const js = await okRes.text()
      assert.match(js, /export function renderReplyPreviewHtml/)
    } finally {
      await server.close()
    }
  })
})
