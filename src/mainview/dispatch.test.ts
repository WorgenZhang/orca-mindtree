import { assert, describe, test } from 'orca/testing'
import { addChildNode, createTree, decideNode, markNodeDispatched, rejectNode } from '../core/tree.ts'
import type { MindTree, UserPrefs } from '../core/types.ts'
import { startMainViewServer, type FullStatePayload, type MainViewBackend } from '../server.ts'
import {
  buildDispatchRequestPayload,
  createDispatchModalElements,
  resolveDispatchTarget,
  type DispatchModalDocElementLike,
  type DispatchModalDocumentLike
} from './app.js'

interface FakeElement extends DispatchModalDocElementLike {
  tagName: string
  children: FakeElement[]
}

function createFakeDocument(): DispatchModalDocumentLike {
  return {
    createElement(tag: string): FakeElement {
      const el: FakeElement = {
        tagName: tag.toLowerCase(),
        className: '',
        innerHTML: '',
        textContent: '',
        style: {},
        dataset: {},
        children: [],
        append(...nodes: DispatchModalDocElementLike[]) {
          for (const n of nodes) el.children.push(n as FakeElement)
        },
        appendChild(node: DispatchModalDocElementLike) {
          el.children.push(node as FakeElement)
          return node
        }
      }
      return el
    }
  }
}

function collectElements(root: FakeElement): FakeElement[] {
  const out: FakeElement[] = [root]
  for (const child of root.children) {
    out.push(...collectElements(child))
  }
  return out
}

function serializeTreeText(root: FakeElement): string {
  return collectElements(root)
    .map((el) => `${el.innerHTML}\n${el.textContent ?? ''}`)
    .join('\n')
}

function buildTestTree(): {
  tree: MindTree
  parentId: string
  childAId: string
  childBId: string
  siblingId: string
  dispatchedId: string
  decidedId: string
  rejectedId: string
} {
  let tree = createTree({
    title: '主线方案评审',
    rootBotName: '架构助手',
    now: 1_000
  })

  const parent = addChildNode(tree, tree.rootId, {
    role: 'decision',
    title: '认证架构选型',
    prompt: '评估 JWT 与 Session 方案优劣',
    now: 1_100
  })
  tree = parent.tree

  const childA = addChildNode(tree, parent.node.id, {
    role: 'explore',
    title: '子分叉 A：查清 Token 续期细节',
    now: 1_200
  })
  tree = childA.tree

  const childB = addChildNode(tree, parent.node.id, {
    role: 'implement',
    title: '子分叉 B：补齐中间件单测',
    now: 1_300
  })
  tree = childB.tree

  const sibling = addChildNode(tree, tree.rootId, {
    role: 'explore',
    title: '无关同级分叉：日志存储成本',
    now: 1_400
  })
  tree = sibling.tree

  const dispatched = addChildNode(tree, tree.rootId, {
    role: 'decision',
    title: '已派发分叉',
    now: 1_500
  })
  tree = markNodeDispatched(dispatched.tree, dispatched.node.id, {
    botName: '架构助手',
    chatId: '11111111-1111-4111-8111-111111111111',
    chatTitle: '已派发分叉',
    dispatchedAt: 1_550
  })

  const decided = addChildNode(tree, tree.rootId, {
    role: 'decision',
    title: '已定案分叉',
    now: 1_600
  })
  tree = decideNode(decided.tree, decided.node.id, '采用方案一', 1_650)

  const rejected = addChildNode(tree, tree.rootId, {
    role: 'decision',
    title: '已否决分叉',
    now: 1_700
  })
  tree = rejectNode(rejected.tree, rejected.node.id, '维护成本过高', 1_750)

  return {
    tree,
    parentId: parent.node.id,
    childAId: childA.node.id,
    childBId: childB.node.id,
    siblingId: sibling.node.id,
    dispatchedId: dispatched.node.id,
    decidedId: decided.node.id,
    rejectedId: rejected.node.id
  }
}

describe('当前节点派发：彻底移除目标分叉 / 独立子聊窗选择能力（Item 398）', () => {
  test('resolveDispatchTarget 对叶子节点与带多个待聊子节点的父节点都唯一绑定当前节点本身', () => {
    const { tree, parentId, childAId } = buildTestTree()

    // Parent with multiple pending children must still bind strictly to itself
    const parentRes = resolveDispatchTarget(tree, parentId)
    assert.equal(parentRes.ok, true)
    if (parentRes.ok) {
      assert.equal(parentRes.node.id, parentId)
      assert.deepEqual(parentRes.nodeIds, [parentId])
      assert.equal(parentRes.defaultBotName, '架构助手')
    }

    // Leaf node binds strictly to itself
    const leafRes = resolveDispatchTarget(tree, childAId)
    assert.equal(leafRes.ok, true)
    if (leafRes.ok) {
      assert.equal(leafRes.node.id, childAId)
      assert.deepEqual(leafRes.nodeIds, [childAId])
    }
  })

  test('resolveDispatchTarget 对根节点、已派发节点、已定案/已否决节点与空目标给出明确边界拦截，绝不回退到候选列表', () => {
    const { tree, dispatchedId, decidedId, rejectedId } = buildTestTree()

    const rootRes = resolveDispatchTarget(tree, tree.rootId)
    assert.equal(rootRes.ok, false)
    if (!rootRes.ok) {
      assert.equal(rootRes.reason, 'root')
      assert.match(rootRes.message, /主线根节点/)
    }

    const dispRes = resolveDispatchTarget(tree, dispatchedId)
    assert.equal(dispRes.ok, false)
    if (!dispRes.ok) {
      assert.equal(dispRes.reason, 'already-dispatched')
      assert.match(dispRes.message, /已派发并绑定聊窗/)
    }

    const decRes = resolveDispatchTarget(tree, decidedId)
    assert.equal(decRes.ok, false)
    if (!decRes.ok) {
      assert.equal(decRes.reason, 'decided')
      assert.match(decRes.message, /已锁定定案/)
    }

    const rejRes = resolveDispatchTarget(tree, rejectedId)
    assert.equal(rejRes.ok, false)
    if (!rejRes.ok) {
      assert.equal(rejRes.reason, 'rejected')
      assert.match(rejRes.message, /已否决/)
    }

    const missingRes = resolveDispatchTarget(tree, 'non-existent-id')
    assert.equal(missingRes.ok, false)
    if (!missingRes.ok) {
      assert.equal(missingRes.reason, 'missing')
    }
  })

  test('渲染当前节点派发弹窗时绝不展示目标分叉选择列表或复选框，且仅呈现当前节点信息、目标 Bot 与前情提要预览', () => {
    const { tree, parentId, childAId, childBId, siblingId } = buildTestTree()
    const doc = createFakeDocument()
    const targetNode = tree.nodes[parentId]

    const { wrap, botSelect, previewBox, primaryNode } = createDispatchModalElements(
      doc,
      tree,
      [targetNode],
      tree.rootBotName
    )

    assert.equal(primaryNode.id, parentId)
    assert.equal(botSelect.className, 'mv-select')
    assert.equal(previewBox.className, 'mv-preview-box')

    const allEls = collectElements(wrap as FakeElement)
    const fullText = serializeTreeText(wrap as FakeElement)

    // No branch/sub-chat selection UI, no checkboxes, no batch warning
    assert.equal(
      allEls.some((el) => el.tagName === 'input'),
      false,
      '派发弹窗不得渲染任何复选框/输入框用于选择分支'
    )
    assert.equal(
      allEls.some((el) => el.className.includes('mv-check-card')),
      false,
      '派发弹窗不得渲染 mv-check-card 分叉勾选卡片'
    )
    assert.equal(
      allEls.some((el) => el.className.includes('mv-dispatch-warn')),
      false,
      '派发弹窗不得渲染批量派发告警条'
    )
    assert.ok(!fullText.includes('选择要派发到独立子聊窗的分叉'))
    assert.ok(!fullText.includes('请至少勾选'))
    assert.ok(!fullText.includes('示例首张'))
    assert.ok(!fullText.includes('type="checkbox"'))

    // Must NOT leak sibling or child branches into the current-node dispatch UI
    assert.ok(!fullText.includes(tree.nodes[childAId].title))
    assert.ok(!fullText.includes(tree.nodes[childBId].title))
    assert.ok(!fullText.includes(tree.nodes[siblingId].title))

    // Must show read-only current node card, target bot selector, and context preview
    const targetCards = allEls.filter((el) => el.className === 'mv-dispatch-target-card')
    assert.equal(targetCards.length, 1)
    assert.equal(targetCards[0].dataset.nodeId, parentId)
    assert.ok(fullText.includes('当前派发节点'))
    assert.ok(fullText.includes(targetNode.title))
    assert.ok(targetNode.prompt && fullText.includes(targetNode.prompt))
    assert.ok(fullText.includes('派发目标 Bot'))
    assert.ok(fullText.includes('自动拼接的「前情提要」预览'))
  })

  test('提交派发请求固定仅携带当前节点 ID，且 MainView 静态资源与 /api/dispatch 接口端到端无目标分叉选择区', async () => {
    const { tree, parentId, childAId, childBId } = buildTestTree()

    const payload = buildDispatchRequestPayload(tree, parentId, '架构师Bot')
    assert.equal(payload.ok, true)
    if (!payload.ok) return
    assert.deepEqual(payload.body, {
      treeId: tree.id,
      nodeIds: [parentId],
      targetBotName: '架构师Bot'
    })

    // End-to-end check against real MainViewServer static assets and /api/dispatch route
    let state: FullStatePayload = {
      trees: [tree],
      prefs: { viewMode: 'mindmap', closeChildChatOnDecide: true, activeTreeId: tree.id },
      settings: { closeChildChatOnDecide: true, enableLocalAiAssist: true }
    }
    const dispatchedCalls: Array<{ treeId: string; nodeIds: string[]; targetBotName: string }> = []

    const backend: MainViewBackend = {
      async loadState() {
        return JSON.parse(JSON.stringify(state)) as FullStatePayload
      },
      async saveState(trees: MindTree[], prefs: UserPrefs) {
        state = { ...state, trees, prefs }
        return JSON.parse(JSON.stringify(state)) as FullStatePayload
      },
      async listBots() {
        return [
          { id: 'b1', name: '架构助手', agent: 'claude', chatCount: 2 },
          { id: 'b2', name: '架构师Bot', agent: 'claude', chatCount: 1 }
        ]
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
      async dispatchNodes(treeId, nodeIds, targetBotName) {
        dispatchedCalls.push({ treeId, nodeIds, targetBotName })
        const t = state.trees.find((item) => item.id === treeId)!
        return {
          tree: t,
          results: nodeIds.map((id) => ({
            nodeId: id,
            ok: true,
            botName: targetBotName,
            chatId: '22222222-2222-4222-8222-222222222222',
            chatTitle: t.nodes[id]?.title
          }))
        }
      },
      async refreshChatting() {
        return { tree, trees: state.trees, changedNodeIds: [] }
      },
      async distillConclusion() {
        return { conclusion: '', source: 'heuristic', lastSaid: '' }
      },
      async mergeToMain() {
        return { tree, botName: tree.rootBotName }
      }
    }

    const server = await startMainViewServer(backend)
    try {
      const htmlRes = await fetch(`${server.baseUrl}/?token=${encodeURIComponent(server.token)}`)
      assert.equal(htmlRes.status, 200)
      const html = await htmlRes.text()
      assert.ok(html.includes('id="btn-insp-dispatch"'))
      assert.ok(!html.includes('id="btn-dispatch-current"'))
      assert.ok(!html.includes('id="btn-batch-dispatch"'))
      assert.ok(!html.includes('id="todo-count-badge"'))
      assert.ok(!html.includes('勾选待聊分叉'))

      const jsRes = await fetch(
        `${server.baseUrl}/assets/app.js?token=${encodeURIComponent(server.token)}`
      )
      assert.equal(jsRes.status, 200)
      const jsText = await jsRes.text()
      assert.ok(!jsText.includes('选择要派发到独立子聊窗的分叉'))
      assert.ok(!jsText.includes('请至少勾选一个分叉'))
      assert.ok(!jsText.includes('mv-dispatch-warn'))

      const dispatchRes = await fetch(`${server.baseUrl}/api/dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${server.token}`,
          Origin: server.baseUrl
        },
        body: JSON.stringify(payload.body)
      })
      assert.equal(dispatchRes.status, 200)
      const dispatchJson = (await dispatchRes.json()) as { ok: boolean; results: Array<{ nodeId: string }> }
      assert.equal(dispatchJson.ok, true)
      assert.equal(dispatchedCalls.length, 1)
      assert.deepEqual(dispatchedCalls[0].nodeIds, [parentId])
      assert.equal(dispatchedCalls[0].targetBotName, '架构师Bot')
      assert.ok(!dispatchedCalls[0].nodeIds.includes(childAId))
      assert.ok(!dispatchedCalls[0].nodeIds.includes(childBId))
    } finally {
      await server.close()
    }
  })
})
