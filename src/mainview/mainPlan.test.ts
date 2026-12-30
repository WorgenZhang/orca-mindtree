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
    if (path === '/api/main-plan/suggestions') return { source: 'ai', suggestions: parsePlanSuggestions('[{"type":"add","heading":"认证","content":"新增 A"},{"type":"revise","heading":"验证","content":"新增 B"}]') }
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
    toast: () => {}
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

  test('右栏 Step 1 默认全不勾选、紧凑单行配内联聊天芯片，点生成自动整栏切到 Step 2 且报错绝不污染左栏', async () => {
    const h = harness('ui-wizard'); h.openEditor()
    const cols = h.all().filter((entry) => entry.className.includes('mv-plan-column'))
    const leftCol = cols[0], rightCol = cols[1]

    // Step 1 default: all unchecked, no per-row <select> dropdown, generate button disabled
    const checkboxes = h.allIn(rightCol).filter((entry) => entry.tagName === 'input' && entry.type === 'checkbox')
    assert.equal(checkboxes.length, 2)
    assert.ok(checkboxes.every((cb) => cb.checked === false), '打开弹窗默认必须全不勾选')
    assert.equal(h.allIn(rightCol).filter((entry) => entry.className.includes('mv-plan-scope')).length, 0, '严禁出现占一整行的旧下拉框')
    assert.equal(h.find('✨ 让 AI 整理补充建议').disabled, true)

    // Search filters rows cleanly
    const search = h.input('搜索分支')
    search.value = '认证'; await search.fire('input')
    const treeRows = h.allIn(rightCol).filter((entry) => entry.className === 'mv-plan-tree-row')
    assert.equal(treeRows[0].hidden, false)
    assert.equal(treeRows[1].hidden, true)
    search.value = ''; await search.fire('input')

    // Clicking inline "含聊天记录" chip auto-checks the branch and enables generate
    const chatChip = h.allIn(rightCol).find((entry) => entry.className.includes('mv-plan-chat-chip'))!
    await chatChip.fire('click')
    assert.equal(checkboxes[0].checked, true)
    assert.equal(chatChip.attributes['aria-pressed'], 'true')
    assert.equal(h.find('已选 1 项').textContent, '已选 1 项')
    assert.equal(h.find('✨ 让 AI 整理补充建议').disabled, false)

    // AI warning renders in Step 2 (right column), never in left column
    h.setApi(async (path, body) => {
      if (path === '/api/main-plan/suggestions') {
        return {
          source: 'heuristic',
          warnings: ['后台 AI 暂不可用（测试超时），已改为直接按所选素材整理建议。'],
          suggestions: parsePlanSuggestions('[{"type":"add","heading":"认证","content":"新增 A"},{"type":"revise","heading":"验证","content":"新增 B"}]')
        }
      }
      if (path === '/api/main-plan/adopt') return { body: adoptPlanSuggestions(body.body, parsePlanSuggestions(JSON.stringify(body.suggestions)), body.selectedIds) }
      return {}
    })

    const body = h.input('主线方案正文'); body.value = '## 认证\n主人手写'; await body.fire('input')
    await h.find('✨ 让 AI 整理补充建议').fire()

    const sugReq = h.requests.find((r) => r.path === '/api/main-plan/suggestions')!
    assert.equal(sugReq.body.sources.length, 1)
    assert.equal(sugReq.body.sources[0].nodeId, 'choice')
    assert.equal(sugReq.body.sources[0].readChat, true)

    // Step 1 hidden, Step 2 visible
    const stepPanes = h.allIn(rightCol).filter((entry) => entry.className === 'mv-plan-step')
    assert.equal(stepPanes[0].hidden, true)
    assert.equal(stepPanes[1].hidden, false)

    // Warning shown in right column only, NOT in left column
    const leftText = h.allIn(leftCol).map((entry) => entry.textContent).join(' ')
    const rightText = h.allIn(rightCol).map((entry) => entry.textContent).join(' ')
    assert.ok(!leftText.includes('测试超时'), '左侧方案区严禁显示右侧 AI 生成提示或报错')
    assert.ok(rightText.includes('测试超时'), '右侧 Step 2 顶部应就地展示具体降级原因')

    // Step 2 cards have explicit 小标题 & 补充内容 labels and 新增/补充 badges
    assert.ok(h.find('← 返回重选素材'))
    assert.ok(h.find('新增'))
    assert.ok(h.find('补充'))
    const headingInputs = h.allIn(rightCol).filter((entry) => entry.attributes['aria-label'] === '小标题')
    const contentInputs = h.allIn(rightCol).filter((entry) => entry.attributes['aria-label'] === '补充内容')
    assert.equal(headingInputs.length, 2)
    assert.equal(contentInputs.length, 2)

    // Uncheck second suggestion, edit its content, adopt only first
    const cards = h.allIn(rightCol).filter((entry) => entry.className === 'mv-plan-suggestion')
    const secondPick = h.allIn(cards[1]).find((entry) => entry.tagName === 'input' && entry.type === 'checkbox')!
    secondPick.checked = false
    await secondPick.fire('change')
    contentInputs[1].value = '未采纳但已编辑 B'

    const adoptBtn = h.find('✓ 把勾中的 1 条插入左边方案')
    assert.ok(adoptBtn)
    await adoptBtn.fire('click')

    assert.ok(body.value.includes('主人手写'))
    assert.ok(body.value.includes('新增 A'))
    assert.ok(!body.value.includes('新增 B'))
    assert.equal(h.input('补充内容').value, '未采纳但已编辑 B')
    assert.equal(h.getTree().mainPlan, undefined, '插入正文仅更新草稿，不隐式保存')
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
