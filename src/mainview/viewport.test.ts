import { assert, describe, test } from 'orca/testing'
import {
  NODE_FOCUS_CONVERGE_SCALE,
  NODE_FOCUS_MAX_COMFORT_SCALE,
  NODE_FOCUS_MIN_READABLE_SCALE,
  NODE_FOCUS_PREFERRED_SCALE,
  VIEWPORT_PAN_MARGIN_PX,
  computeNodeFocusViewport,
  computeViewportAdjustment,
  resolveAddedNodeIds,
  shouldAutoFitOnSwitchToMindmap,
  shouldAutoFitViewportOnResize
} from './app.js'

describe('MainView 画布视角保持、父节点防跳动补偿与按需最小轻平移', () => {
  test('高倍放大（1.8x）新增单节点在视口安全区内：严格保持 scale、稳住父节点屏幕坐标且不额外平移', () => {
    const scale = 1.8
    const canvasX = 60
    const canvasY = 120
    const prevAnchorPos = { x: 40, y: 180 }
    // Tree reflow pushes parent down by +45px after adding a sibling child
    const nextAnchorPos = { x: 40, y: 225 }
    const prevParentScreenY = canvasY + prevAnchorPos.y * scale

    // New child sits comfortably inside 1200x760 viewport after compensation (right = 60 + 560*1.8 = 1068 <= 1160)
    const newNode = { id: 'n-new', x: 340, y: 210, w: 220, h: 110 }

    const res = computeViewportAdjustment({
      canvasX,
      canvasY,
      scale,
      viewportWidth: 1200,
      viewportHeight: 760,
      prevAnchorPos,
      nextAnchorPos,
      newNodeRects: [newNode],
      mode: 'add'
    })

    assert.equal(res.scale, 1.8)
    assert.equal(res.panX, 0)
    assert.equal(res.panY, 0)
    assert.equal(res.shouldAnimate, false)
    assert.equal(res.targetX, res.compensatedX)
    assert.equal(res.targetY, res.compensatedY)

    const nextParentScreenY = res.targetY + nextAnchorPos.y * res.scale
    assert.ok(
      Math.abs(nextParentScreenY - prevParentScreenY) <= 1,
      `父节点屏幕 Y 坐标应保持稳定：原 ${prevParentScreenY}，现 ${nextParentScreenY}`
    )
  })

  test('高倍放大（1.8x）新增单节点越界：严格保持 scale 不变，仅平移最小必要距离露出新节点', () => {
    const scale = 1.8
    const viewportWidth = 960
    const viewportHeight = 640
    const margin = VIEWPORT_PAN_MARGIN_PX
    const prevAnchorPos = { x: 40, y: 120 }
    const nextAnchorPos = { x: 40, y: 180 }
    // New node extends past both right and bottom edges at 1.8x
    const newNode = { id: 'n-far', x: 420, y: 390, w: 252, h: 130 }

    const res = computeViewportAdjustment({
      canvasX: 40,
      canvasY: 80,
      scale,
      viewportWidth,
      viewportHeight,
      prevAnchorPos,
      nextAnchorPos,
      newNodeRects: [newNode],
      mode: 'add',
      margin
    })

    assert.equal(res.scale, 1.8)
    assert.equal(res.shouldAnimate, true)
    assert.ok(res.panX < 0, '右侧越界应向左平移')
    assert.ok(res.panY < 0, '底部越界应向上平移')

    const left = res.targetX + newNode.x * scale
    const right = res.targetX + (newNode.x + newNode.w) * scale
    const top = res.targetY + newNode.y * scale
    const bottom = res.targetY + (newNode.y + newNode.h) * scale

    // Right & bottom edges land right on the safe boundary (minimal shift, not over-panning)
    assert.ok(Math.abs(right - (viewportWidth - margin)) <= 1)
    assert.ok(Math.abs(bottom - (viewportHeight - margin)) <= 1)
    assert.ok(left >= margin - 1)
    assert.ok(top >= margin - 1)
  })

  test('极高倍放大（2.0x）新增 A/B 双节点且视口装不下两张卡总高度：严禁缩小 scale，优先完整露出第一张新卡', () => {
    const scale = 2.0
    const viewportWidth = 960
    const viewportHeight = 520 // safeH = 520 - 80 = 440px
    const margin = 40
    // Two stacked A/B cards: each 150px high + 40px gap => union height 340 * 2.0 = 680px > 440px!
    // First card A height = 150 * 2.0 = 300px <= 440px (fits completely).
    const cardA = { id: 'n-a', x: 380, y: 260, w: 252, h: 150 }
    const cardB = { id: 'n-b', x: 380, y: 450, w: 252, h: 150 }

    const res = computeViewportAdjustment({
      canvasX: 20,
      canvasY: 40,
      scale,
      viewportWidth,
      viewportHeight,
      prevAnchorPos: { x: 40, y: 200 },
      nextAnchorPos: { x: 40, y: 310 },
      newNodeRects: [cardA, cardB],
      mode: 'add',
      margin
    })

    assert.equal(res.scale, 2.0)
    assert.equal(res.shouldAnimate, true)

    const aLeft = res.targetX + cardA.x * scale
    const aRight = res.targetX + (cardA.x + cardA.w) * scale
    const aTop = res.targetY + cardA.y * scale
    const aBottom = res.targetY + (cardA.y + cardA.h) * scale

    assert.ok(aLeft >= margin - 1 && aRight <= viewportWidth - margin + 1, 'A 卡水平方向完整可见')
    assert.ok(aTop >= margin - 1 && aBottom <= viewportHeight - margin + 1, 'A 卡垂直方向完整可见')
  })

  test('极窄/极端放大下单张新卡仍超出安全区：严禁缩小 scale，首张卡左上角对齐安全区起点', () => {
    const scale = 2.0
    const viewportWidth = 420 // padX = min(40, floor(420*0.12)) = 40, safeW = 340 < 252*2=504
    const viewportHeight = 260 // padY = min(40, floor(260*0.12)) = 31, safeH = 198 < 140*2=280
    const card = { id: 'n-big', x: 400, y: 300, w: 252, h: 140 }

    const res = computeViewportAdjustment({
      canvasX: 0,
      canvasY: 0,
      scale,
      viewportWidth,
      viewportHeight,
      newNodeRects: [card],
      mode: 'add',
      margin: 40
    })

    assert.equal(res.scale, 2.0)
    assert.ok(Math.abs(res.targetX + card.x * scale - 40) <= 1)
    assert.ok(Math.abs(res.targetY + card.y * scale - 31) <= 1)
  })

  test('缩小比例（0.5x）新增节点与批量拆叉：严格保持 0.5x 并按需联合露出全部新节点', () => {
    const scale = 0.5
    const viewportWidth = 800
    const viewportHeight = 560
    const batchNodes = [
      { id: 'b1', x: 380, y: 40, w: 252, h: 120 },
      { id: 'b2', x: 380, y: 200, w: 252, h: 120 },
      { id: 'b3', x: 380, y: 360, w: 252, h: 120 }
    ]

    // Place canvas off-left so all 3 batch nodes sit past the right edge
    const res = computeViewportAdjustment({
      canvasX: 520,
      canvasY: 80,
      scale,
      viewportWidth,
      viewportHeight,
      prevAnchorPos: { x: 40, y: 120 },
      nextAnchorPos: { x: 40, y: 200 },
      newNodeRects: batchNodes,
      mode: 'add',
      margin: 40
    })

    assert.equal(res.scale, 0.5)
    assert.equal(res.shouldAnimate, true)
    // All 3 nodes fit easily at 0.5x (union height 440 * 0.5 = 220px <= 480px)
    const unionRight = res.targetX + (380 + 252) * scale
    const unionTop = res.targetY + 40 * scale
    const unionBottom = res.targetY + (360 + 120) * scale
    assert.ok(unionRight <= viewportWidth - 40 + 1)
    assert.ok(unionTop >= 40 - 1)
    assert.ok(unionBottom <= viewportHeight - 40 + 1)
  })

  test('删除节点后：严格保持 scale 不变，对原父节点做防跳动补偿且不触发额外平移', () => {
    const scale = 1.6
    const canvasX = 120
    const canvasY = -80
    const prevAnchorPos = { x: 40, y: 320 }
    // Removing a child shrinks subtree so parent shifts upward by -70px
    const nextAnchorPos = { x: 40, y: 250 }
    const prevParentScreenY = canvasY + prevAnchorPos.y * scale

    const res = computeViewportAdjustment({
      canvasX,
      canvasY,
      scale,
      viewportWidth: 960,
      viewportHeight: 640,
      prevAnchorPos,
      nextAnchorPos,
      newNodeRects: [],
      mode: 'delete'
    })

    assert.equal(res.scale, 1.6)
    assert.equal(res.panX, 0)
    assert.equal(res.panY, 0)
    assert.equal(res.shouldAnimate, false)
    assert.equal(res.targetY + nextAnchorPos.y * scale, prevParentScreenY)
  })

  test('resolveAddedNodeIds 保持显式新增顺序并兜底补齐差集新节点', () => {
    const ids = resolveAddedNodeIds({
      prevNodeIds: new Set(['root', 'n1']),
      currentNodeIds: ['root', 'n1', 'n-b', 'n-a', 'n-c'],
      explicitNewNodeIds: ['n-a', 'n-b']
    })
    assert.deepEqual(ids, ['n-a', 'n-b', 'n-c'])

    const fallback = resolveAddedNodeIds({
      prevNodeIds: ['root', 'n1'],
      currentNodeIds: ['root', 'n1', 'n2', 'n3']
    })
    assert.deepEqual(fallback, ['n2', 'n3'])
  })

  test('ResizeObserver 与切回导图判定：仅首次未初始化时适配，开关右侧栏与已初始化树切回导图绝不重置缩放', () => {
    // Initial mount: viewport transitions from 0 -> non-zero, tree not initialized yet => allow auto-fit
    assert.equal(
      shouldAutoFitViewportOnResize({
        viewMode: 'mindmap',
        activeTreeId: 'tree-1',
        viewportInitializedTreeId: null,
        userAdjustedViewport: false,
        viewportWidth: 960,
        viewportHeight: 640
      }),
      true
    )

    // Hidden / zero-sized viewport => never consume auto-fit
    assert.equal(
      shouldAutoFitViewportOnResize({
        viewMode: 'mindmap',
        activeTreeId: 'tree-1',
        viewportInitializedTreeId: null,
        userAdjustedViewport: false,
        viewportWidth: 0,
        viewportHeight: 640
      }),
      false
    )

    // After first fit completes, toggling inspector drawer fires ResizeObserver even when userAdjustedViewport=false
    assert.equal(
      shouldAutoFitViewportOnResize({
        viewMode: 'mindmap',
        activeTreeId: 'tree-1',
        viewportInitializedTreeId: 'tree-1',
        userAdjustedViewport: false,
        viewportWidth: 1280,
        viewportHeight: 640
      }),
      false
    )

    // Outline view resize => never auto-fit
    assert.equal(
      shouldAutoFitViewportOnResize({
        viewMode: 'outline',
        activeTreeId: 'tree-1',
        viewportInitializedTreeId: null,
        userAdjustedViewport: false,
        viewportWidth: 960,
        viewportHeight: 640
      }),
      false
    )

    // Switching back from outline to mindmap:
    // - Already initialized tree => keep user zoom & position (false)
    assert.equal(
      shouldAutoFitOnSwitchToMindmap({
        activeTreeId: 'tree-1',
        viewportInitializedTreeId: 'tree-1'
      }),
      false
    )
    // - Never initialized tree (e.g. app opened directly in outline mode) => initial fit (true)
    assert.equal(
      shouldAutoFitOnSwitchToMindmap({
        activeTreeId: 'tree-1',
        viewportInitializedTreeId: null
      }),
      true
    )
    // - Switched to another tree while in outline mode => initial fit for new tree (true)
    assert.equal(
      shouldAutoFitOnSwitchToMindmap({
        activeTreeId: 'tree-2',
        viewportInitializedTreeId: 'tree-1'
      }),
      true
    )
  })
})

describe('MainView 点击节点自动聚焦（可读下限、右侧面板避让与多缩放态策略）', () => {
  test('全局缩览态（0.42x）点击节点：自动拉升到清晰可读尺寸并居中展示直接父/子节点上下文', () => {
    const parentRect = { id: 'root', x: 40, y: 240, w: 268, h: 120 }
    const nodeRect = { id: 'n1', x: 388, y: 240, w: 252, h: 130 }
    const childRects = [
      { id: 'c1', x: 720, y: 160, w: 252, h: 120 },
      { id: 'c2', x: 720, y: 310, w: 252, h: 120 }
    ]

    // 1440px window minus 356px right inspector drawer => 1084px net visible canvas width
    const res = computeNodeFocusViewport({
      canvasX: 60,
      canvasY: 80,
      scale: 0.42,
      viewportWidth: 1084,
      viewportHeight: 820,
      nodeRect,
      parentRect,
      childRects
    })

    assert.equal(res.shouldAnimate, true)
    assert.equal(res.scaleChanged, true)
    assert.ok(
      res.targetScale >= NODE_FOCUS_MIN_READABLE_SCALE &&
        res.targetScale <= NODE_FOCUS_PREFERRED_SCALE,
      `目标缩放应在 [${NODE_FOCUS_MIN_READABLE_SCALE}, ${NODE_FOCUS_PREFERRED_SCALE}] 内，实际 ${res.targetScale}`
    )

    const nodeScreenCenterX = res.targetX + (nodeRect.x + nodeRect.w / 2) * res.targetScale
    const nodeScreenCenterY = res.targetY + (nodeRect.y + nodeRect.h / 2) * res.targetScale
    assert.ok(Math.abs(nodeScreenCenterX - 1084 / 2) <= 1, '节点水平居中于左侧可见画布')
    assert.ok(Math.abs(nodeScreenCenterY - 820 / 2) <= 1, '节点垂直居中于可见画布')

    // Immediate parent and children are visible around the focused node
    const parentScreenRight = res.targetX + (parentRect.x + parentRect.w) * res.targetScale
    const childScreenLeft = res.targetX + childRects[0].x * res.targetScale
    assert.ok(parentScreenRight > 0, '直接父节点在左侧可见')
    assert.ok(childScreenLeft < 1084, '直接子节点在右侧可见')
  })

  test('节点下挂 15 个子节点且画布较窄时：严守清晰可读下限，绝不为了装下全部子节点压小缩放', () => {
    const parentRect = { id: 'root', x: 40, y: 1200, w: 268, h: 120 }
    const nodeRect = { id: 'hub', x: 388, y: 1200, w: 252, h: 140 }
    const manyChildren = Array.from({ length: 15 }, (_, idx) => ({
      id: `child-${idx}`,
      x: 720,
      y: 40 + idx * 170,
      w: 252,
      h: 136
    }))

    const res = computeNodeFocusViewport({
      canvasX: 20,
      canvasY: 20,
      scale: 0.42,
      viewportWidth: 680,
      viewportHeight: 540,
      nodeRect,
      parentRect,
      childRects: manyChildren
    })

    assert.equal(res.targetScale, NODE_FOCUS_MIN_READABLE_SCALE)
    assert.equal(res.shouldAnimate, true)
    assert.equal(res.scaleChanged, true)

    const nodeLeft = res.targetX + nodeRect.x * res.targetScale
    const nodeRight = res.targetX + (nodeRect.x + nodeRect.w) * res.targetScale
    assert.ok(nodeLeft > 0 && nodeRight < 680, '当前节点自身完整清晰落在可见区内')
  })

  test('扣除右侧详情面板遮挡（rightOcclusionPx=356）：节点稳落在左侧有效可视区中央且绝不被盖住', () => {
    const nodeRect = { id: 'n-right', x: 880, y: 300, w: 252, h: 130 }
    const totalWidth = 1280
    const drawerWidth = 356
    const effectiveWidth = totalWidth - drawerWidth // 924px

    const res = computeNodeFocusViewport({
      canvasX: 40,
      canvasY: 40,
      scale: 0.55,
      viewportWidth: totalWidth,
      viewportHeight: 720,
      rightOcclusionPx: drawerWidth,
      nodeRect
    })

    assert.equal(res.effectiveWidth, effectiveWidth)
    assert.ok(res.targetScale >= NODE_FOCUS_MIN_READABLE_SCALE)

    const screenLeft = res.targetX + nodeRect.x * res.targetScale
    const screenRight = res.targetX + (nodeRect.x + nodeRect.w) * res.targetScale
    const screenCenterX = (screenLeft + screenRight) / 2

    assert.ok(Math.abs(screenCenterX - effectiveWidth / 2) <= 1, '居中于扣除侧栏后的左侧可见区')
    assert.ok(screenRight < effectiveWidth - 20, '右边缘严格远离右侧详情面板，无任何遮挡')
    assert.ok(screenLeft > 20, '左边缘完整可见')
  })

  test('画布已在舒适可读区间（0.9x ~ 1.35x）内点击节点：严格保持原缩放不乱跳，仅平滑居中', () => {
    const nodeRect = { id: 'n2', x: 720, y: 480, w: 252, h: 128 }
    for (const currentScale of [NODE_FOCUS_MIN_READABLE_SCALE, 1.0, 1.2, NODE_FOCUS_MAX_COMFORT_SCALE]) {
      const res = computeNodeFocusViewport({
        canvasX: 40,
        canvasY: 40,
        scale: currentScale,
        viewportWidth: 960,
        viewportHeight: 680,
        nodeRect
      })
      assert.equal(res.targetScale, currentScale, `scale=${currentScale} 应保持不变`)
      assert.equal(res.scaleChanged, false)
      assert.equal(res.shouldAnimate, true)
      const centerX = res.targetX + (nodeRect.x + nodeRect.w / 2) * res.targetScale
      const centerY = res.targetY + (nodeRect.y + nodeRect.h / 2) * res.targetScale
      assert.ok(Math.abs(centerX - 480) <= 1)
      assert.ok(Math.abs(centerY - 340) <= 1)
    }
  })

  test('画布放大过大（1.8x / 2.0x）看不到周边时点击节点：温和收敛至舒适可读尺寸（1.15x）并居中', () => {
    const nodeRect = { id: 'n-zoomed', x: 388, y: 260, w: 252, h: 130 }
    const res = computeNodeFocusViewport({
      canvasX: -620,
      canvasY: -380,
      scale: 1.9,
      viewportWidth: 960,
      viewportHeight: 680,
      nodeRect
    })

    assert.equal(res.targetScale, NODE_FOCUS_CONVERGE_SCALE)
    assert.equal(res.scaleChanged, true)
    assert.equal(res.shouldAnimate, true)
    const centerX = res.targetX + (nodeRect.x + nodeRect.w / 2) * res.targetScale
    assert.ok(Math.abs(centerX - 480) <= 1)
  })

  test('节点已处于舒适缩放且已居中时重复点击：不产生多余动画抖动', () => {
    const nodeRect = { id: 'n-centered', x: 388, y: 260, w: 252, h: 130 }
    const scale = 1.0
    const canvasX = Math.round(480 - (nodeRect.x + nodeRect.w / 2) * scale)
    const canvasY = Math.round(340 - (nodeRect.y + nodeRect.h / 2) * scale)

    const res = computeNodeFocusViewport({
      canvasX,
      canvasY,
      scale,
      viewportWidth: 960,
      viewportHeight: 680,
      nodeRect
    })

    assert.equal(res.targetScale, 1.0)
    assert.equal(res.scaleChanged, false)
    assert.equal(res.shouldAnimate, false)
  })

  test('0 尺寸或全遮挡边界：安全退回当前视角且不崩溃', () => {
    const res = computeNodeFocusViewport({
      canvasX: 40,
      canvasY: 60,
      scale: 0.8,
      viewportWidth: 300,
      viewportHeight: 500,
      rightOcclusionPx: 356,
      nodeRect: { id: 'n1', x: 100, y: 100, w: 252, h: 120 }
    })

    assert.equal(res.effectiveWidth, 0)
    assert.equal(res.shouldAnimate, false)
    assert.equal(res.targetX, 40)
    assert.equal(res.targetY, 60)
    assert.equal(res.targetScale, 0.8)
  })
})
