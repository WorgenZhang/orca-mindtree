import { assert, describe, test } from 'orca/testing'
import { createAiAssist, parseDarwinScutilProxy } from './ai.ts'
import { parsePlanSuggestions } from './core/mainPlan.ts'

describe('主线方案只复用后台单次 AI 通道', () => {
  test('增量建议严格解析结构化输出且单次调用，默认超时 45s 并按长度动态放宽至 60s', async () => {
    const calls: Array<{ prompt: string; timeout: number }> = []
    const ai = createAiAssist({ invokeModel: async (prompt, timeout) => { calls.push({ prompt, timeout }); return '[{"type":"revise","heading":"实施","content":"补充边界验证。"}]' } })
    const result = await ai.generateMainPlanSuggestions!({ body: '# 主线\n手写计划', sourceText: '已定案：采用标准接口', enableAi: true })
    assert.equal(result.source, 'ai')
    assert.equal(result.suggestions[0].type, 'revise')
    assert.equal(calls.length, 1)
    assert.ok(calls[0].prompt.includes('手写计划'))
    assert.ok(calls[0].prompt.includes('采用标准接口'))
    assert.equal(calls[0].timeout, 45_000)

    const longRes = await ai.generateMainPlanSuggestions!({ body: 'a'.repeat(12_000), sourceText: 'b'.repeat(12_000), enableAi: true })
    assert.equal(longRes.source, 'ai')
    assert.ok(calls[1].timeout > 45_000 && calls[1].timeout <= 60_000)
  })

  test('AI 不可用、格式无效或抛错均透传真实原因并清晰降级，不分段重试或新开窗', async () => {
    for (const model of [
      async () => ({ text: null, failureKind: 'timeout' as const, failureReason: '本机静默 AI 提炼超时（超过 45s）' }),
      async () => ({ text: 'not JSON' }),
      async () => { throw new Error('模拟 AI 不可用') }
    ]) {
      let count = 0
      const ai = createAiAssist({ invokeModelDetailed: async () => { count++; return model() } })
      const result = await ai.generateMainPlanSuggestions!({ body: '原正文', sourceText: '已定案内容', enableAi: true })
      assert.equal(result.source, 'heuristic')
      assert.ok(result.warning?.includes('整理建议'))
      assert.equal(count, 1)
      assert.deepEqual(result.suggestions, [], '本地素材补充由 Worker 基于所选节点生成，AI 层不编造')
    }

    const detailedAi = createAiAssist({
      invokeModelDetailed: async () => ({
        text: null,
        failureKind: 'timeout',
        failureReason: '本机静默 AI 提炼超时（超过 45s）'
      })
    })
    const timedOut = await detailedAi.generateMainPlanSuggestions!({ body: '原正文', sourceText: '已定案内容', enableAi: true })
    assert.ok(timedOut.warning?.includes('超过 45s'))
  })

  test('JSON 容错提取支持代码块、前后带方括号注释和外层 suggestions 包装', () => {
    const withProseBracket = parsePlanSuggestions('[注] 以下是建议：\n```json\n[{"type":"add","heading":"认证","content":"补短效令牌"}]\n```\n[完]')
    assert.equal(withProseBracket.length, 1)
    assert.equal(withProseBracket[0].heading, '认证')

    const wrapped = parsePlanSuggestions('{"suggestions":[{"type":"revise","heading":"验证","content":"补灰度监控"}]}')
    assert.equal(wrapped.length, 1)
    assert.equal(wrapped[0].type, 'revise')
  })

  test('AI 禁用时摘要在本地抽首句；启用时清洗 AI 输出单行摘要且不隐式保存', async () => {
    let count = 0
    const ai = createAiAssist({ invokeModel: async () => { count++; return '```text\n"采用短效令牌并完成灰度验证。"\n```' } })
    const localSummary = await ai.summarizeMainPlan!({ body: '# 主线\n\n**采用 SSE**。次句。', enableAi: false })
    assert.equal(localSummary.summary, '采用 SSE。')
    assert.equal(localSummary.source, 'heuristic')
    assert.equal(count, 0)

    const aiSummary = await ai.summarizeMainPlan!({ body: '# 主线\n\n正文内容', enableAi: true })
    assert.equal(aiSummary.source, 'ai')
    assert.equal(aiSummary.summary, '采用短效令牌并完成灰度验证。')
    assert.equal(count, 1)

    const suggestions = await ai.generateMainPlanSuggestions!({ body: '手写', sourceText: '资料', enableAi: false })
    assert.equal(suggestions.source, 'heuristic')
    assert.equal(count, 1)
  })

  test('parseDarwinScutilProxy 能解析 macOS 系统代理供插件 worker 子进程复用', () => {
    const env = parseDarwinScutilProxy(`
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 6785
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 6785
  HTTPSProxy : 127.0.0.1
}
`)
    assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:6785')
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:6785')
    assert.equal(env.ALL_PROXY, 'http://127.0.0.1:6785')
    assert.equal(env.NODE_USE_ENV_PROXY, '1')
    assert.ok(env.NO_PROXY.includes('localhost'))
  })
})
