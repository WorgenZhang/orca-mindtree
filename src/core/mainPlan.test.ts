import { assert, describe, test } from 'orca/testing'
import { addChildNode, createTree, decideNode, deleteNodeSubtree, rejectNode, updateNode } from './tree.ts'
import { buildDispatchPayload } from './prompts.ts'
import { resolveDispatchTarget } from '../mainview/app.js'
import {
  adoptPlanSuggestions, alignPlanSuggestionsToSources, buildLocalBranchSummary, buildMainExecutionPayload,
  buildPlanBranchSummaryPrompt, extractMainPlanSummary, getMainNodeDisplayConclusion,
  hasMainPlan, mainPlanRevision, MainPlanConflict, normalizePlanChatReferences, parsePlanSuggestions, saveMainPlan,
  type PlanBranchSourceItem
} from './mainPlan.ts'
import { getMainPlanDisplayConclusion, hasMainPlanContent, renderMainPlanMarkdown } from '../mainview/mainPlan.js'

function sample() {
  let tree = createTree({ id: 'main-plan-tree', title: '认证方案', rootBotName: '架构助手', rootChatId: 'root-chat', now: 1000 })
  tree = updateNode(tree, tree.rootId, { conclusion: '原自动汇总：保留全部旧定论。' }, 1100)
  tree = addChildNode(tree, tree.rootId, { id: 'a', title: '认证', role: 'decision', now: 1200 }).tree
  tree = updateNode(tree, 'a', { chatId: 'chat-a', botName: '架构助手', conclusion: '选短效令牌' }, 1300)
  tree = decideNode(tree, 'a', '采用短效令牌。', 1400)
  tree = addChildNode(tree, tree.rootId, { id: 'b', title: '备用', role: 'explore', now: 1500 }).tree
  tree = updateNode(tree, 'b', { chatId: 'chat-a', conclusion: '未定案资料' }, 1600)
  tree = addChildNode(tree, tree.rootId, { id: 'noise', title: '已否决噪音', role: 'decision', now: 1700 }).tree
  tree = rejectNode(tree, 'noise', '不采用', 1800)
  return tree
}

describe('主线可选方案：兼容、无损采纳与执行边界', () => {
  test('项目主线没有 Bot 也能拼装执行包，项目/树外会话仍按 ID 去重', () => {
    const tree = sample()
    tree.rootBotName = ''
    tree.rootSessionKind = 'project'
    tree.rootProjectSession = { worktreeId: 'repo::workspace', repoName: '仓库', workspaceName: '项目工作区' }
    tree.nodes.a.sessionKind = 'project'
    tree.nodes.a.botName = undefined
    tree.nodes.a.projectSession = tree.rootProjectSession
    const result = buildMainExecutionPayload(tree, { treeId: tree.id, targetBotName: '不能切为Bot', chatNodeIds: ['a'], externalChats: [{ chatId: 'orca_session_id:chat-a' }], instruction: '推进项目' })
    assert.equal(result.sessionKind, 'project')
    assert.equal(result.botName, '')
    assert.equal(result.chatId, 'root-chat')
    assert.equal(result.stats.chats, 1)
    assert.ok(result.targetLabel.includes('项目工作区'))
    assert.ok(result.body.includes('项目会话'))
    tree.rootChatId = undefined
    tree.nodes[tree.rootId].chatId = undefined
    assert.throws(() => buildMainExecutionPayload(tree, { treeId: tree.id, targetBotName: '不能新建Bot', instruction: '推进' }))
  })
  test('老数据无需迁移，未填写摘要的卡片与大纲 100% 使用原定论', () => {
    const original = sample(), root = original.nodes[original.rootId]
    assert.equal(original.mainPlan, undefined)
    assert.equal(mainPlanRevision(original), 0)
    assert.equal(getMainNodeDisplayConclusion(original, root), root.conclusion)
    assert.equal(getMainPlanDisplayConclusion(original, root), root.conclusion)
    assert.equal(hasMainPlan(original), false)
    const next = saveMainPlan(original, { body: '# 手写方案', summary: '', expectedRevision: 0 }, 2000)
    assert.equal(next.nodes[original.rootId].conclusion, root.conclusion)
    assert.equal(getMainNodeDisplayConclusion(next, root), root.conclusion)
    assert.equal(getMainPlanDisplayConclusion(next, root), root.conclusion)
    assert.equal(hasMainPlanContent(next), true)
    assert.equal(original.mainPlan, undefined)
  })
  test('只有主动保存摘要才替换主线展示，分叉永不受影响，清空后回退', () => {
    const tree = sample(), root = tree.nodes[tree.rootId]
    const next = saveMainPlan(tree, { body: '', summary: '  自定义一句摘要  ', expectedRevision: 0 })
    assert.equal(getMainNodeDisplayConclusion(next, root), '自定义一句摘要')
    assert.equal(getMainPlanDisplayConclusion(next, root), '自定义一句摘要')
    assert.equal(getMainNodeDisplayConclusion(next, next.nodes.a), next.nodes.a.conclusion)
    assert.equal(hasMainPlanContent(next), true)
    const cleared = saveMainPlan(next, { body: '', summary: '', expectedRevision: 1 })
    assert.equal(getMainNodeDisplayConclusion(cleared, root), root.conclusion)
    assert.equal(hasMainPlan(cleared), false)
  })
  test('乐观锁拒绝陈旧、缺失和非法 revision；冲突不会改写对象', () => {
    const next = saveMainPlan(sample(), { body: '旧版本', summary: '', expectedRevision: 0 }, 2000)
    assert.throws(() => saveMainPlan(next, { body: '应拒绝', summary: '', expectedRevision: 0 }), (error) => error instanceof MainPlanConflict)
    assert.equal(next.mainPlan?.body, '旧版本')
    assert.equal(next.mainPlan?.updatedAt, new Date(2000).toISOString())
    assert.throws(() => saveMainPlan(next, { body: '', summary: '', expectedRevision: NaN }))
    assert.equal(saveMainPlan(next, { body: '确认覆盖', summary: '', expectedRevision: 1 }).mainPlan?.revision, 2)
  })
  test('正文与摘要有明确长度边界，Unicode 摘要按字而不是半个字符截取', () => {
    const tree = sample()
    assert.throws(() => saveMainPlan(tree, { body: 'a'.repeat(60001), summary: '', expectedRevision: 0 }))
    assert.throws(() => saveMainPlan(tree, { body: '', summary: '字'.repeat(121), expectedRevision: 0 }))
    assert.equal([...saveMainPlan(tree, { body: '', summary: '🌱'.repeat(120), expectedRevision: 0 }).mainPlan!.summary].length, 120)
    assert.equal(extractMainPlanSummary('# 标题\n\n- **采用 SSE**，保留手工验证。后面一句。'), '采用 SSE，保留手工验证。')
  })
  test('结构化增量解析支持 fenced JSON、sourceKey 默认 add 及包装对象；拒绝非法类型', () => {
    const suggestions = parsePlanSuggestions('```json\n[{"type":"add","heading":"## 验证","content":"增加单测"},{"type":"revise","heading":"认证","content":"补充边界"}]\n```')
    assert.equal(suggestions.length, 2)
    assert.equal(suggestions[0].heading, '验证')
    assert.equal(suggestions[1].id, 'suggestion-2')

    const branchScoped = parsePlanSuggestions('{"summaries":[{"sourceKey":"node:a","heading":"认证方案","content":"我们拍板采用短效令牌，并配合刷新机制降低泄露风险。"}]}')
    assert.equal(branchScoped.length, 1)
    assert.equal(branchScoped[0].type, 'add')
    assert.equal(branchScoped[0].sourceKey, 'node:a')

    for (const raw of ['not json', '[{}]', '[{"type":"delete","heading":"A","content":"B"}]', '[{"type":"add","heading":4,"content":"B"}]']) assert.throws(() => parsePlanSuggestions(raw))
  })
  test('按勾选分支严格 1 对 1 对齐：保留已生成分支、自动兜底漏项、过滤陌生多余条目', () => {
    const items: PlanBranchSourceItem[] = [
      {
        sourceKey: 'node:a',
        sourceKind: 'node',
        sourceLabel: '分支 · 认证方案',
        defaultHeading: '认证方案',
        status: 'decided',
        prompt: '对比长短效令牌和刷新机制',
        conclusion: '采用短效令牌配合静默刷新，撤销即时生效。'
      },
      {
        sourceKey: 'node:b',
        sourceKind: 'node',
        sourceLabel: '分支 · 灰度发布',
        defaultHeading: '灰度发布',
        status: 'open',
        prompt: '确定首批灰度比例和回滚条件',
        conclusion: '建议先放 10% 流量观察两小时。',
        childConclusions: [{ title: '监控指标', status: 'decided', conclusion: '重点盯 5xx 与登录耗时。' }]
      },
      {
        sourceKey: 'chat:ext-1',
        sourceKind: 'external_chat',
        sourceLabel: '树外聊窗 · 性能排查',
        defaultHeading: '性能排查',
        status: 'external',
        chatExcerpt: 'user: 登录接口慢怎么优化？\nassistant: 先把令牌验签公钥做本地内存缓存，并把会话校验放到网关层统一完成，压测 P99 从 180ms 降到 28ms。'
      }
    ]

    // AI returns node:a + chat:ext-1 + an unrelated stray item, omitting node:b
    const raw = parsePlanSuggestions(JSON.stringify([
      {
        sourceKey: 'node:a',
        heading: '认证方案',
        content: '这个分支定了用短效令牌配合静默刷新来做登录鉴权。核心拍板是缩短单次令牌有效期，这样账号异常时能立刻踢下线。落地时要注意客户端自动续期别把正在提交的表单打断。'
      },
      {
        sourceKey: 'node:stray',
        heading: '凭空冒出来的抽象建议',
        content: '不该保留的条目。'
      },
      {
        sourceKey: 'chat:ext-1',
        heading: '性能排查',
        content: '这段树外排查确认了登录慢的瓶颈在重复拉取验签公钥。后续会把公钥缓存在本地内存，并把校验前移到网关统一处理，压测显示 P99 能降到 28ms。'
      }
    ]))

    const aligned = alignPlanSuggestionsToSources(raw, items)
    assert.equal(aligned.suggestions.length, 3)
    assert.equal(aligned.matchedCount, 2)
    assert.deepEqual(aligned.missingLabels, ['灰度发布'])
    assert.equal(aligned.droppedCount, 1)
    assert.deepEqual(aligned.suggestions.map((entry) => entry.sourceKey), ['node:a', 'node:b', 'chat:ext-1'])
    assert.equal(aligned.suggestions[0].sourceLabel, '分支 · 认证方案')
    assert.equal(aligned.suggestions[0].fallback, undefined)
    assert.ok(aligned.suggestions[0].content.includes('短效令牌配合静默刷新'))
    // Omitted branch backfilled with rich local summary (prompt + conclusion + child conclusion)
    assert.equal(aligned.suggestions[1].fallback, true)
    assert.equal(aligned.suggestions[1].sourceLabel, '分支 · 灰度发布')
    assert.ok(aligned.suggestions[1].content.includes('尚未最终定案'))
    assert.ok(aligned.suggestions[1].content.includes('10% 流量'))
    assert.ok(aligned.suggestions[1].content.includes('监控指标'))
    // External chat matched 1-to-1
    assert.equal(aligned.suggestions[2].sourceKind, 'external_chat')
    assert.equal(aligned.suggestions[2].sourceLabel, '树外聊窗 · 性能排查')
    assert.equal(aligned.suggestions[2].fallback, undefined)

    // Local fallback for external chat extracts readable multi-sentence takeaway
    const localExt = buildLocalBranchSummary(items[2], 2)
    assert.equal(localExt.sourceKey, 'chat:ext-1')
    assert.ok(localExt.content.includes('本地内存缓存'))
    assert.ok(!localExt.content.includes('assistant:'))

    // Prompt builder carries all sourceKeys and respects total budget
    const built = buildPlanBranchSummaryPrompt('# 已有方案', items)
    assert.ok(built.prompt.includes('sourceKey: node:a'))
    assert.ok(built.prompt.includes('sourceKey: node:b'))
    assert.ok(built.prompt.includes('sourceKey: chat:ext-1'))
    assert.ok(built.prompt.includes('严格 1 对 1'))
  })
  test('多句大白话分支总结无损写入左边主线方案，以二级标题组织且不覆盖手写内容', () => {
    const body = '# 项目主线\n\n## 背景说明\n这是主人自己写的背景段落，必须逐字保留。'
    const branchSummaries = parsePlanSuggestions(JSON.stringify([
      {
        sourceKey: 'node:a',
        sourceKind: 'node',
        sourceLabel: '分支 · 认证方案',
        heading: '认证方案',
        content: '我们决定改用短效令牌加静默刷新方案，避免长效凭证泄露带来的风险。\n\n拍板的关键点是服务端保留即时吊销名单，前端请求遇到过期自动续签一次，不打断用户当前页面操作。'
      }
    ]))
    const out = adoptPlanSuggestions(body, branchSummaries, ['suggestion-1'])
    assert.ok(out.includes('这是主人自己写的背景段落，必须逐字保留。'))
    assert.ok(out.includes('## 认证方案\n\n我们决定改用短效令牌加静默刷新方案'))
    assert.ok(out.includes('不打断用户当前页面操作。'))
    assert.ok(!out.includes('**修订补充**'))
  })
  test('部分采纳按二级标题局部插入，新标题末尾追加，未选中建议不写入', () => {
    const body = '# 主线\n\n## 认证\n手写段落 A，不能覆盖。\n\n## 验证\n手写段落 B，不能覆盖。'
    const suggestions = parsePlanSuggestions('[{"type":"add","heading":"认证","content":"增加短效令牌。"},{"type":"revise","heading":"验证","content":"修订为增加重试测试。"},{"type":"add","heading":"发布","content":"分阶段灰度。"}]')
    const out = adoptPlanSuggestions(body, suggestions, ['suggestion-1', 'suggestion-3'])
    assert.ok(out.includes('手写段落 A，不能覆盖。'))
    assert.ok(out.includes('## 验证\n手写段落 B，不能覆盖。'))
    assert.ok(out.indexOf('增加短效令牌。') < out.indexOf('## 验证'))
    assert.ok(out.endsWith('## 发布\n\n分阶段灰度。'))
    assert.ok(!out.includes('重试测试'))
    assert.equal(adoptPlanSuggestions(body, suggestions, []), body)
  })
  test('修订仅追加补充，正文代码块内伪标题不能吸走建议', () => {
    const body = '## 目标\n原文要逐字保留。\n```md\n## 认证\n代码示例\n```\n\n## 认证\n手工决策。\n\n# 后记\n结束。'
    const suggestion = parsePlanSuggestions('[{"type":"revise","heading":"认证","content":"新增说明。"}]')
    const out = adoptPlanSuggestions(body, suggestion, ['suggestion-1'])
    assert.ok(out.includes('```md\n## 认证\n代码示例\n```'))
    assert.ok(out.includes('手工决策。'))
    assert.ok(out.indexOf('新增说明。') > out.indexOf('手工决策。'))
    assert.ok(out.indexOf('新增说明。') < out.indexOf('# 后记'))
    assert.ok(out.includes('**修订补充**'))
  })
  test('Markdown 预览转义 HTML、事件属性和链接，支持标题、列表、加粗、行内代码', () => {
    const html = renderMainPlanMarkdown('# 标题\n- **加粗**\n1. `代码`\n<img src=x onerror="evil()">\n[危险](javascript:evil())\n```\n<script>evil()</script>\n```')
    assert.ok(html.includes('<h1>标题</h1>'))
    assert.ok(html.includes('<strong>加粗</strong>'))
    assert.ok(html.includes('<ol>'))
    assert.ok(html.includes('<code>代码</code>'))
    assert.ok(html.includes('&lt;img'))
    assert.ok(!html.includes('<script>'))
    assert.ok(!html.includes('<a '))
    assert.ok(!html.includes('<img'))
  })
  test('执行包内嵌原 Markdown、精选定论和官方会话指针，默认排除自动汇总及否决', () => {
    const tree = saveMainPlan(sample(), { body: '# 执行蓝图\n手写内容完整保留', summary: '', expectedRevision: 0 })
    const input = { treeId: tree.id, targetBotName: '不允许替换已绑定Bot', nodeIds: ['a', 'a', 'noise', tree.rootId], chatNodeIds: ['a', 'b'], externalChats: [{ chatId: 'orca_session_id:chat-a' }, { chatId: 'external-chat', title: '外部讨论' }], instruction: '完成第一阶段验证', expectedRevision: 1 }
    const payload = buildMainExecutionPayload(tree, input)
    assert.ok(payload.body.includes(tree.mainPlan!.body))
    assert.ok(payload.body.includes('采用短效令牌。'))
    assert.ok(payload.body.includes('orca agent read orca_session_id:external-chat --limit 60 --json'))
    assert.ok(!payload.body.includes('原自动汇总：'))
    assert.ok(!payload.body.includes('已否决噪音'))
    assert.equal(payload.stats.nodes, 1)
    assert.equal(payload.stats.chats, 2)
    assert.equal(payload.botName, tree.rootBotName)
    assert.equal(payload.chatId, 'root-chat')
    assert.ok(buildMainExecutionPayload(tree, { ...input, includeAutoConclusion: true }).body.includes('原自动汇总：'))
    assert.ok(!buildMainExecutionPayload(tree, { ...input, includePlan: false }).body.includes('手写内容完整保留'))
  })
  test('树内/树外按规范 chatId 去重，合计上限 8 个，不接受消息或任务 ID', () => {
    const refs = Array.from({ length: 12 }, (_, i) => ({ chatId: `external-chat-${i}` }))
    const normalized = normalizePlanChatReferences([{ chatId: 'orca_session_id:external-chat-0' }, ...refs])
    assert.equal(normalized.chats.length, 8)
    assert.equal(normalized.omitted, 4)
    assert.throws(() => normalizePlanChatReferences([{ chatId: 'msg_wrong' }]))
    for (const chatId of ['chat-a;touch', 'chat-a$(command)', 'chat-a`command`', 'chat-a"']) assert.throws(() => normalizePlanChatReferences([{ chatId }]))
    const payload = buildMainExecutionPayload(sample(), { treeId: 'main-plan-tree', chatNodeIds: ['a', 'b'], externalChats: refs })
    assert.equal(payload.chats.length, 8)
    assert.equal(payload.omittedChatCount, 5)
    assert.equal(payload.chats[0].chatId, 'chat-a')
  })
  test('未绑定主线支持选 Bot 新建；空执行包与陈旧预览版本拒绝', () => {
    const tree = sample(); tree.rootChatId = undefined; tree.rootBotName = ''
    assert.equal(buildMainExecutionPayload(tree, { treeId: tree.id, targetBotName: '新Bot', instruction: '推进' }).botName, '新Bot')
    assert.throws(() => buildMainExecutionPayload(tree, { treeId: tree.id }))
    assert.throws(() => buildMainExecutionPayload(tree, { treeId: tree.id, instruction: '推进', expectedRevision: 9 }), (error) => error instanceof MainPlanConflict)
  })
  test('只解除独立主线执行入口，普通首派、续派、定案、否决、删除仍受原边界限制', () => {
    const tree = sample()
    assert.ok(buildMainExecutionPayload(tree, { treeId: tree.id, instruction: '执行主线' }).body)
    assert.equal(resolveDispatchTarget(tree, tree.rootId).ok, false)
    assert.throws(() => decideNode(tree, tree.rootId, '不允许'))
    assert.equal(rejectNode(tree, tree.rootId, '不允许'), tree)
    assert.throws(() => deleteNodeSubtree(tree, tree.rootId))
    assert.ok(buildDispatchPayload(tree, 'b').body)
  })
})
