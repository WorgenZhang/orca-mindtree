import { assert, describe, test } from 'orca/testing'
import { createAiAssist } from './ai.ts'

describe('主线方案只复用后台单次 AI 通道', () => {
  test('增量建议严格解析结构化输出且单次调用，不产生任何持久会话', async () => {
    const calls: Array<{ prompt: string; timeout: number }> = []
    const ai = createAiAssist({ invokeModel: async (prompt, timeout) => { calls.push({ prompt, timeout }); return '[{"type":"revise","heading":"实施","content":"补充边界验证。"}]' } })
    const result = await ai.generateMainPlanSuggestions!({ body: '# 主线\n手写计划', sourceText: '已定案：采用标准接口', enableAi: true })
    assert.equal(result.source, 'ai')
    assert.equal(result.suggestions[0].type, 'revise')
    assert.equal(calls.length, 1)
    assert.ok(calls[0].prompt.includes('手写计划'))
    assert.ok(calls[0].prompt.includes('采用标准接口'))
    assert.ok(calls[0].timeout <= 25000)
  })
  test('AI 不可用、格式无效或抛错均清楚降级，不分段重试或新开窗', async () => {
    for (const model of [async () => null, async () => 'not JSON', async () => { throw new Error('模拟 AI 不可用') }]) {
      let count = 0
      const ai = createAiAssist({ invokeModel: async () => { count++; return model() } })
      const result = await ai.generateMainPlanSuggestions!({ body: '原正文', sourceText: '已定案内容', enableAi: true })
      assert.equal(result.source, 'heuristic')
      assert.ok(result.warning?.includes('降级'))
      assert.equal(count, 1)
      assert.deepEqual(result.suggestions, [], '本地素材补充由 Worker 基于所选节点生成，AI 层不编造')
    }
  })
  test('AI 禁用时摘要在本地抽首句；生成摘要不隐式保存卡片摘要', async () => {
    let count = 0
    const ai = createAiAssist({ invokeModel: async () => { count++; return '不应调用' } })
    const summary = await ai.summarizeMainPlan!({ body: '# 主线\n\n**采用 SSE**。次句。', enableAi: false })
    assert.equal(summary.summary, '采用 SSE。')
    assert.equal(summary.source, 'heuristic')
    assert.equal(count, 0)
    const suggestions = await ai.generateMainPlanSuggestions!({ body: '手写', sourceText: '资料', enableAi: false })
    assert.equal(suggestions.source, 'heuristic')
    assert.equal(count, 0)
  })
})
