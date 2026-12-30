import { assert, describe, test } from 'orca/testing'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { getMainPlanDisplayConclusion, hasMainPlanContent } from './mainPlan.js'
import {
  normalizeCanvasWheel, computeCanvasWheelViewport, isCanvasInputTarget, canNavigateCanvas,
  shouldStartHandPan, getArrowNavigationTarget, getCruiseTargets, getNextCruiseTarget,
  searchCurrentTreeNodes, type NavigationTree
} from './app.js'

const tree: NavigationTree = {
  rootId: 'root',
  nodes: {
    root: { id: 'root', parentId: null, childrenOrder: ['a', 'b', 'c'], title: '主线', status: 'todo' },
    a: { id: 'a', parentId: 'root', childrenOrder: ['a1'], title: 'Cache Strategy', status: 'waiting', conclusion: 'Redis 缓存方案' },
    a1: { id: 'a1', parentId: 'a', childrenOrder: [], title: '验证 TTL', status: 'waiting', lastSaid: '**失效时间**可以配置' },
    b: { id: 'b', parentId: 'root', childrenOrder: [], title: '数据库', status: 'chatting' },
    c: { id: 'c', parentId: 'root', childrenOrder: [], title: '<script>安全</script>', status: 'decided' }
  }
}

function wheel(event: Parameters<typeof computeCanvasWheelViewport>[0]['event']) {
  return computeCanvasWheelViewport({ x: 60, y: -40, scale: 1, event, viewportHeight: 600, anchorX: 320, anchorY: 200 })
}

const inputTarget = { closest: () => ({}) }
const plainTarget = { closest: () => null }

describe('MainView 顺滑手势与零拖动快跳纯逻辑', () => {
  test('普通双轴滚轮按像素平移，不改变缩放', () => {
    assert.deepEqual(wheel({ deltaX: 12.5, deltaY: -7.25 }), { x: 47.5, y: -32.75, scale: 1 })
  })
  test('Shift 仅在没有 deltaX 时把竖轴映射为横轴', () => {
    assert.deepEqual(normalizeCanvasWheel({ deltaY: 10, shiftKey: true }, 600), { dx: 10, dy: 0 })
    assert.deepEqual(normalizeCanvasWheel({ deltaX: 3, deltaY: 10, shiftKey: true }, 600), { dx: 3, dy: 10 })
  })
  test('行模式按 16px，页模式按视口高度换算两轴', () => {
    assert.deepEqual(wheel({ deltaX: 2, deltaY: 3, deltaMode: 1 }), { x: 28, y: -88, scale: 1 })
    assert.deepEqual(wheel({ deltaX: 1, deltaY: -1, deltaMode: 2 }), { x: -540, y: 560, scale: 1 })
  })
  test('Ctrl 和 Meta 均连续缩放，指针锚点的世界坐标严格保持', () => {
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
      const result = wheel({ deltaY: -4.25, ...modifier })
      assert.ok(Math.abs(result.scale - Math.exp(4.25 * 0.008)) < 1e-12)
      assert.ok(Math.abs((320 - result.x) / result.scale - 260) < 1e-10)
      assert.ok(Math.abs((200 - result.y) / result.scale - 240) < 1e-10)
    }
    assert.ok(wheel({ deltaY: -0.1, ctrlKey: true }).scale < wheel({ deltaY: -0.2, ctrlKey: true }).scale)
  })
  test('缩放严守 0.35～2 边界；零 delta 不跳变；Shift 不丢失缩放竖轴', () => {
    assert.equal(wheel({ deltaY: -10000, ctrlKey: true }).scale, 2)
    const small = computeCanvasWheelViewport({ x: 0, y: 0, scale: 0.36, event: { deltaY: 10000, metaKey: true }, viewportHeight: 600, anchorX: 0, anchorY: 0 })
    assert.equal(small.scale, 0.35)
    assert.deepEqual(wheel({ deltaY: 0, ctrlKey: true }), { x: 60, y: -40, scale: 1 })
    assert.equal(wheel({ deltaY: 10, shiftKey: true, ctrlKey: true }).scale, wheel({ deltaY: 10, ctrlKey: true }).scale)
  })
  test('抓手只接管 Space 左键或任意处中键，不接管普通左键及右键', () => {
    assert.equal(shouldStartHandPan({ button: 0, spaceHeld: true }), true)
    assert.equal(shouldStartHandPan({ button: 1, spaceHeld: false }), true)
    assert.equal(shouldStartHandPan({ button: 0, spaceHeld: false }), false)
    assert.equal(shouldStartHandPan({ button: 2, spaceHeld: true }), false)
  })
  test('输入态、contentEditable、弹窗、菜单、快搜、大纲和拖拽态屏蔽漫游', () => {
    assert.equal(isCanvasInputTarget(inputTarget), true)
    assert.equal(isCanvasInputTarget({ isContentEditable: true }), true)
    assert.equal(isCanvasInputTarget(plainTarget), false)
    const base = { viewMode: 'mindmap', target: plainTarget }
    assert.equal(canNavigateCanvas(base), true)
    for (const blocked of [{ target: inputTarget }, { modalOpen: true }, { menuOpen: true }, { locatorOpen: true }, { dragging: true }, { viewMode: 'outline' }]) {
      assert.equal(canNavigateCanvas({ ...base, ...blocked }), false)
    }
  })
  test('方向键按 childrenOrder 上下兄弟、左父节点、右首子节点', () => {
    assert.equal(getArrowNavigationTarget(tree, 'b', 'ArrowUp'), 'a')
    assert.equal(getArrowNavigationTarget(tree, 'b', 'ArrowDown'), 'c')
    assert.equal(getArrowNavigationTarget(tree, 'a1', 'ArrowLeft'), 'a')
    assert.equal(getArrowNavigationTarget(tree, 'a', 'ArrowRight'), 'a1')
  })
  test('无选中先到根；兄弟首尾不越界；叶子、根父节点和空树安全停留', () => {
    for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']) assert.equal(getArrowNavigationTarget(tree, null, key), 'root')
    assert.equal(getArrowNavigationTarget(tree, 'a', 'ArrowUp'), 'a')
    assert.equal(getArrowNavigationTarget(tree, 'c', 'ArrowDown'), 'c')
    assert.equal(getArrowNavigationTarget(tree, 'a1', 'ArrowRight'), 'a1')
    assert.equal(getArrowNavigationTarget(tree, 'root', 'ArrowLeft'), 'root')
    assert.equal(getArrowNavigationTarget(tree, 'root', 'ArrowDown'), 'root')
    assert.equal(getArrowNavigationTarget(null, null, 'ArrowRight'), null)
  })
  test('巡航优先待拍板、深度优先顺序；没有待拍板时回退聊着呢', () => {
    assert.deepEqual(getCruiseTargets(tree), { status: 'waiting', nodeIds: ['a', 'a1'] })
    const settled = { ...tree, nodes: Object.fromEntries(Object.entries(tree.nodes).map(([id, node]) => [id, { ...node, status: node.status === 'waiting' ? 'decided' : node.status }])) }
    assert.deepEqual(getCruiseTargets(settled), { status: 'chatting', nodeIds: ['b'] })
    settled.nodes.b.status = 'decided'
    assert.deepEqual(getCruiseTargets(settled).nodeIds, [])
    assert.deepEqual(getCruiseTargets(null).nodeIds, [])
  })
  test('巡航下一项从当前项之后开始、首尾循环、未命中取首项、空表返回 null', () => {
    assert.equal(getNextCruiseTarget(['a', 'a1'], 'a'), 'a1')
    assert.equal(getNextCruiseTarget(['a', 'a1'], 'a1'), 'a')
    assert.equal(getNextCruiseTarget(['a'], 'b'), 'a')
    assert.equal(getNextCruiseTarget([], null), null)
  })
  test('树内快搜默认 DFS 全部节点，标题/定论/清洗后最新回复均匹配', () => {
    assert.deepEqual(searchCurrentTreeNodes(tree).map(({ node }) => node.id), ['root', 'a', 'a1', 'b', 'c'])
    assert.deepEqual(searchCurrentTreeNodes(tree, 'cache').map(({ node }) => node.id), ['a'])
    assert.deepEqual(searchCurrentTreeNodes(tree, 'redis').map(({ node }) => node.id), ['a'])
    const reply = searchCurrentTreeNodes(tree, '失效时间')[0]
    assert.equal(reply.node.id, 'a1')
    assert.equal(reply.path, '主线 / Cache Strategy')
    assert.ok(reply.snippet.includes('失效时间'))
    assert.ok(!reply.snippet.includes('**'))
  })
  test('模糊匹配忽略大小写、支持多词过滤、无命中为空且不串其他树', () => {
    assert.deepEqual(searchCurrentTreeNodes(tree, 'CStgy redis').map(({ node }) => node.id), ['a'])
    assert.equal(searchCurrentTreeNodes(tree, '别的树独有词').length, 0)
    assert.equal(searchCurrentTreeNodes(null, 'cache').length, 0)
  })
  test('路径遇到坏数据环安全退出，命中片段限长并保留中段匹配', () => {
    const cyclic = { rootId: 'a', nodes: { a: { ...tree.nodes.a, parentId: 'a', childrenOrder: [], conclusion: `${'前'.repeat(200)}目标${'后'.repeat(200)}` } } }
    const result = searchCurrentTreeNodes(cyclic, '目标')[0]
    assert.ok(result.snippet.includes('目标'))
    assert.ok(result.snippet.length <= 102)
    assert.equal(result.path, '主线')
  })
})

// Run the actual event wiring in a minimal DOM; isolate only unrelated inspector rendering.
function interactionHarness() {
  class FakeElement {
    hidden = true
    style: Record<string, unknown> = {}
    dataset: Record<string, string> = {}
    listeners = new Map<string, Function[]>()
    classes = new Set<string>()
    captures = new Set<number>()
    isConnected = true
    value = ''
    scrollLeft = 0
    scrollTop = 0
    clientWidth = 1000
    clientHeight = 600
    classList = {
      add: (...names: string[]) => names.forEach((name) => this.classes.add(name)),
      remove: (...names: string[]) => names.forEach((name) => this.classes.delete(name)),
      contains: (name: string) => this.classes.has(name),
      toggle: (name: string, on: boolean) => on ? this.classes.add(name) : this.classes.delete(name)
    }
    addEventListener(name: string, fn: Function) { this.listeners.set(name, [...(this.listeners.get(name) || []), fn]) }
    closest(_selector: string): FakeElement | null { return null }
    contains(target: unknown) { return target === this }
    querySelector() { return null }
    querySelectorAll() { return [] }
    getAttribute() { return null }
    setAttribute() {}
    removeAttribute() {}
    getBoundingClientRect() { return { left: 0, top: 0, right: 1000, bottom: 600, width: 1000, height: 600 } }
    setPointerCapture(id: number) { this.captures.add(id) }
    hasPointerCapture(id: number) { return this.captures.has(id) }
    releasePointerCapture(id: number) { this.captures.delete(id) }
    focus() { doc.activeElement = this }
    blur() { doc.activeElement = doc.body }
    append() {}
    appendChild() {}
  }
  const elements = new Map<string, FakeElement>()
  const el = (id: string) => { if (!elements.has(id)) elements.set(id, new FakeElement()); return elements.get(id)! }
  const doc = Object.assign(new FakeElement(), {
    getElementById: el, body: new FakeElement(), activeElement: new FakeElement(), visibilityState: 'visible',
    createElement: () => new FakeElement(), elementsFromPoint: () => []
  })
  const cancelled: number[] = []
  let timerId = 0
  const win = Object.assign(new FakeElement(), {
    location: { search: '' }, innerWidth: 1000, innerHeight: 600,
    setTimeout: () => ++timerId, clearTimeout: (id: number) => cancelled.push(id),
    requestAnimationFrame: () => ++timerId, cancelAnimationFrame: (id: number) => cancelled.push(id),
    matchMedia: () => ({ matches: false })
  })
  const source = readFileSync(new URL('./app.js', import.meta.url), 'utf8')
    .replace(/^import .*\n/gm, '')
    .replace(/^export /gm, '')
    .replace('  void init()', '')
  const harness = runInNewContext(`${source}\nrenderInspector = () => {};\nwireEvents();\n({ state, canvas, dragReparent, nodeLocator, get focusTimer() { return canvasFocusDelayTimer }, get adjusted() { return userAdjustedViewport }, get space() { return spaceHeld }, arm() { canvasFocusDelayTimer = window.setTimeout(() => {}, 120); canvasPanAnimRaf = window.requestAnimationFrame(() => {}) } })`, {
    window: win, document: doc, URLSearchParams, Element: FakeElement, CSS: { escape: (s: string) => s },
    formatReplyPreviewInline: (s: string) => s, renderReplyPreviewHtml: (s: string) => s,
    getMainPlanDisplayConclusion, hasMainPlanContent
  })
  harness.state.trees = JSON.parse(JSON.stringify([{ ...tree, id: 't', merges: [] }]))
  harness.state.activeTreeId = 't'
  harness.state.layouts.t = { nodes: Object.values(tree.nodes).map((node, index) => ({ id: node.id, x: 800 + index * 300, y: 700, width: 250, height: 110 })) }
  const fire = (target: FakeElement, name: string, props: Record<string, unknown> = {}) => {
    const event = { target: doc.body, code: '', key: '', button: 0, pointerId: 1, clientX: 10, clientY: 20,
      deltaX: 0, deltaY: 0, deltaMode: 0, prevented: false, stopped: false,
      preventDefault() { this.prevented = true }, stopImmediatePropagation() { this.stopped = true },
      ...props }
    for (const fn of target.listeners.get(name) || []) fn(event)
    return event
  }
  return { harness, win, doc, el, fire, cancelled, FakeElement }
}

describe('MainView 实际事件接线（本地模拟 DOM）', () => {
  test('滚轮立即取消延迟聚焦与动画、设置手动交权并双轴平移', () => {
    const { harness: h, el, fire, cancelled } = interactionHarness()
    h.arm()
    const event = fire(el('mindmap-viewport'), 'wheel', { deltaX: 12, deltaY: 30 })
    assert.equal(event.prevented, true)
    assert.equal(cancelled.length, 2)
    assert.equal(h.adjusted, true)
    assert.equal(h.canvas.x, 28)
    assert.equal(h.canvas.y, 10)
    assert.equal(h.canvas.scale, 1)
  })
  test('中键与 Space 左键在卡片按钮上优先平移，不启动换父、不触发点击', () => {
    for (const space of [true, false]) {
      const { harness: h, win, el, fire, FakeElement } = interactionHarness()
      if (space) assert.equal(fire(win, 'keydown', { code: 'Space', key: ' ' }).prevented, true)
      const button = new FakeElement()
      button.closest = () => button
      const down = fire(el('mindmap-viewport'), 'pointerdown', { target: button, button: space ? 0 : 1 })
      assert.equal(down.prevented, true)
      assert.equal(h.canvas.panning, true)
      assert.equal(h.dragReparent.phase, 'idle')
      const click = fire(el('mindmap-viewport'), 'click', { target: button })
      assert.equal(click.stopped, true)
      assert.equal(h.adjusted, true)
    }
  })
  test('普通子卡左键仍是 pending 换父，原单击与双击缓冲不被抓手抢走', () => {
    const { harness: h, el, fire, FakeElement } = interactionHarness()
    const card = new FakeElement()
    card.dataset.nodeId = 'a'
    card.closest = (selector) => selector.includes('.mv-node-card') ? card : null
    fire(el('mindmap-viewport'), 'pointerdown', { target: card })
    assert.equal(h.dragReparent.phase, 'pending')
    assert.equal(h.canvas.panning, false)
  })
  test('普通根卡单击不被视口 pointer capture 重定向，保留选中与双击入口', () => {
    const { harness: h, el, fire, FakeElement } = interactionHarness()
    const card = new FakeElement()
    card.dataset.nodeId = 'root'
    card.classes.add('is-root')
    card.closest = (selector) => selector.includes('.mv-node-card') ? card : null
    fire(el('mindmap-viewport'), 'pointerdown', { target: card })
    assert.equal(h.canvas.panning, true)
    assert.equal(el('mindmap-viewport').captures.size, 0)
    assert.equal(h.dragReparent.phase, 'idle')
  })
  test('Space 松开时拖拽维持抓手，pointerup 归位；异指针不干扰', () => {
    const { harness: h, win, el, fire } = interactionHarness()
    fire(win, 'keydown', { code: 'Space', key: ' ' })
    fire(el('mindmap-viewport'), 'pointerdown')
    fire(win, 'keyup', { code: 'Space' })
    assert.equal(h.space, false)
    assert.equal(el('mindmap-viewport').classes.has('is-hand-tool'), true)
    fire(win, 'pointermove', { pointerId: 2, clientX: 80 })
    assert.equal(h.canvas.x, 40)
    fire(win, 'pointerup', { pointerId: 2 })
    assert.equal(h.canvas.panning, true)
    fire(win, 'pointerup')
    assert.equal(h.canvas.panning, false)
    assert.equal(el('mindmap-viewport').classes.has('is-hand-tool'), false)
    assert.equal(fire(el('mindmap-viewport'), 'click').stopped, true)
  })
  test('blur、隐藏、pointercancel 与丢失捕获安全结束拖拽', () => {
    for (const termination of ['blur', 'visibilitychange', 'pointercancel', 'lostpointercapture']) {
      const { harness: h, win, doc, el, fire } = interactionHarness()
      fire(win, 'keydown', { code: 'Space', key: ' ' })
      fire(el('mindmap-viewport'), 'pointerdown')
      if (termination === 'visibilitychange') { doc.visibilityState = 'hidden'; fire(doc, termination) }
      else fire(termination === 'lostpointercapture' ? el('mindmap-viewport') : win, termination)
      assert.equal(h.canvas.panning, false)
      assert.equal(el('mindmap-viewport').classes.has('is-panning'), false)
    }
  })
  test('平移中叠加 wheel 后继续指针拖动不回跳', () => {
    const { harness: h, win, el, fire } = interactionHarness()
    fire(el('mindmap-viewport'), 'pointerdown', { button: 1 })
    fire(win, 'pointermove', { clientX: 20, clientY: 30 })
    fire(el('mindmap-viewport'), 'wheel', { deltaY: 40 })
    fire(win, 'pointermove', { clientX: 30, clientY: 40 })
    assert.equal(h.canvas.x, 60)
    assert.equal(h.canvas.y, 20)
  })
  test('方向键真正选中目标并零延迟启动聚焦，输入态不抢键', () => {
    const { harness: h, win, fire } = interactionHarness()
    h.state.selectedNodeId = 'b'
    assert.equal(fire(win, 'keydown', { key: 'ArrowUp' }).prevented, true)
    assert.equal(h.state.selectedNodeId, 'a')
    assert.equal(h.adjusted, true)
    assert.equal(h.focusTimer, null)
    assert.equal(fire(win, 'keydown', { key: 'ArrowDown', target: inputTarget }).prevented, false)
    assert.equal(h.state.selectedNodeId, 'a')
  })
  test('巡航按钮真实接线按待拍板列表循环且不延迟聚焦', () => {
    const { harness: h, el, fire } = interactionHarness()
    h.state.selectedNodeId = 'b'
    for (const expected of ['a', 'a1', 'a']) {
      fire(el('btn-cruise'), 'click')
      assert.equal(h.state.selectedNodeId, expected)
      assert.equal(h.focusTimer, null)
    }
    h.state.trees[0].nodes.a.status = 'decided'
    h.state.trees[0].nodes.a1.status = 'decided'
    fire(el('btn-cruise'), 'click')
    assert.equal(h.state.selectedNodeId, 'b')
  })
  test('Ctrl/Meta+K 与图标入口都打开当前树定位，模态不抢快捷键', () => {
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
      const { harness: h, win, el, fire } = interactionHarness()
      assert.equal(fire(win, 'keydown', { key: 'k', ...modifier }).prevented, true)
      assert.equal(el('node-locator-backdrop').hidden, false)
      assert.equal(h.nodeLocator.results.length, 5)
      assert.equal(h.nodeLocator.treeId, 't')
    }
    const { win, el, fire } = interactionHarness()
    el('modal-backdrop').hidden = false
    assert.equal(fire(win, 'keydown', { key: 'k', ctrlKey: true }).prevented, false)
    assert.equal(el('node-locator-backdrop').hidden, true)
    el('modal-backdrop').hidden = true
    fire(el('btn-node-locator'), 'click')
    assert.equal(el('node-locator-backdrop').hidden, false)
  })
  test('快搜上下高亮、即时过滤、Enter 关闭并零延迟定位', () => {
    const { harness: h, win, el, fire } = interactionHarness()
    fire(el('btn-node-locator'), 'click')
    fire(win, 'keydown', { key: 'ArrowUp' })
    assert.equal(h.nodeLocator.index, 0)
    fire(win, 'keydown', { key: 'ArrowDown' })
    assert.equal(h.nodeLocator.index, 1)
    el('node-locator-input').value = 'Redis'
    fire(el('node-locator-input'), 'input')
    assert.equal(h.nodeLocator.results.length, 1)
    assert.equal(h.nodeLocator.results[0].node.id, 'a')
    fire(win, 'keydown', { key: 'Enter' })
    assert.equal(el('node-locator-backdrop').hidden, true)
    assert.equal(h.state.selectedNodeId, 'a')
    assert.equal(h.focusTimer, null)
  })
  test('快搜 Esc 与点外关闭恢复焦点，Tab 保持浮层焦点，空结果 Enter 不误选', () => {
    const { harness: h, win, doc, el, fire } = interactionHarness()
    const previous = el('btn-node-locator')
    doc.activeElement = previous
    fire(previous, 'click')
    assert.equal(fire(win, 'keydown', { key: 'Tab' }).prevented, true)
    assert.equal(doc.activeElement, el('node-locator-input'))
    el('node-locator-input').value = '不存在'
    fire(el('node-locator-input'), 'input')
    fire(win, 'keydown', { key: 'Enter' })
    assert.equal(h.state.selectedNodeId, null)
    assert.equal(el('node-locator-backdrop').hidden, false)
    fire(win, 'keydown', { key: 'Escape' })
    assert.equal(doc.activeElement, previous)
    fire(previous, 'click')
    fire(el('node-locator-backdrop'), 'pointerdown', { target: el('node-locator-backdrop') })
    assert.equal(el('node-locator-backdrop').hidden, true)
    assert.equal(doc.activeElement, previous)
  })
  test('点击画布温和清除详情输入焦点，普通输入 Space 与方向键不劫持', () => {
    const { harness: h, doc, win, el, fire } = interactionHarness()
    const input = el('insp-title')
    input.closest = () => input
    el('inspector').contains = (target) => target === input
    doc.activeElement = input
    fire(el('mindmap-viewport'), 'pointerdown')
    assert.equal(doc.activeElement, doc.body)
    fire(win, 'pointerup')
    assert.equal(fire(win, 'keydown', { code: 'Space', key: ' ', target: input }).prevented, false)
    assert.equal(h.space, false)
  })
  test('换父拖拽期间 wheel 平移并按原拖拽指针刷新幽灵及落点计算', () => {
    const { harness: h, doc, el, fire, FakeElement } = interactionHarness()
    const hits: number[][] = []
    doc.elementsFromPoint = ((x: number, y: number) => { hits.push([x, y]); return [] }) as typeof doc.elementsFromPoint
    Object.assign(h.dragReparent, { phase: 'dragging', pointerId: 1, viewMode: 'mindmap', treeId: 't', nodeId: 'a', lastClientX: 80, lastClientY: 100, ghostEl: new FakeElement(), ghostSubEl: new FakeElement() })
    fire(el('mindmap-viewport'), 'wheel', { deltaY: 30, clientX: 300, clientY: 200 })
    assert.equal(h.canvas.y, 10)
    assert.deepEqual(hits, [[80, 100]])
    assert.equal(h.dragReparent.ghostEl.style.transform, 'translate3d(94px, 114px, 0)')
    assert.equal(h.dragReparent.phase, 'dragging')
  })
  test('wheel 不拦截快搜、模态、大纲；监听只挂在导图视口', () => {
    const { el, fire, win, doc, harness: h } = interactionHarness()
    assert.equal(win.listeners.has('wheel'), false)
    assert.equal(doc.listeners.has('wheel'), false)
    for (const id of ['node-locator-backdrop', 'modal-backdrop']) {
      el(id).hidden = false
      assert.equal(fire(el('mindmap-viewport'), 'wheel', { deltaY: 50 }).prevented, false)
      el(id).hidden = true
    }
    h.state.prefs.viewMode = 'outline'
    assert.equal(fire(el('mindmap-viewport'), 'wheel', { deltaY: 50 }).prevented, false)
  })
})
