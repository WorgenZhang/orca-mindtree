import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { assert, describe, test } from 'orca/testing'
import { addChildNode, createTree, decideNode } from '../core/tree.ts'
import { adoptPlanSuggestions, buildMainExecutionPayload, parsePlanSuggestions, saveMainPlan } from '../core/mainPlan.ts'

function harness(treeId: string, project = false) {
  let tree = createTree({ id: treeId, title: '主线 UI', rootBotName: project ? '' : '主线Bot', rootChatId: 'root-chat', rootSessionKind: project ? 'project' : 'bot', ...(project ? { rootProjectSession: { worktreeId: 'repo::workspace', repoName: '项目仓库', workspaceName: '项目分支' } } : {}) })
  tree = addChildNode(tree, tree.rootId, { id: 'choice', role: 'decision', title: '认证' }).tree
  tree = decideNode(tree, 'choice', '采用标准接口。')
  class Element {
    tagName: string
    className = ''; textContent = ''; innerHTML = ''; value = ''; hidden = false; disabled = false; checked = false; open = false
    style: Record<string, string> = {}; attributes: Record<string, string> = {}; children: Element[] = []
    listeners = new Map<string, Function[]>(); classList = { add: (...names: string[]) => { this.className += ` ${names.join(' ')}` } }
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
  const module = runInNewContext(`${moduleSource}\n({openMainPlanEditor, openMainExecutionModal})`, { Option: class extends Element { constructor(text: string, value: string) { super('option'); this.textContent = text; this.value = value } }, setTimeout: (fn: Function) => { const id = ++nextTimer; timers.set(id, fn); return id }, clearTimeout: (id: number) => timers.delete(id) })
  const requests: Array<{ path: string; body: any; retry?: boolean }> = []
  let root = new Element('div'), footer: Element[] = [], cleanup: (() => void) | undefined
  let onApi: (path: string, body: any) => Promise<any> = async (path, body) => {
    if (path === '/api/main-plan/save') { tree = saveMainPlan(tree, body); return { tree, state: { trees: [tree] } } }
    if (path === '/api/state') return { trees: [tree] }
    if (path === '/api/main-plan/execution/preview') return buildMainExecutionPayload(tree, body)
    if (path === '/api/main-plan/adopt') return { body: adoptPlanSuggestions(body.body, parsePlanSuggestions(JSON.stringify(body.suggestions)), body.selectedIds) }
    if (path === '/api/main-plan/execution/send') return { tree, chatId: 'root-chat', botName: tree.rootBotName, state: { trees: [tree] } }
    if (path === '/api/main-plan/summary') return { summary: '本地摘要', source: 'heuristic' }
    if (path === '/api/main-plan/suggestions') return { source: 'ai', suggestions: parsePlanSuggestions('[{"type":"add","heading":"认证","content":"新增 A"},{"type":"revise","heading":"验证","content":"新增 B"}]') }
    return { bots: [], chats: [] }
  }
  const host = { doc: { createElement: (tag: string) => new Element(tag) }, modal: new Element('dialog'), api: async (path: string, options: any = {}) => { requests.push({ path, body: options.body, retry: options.retry }); return onApi(path, options.body) }, openModal: (_title: string, body: Element, buttons: Element[]) => { cleanup?.(); root = body; footer = buttons }, closeModal: () => cleanup?.(), setCleanup: (fn: () => void) => { cleanup = fn }, applyState: () => {}, getTree: () => tree, toast: () => {} }
  const find = (text: string) => [...all(root), ...footer].find((entry) => entry.textContent === text)!
  const input = (label: string) => all(root).find((entry) => entry.attributes['aria-label'] === label)!
  const flush = async () => { const pending = [...timers.values()]; timers.clear(); for (const fn of pending) await fn(); for (let i = 0; i < 5; i++) await Promise.resolve() }
  return { module, host, requests, find, input, all: () => all(root), footer: () => footer, flush, getTree: () => tree, setApi: (fn: typeof onApi) => { onApi = fn }, openEditor: () => module.openMainPlanEditor(tree, host), openExecution: () => module.openMainExecutionModal(tree, host), Element }
}

describe('主线宽屏双栏弹窗实际接线（本地模拟 DOM）', () => {
  test('项目主线执行弹窗无 Bot 仍能预览，打开原窗时传项目会话类型', async () => {
    const h = harness('ui-project', true)
    h.openExecution()
    await h.flush()
    assert.equal(h.input('目标主线项目会话').disabled, true)
    assert.ok(h.input('目标主线项目会话').options[0].textContent.includes('项目分支'))
    assert.equal(h.find('确认发回主线执行').disabled, false)
    assert.equal(h.requests.filter((request) => request.path === '/api/bots').length, 0)
    await h.find('确认发回主线执行').fire()
    await h.find('↗ 打开主线原窗').fire()
    assert.equal(h.requests.find((request) => request.path === '/api/chats/open')!.body.sessionKind, 'project')
    const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8')
    assert.ok(html.includes('id="btn-insp-merge-trunk"'))
    assert.ok(html.includes('id="insp-main-plan"'))
    assert.ok(html.indexOf('id="btn-insp-merge-trunk"') < html.indexOf('id="insp-main-plan"'), '合回主干保留在会话卡，工作台独立并列')
  })
  test('抽屉只有紧凑入口，正文、摘要和安全预览都在独立宽弹窗', async () => {
    const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8')
    const workbench = html.slice(html.indexOf('<section id="insp-main-plan"'), html.indexOf('<!-- Queue / Relay'))
    assert.ok(!workbench.includes('<textarea'))
    assert.ok(workbench.includes('编辑主线方案'))
    const h = harness('ui-layout'); h.openEditor()
    assert.ok(h.host.modal.className.includes('is-dispatch-wide'))
    assert.equal(h.all().filter((entry) => entry.className.includes('mv-plan-column')).length, 2)
    const body = h.input('主线 Markdown 方案正文'); body.value = '# 标题\n<img onerror="evil()">'; await body.fire('input')
    await h.find('👁 预览').fire()
    const preview = h.all().find((entry) => entry.className === 'mv-plan-markdown')!
    assert.ok(preview.innerHTML.includes('&lt;img'))
    assert.ok(!preview.innerHTML.includes('<img'))
    await h.find('✏️ 编辑').fire()
    assert.equal(body.hidden, false)
    assert.ok(body.value.includes('<img'))
  })
  test('逐条编辑和部分采纳保留手写段落及未采纳条目的手改内容', async () => {
    const h = harness('ui-adopt'); h.openEditor()
    const body = h.input('主线 Markdown 方案正文'); body.value = '## 认证\n主人手写'; await body.fire('input')
    await h.find('✨ 生成逐条增量建议').fire()
    const cards = h.all().filter((entry) => entry.className === 'mv-plan-suggestion')
    cards[1].children[0].children[0].checked = false
    cards[1].children[2].value = '未采纳但已编辑 B'
    await h.find('✓ 采纳勾选并写入正文').fire()
    assert.ok(body.value.includes('主人手写'))
    assert.ok(body.value.includes('新增 A'))
    assert.ok(!body.value.includes('新增 B'))
    assert.equal(h.input('建议内容').value, '未采纳但已编辑 B')
    assert.equal(h.all().find((entry) => entry.className === 'mv-plan-suggestion')!.children[0].children[0].checked, false)
    assert.equal(h.getTree().mainPlan, undefined)
  })
  test('保存冲突保留打字，用户明确覆盖时先读最新 revision 再提交', async () => {
    const h = harness('ui-conflict'); h.openEditor()
    const body = h.input('主线 Markdown 方案正文'); body.value = '我正在打的正文'; await body.fire('input')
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
  test('保存后无缝进入执行选材，默认带正文、不带自动汇总，确认发送禁用自动重试', async () => {
    const h = harness('ui-execution'); h.openEditor()
    const body = h.input('主线 Markdown 方案正文'); body.value = '# 执行蓝图\n实施任务'; await body.fire('input')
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
