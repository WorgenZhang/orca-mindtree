import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { assert, describe, test } from 'orca/testing'
import { addChildNode, createTree, decideNode, updateNode } from '../core/tree.ts'
import { adoptPlanSuggestions, buildMainExecutionPayload, parsePlanSuggestions, saveMainPlan } from '../core/mainPlan.ts'

function harness(treeId: string, project = false) {
  let tree = createTree({
    id: treeId,
    title: '主线 UI',
    rootBotName: project ? '' : '主线Bot',
    rootChatId: 'root-chat',
    rootSessionKind: project ? 'project' : 'bot',
    ...(project ? { rootProjectSession: { worktreeId: 'repo::workspace', repoName: '项目仓库', workspaceName: '项目分支' } } : {})
  })
  tree = addChildNode(tree, tree.rootId, { id: 'choice', role: 'decision', title: '认证方案' }).tree
  tree = updateNode(tree, 'choice', { chatId: 'choice-chat', botName: '主线Bot' })
  tree = decideNode(tree, 'choice', '采用标准接口。')
  tree = addChildNode(tree, tree.rootId, { id: 'extra', role: 'explore', title: '灰度监控' }).tree
  tree = updateNode(tree, 'extra', { conclusion: '建议先 10% 灰度。' })

  class Element {
    tagName: string
    className = ''; textContent = ''; innerHTML = ''; value = ''; type = ''; title = ''; placeholder = ''
    hidden = false; disabled = false; checked = false; open = false; rows = 0; maxLength = 0
    style: Record<string, string> = {}; attributes: Record<string, string> = {}; children: Element[] = []
    listeners = new Map<string, Function[]>()
    classList = {
      add: (...names: string[]) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean))
        for (const n of names) set.add(n)
        this.className = [...set].join(' ')
      },
      remove: (...names: string[]) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean))
        for (const n of names) set.delete(n)
        this.className = [...set].join(' ')
      },
      contains: (name: string) => this.className.split(/\s+/).includes(name)
    }
    constructor(tag: string) { this.tagName = tag }
    append(...nodes: Element[]) { this.children.push(...nodes); if (this.tagName === 'select' && !this.value) this.value = nodes[0]?.value || '' }
    replaceChildren(...nodes: Element[]) { this.children = nodes; this.textContent = '' }
    setAttribute(name: string, value: string) { this.attributes[name] = value }
    addEventListener(name: string, fn: Function) { this.listeners.set(name, [...(this.listeners.get(name) || []), fn]) }
    async fire(name = 'click') { for (const fn of this.listeners.get(name) || []) await fn({ target: this }) }
    querySelectorAll(selector: string) { return all(this).filter((entry) => selector.split(', ').includes(entry.tagName)) }
    focus() {}
    get options() { return this.children }
  }
  const all = (root: Element): Element[] => [root, ...root.children.flatMap(all)]
  const timers = new Map<number, Function>(); let nextTimer = 0
  const moduleSource = readFileSync(new URL('./mainPlan.js', import.meta.url), 'utf8').replace(/^export /gm, '')
  const module = runInNewContext(`${moduleSource}\n({openMainPlanEditor, openMainExecutionModal})`, {
    Option: class extends Element { constructor(text: string, value: string) { super('option'); this.textContent = text; this.value = value } },
    setTimeout: (fn: Function) => { const id = ++nextTimer; timers.set(id, fn); return id },
    clearTimeout: (id: number) => timers.delete(id)
  })
  const requests: Array<{ path: string; body: any; retry?: boolean }> = []
  let root = new Element('div'), footer: Element[] = [], cleanup: (() => void) | undefined
  let onApi: (path: string, body: any) => Promise<any> = async (path, body) => {
    if (path === '/api/main-plan/save') { tree = saveMainPlan(tree, body); return { tree, state: { trees: [tree] } } }
    if (path === '/api/state') return { trees: [tree] }
    if (path === '/api/main-plan/execution/preview') return buildMainExecutionPayload(tree, body)
    if (path === '/api/main-plan/adopt') return { body: adoptPlanSuggestions(body.body, parsePlanSuggestions(JSON.stringify(body.suggestions)), body.selectedIds) }
    if (path === '/api/main-plan/execution/send') return { tree, chatId: 'root-chat', botName: tree.rootBotName, state: { trees: [tree] } }
    if (path === '/api/main-plan/summary') return { summary: '一句话摘要', source: 'ai' }
    if (path === '/api/main-plan/suggestions') {
      return {
        source: 'ai',
        suggestions: parsePlanSuggestions(JSON.stringify([
          {
            sourceKey: 'node:choice',
            sourceKind: 'node',
            sourceLabel: '分支 · 认证方案',
            heading: '认证方案',
            content: '这个分支确定用短效令牌搭配静默刷新，既安全又不会频繁踢用户下线。上线前记得补上异常撤销的回归用例。'
          },
          {
            sourceKey: 'node:extra',
            sourceKind: 'node',
            sourceLabel: '分支 · 灰度监控',
            heading: '灰度监控',
            content: '目前暂定先切 10% 流量观察两小时，重点盯住登录成功率和接口耗时。等指标平稳再逐步放大到全量。'
          }
        ]))
      }
    }
    return { bots: [], chats: [] }
  }
  const host = {
    doc: { createElement: (tag: string) => new Element(tag) },
    modal: new Element('dialog'),
    api: async (path: string, options: any = {}) => { requests.push({ path, body: options.body, retry: options.retry }); return onApi(path, options.body) },
    openModal: (_title: string, body: Element, buttons: Element[]) => { cleanup?.(); root = body; footer = buttons },
    closeModal: () => cleanup?.(),
    setCleanup: (fn: () => void) => { cleanup = fn },
    applyState: () => {},
    getTree: () => tree,
    toast: (_message: string, _isError?: boolean, _durationMs?: number) => {}
  }
  const find = (text: string) => [...all(root), ...footer].find((entry) => entry.textContent === text)!
  const input = (label: string) => all(root).find((entry) => entry.attributes['aria-label'] === label)!
  const flush = async () => { const pending = [...timers.values()]; timers.clear(); for (const fn of pending) await fn(); for (let i = 0; i < 5; i++) await Promise.resolve() }
  return {
    module, host, requests, find, input,
    all: () => all(root),
    allIn: (node: Element) => all(node),
    footer: () => footer,
    flush,
    getTree: () => tree,
    setApi: (fn: typeof onApi) => { onApi = fn },
    openEditor: () => module.openMainPlanEditor(tree, host),
    openExecution: () => module.openMainExecutionModal(tree, host),
    Element
  }
}

describe('主线宽屏双栏两步向导弹窗实际接线（本地模拟 DOM）', () => {
  test('左栏清爽无版本黑话、摘要折叠在底部，安全预览转义 HTML', async () => {
    const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8')
    const workbench = html.slice(html.indexOf('<section id="insp-main-plan"'), html.indexOf('<!-- Queue / Relay'))
    assert.ok(!workbench.includes('<textarea'))
    assert.ok(workbench.includes('编辑主线方案'))

    const h = harness('ui-layout'); h.openEditor()
    assert.ok(h.host.modal.className.includes('is-dispatch-wide'))
    assert.ok(h.host.modal.className.includes('is-main-plan'))
    const cols = h.all().filter((entry) => entry.className.includes('mv-plan-column'))
    assert.equal(cols.length, 2)
    const leftTexts = h.allIn(cols[0]).map((entry) => entry.textContent).join(' ')
    assert.ok(!leftTexts.includes('版本 0'), '左栏不应展示底层版本号黑话')
    assert.ok(leftTexts.includes('自定义画布主线卡片摘要（可选 · 留空保持原样）'))
    assert.equal(h.allIn(cols[0]).find((entry) => entry.className === 'mv-plan-summary-fold')!.tagName, 'details')

    const body = h.input('主线方案正文'); body.value = '# 标题\n<img onerror="evil()">'; await body.fire('input')
    await h.find('👁 预览').fire()
    const preview = h.all().find((entry) => entry.className === 'mv-plan-markdown')!
    assert.ok(preview.innerHTML.includes('&lt;img'))
    assert.ok(!preview.innerHTML.includes('<img'))
    await h.find('✏️ 编辑').fire()
    assert.equal(body.hidden, false)
    assert.ok(body.value.includes('<img'))
  })

  test('右栏 Step 1 默认全不勾选、有会话节点勾选默认带聊天记录且可切换，Step 2 按来源分支 1 对 1 展示并无损放入左边方案', async () => {
    const h = harness('ui-wizard'); h.openEditor()
    const cols = h.all().filter((entry) => entry.className.includes('mv-plan-column'))
    const leftCol = cols[0], rightCol = cols[1]

    // Step 1 default: all unchecked, no per-row <select> dropdown, generate button disabled
    const checkboxes = h.allIn(rightCol).filter((entry) => entry.tagName === 'input' && entry.type === 'checkbox')
    assert.equal(checkboxes.length, 2)
    assert.ok(checkboxes.every((cb) => cb.checked === false), '打开弹窗默认必须全不勾选')
    assert.equal(h.allIn(rightCol).filter((entry) => entry.className.includes('mv-plan-scope')).length, 0, '严禁出现占一整行的旧下拉框')
    assert.equal(h.find('✨ 让 AI 逐个总结所选分支').disabled, true)

    // Search filters rows cleanly
    const search = h.input('搜索分支')
    search.value = '认证'; await search.fire('input')
    const treeRows = h.allIn(rightCol).filter((entry) => entry.className === 'mv-plan-tree-row')
    assert.equal(treeRows[0].hidden, false)
    assert.equal(treeRows[1].hidden, true)
    search.value = ''; await search.fire('input')

    // Checking a node with a bound chat automatically lights up "含聊天记录" (readChat=true), and user can manually toggle it off/on
    const chatChip = h.allIn(rightCol).find((entry) => entry.className.includes('mv-plan-chat-chip'))!
    assert.equal(chatChip.attributes['aria-pressed'], 'false')
    checkboxes[0].checked = true
    await checkboxes[0].fire('change')
    assert.equal(chatChip.attributes['aria-pressed'], 'true', '有绑定会话的节点被勾选时必须默认开启含聊天记录')
    assert.equal(h.find('已选 1 项').textContent, '已选 1 项')
    assert.equal(h.find('✨ 让 AI 逐个总结所选分支').disabled, false)

    // User can manually turn off "含聊天记录" while keeping branch checked, then turn it back on
    await chatChip.fire('click')
    assert.equal(checkboxes[0].checked, true)
    assert.equal(chatChip.attributes['aria-pressed'], 'false')
    await chatChip.fire('click')
    assert.equal(chatChip.attributes['aria-pressed'], 'true')

    // Also check second branch (no bound chat)
    checkboxes[1].checked = true
    await checkboxes[1].fire('change')
    assert.equal(h.find('已选 2 项').textContent, '已选 2 项')

    // AI warning renders in Step 2 (right column), never in left column
    h.setApi(async (path, body) => {
      if (path === '/api/main-plan/suggestions') {
        return {
          source: 'heuristic',
          warnings: ['后台 AI 暂不可用（测试超时），已改为按所选分支的本地素材逐个整理总结。'],
          suggestions: parsePlanSuggestions(JSON.stringify([
            {
              sourceKey: 'node:choice',
              sourceKind: 'node',
              sourceLabel: '分支 · 认证方案',
              heading: '认证方案',
              content: '这个分支拍板采用短效令牌配合静默刷新，既控住泄露风险又不打断操作。上线前要补齐令牌撤销测试。',
              fallback: true
            },
            {
              sourceKey: 'node:extra',
              sourceKind: 'node',
              sourceLabel: '分支 · 灰度监控',
              heading: '灰度监控',
              content: '目前建议先切 10% 流量灰度观察两小时，确认错误率和延迟平稳后再推进全量。',
              fallback: true
            }
          ]))
        }
      }
      if (path === '/api/main-plan/adopt') return { body: adoptPlanSuggestions(body.body, parsePlanSuggestions(JSON.stringify(body.suggestions)), body.selectedIds) }
      return {}
    })

    const body = h.input('主线方案正文'); body.value = '## 现有章节\n主人手写原文'; await body.fire('input')
    await h.find('✨ 让 AI 逐个总结所选分支').fire()

    const sugReq = h.requests.find((r) => r.path === '/api/main-plan/suggestions')!
    assert.equal(sugReq.body.sources.length, 2)
    assert.equal(sugReq.body.sources[0].nodeId, 'choice')
    assert.equal(sugReq.body.sources[0].readChat, true)
    assert.equal(sugReq.body.sources[1].nodeId, 'extra')
    assert.equal(sugReq.body.sources[1].readChat, false)

    // Step 1 hidden, Step 2 visible
    const stepPanes = h.allIn(rightCol).filter((entry) => entry.className === 'mv-plan-step')
    assert.equal(stepPanes[0].hidden, true)
    assert.equal(stepPanes[1].hidden, false)

    // Warning shown in right column only, NOT in left column
    const leftText = h.allIn(leftCol).map((entry) => entry.textContent).join(' ')
    const rightText = h.allIn(rightCol).map((entry) => entry.textContent).join(' ')
    assert.ok(!leftText.includes('测试超时'), '左侧方案区严禁显示右侧 AI 生成提示或报错')
    assert.ok(rightText.includes('测试超时'), '右侧 Step 2 顶部应就地展示具体降级原因')

    // Step 2 cards show prominent source branch names (no confusing 新增/补充 tags) and comfortable multi-line editor
    assert.ok(h.find('← 返回重选分支'))
    assert.ok(h.find('分支 · 认证方案'))
    assert.ok(h.find('分支 · 灰度监控'))
    assert.equal(h.allIn(rightCol).filter((entry) => entry.className.includes('mv-plan-sug-tag')).length, 0)
    const headingInputs = h.allIn(rightCol).filter((entry) => entry.attributes['aria-label'] === '小标题')
    const contentInputs = h.allIn(rightCol).filter((entry) => entry.attributes['aria-label'] === '分支总结')
    assert.equal(headingInputs.length, 2)
    assert.equal(contentInputs.length, 2)
    assert.equal(contentInputs[0].rows, 5)

    // Uncheck second branch, edit its summary, adopt only first
    const cards = h.allIn(rightCol).filter((entry) => entry.className === 'mv-plan-suggestion')
    const secondPick = h.allIn(cards[1]).find((entry) => entry.tagName === 'input' && entry.type === 'checkbox')!
    secondPick.checked = false
    await secondPick.fire('change')
    contentInputs[1].value = '未采纳但已微调的灰度总结'

    const adoptBtn = h.find('✓ 把勾中的 1 个分支总结放进左边方案')
    assert.ok(adoptBtn)
    await adoptBtn.fire('click')

    assert.ok(body.value.includes('主人手写原文'))
    assert.ok(body.value.includes('## 认证方案\n\n这个分支拍板采用短效令牌配合静默刷新'))
    assert.ok(!body.value.includes('10% 流量'))
    assert.equal(h.input('分支总结').value, '未采纳但已微调的灰度总结')
    assert.equal(h.getTree().mainPlan, undefined, '放入正文仅更新草稿，点保存方案才落盘')
  })

  test('保存冲突保留打字，用户明确覆盖时先读最新 revision 再提交', async () => {
    const h = harness('ui-conflict'); h.openEditor()
    const body = h.input('主线方案正文'); body.value = '我正在打的正文'; await body.fire('input')
    let count = 0
    h.setApi(async (path, payload) => {
      if (path === '/api/main-plan/save' && count++ === 0) throw Object.assign(new Error('保存冲突'), { code: 'MAIN_PLAN_CONFLICT' })
      const latest = saveMainPlan(h.getTree(), { body: '远端正文', summary: '', expectedRevision: 0 })
      if (path === '/api/state') return { trees: [latest] }
      return { tree: saveMainPlan(latest, payload), state: { trees: [latest] } }
    })
    await h.find('保存方案').fire()
    assert.equal(body.value, '我正在打的正文')
    await h.find('用当前输入覆盖最新版本').fire()
    const saves = h.requests.filter((entry) => entry.path === '/api/main-plan/save')
    assert.equal(saves.length, 2)
    assert.equal(saves[1].body.expectedRevision, 1)
    assert.equal(saves[1].body.body, '我正在打的正文')
  })

  test('弹窗 2 默认全不勾选定论，支持一键只选已定案精华与清空，项目主线正常预览并发送', async () => {
    const h = harness('ui-project', true)
    h.openExecution()
    await h.flush()
    assert.equal(h.input('目标主线项目会话').disabled, true)
    assert.ok(h.input('目标主线项目会话').options[0].textContent.includes('项目分支'))
    assert.equal(h.requests.filter((request) => request.path === '/api/bots').length, 0)

    // Without a written Markdown plan, the disabled plan-body checkbox stays hidden to keep the modal uncluttered
    const planLabel = h.all().find((entry) => entry.tagName === 'label' && entry.children.some((child) => child.textContent === '附带主线方案正文'))!
    assert.equal(planLabel.hidden, true)

    // Default: all conclusions unchecked, send disabled until user picks something
    assert.equal(h.find('已选 0 个').textContent, '已选 0 个')
    assert.equal(h.find('确认发回主线执行').disabled, true)

    // One-click pick decided conclusions
    await h.find('✨ 一键只选已定案精华').fire()
    await h.flush()
    assert.equal(h.find('已选 1 个').textContent, '已选 1 个')
    assert.equal(h.find('确认发回主线执行').disabled, false)

    await h.find('确认发回主线执行').fire()
    await h.find('↗ 打开主线原窗').fire()
    assert.equal(h.requests.find((request) => request.path === '/api/chats/open')!.body.sessionKind, 'project')

    // Unified mainline entry: no duplicate merge-trunk button in inspector drawer; canvas & outline entries open unified execution modal
    const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8')
    const appJs = readFileSync(new URL('./app.js', import.meta.url), 'utf8')
    assert.ok(!html.includes('id="btn-insp-merge-trunk"'), '右侧抽屉不应保留重复的旧合回主干按钮')
    assert.ok(html.includes('id="insp-main-plan"'))
    assert.ok(html.includes('id="btn-main-plan-edit"'))
    assert.ok(html.includes('id="btn-main-plan-execute"'))
    assert.ok(html.includes('id="merge-ribbon"'))
    assert.ok(html.includes('id="btn-outline-merge-trunk"'))
    assert.ok(!appJs.includes('openMergeToTrunkModal'), '旧版合回主干弹窗应已彻底统一移除')
    assert.ok(appJs.includes('openUnifiedMainExecutionModal'), '画布与大纲入口统一打开新版双栏精选执行弹窗')
  })

  test('弹窗滚动样式回归检查：Step 1/2 与执行弹窗所有中间 flex/grid 容器均受约束且内部列表可独立滚动', () => {
    const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8')
    assert.ok(css.includes('.mv-plan-grid {') && css.includes('grid-template-rows: minmax(0, 1fr);'), '主线弹窗 grid 行必须受 minmax(0, 1fr) 约束')
    assert.ok(css.includes('.mv-plan-step-scroll > * { flex-shrink: 0; }'), '挑素材滚动区子元素严禁在 flex column 内被压缩裁剪')
    const scrollBlock = css.slice(css.indexOf('.mv-plan-step > .mv-plan-step-scroll'), css.indexOf('.mv-plan-sticky-foot'))
    assert.ok(scrollBlock.includes('flex: 1 1 auto;'))
    assert.ok(scrollBlock.includes('min-height: 0;'))
    assert.ok(scrollBlock.includes('overflow-y: auto;'))
    assert.ok(scrollBlock.includes('overscroll-behavior: contain;'))
    const execTreeBlock = css.slice(css.indexOf('.mv-plan-grid.is-execution .mv-plan-tree'), css.indexOf('.mv-plan-tree-row'))
    assert.ok(execTreeBlock.includes('overflow-y: auto;'))
    assert.ok(execTreeBlock.includes('overscroll-behavior: contain;'))
    assert.ok(css.includes('.mv-plan-external-list { max-height: 165px; overflow-y: auto; overscroll-behavior: contain;'))
    assert.ok(css.includes('.mv-plan-execution-preview { flex: 1 1 auto; min-height: 0; max-height: none; white-space: pre-wrap; overflow-wrap: anywhere; overflow-y: auto; overscroll-behavior: contain;'))
  })

  test('远端项目主线发回执行后点击「↗ 打开主线原窗」在状态提示与 Toast 中展示 manual_guide / workspace_only 指引', async () => {
    const h = harness('ui-remote-project', true)
    const remoteTree = h.getTree()
    remoteTree.rootProjectSession = {
      ...(remoteTree.rootProjectSession ?? { worktreeId: 'wt-1' }),
      environment: { id: 'peer-a', name: '开发机' }
    }
    remoteTree.nodes[remoteTree.rootId].projectSession = { ...remoteTree.rootProjectSession }

    const toasts: Array<{ message: string; isError?: boolean; durationMs?: number }> = []
    h.host.toast = (message: string, isError?: boolean, durationMs?: number) => {
      toasts.push({ message, isError, durationMs })
    }

    let openCall = 0
    const baseApi = h.host.api
    h.setApi(async (path, body) => {
      if (path === '/api/main-plan/execution/preview') {
        return { body: '预览正文', charCount: 4, sessionCount: 0, nodeCount: 1, warnings: [] }
      }
      if (path === '/api/main-plan/execution/send') {
        return { tree: remoteTree, chatId: remoteTree.rootChatId, botName: '', state: { trees: [remoteTree] } }
      }
      if (path === '/api/chats/open') {
        openCall += 1
        if (openCall === 1) {
          return {
            ok: true,
            mode: 'manual_guide',
            workspaceName: 'orca-mindtree/main',
            title: '远端主线会话',
            message: '请在 Orca 侧栏选择「开发机」，打开「orca-mindtree/main」中的会话「远端主线会话」。'
          }
        }
        return {
          ok: true,
          mode: 'workspace_only',
          workspaceName: 'orca-mindtree/main',
          title: '远端主线会话'
        }
      }
      return { bots: [], chats: [] }
    })
    assert.ok(baseApi)

    h.openExecution()
    await h.flush()
    assert.ok(h.input('目标主线项目会话').options[0].textContent.includes('开发机'))
    await h.find('✨ 一键只选已定案精华').fire()
    await h.flush()
    await h.find('确认发回主线执行').fire()
    await h.find('↗ 打开主线原窗').fire()

    const statusEl = h.all().find((entry) => entry.attributes.role === 'status')!
    assert.ok(statusEl.textContent.includes('开发机'))
    assert.ok(statusEl.textContent.includes('远端主线会话'))
    assert.equal(toasts.length, 1)
    assert.equal(toasts[0].message, statusEl.textContent)
    assert.equal(toasts[0].isError, false)

    // Second click returning workspace_only without custom message builds fallback guidance
    await h.find('↗ 打开主线原窗').fire()
    assert.ok(statusEl.textContent.includes('已切到项目工作区'))
    assert.equal(toasts.length, 2)
    assert.equal(toasts[1].message, statusEl.textContent)
  })

  test('保存后无缝进入执行选材，默认带正文、不带自动汇总，确认发送禁用自动重试', async () => {
    const h = harness('ui-execution'); h.openEditor()
    const body = h.input('主线方案正文'); body.value = '# 执行蓝图\n实施任务'; await body.fire('input')
    await h.find('🚀 保存并发回主线执行 →').fire()
    await h.flush()
    const autoLabel = h.all().find((entry) => entry.tagName === 'label' && entry.children.some((child) => child.textContent === '附带原自动汇总结论'))!
    assert.equal(autoLabel.children[0].checked, false)
    const preview = h.all().find((entry) => entry.className.includes('mv-plan-execution-preview'))!
    assert.ok(preview.textContent.includes('# 执行蓝图'))
    await h.find('确认发回主线执行').fire()
    const request = h.requests.find((entry) => entry.path.endsWith('/execution/send'))!
    assert.equal(request.body.expectedBody, preview.textContent)
    assert.equal(request.retry, false)
    assert.equal(request.body.includePlan, true)
    assert.equal(request.body.includeAutoConclusion, false)
    assert.ok(h.find('↗ 打开主线原窗'))
  })
})
