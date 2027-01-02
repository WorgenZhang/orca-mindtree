import http from 'node:http'
import { assert, describe, test } from 'orca/testing'
import { buildDemoTrees } from './core/sample.ts'
import {
  DECIDE_CHILDREN_INCOMPLETE_MESSAGE,
  REJECT_CHILDREN_INCOMPLETE_MESSAGE
} from './core/tree.ts'
import type { MindTree, UserPrefs } from './core/types.ts'
import { formatFinalizeCloseToast } from './mainview/app.js'
import {
  selectReusableMindTreeTab,
  startMainViewServer,
  type FullStatePayload,
  type MainViewBackend
} from './server.ts'

function createInMemoryBackend(initialTrees: MindTree[] = []): {
  backend: MainViewBackend
  clientCounts: number[]
  dropRevisionForDowngradeTest: () => void
  setIoDelayMs: (ms: number) => void
} {
  let ioDelayMs = 0
  let state: FullStatePayload = {
    revision: 0,
    trees: [...initialTrees],
    prefs: {
      viewMode: 'mindmap',
      closeChildChatOnDecide: false,
      activeTreeId: initialTrees[0]?.id
    },
    settings: {
      closeChildChatOnDecide: false,
      enableLocalAiAssist: true
    }
  }
  const clientCounts: number[] = []

  const maybeDelay = async () => {
    if (ioDelayMs > 0) {
      await new Promise((r) => setTimeout(r, ioDelayMs))
    }
  }

  const backend: MainViewBackend = {
    async loadState() {
      await maybeDelay()
      return JSON.parse(JSON.stringify(state)) as FullStatePayload
    },
    async saveState(trees: MindTree[], prefs: UserPrefs) {
      await maybeDelay()
      const currentRev = typeof state.revision === 'number' && state.revision >= 0 ? state.revision : 0
      state = {
        ...state,
        revision: currentRev + 1,
        trees: [...trees].sort((a, b) => b.updatedAt - a.updatedAt),
        prefs: { ...prefs }
      }
      return JSON.parse(JSON.stringify(state)) as FullStatePayload
    },
    async listBots() {
      return [{ id: 'b1', name: '架构助手', agent: 'claude', chatCount: 5 }]
    },
    async listChats() {
      return []
    },
    async openChat() {},
    async closeChat() {
      return { closed: true }
    },
    async splitBranches() {
      return {
        candidates: [{ title: '拆解项 A', role: 'decision', prompt: '分析 A' }],
        source: 'heuristic',
        contextPreview: '示例上下文'
      }
    },
    async dispatchNodes(treeId) {
      const tree = state.trees.find((t) => t.id === treeId)!
      return { tree, results: [] }
    },
    async refreshChatting(treeId) {
      const tree = treeId ? state.trees.find((t) => t.id === treeId) : undefined
      return { tree, trees: state.trees, changedNodeIds: [], waitingNodeIds: [], chattingNodeIds: [] }
    },
    async distillConclusion() {
      return { conclusion: '提炼后的定论', source: 'heuristic', lastSaid: '原文' }
    },
    async mergeToMain(treeId) {
      const tree = state.trees.find((t) => t.id === treeId)!
      return { tree, botName: tree.rootBotName }
    },
    onClientCountChange(count) {
      clientCounts.push(count)
    }
  }

  return {
    backend,
    clientCounts,
    dropRevisionForDowngradeTest() {
      delete state.revision
    },
    setIoDelayMs(ms: number) {
      ioDelayMs = ms
    }
  }
}

describe('MainView 本地 HTTP 服务鉴权、API、SSE 与页签复用', () => {
  test('严格校验高熵随机 token 与 Origin，拒绝未授权访问与跨站请求', async () => {
    const { backend } = createInMemoryBackend(buildDemoTrees(1_798_372_800_000))
    const server = await startMainViewServer(backend)
    try {
      assert.match(server.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
      assert.ok(server.token.length >= 32)

      // 1. Missing token -> 401
      const noTokPage = await fetch(`${server.baseUrl}/mindtree`)
      assert.equal(noTokPage.status, 401)
      const noTokApi = await fetch(`${server.baseUrl}/api/state`)
      assert.equal(noTokApi.status, 401)

      // 2. Wrong token -> 401
      const badTok = await fetch(`${server.baseUrl}/api/state`, {
        headers: { Authorization: 'Bearer invalid-token-value' }
      })
      assert.equal(badTok.status, 401)

      // 3. Cross-origin request -> 403 even with valid token
      const badOrigin = await fetch(`${server.baseUrl}/api/state`, {
        headers: {
          Authorization: `Bearer ${server.token}`,
          Origin: 'https://evil.example.com'
        }
      })
      assert.equal(badOrigin.status, 403)

      // 4. Valid ?token= on /mindtree returns HTML + HttpOnly SameSite=Strict cookie + assetVersion stamp
      const okPage = await fetch(server.buildUrl({ treeId: 'demo_arch_tree', theme: 'dark' }))
      assert.equal(okPage.status, 200)
      assert.ok(server.assetVersion.length >= 8)
      const html = await okPage.text()
      assert.match(html, /脉络 · MindTree/)
      assert.ok(html.includes(`<meta name="mt-asset-version" content="${server.assetVersion}" />`))
      assert.ok(html.includes(`/assets/app.js?v=${encodeURIComponent(server.assetVersion)}`))
      assert.ok(html.includes(`/assets/styles.css?v=${encodeURIComponent(server.assetVersion)}`))
      const setCookie = okPage.headers.get('set-cookie') ?? ''
      assert.match(setCookie, /mt_token=/)
      assert.match(setCookie, /HttpOnly/i)
      assert.match(setCookie, /SameSite=Strict/i)

      // 5. Valid Bearer token serves state with wide-screen layouts, assetVersion and supports full CRUD
      const stateRes = await fetch(`${server.baseUrl}/api/state`, {
        headers: { Authorization: `Bearer ${server.token}` }
      })
      assert.equal(stateRes.status, 200)
      const stateJson = (await stateRes.json()) as {
        ok: boolean
        assetVersion: string
        trees: MindTree[]
        layouts: Record<string, { nodes: unknown[]; edges: unknown[] }>
      }
      assert.equal(stateJson.ok, true)
      assert.equal(stateJson.assetVersion, server.assetVersion)
      assert.equal(stateJson.trees.length, 2)
      assert.ok(stateJson.layouts['demo_arch_tree'].nodes.length >= 6)

      // Create tree + add node + decide node
      const createRes = await fetch(`${server.baseUrl}/api/trees/create`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${server.token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ title: '鉴权方案对比', rootBotName: '架构助手' })
      })
      assert.equal(createRes.status, 200)
      const created = (await createRes.json()) as { tree: MindTree }
      assert.equal(created.tree.title, '鉴权方案对比')

      const addRes = await fetch(`${server.baseUrl}/api/nodes/add`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${server.token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          treeId: created.tree.id,
          parentId: created.tree.rootId,
          role: 'decision',
          title: 'JWT vs Session'
        })
      })
      assert.equal(addRes.status, 200)
      const added = (await addRes.json()) as { node: { id: string } }

      const decideRes = await fetch(`${server.baseUrl}/api/nodes/decide`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${server.token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          treeId: created.tree.id,
          nodeId: added.node.id,
          conclusion: '使用短效 JWT + Refresh Token'
        })
      })
      assert.equal(decideRes.status, 200)
      const decidedJson = (await decideRes.json()) as {
        state: { trees: MindTree[] }
      }
      const updatedTree = decidedJson.state.trees.find((t) => t.id === created.tree.id)!
      assert.equal(updatedTree.nodes[added.node.id].status, 'decided')

      // Full-tree refresh via POST /api/refresh with { all: true }
      const refreshRes = await fetch(`${server.baseUrl}/api/refresh`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${server.token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ all: true })
      })
      assert.equal(refreshRes.status, 200)
      const refreshJson = (await refreshRes.json()) as {
        ok: boolean
        changedNodeIds: string[]
        state: { trees: MindTree[] }
      }
      assert.equal(refreshJson.ok, true)
      assert.deepEqual(refreshJson.changedNodeIds, [])
      assert.ok(refreshJson.state.trees.length >= 3)
    } finally {
      await server.close()
    }
  })

  test('SSE /api/events 实时推送 connected 与 focusTree 事件并统计在线客户端数量', async () => {
    const { backend, clientCounts } = createInMemoryBackend()
    const server = await startMainViewServer(backend)
    try {
      const received: string[] = []
      await new Promise<void>((resolve, reject) => {
        const req = http.get(
          `${server.baseUrl}/api/events?token=${encodeURIComponent(server.token)}`,
          (res) => {
            if (res.statusCode !== 200) {
              reject(new Error(`Unexpected SSE status ${res.statusCode}`))
              return
            }
            res.setEncoding('utf8')
            res.on('data', (chunk: string) => {
              received.push(chunk)
              const joined = received.join('')
              if (joined.includes('event: connected') && !joined.includes('event: focusTree')) {
                server.broadcastFocusTree({ treeId: 'tree-99', theme: 'dark' })
              }
              if (joined.includes('event: focusTree')) {
                req.destroy()
                resolve()
              }
            })
          }
        )
        req.on('error', (err) => {
          if (received.join('').includes('event: focusTree')) resolve()
          else reject(err)
        })
      })

      const full = received.join('')
      assert.match(full, /event: connected/)
      assert.ok(full.includes(`"assetVersion":"${server.assetVersion}"`))
      assert.match(full, /event: focusTree/)
      assert.match(full, /tree-99/)
      assert.ok(clientCounts.includes(1))
    } finally {
      await server.close()
    }
  })

  test('selectReusableMindTreeTab 优先复用同工作区页签，跨工作区确定性回退聚焦且绝不误选非脉络页签', () => {
    const currentBase = 'http://127.0.0.1:54321'
    const tabs = [
      {
        browserPageId: 'unrelated-tab',
        index: 0,
        url: 'https://teams.cloud.microsoft/',
        title: 'Microsoft Teams',
        active: true,
        worktreeId: 'folder:teams-bot',
        loaded: true
      },
      {
        browserPageId: 'other-ws-tab-t1',
        index: 1,
        url: 'http://127.0.0.1:54321/mindtree?token=x&tree=t1',
        title: '脉络 · MindTree — 树1',
        active: false,
        worktreeId: 'folder:other-bot',
        loaded: true
      },
      {
        browserPageId: 'other-ws-tab-t2',
        index: 2,
        url: 'http://127.0.0.1:54321/mindtree?token=x&tree=t2',
        title: '脉络 · MindTree — 树2',
        active: false,
        worktreeId: 'folder:another-bot',
        loaded: true
      },
      {
        browserPageId: 'stale-tab',
        index: 3,
        url: 'http://127.0.0.1:41111/mindtree?token=old&tree=t1',
        title: '脉络 · MindTree',
        active: false,
        worktreeId: 'folder:active-bot',
        loaded: true
      }
    ]

    // 1. In folder:active-bot -> prefer same-workspace tab (even stale) over cross-workspace tabs
    const matchStale = selectReusableMindTreeTab(tabs, currentBase, 'folder:active-bot', 't2')
    assert.ok(matchStale)
    assert.equal(matchStale.tab.browserPageId, 'stale-tab')
    assert.equal(matchStale.isLiveCurrentServer, false)
    assert.equal(matchStale.isSameWorkspace, true)

    // 2. When a live tab exists in folder:active-bot -> prefer same-workspace live tab
    const withLive = [
      ...tabs,
      {
        browserPageId: 'live-tab',
        index: 4,
        url: 'http://127.0.0.1:54321/mindtree?token=cur&tree=t1',
        title: '脉络 · MindTree',
        active: true,
        worktreeId: 'folder:active-bot',
        loaded: true
      }
    ]
    const matchLive = selectReusableMindTreeTab(withLive, currentBase, 'folder:active-bot', 't1')
    assert.ok(matchLive)
    assert.equal(matchLive.tab.browserPageId, 'live-tab')
    assert.equal(matchLive.isLiveCurrentServer, true)
    assert.equal(matchLive.isSameWorkspace, true)

    // 3. In a different workspace with no MindTree tab -> cross-workspace fallback, preferring matching treeId
    const crossByTree = selectReusableMindTreeTab(withLive, currentBase, 'id:repo::/fresh', 't2')
    assert.ok(crossByTree)
    assert.equal(crossByTree.tab.browserPageId, 'other-ws-tab-t2')
    assert.equal(crossByTree.isLiveCurrentServer, true)
    assert.equal(crossByTree.isSameWorkspace, false)

    // 4. Cross-workspace without matching treeId -> deterministic preference for active live tab
    const crossByActive = selectReusableMindTreeTab(
      withLive,
      currentBase,
      'id:repo::/fresh',
      't-other'
    )
    assert.ok(crossByActive)
    assert.equal(crossByActive.tab.browserPageId, 'live-tab')
    assert.equal(crossByActive.isSameWorkspace, false)

    // 5. When zero MindTree tabs exist across all workspaces -> returns null
    const matchNone = selectReusableMindTreeTab([tabs[0]], currentBase, 'id:repo::/fresh', 't1')
    assert.equal(matchNone, null)
  })

  test('支持复用持久化端口与令牌，并在首选端口被占用时优雅回退到可用随机端口', async () => {
    const { backend } = createInMemoryBackend()
    const first = await startMainViewServer(backend)
    const savedPort = first.port
    const savedToken = first.token
    await first.close()

    // After closing, restarting with preferredPort + token should rebind identically
    const second = await startMainViewServer(backend, {
      preferredPort: savedPort,
      token: savedToken
    })
    try {
      assert.equal(second.port, savedPort)
      assert.equal(second.token, savedToken)

      // Starting another server with the same occupied port falls back cleanly without throwing
      const third = await startMainViewServer(backend, {
        preferredPort: savedPort,
        token: savedToken
      })
      try {
        assert.notEqual(third.port, savedPort)
        assert.equal(third.token, savedToken)
      } finally {
        await third.close()
      }
    } finally {
      await second.close()
    }
  })

  test('POST /api/nodes/reparent 支持换父并返回最新布局，非法参数/根节点/自身/子孙成环严格返回 400', async () => {
    const { backend } = createInMemoryBackend()
    const server = await startMainViewServer(backend)
    const headers = {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json'
    }
    try {
      const createRes = await fetch(`${server.baseUrl}/api/trees/create`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: '换父测试树', rootBotName: '架构助手' })
      })
      const { tree } = (await createRes.json()) as { tree: MindTree }

      const addNode = async (parentId: string, title: string, role: string) => {
        const r = await fetch(`${server.baseUrl}/api/nodes/add`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ treeId: tree.id, parentId, role, title })
        })
        assert.equal(r.status, 200)
        return ((await r.json()) as { node: { id: string } }).node
      }

      const nodeA = await addNode(tree.rootId, '分支 A', 'decision')
      const nodeB = await addNode(tree.rootId, '分支 B', 'decision')
      const nodeA1 = await addNode(nodeA.id, '子项 A1', 'explore')

      // 1. 合法换父（带子树迁移）：将 A（含 A1）挂到 B 下
      const okRes = await fetch(`${server.baseUrl}/api/nodes/reparent`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: nodeA.id,
          newParentId: nodeB.id
        })
      })
      assert.equal(okRes.status, 200)
      const okJson = (await okRes.json()) as {
        ok: boolean
        changed: boolean
        state: {
          trees: MindTree[]
          layouts: Record<string, { nodes: unknown[]; edges: Array<{ fromId: string; toId: string }> }>
        }
      }
      assert.equal(okJson.ok, true)
      assert.equal(okJson.changed, true)
      const updated = okJson.state.trees.find((t) => t.id === tree.id)!
      assert.equal(updated.nodes[nodeA.id].parentId, nodeB.id)
      assert.equal(updated.nodes[nodeA1.id].parentId, nodeA.id)
      assert.deepEqual(updated.nodes[nodeB.id].childrenOrder, [nodeA.id])
      assert.ok(
        okJson.state.layouts[tree.id].edges.some(
          (e) => e.fromId === nodeB.id && e.toId === nodeA.id
        )
      )

      // 2. 幂等换到当前父节点 -> 200 且 changed: false
      const noopRes = await fetch(`${server.baseUrl}/api/nodes/reparent`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: nodeA.id,
          newParentId: nodeB.id
        })
      })
      assert.equal(noopRes.status, 200)
      const noopJson = (await noopRes.json()) as { ok: boolean; changed: boolean }
      assert.equal(noopJson.ok, true)
      assert.equal(noopJson.changed, false)

      // 3. 缺参 -> 400
      const missingRes = await fetch(`${server.baseUrl}/api/nodes/reparent`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: tree.id, nodeId: nodeA.id })
      })
      assert.equal(missingRes.status, 400)

      // 4. 移动根节点 -> 400
      const rootRes = await fetch(`${server.baseUrl}/api/nodes/reparent`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: tree.id, nodeId: tree.rootId, newParentId: nodeB.id })
      })
      assert.equal(rootRes.status, 400)

      // 5. 挂到自身 -> 400
      const selfRes = await fetch(`${server.baseUrl}/api/nodes/reparent`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: tree.id, nodeId: nodeA.id, newParentId: nodeA.id })
      })
      assert.equal(selfRes.status, 400)

      // 6. 挂到子孙节点成环 -> 400
      const cycleRes = await fetch(`${server.baseUrl}/api/nodes/reparent`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: tree.id, nodeId: nodeB.id, newParentId: nodeA1.id })
      })
      assert.equal(cycleRes.status, 400)

      // 7. 不存在的节点 -> 400；不存在的树 -> 404
      const missingNodeRes = await fetch(`${server.baseUrl}/api/nodes/reparent`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: tree.id, nodeId: 'not-exist', newParentId: nodeB.id })
      })
      assert.equal(missingNodeRes.status, 400)

      const missingTreeRes = await fetch(`${server.baseUrl}/api/nodes/reparent`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: 'tree-not-exist', nodeId: nodeA.id, newParentId: nodeB.id })
      })
      assert.equal(missingTreeRes.status, 404)
    } finally {
      await server.close()
    }
  })

  test('POST /api/nodes/reset-status 按 chatId 精准恢复为 todo/waiting、保留草稿并拦截根节点与非法参数', async () => {
    const [demo] = buildDemoTrees(1_798_372_800_000)
    const { backend } = createInMemoryBackend([demo])
    const server = await startMainViewServer(backend)
    const headers = {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json'
    }
    try {
      // 1. 有 chatId 的 decided 节点 (demo_n_opt_sse) -> 恢复为 waiting，conclusion / chatId / lastSaid 保留，同级 demo_n_opt_ws 仍保持 rejected
      const beforeOpt = demo.nodes['demo_n_opt_sse']
      assert.equal(beforeOpt.status, 'decided')
      assert.ok(beforeOpt.chatId)

      const resetDecRes = await fetch(`${server.baseUrl}/api/nodes/reset-status`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: demo.id, nodeId: 'demo_n_opt_sse' })
      })
      assert.equal(resetDecRes.status, 200)
      const resetDecJson = (await resetDecRes.json()) as {
        ok: boolean
        node: { status: string; conclusion: string; chatId?: string; lastSaid?: string }
        state: { trees: MindTree[] }
      }
      assert.equal(resetDecJson.ok, true)
      assert.equal(resetDecJson.node.status, 'waiting')
      assert.equal(resetDecJson.node.conclusion, beforeOpt.conclusion)
      assert.equal(resetDecJson.node.chatId, beforeOpt.chatId)
      assert.equal(resetDecJson.node.lastSaid, beforeOpt.lastSaid)
      const afterTree = resetDecJson.state.trees.find((t) => t.id === demo.id)!
      assert.equal(afterTree.nodes['demo_n_opt_ws'].status, 'rejected')

      // 2. 新增无 chatId 节点 -> reject 后再 reset-status -> 恢复为 todo 且保留 rejectReason
      const addRes = await fetch(`${server.baseUrl}/api/nodes/add`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: demo.id,
          parentId: demo.rootId,
          role: 'decision',
          title: '待撤回否决节点'
        })
      })
      const added = (await addRes.json()) as { node: { id: string } }

      const rejectRes = await fetch(`${server.baseUrl}/api/nodes/reject`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: demo.id,
          nodeId: added.node.id,
          rejectReason: '先观望一版'
        })
      })
      assert.equal(rejectRes.status, 200)

      const resetRejRes = await fetch(`${server.baseUrl}/api/nodes/reset-status`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: demo.id, nodeId: added.node.id })
      })
      assert.equal(resetRejRes.status, 200)
      const resetRejJson = (await resetRejRes.json()) as {
        node: { status: string; rejectReason: string }
      }
      assert.equal(resetRejJson.node.status, 'todo')
      assert.equal(resetRejJson.node.rejectReason, '先观望一版')

      // 3. 根节点调用被拒绝 -> 400
      const rootRes = await fetch(`${server.baseUrl}/api/nodes/reset-status`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: demo.id, nodeId: demo.rootId })
      })
      assert.equal(rootRes.status, 400)

      // 4. 缺失参数 -> 400；不存在树或节点 -> 404
      const badParamRes = await fetch(`${server.baseUrl}/api/nodes/reset-status`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: demo.id })
      })
      assert.equal(badParamRes.status, 400)

      const missingNodeRes = await fetch(`${server.baseUrl}/api/nodes/reset-status`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: demo.id, nodeId: 'missing-node' })
      })
      assert.equal(missingNodeRes.status, 404)

      const missingTreeRes = await fetch(`${server.baseUrl}/api/nodes/reset-status`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: 'missing-tree', nodeId: added.node.id })
      })
      assert.equal(missingTreeRes.status, 404)
    } finally {
      await server.close()
    }
  })

  test('POST /api/nodes/pending-conclusion 支持覆盖采用与忽略，POST /api/distill 主动覆盖并清空待确认提示', async () => {
    const [demo] = buildDemoTrees(1_798_372_800_000)
    demo.nodes['demo_n_storage'].status = 'waiting'
    demo.nodes['demo_n_storage'].conclusion = '- 主人手改的核心记录'
    demo.nodes['demo_n_storage'].distillMeta = {
      sourceVersion: 'v1:200',
      lastAutoText: '- 旧版自动提炼',
      pendingAutoConclusion: '- 新一轮自动提炼要点 1\n- 新一轮自动提炼要点 2',
      pendingSourceVersion: 'v1:200',
      status: 'idle'
    }
    const { backend } = createInMemoryBackend([demo])
    const server = await startMainViewServer(backend)

    try {
      const headers = {
        Authorization: `Bearer ${server.token}`,
        'Content-Type': 'application/json'
      }

      // 1. Dismiss preserves manual text and clears pendingAutoConclusion
      const dismissRes = await fetch(`${server.baseUrl}/api/nodes/pending-conclusion`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: demo.id,
          nodeId: 'demo_n_storage',
          action: 'dismiss'
        })
      })
      assert.equal(dismissRes.status, 200)
      const dismissJson = (await dismissRes.json()) as {
        ok: boolean
        node: { conclusion: string; distillMeta?: { pendingAutoConclusion?: string } }
      }
      assert.equal(dismissJson.ok, true)
      assert.equal(dismissJson.node.conclusion, '- 主人手改的核心记录')
      assert.equal(dismissJson.node.distillMeta?.pendingAutoConclusion, undefined)

      // 2. Re-stage pending and test accept -> overwrites conclusion & syncs lastAutoText
      const curState = await backend.loadState()
      curState.trees[0].nodes['demo_n_storage'].distillMeta = {
        sourceVersion: 'v1:300',
        lastAutoText: '- 旧版自动提炼',
        pendingAutoConclusion: '- 采纳后的新版要点 A\n- 采纳后的新版要点 B',
        pendingSourceVersion: 'v1:300',
        status: 'idle'
      }
      await backend.saveState(curState.trees, curState.prefs)

      const acceptRes = await fetch(`${server.baseUrl}/api/nodes/pending-conclusion`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: demo.id,
          nodeId: 'demo_n_storage',
          action: 'accept'
        })
      })
      assert.equal(acceptRes.status, 200)
      const acceptJson = (await acceptRes.json()) as {
        ok: boolean
        node: {
          conclusion: string
          distillMeta?: { lastAutoText?: string; pendingAutoConclusion?: string }
        }
      }
      assert.equal(acceptJson.ok, true)
      assert.equal(acceptJson.node.conclusion, '- 采纳后的新版要点 A\n- 采纳后的新版要点 B')
      assert.equal(
        acceptJson.node.distillMeta?.lastAutoText,
        '- 采纳后的新版要点 A\n- 采纳后的新版要点 B'
      )
      assert.equal(acceptJson.node.distillMeta?.pendingAutoConclusion, undefined)

      // 3. Invalid action -> 400; missing node -> 404
      const badAction = await fetch(`${server.baseUrl}/api/nodes/pending-conclusion`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: demo.id, nodeId: 'demo_n_storage', action: 'invalid' })
      })
      assert.equal(badAction.status, 400)

      const missingNode = await fetch(`${server.baseUrl}/api/nodes/pending-conclusion`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: demo.id, nodeId: 'no-such-node', action: 'accept' })
      })
      assert.equal(missingNode.status, 404)

      // 4. Manual POST /api/distill actively overwrites and clears any pending
      const distillRes = await fetch(`${server.baseUrl}/api/distill`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: demo.id, nodeId: 'demo_n_storage' })
      })
      assert.equal(distillRes.status, 200)
      const distillJson = (await distillRes.json()) as {
        ok: boolean
        conclusion: string
        state: { trees: Array<{ nodes: Record<string, { conclusion: string; distillMeta?: { lastAutoText?: string } }> }> }
      }
      assert.equal(distillJson.ok, true)
      assert.equal(distillJson.state.trees[0].nodes['demo_n_storage'].conclusion, '提炼后的定论')
      assert.equal(
        distillJson.state.trees[0].nodes['demo_n_storage'].distillMeta?.lastAutoText,
        '提炼后的定论'
      )
    } finally {
      await server.close()
    }
  })

  test('MainView HTTP 接口支持新三类节点类型（问明白/定方案/改功能）且无缝兼容历史 option 节点', async () => {
    const [demo] = buildDemoTrees(1_798_372_800_000)
    // Inject legacy persisted role `'option'` before server starts
    ;(demo.nodes['demo_n_opt_sse'] as unknown as { role: string }).role = 'option'
    const { backend } = createInMemoryBackend([demo])
    const server = await startMainViewServer(backend)
    const headers = {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json'
    }

    try {
      // 1. HTML contains the 3 canonical roles in order and removes legacy A/B option controls
      const pageRes = await fetch(server.buildUrl({ treeId: demo.id }))
      assert.equal(pageRes.status, 200)
      const html = await pageRes.text()
      const idxExplore = html.indexOf('value="explore"')
      const idxDecision = html.indexOf('value="decision"')
      const idxImplement = html.indexOf('value="implement"')
      assert.ok(idxExplore > 0 && idxDecision > idxExplore && idxImplement > idxDecision)
      assert.ok(html.includes('🔍 问明白'))
      assert.ok(html.includes('⚖️ 定方案'))
      assert.ok(html.includes('🛠️ 改功能'))
      assert.equal(html.includes('备选方案'), false)
      assert.equal(html.includes('btn-insp-add-ab'), false)
      assert.equal(html.includes('btn-insp-adopt'), false)

      // 2. GET /api/state normalizes legacy `'option'` -> `'decision'`
      const stateRes = await fetch(`${server.baseUrl}/api/state`, {
        headers: { Authorization: `Bearer ${server.token}` }
      })
      assert.equal(stateRes.status, 200)
      const stateJson = (await stateRes.json()) as { trees: MindTree[] }
      assert.equal(stateJson.trees[0].nodes['demo_n_opt_sse'].role, 'decision')

      // 3. POST /api/nodes/add accepts `'implement'` and normalizes legacy `'option'` -> `'decision'`
      const addImplRes = await fetch(`${server.baseUrl}/api/nodes/add`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: demo.id,
          parentId: demo.rootId,
          role: 'implement',
          title: '落地埋点上报改动'
        })
      })
      assert.equal(addImplRes.status, 200)
      const addedImpl = (await addImplRes.json()) as { node: { id: string; role: string } }
      assert.equal(addedImpl.node.role, 'implement')

      const addLegacyRes = await fetch(`${server.baseUrl}/api/nodes/add`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: demo.id,
          parentId: demo.rootId,
          role: 'option',
          title: '兼容旧枚举新建节点'
        })
      })
      assert.equal(addLegacyRes.status, 200)
      const addedLegacy = (await addLegacyRes.json()) as { node: { id: string; role: string } }
      assert.equal(addedLegacy.node.role, 'decision')

      // 4. POST /api/nodes/update switches role across all 3 canonical types
      const updRes = await fetch(`${server.baseUrl}/api/nodes/update`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: demo.id,
          nodeId: addedLegacy.node.id,
          patch: { role: 'implement' }
        })
      })
      assert.equal(updRes.status, 200)
      const updJson = (await updRes.json()) as { state: { trees: MindTree[] } }
      assert.equal(updJson.state.trees[0].nodes[addedLegacy.node.id].role, 'implement')

      // 5. POST /api/dispatch/preview reflects `[脉络·改功能]` and normalized `[脉络·定方案]`
      const prevImpl = await fetch(`${server.baseUrl}/api/dispatch/preview`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: demo.id, nodeId: addedImpl.node.id })
      })
      assert.equal(prevImpl.status, 200)
      const prevImplJson = (await prevImpl.json()) as { subject: string; body: string }
      assert.match(prevImplJson.subject, /^\[脉络·改功能\]/)
      assert.match(prevImplJson.body, /🛠️ 改功能/)

      const prevLegacy = await fetch(`${server.baseUrl}/api/dispatch/preview`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: demo.id, nodeId: 'demo_n_opt_sse' })
      })
      assert.equal(prevLegacy.status, 200)
      const prevLegacyJson = (await prevLegacy.json()) as { subject: string; body: string }
      assert.match(prevLegacyJson.subject, /^\[脉络·定方案\]/)
      assert.match(prevLegacyJson.body, /⚖️ 定方案/)
    } finally {
      await server.close()
    }
  })

  test('POST /api/nodes/decide 与 /api/nodes/reject 强制校验后代节点终态，拦截返回 400 精确文案且不关窗不落盘，全部终态后放行', async () => {
    const { backend } = createInMemoryBackend()
    let closeChatCalls = 0
    backend.closeChat = async () => {
      closeChatCalls += 1
      return { closed: true }
    }
    const server = await startMainViewServer(backend)
    const headers = {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json'
    }

    try {
      const createRes = await fetch(`${server.baseUrl}/api/trees/create`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: '子节点锁态服务端校验', rootBotName: '架构助手' })
      })
      const { tree } = (await createRes.json()) as { tree: MindTree }

      const addNode = async (parentId: string, title: string, role = 'decision') => {
        const r = await fetch(`${server.baseUrl}/api/nodes/add`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ treeId: tree.id, parentId, role, title })
        })
        assert.equal(r.status, 200)
        return ((await r.json()) as { node: { id: string } }).node
      }

      const parent = await addNode(tree.rootId, '架构主方案', 'decision')
      const childA = await addNode(parent.id, '子方案 A', 'decision')
      const childB = await addNode(parent.id, '子方案 B', 'explore')
      const grandA1 = await addNode(childA.id, '孙调研 A1', 'explore')

      // 给 parent 绑定模拟 chatId 以验证拦截时绝不触发 closeChat
      const curState = await backend.loadState()
      curState.trees[0].nodes[parent.id].chatId = 'chat-parent-guard'
      curState.trees[0].nodes[parent.id].botName = '架构助手'
      await backend.saveState(curState.trees, curState.prefs)

      // 1. 子节点未完成 -> 拦截锁定并返回 400 + 精确核心文案 + code + incompleteNodeIds，且不关窗
      const blockedDecide = await fetch(`${server.baseUrl}/api/nodes/decide`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: parent.id,
          conclusion: '企图跳过子节点直接锁定',
          closeChildChat: true
        })
      })
      assert.equal(blockedDecide.status, 400)
      const blockedDecideJson = (await blockedDecide.json()) as {
        ok: boolean
        code?: string
        error?: string
        incompleteNodeIds?: string[]
      }
      assert.equal(blockedDecideJson.ok, false)
      assert.equal(blockedDecideJson.code, 'INCOMPLETE_CHILDREN')
      assert.ok(blockedDecideJson.error?.includes(DECIDE_CHILDREN_INCOMPLETE_MESSAGE))
      assert.deepEqual(blockedDecideJson.incompleteNodeIds, [childA.id, grandA1.id, childB.id])
      assert.equal(closeChatCalls, 0, '被拦截时绝不能顺手关闭子聊窗')

      // 2. 子节点未完成 -> 拦截否决并返回 400 + 对应明确文案
      const blockedReject = await fetch(`${server.baseUrl}/api/nodes/reject`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: parent.id,
          rejectReason: '企图跳过子节点直接否决'
        })
      })
      assert.equal(blockedReject.status, 400)
      const blockedRejectJson = (await blockedReject.json()) as {
        ok: boolean
        code?: string
        error?: string
      }
      assert.equal(blockedRejectJson.ok, false)
      assert.equal(blockedRejectJson.code, 'INCOMPLETE_CHILDREN')
      assert.ok(blockedRejectJson.error?.includes(REJECT_CHILDREN_INCOMPLETE_MESSAGE))

      // 3. 孙节点 grandA1 未完成时，锁定直接父节点 childA 也被拦截
      const blockedChildA = await fetch(`${server.baseUrl}/api/nodes/decide`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: childA.id,
          conclusion: '孙节点未完成'
        })
      })
      assert.equal(blockedChildA.status, 400)

      // 4. 自底向上完成：grandA1 否决（叶子）、childA 锁定、childB 否决（锁+否决混合）
      assert.equal(
        (
          await fetch(`${server.baseUrl}/api/nodes/reject`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ treeId: tree.id, nodeId: grandA1.id, rejectReason: '无需此路径' })
          })
        ).status,
        200
      )
      assert.equal(
        (
          await fetch(`${server.baseUrl}/api/nodes/decide`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ treeId: tree.id, nodeId: childA.id, conclusion: '采用 A' })
          })
        ).status,
        200
      )
      assert.equal(
        (
          await fetch(`${server.baseUrl}/api/nodes/reject`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ treeId: tree.id, nodeId: childB.id, rejectReason: '成本高' })
          })
        ).status,
        200
      )

      // 5. 全部后代均已完成（锁 + 否决混合）-> parent 锁定与否决均放行
      const okDecide = await fetch(`${server.baseUrl}/api/nodes/decide`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: parent.id,
          conclusion: '最终采用子方案 A',
          closeChildChat: true
        })
      })
      assert.equal(okDecide.status, 200)
      assert.equal(closeChatCalls, 1)

      const okReject = await fetch(`${server.baseUrl}/api/nodes/reject`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: parent.id,
          rejectReason: '改为整体否决'
        })
      })
      assert.equal(okReject.status, 200)

      // 6. 恢复默认正常放行（不反向拦截子节点恢复默认，也不拦截父节点恢复默认）
      assert.equal(
        (
          await fetch(`${server.baseUrl}/api/nodes/reset-status`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ treeId: tree.id, nodeId: childB.id })
          })
        ).status,
        200
      )
      assert.equal(
        (
          await fetch(`${server.baseUrl}/api/nodes/reset-status`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ treeId: tree.id, nodeId: parent.id })
          })
        ).status,
        200
      )

      // 7. 前端静态资源 app.js 同步包含精确核心文案与前端预校验，并放开纯父节点与主线根节点的提炼按钮与手改待确认提示条
      const appJsRes = await fetch(`${server.baseUrl}/assets/app.js`, {
        headers: { Authorization: `Bearer ${server.token}` }
      })
      assert.equal(appJsRes.status, 200)
      const appJs = await appJsRes.text()
      assert.ok(appJs.includes(DECIDE_CHILDREN_INCOMPLETE_MESSAGE))
      assert.ok(appJs.includes(REJECT_CHILDREN_INCOMPLETE_MESSAGE))
      assert.ok(appJs.includes('validateNodeCanFinalizeLocal'))
      assert.ok(appJs.includes('countEligibleSubtreeConclusionsLocal'))
      assert.equal(
        appJs.includes('Boolean(pendingAuto) && !isRoot'),
        false,
        'showPendingBanner 必须放开 root 主线根节点的硬拦截'
      )

      // 8. POST /api/nodes/pending-conclusion 支持对 root 主线根节点执行 accept/dismiss
      const stateBeforeRootPending = await backend.loadState()
      const rootNode = stateBeforeRootPending.trees[0].nodes[tree.rootId]
      rootNode.conclusion = '1. 结论：主人手改主线定论。'
      rootNode.distillMeta = {
        lastAutoText: '1. 结论：旧版主线定论。',
        pendingAutoConclusion: '1. 结论：子树级联重炼出的新版主线定论。',
        pendingSubtreeSourceVersion: 'st1:2:abc',
        status: 'idle'
      }
      await backend.saveState(stateBeforeRootPending.trees, stateBeforeRootPending.prefs)

      const acceptRootRes = await fetch(`${server.baseUrl}/api/nodes/pending-conclusion`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: tree.id, nodeId: tree.rootId, action: 'accept' })
      })
      assert.equal(acceptRootRes.status, 200)
      const acceptRootJson = (await acceptRootRes.json()) as {
        ok: boolean
        node: {
          conclusion: string
          distillMeta?: { subtreeSourceVersion?: string; pendingAutoConclusion?: string }
        }
      }
      assert.equal(acceptRootJson.ok, true)
      assert.equal(acceptRootJson.node.conclusion, '1. 结论：子树级联重炼出的新版主线定论。')
      assert.equal(acceptRootJson.node.distillMeta?.subtreeSourceVersion, 'st1:2:abc')
      assert.equal(acceptRootJson.node.distillMeta?.pendingAutoConclusion, undefined)
    } finally {
      await server.close()
    }
  })

  test('时机二：POST /api/nodes/decide 与 /api/nodes/reject 兜底关窗、跳过已关闭、区分 refused 与异常，且绝不阻断落库', async () => {
    const { backend } = createInMemoryBackend()
    const closedLog: string[] = []
    let closeMode: 'ok' | 'refused' | 'error' = 'ok'

    backend.closeChat = async (_bot, chatId) => {
      closedLog.push(chatId)
      if (closeMode === 'refused') {
        return { closed: false, refused: true, reason: 'someone is looking at it' }
      }
      if (closeMode === 'error') {
        throw new Error('CLI timeout')
      }
      return { closed: true }
    }

    const server = await startMainViewServer(backend)
    const headers = {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json'
    }

    try {
      // 开启全局偏好以验证省略 closeChildChat 时的服务端回退，且自动保留一次性迁移标记
      const prefRes = await fetch(`${server.baseUrl}/api/prefs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ closeChildChatOnDecide: true })
      })
      assert.equal(prefRes.status, 200)
      const prefJson = (await prefRes.json()) as {
        prefs: { closeChildChatOnDecide: boolean; autoCloseDefaultMigrated?: boolean }
      }
      assert.equal(prefJson.prefs.closeChildChatOnDecide, true)
      assert.equal(prefJson.prefs.autoCloseDefaultMigrated, true)

      const createRes = await fetch(`${server.baseUrl}/api/trees/create`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: '兜底关窗验证树', rootBotName: '架构助手' })
      })
      const { tree } = (await createRes.json()) as { tree: MindTree }

      const addBoundNode = async (title: string, chatId: string, chatClosed = false) => {
        const addRes = await fetch(`${server.baseUrl}/api/nodes/add`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ treeId: tree.id, parentId: tree.rootId, role: 'decision', title })
        })
        const { node } = (await addRes.json()) as { node: { id: string } }
        const st = await backend.loadState()
        const t = st.trees.find((item) => item.id === tree.id)!
        t.nodes[node.id].botName = '架构助手'
        t.nodes[node.id].chatId = chatId
        t.nodes[node.id].chatClosed = chatClosed
        t.nodes[node.id].status = 'waiting'
        await backend.saveState(st.trees, st.prefs)
        return node.id
      }

      const nRejectFresh = await addBoundNode('否决新关窗', 'chat-rej-1', false)
      const nRejectAlready = await addBoundNode('否决先前已关', 'chat-rej-2', true)
      const nDecideRefused = await addBoundNode('定案被查看保留', 'chat-dec-3', false)
      const nRejectError = await addBoundNode('否决关窗异常', 'chat-rej-4', false)
      const nDecideToggleOff = await addBoundNode('显式关闭开关', 'chat-dec-5', false)

      // 1. 否决（省略 closeChildChat，回退全局 prefs=true）-> 新关窗并写回 chatClosed=true
      closeMode = 'ok'
      const r1 = await fetch(`${server.baseUrl}/api/nodes/reject`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: tree.id, nodeId: nRejectFresh, rejectReason: '方案过重' })
      })
      assert.equal(r1.status, 200)
      const j1 = (await r1.json()) as {
        closeResult?: { closed: boolean; alreadyClosed?: boolean }
        state: { trees: MindTree[] }
      }
      assert.equal(j1.closeResult?.closed, true)
      assert.equal(j1.closeResult?.alreadyClosed, undefined)
      assert.equal(
        j1.state.trees.find((t) => t.id === tree.id)!.nodes[nRejectFresh].chatClosed,
        true
      )
      assert.deepEqual(closedLog, ['chat-rej-1'])

      // 2. 否决（节点在 waiting 阶段已关闭 chatClosed=true）-> 零 CLI 调用并返回 alreadyClosed=true
      const r2 = await fetch(`${server.baseUrl}/api/nodes/reject`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: nRejectAlready,
          rejectReason: '重复方案',
          closeChildChat: true
        })
      })
      assert.equal(r2.status, 200)
      const j2 = (await r2.json()) as {
        closeResult?: { closed: boolean; alreadyClosed?: boolean }
      }
      assert.equal(j2.closeResult?.closed, true)
      assert.equal(j2.closeResult?.alreadyClosed, true)
      assert.deepEqual(closedLog, ['chat-rej-1'], '已关闭节点不得重复调用 closeChat')

      // 3. 定案时 Orca 返回 refused（正查看）-> 仍成功定案，chatClosed 保持 false，closeResult.refused=true
      closeMode = 'refused'
      const r3 = await fetch(`${server.baseUrl}/api/nodes/decide`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: nDecideRefused,
          conclusion: '确定走方案 A',
          closeChildChat: true
        })
      })
      assert.equal(r3.status, 200)
      const j3 = (await r3.json()) as {
        closeResult?: { closed: boolean; refused?: boolean; reason?: string }
        state: { trees: MindTree[] }
      }
      assert.equal(j3.closeResult?.closed, false)
      assert.equal(j3.closeResult?.refused, true)
      assert.match(j3.closeResult?.reason ?? '', /looking at/)
      const decNode = j3.state.trees.find((t) => t.id === tree.id)!.nodes[nDecideRefused]
      assert.equal(decNode.status, 'decided')
      assert.equal(decNode.chatClosed, false)

      // 4. 否决时 closeChat 抛异常 -> 仍成功落库 rejected，closeResult.refused=false 且携带 reason
      closeMode = 'error'
      const r4 = await fetch(`${server.baseUrl}/api/nodes/reject`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: nRejectError,
          rejectReason: '暂不考虑',
          closeChildChat: true
        })
      })
      assert.equal(r4.status, 200)
      const j4 = (await r4.json()) as {
        closeResult?: { closed: boolean; refused?: boolean; reason?: string }
        state: { trees: MindTree[] }
      }
      assert.equal(j4.closeResult?.closed, false)
      assert.equal(j4.closeResult?.refused, false)
      assert.match(j4.closeResult?.reason ?? '', /CLI timeout/)
      assert.equal(
        j4.state.trees.find((t) => t.id === tree.id)!.nodes[nRejectError].status,
        'rejected'
      )

      // 5. 显式 closeChildChat=false -> 跳过关窗且 closeResult 为 undefined
      const countBefore = closedLog.length
      const r5 = await fetch(`${server.baseUrl}/api/nodes/decide`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: nDecideToggleOff,
          conclusion: '保留窗口继续参考',
          closeChildChat: false
        })
      })
      assert.equal(r5.status, 200)
      const j5 = (await r5.json()) as { closeResult?: unknown }
      assert.equal(j5.closeResult, undefined)
      assert.equal(closedLog.length, countBefore)

      // 6. 验证前端文案已更新为「任务完结及定案后自动关闭子聊窗」且 app.js 含统一 Toast 格式化逻辑
      const htmlRes = await fetch(`${server.baseUrl}/mindtree?token=${server.token}`)
      const html = await htmlRes.text()
      assert.ok(html.includes('任务完结及定案后自动关闭子聊窗'))
      const appJsRes = await fetch(`${server.baseUrl}/assets/app.js`, {
        headers: { Authorization: `Bearer ${server.token}` }
      })
      const appJs = await appJsRes.text()
      assert.ok(appJs.includes('formatFinalizeCloseToast'))
      assert.ok(appJs.includes('子聊窗先前已自动关闭'))
      assert.ok(appJs.includes('子聊窗正在查看，已为你保留'))
    } finally {
      await server.close()
    }
  })

  test('POST /api/nodes/extract-options 与 POST /api/nodes/add-batch 支持任意非根父节点选项抽取、自定义文本与批量落树', async () => {
    const [demo] = buildDemoTrees(1_798_372_800_000)
    demo.nodes['demo_n_storage'].lastSaid = [
      '### 方案 A：Redis Stream',
      '高吞吐低延迟，原生支持断线续传。',
      '### 方案 B：MySQL 归档表',
      '无新增中间件，运维成本极低。',
      '### 下一步',
      '确认后进入实现。'
    ].join('\n')

    const { backend } = createInMemoryBackend([demo])
    const server = await startMainViewServer(backend)
    const headers = {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json'
    }

    try {
      // 1. Missing params -> 400
      const badReq = await fetch(`${server.baseUrl}/api/nodes/extract-options`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: demo.id })
      })
      assert.equal(badReq.status, 400)

      // 2. Non-existent parent -> 404
      const missingParent = await fetch(`${server.baseUrl}/api/nodes/extract-options`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: demo.id, parentId: 'no_such_node' })
      })
      assert.equal(missingParent.status, 404)

      // 3. Extract options from non-root parent node
      const extractRes = await fetch(`${server.baseUrl}/api/nodes/extract-options`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: demo.id, parentId: 'demo_n_storage', mode: 'heuristic' })
      })
      assert.equal(extractRes.status, 200)
      const extracted = (await extractRes.json()) as {
        ok: boolean
        options: Array<{ title: string; summary: string }>
        sourceType: string
        usedEngine: string
      }
      assert.equal(extracted.ok, true)
      assert.equal(extracted.sourceType, 'cached_last_said')
      assert.equal(extracted.usedEngine, 'heuristic')
      assert.equal(extracted.options.length, 2)
      assert.match(extracted.options[0].title, /方案 A/)
      assert.match(extracted.options[1].title, /方案 B/)

      // 4. Custom pasted text with no clear options returns empty options + warning (no fabrication)
      const emptyCustomRes = await fetch(`${server.baseUrl}/api/nodes/extract-options`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: demo.id,
          parentId: 'demo_n_storage',
          customText: '目前只是确认了现状，还没有提出多个候选方案。'
        })
      })
      assert.equal(emptyCustomRes.status, 200)
      const emptyCustom = (await emptyCustomRes.json()) as {
        options: unknown[]
        sourceType: string
        warning?: string
      }
      assert.equal(emptyCustom.sourceType, 'custom')
      assert.equal(emptyCustom.options.length, 0)
      assert.ok(emptyCustom.warning && emptyCustom.warning.includes('未在父节点回复中识别到'))

      // 5. POST /api/nodes/add-batch under arbitrary non-root parentId persists optionSplit flag
      const batchBadParent = await fetch(`${server.baseUrl}/api/nodes/add-batch`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: demo.id,
          parentId: 'invalid_parent_id',
          items: [{ title: '不会创建', role: 'decision' }]
        })
      })
      assert.equal(batchBadParent.status, 404)

      const batchRes = await fetch(`${server.baseUrl}/api/nodes/add-batch`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: demo.id,
          parentId: 'demo_n_storage',
          items: [
            {
              role: 'decision',
              title: '方案 A：Redis Stream',
              prompt: '选项要点：低延迟\n追问目标：分析优缺点',
              optionSplit: true
            },
            {
              role: 'explore',
              title: '方案 B：MySQL 归档表',
              prompt: '选项要点：零新组件\n追问目标：核实吞吐上限',
              optionSplit: true
            }
          ]
        })
      })
      assert.equal(batchRes.status, 200)
      const batched = (await batchRes.json()) as {
        ok: boolean
        nodes: Array<{ id: string; parentId: string; role: string; optionSplit?: boolean }>
        state: { trees: MindTree[]; layouts: Record<string, { nodes: Array<{ id: string }> }> }
      }
      assert.equal(batched.ok, true)
      assert.equal(batched.nodes.length, 2)
      assert.equal(batched.nodes[0].parentId, 'demo_n_storage')
      assert.equal(batched.nodes[0].optionSplit, true)
      assert.equal(batched.nodes[1].role, 'explore')
      assert.equal(batched.nodes[1].optionSplit, true)
      const layoutIds = new Set(batched.state.layouts[demo.id].nodes.map((n) => n.id))
      assert.ok(layoutIds.has(batched.nodes[0].id))
      assert.ok(layoutIds.has(batched.nodes[1].id))
    } finally {
      await server.close()
    }
  })

  test('POST /api/nodes/add 与 /api/nodes/add-batch（含父选项批量建子节点）在已锁定/已否决父节点及多层祖先链下新增子节点时自动解锁落盘，新子节点完成后可重新锁定', async () => {
    const { backend } = createInMemoryBackend()
    const server = await startMainViewServer(backend)
    const headers = {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json'
    }

    try {
      const createRes = await fetch(`${server.baseUrl}/api/trees/create`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: '自动解锁父链接口测试', rootBotName: '架构助手' })
      })
      const { tree } = (await createRes.json()) as { tree: MindTree }

      const addSingle = async (parentId: string, title: string, role = 'decision') => {
        const r = await fetch(`${server.baseUrl}/api/nodes/add`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ treeId: tree.id, parentId, role, title })
        })
        assert.equal(r.status, 200)
        return (await r.json()) as {
          ok: boolean
          node: { id: string; status: string }
          unlockedAncestorIds: string[]
          state: { trees: MindTree[] }
        }
      }

      const grand = (await addSingle(tree.rootId, '顶层方案', 'decision')).node
      const parent = (await addSingle(grand.id, '中层模块', 'decision')).node
      const normalWaiting = (await addSingle(tree.rootId, '普通待拍板分支', 'explore')).node

      // 绑定 chatId 并预设状态：grand 有 chatId，parent 无 chatId，normalWaiting 为 waiting
      const seeded = await backend.loadState()
      seeded.trees[0].nodes[grand.id].chatId = 'chat-grand-http'
      seeded.trees[0].nodes[grand.id].botName = '架构助手'
      seeded.trees[0].nodes[grand.id].lastSaid = '顶层探讨历史回复'
      seeded.trees[0].nodes[parent.id].conclusion = '中层原有草稿'
      seeded.trees[0].nodes[normalWaiting.id].status = 'waiting'
      seeded.trees[0].nodes[normalWaiting.id].chatId = 'chat-normal-waiting'
      await backend.saveState(seeded.trees, seeded.prefs)

      // 先否决 parent，再锁定 grand
      assert.equal(
        (
          await fetch(`${server.baseUrl}/api/nodes/reject`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ treeId: tree.id, nodeId: parent.id, rejectReason: '首轮暂缓' })
          })
        ).status,
        200
      )
      assert.equal(
        (
          await fetch(`${server.baseUrl}/api/nodes/decide`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ treeId: tree.id, nodeId: grand.id, conclusion: '顶层已定论' })
          })
        ).status,
        200
      )

      // 1. POST /api/nodes/add 在已否决 parent（且其父 grand 已锁定）下新增子节点 -> 双双自动解锁并落盘
      const addUnderLocked = await addSingle(parent.id, '新增孙调研', 'explore')
      assert.deepEqual(addUnderLocked.unlockedAncestorIds, [parent.id, grand.id])
      const tAfterAdd = addUnderLocked.state.trees.find((t) => t.id === tree.id)!
      assert.equal(tAfterAdd.nodes[parent.id].status, 'todo')
      assert.equal(tAfterAdd.nodes[parent.id].rejectReason, '首轮暂缓')
      assert.equal(tAfterAdd.nodes[parent.id].conclusion, '中层原有草稿')
      assert.equal(tAfterAdd.nodes[grand.id].status, 'waiting')
      assert.equal(tAfterAdd.nodes[grand.id].conclusion, '顶层已定论')
      assert.equal(tAfterAdd.nodes[grand.id].chatId, 'chat-grand-http')
      assert.equal(tAfterAdd.nodes[grand.id].lastSaid, '顶层探讨历史回复')

      // 验证持久化存储同步落盘
      const persisted = await backend.loadState()
      assert.equal(persisted.trees[0].nodes[parent.id].status, 'todo')
      assert.equal(persisted.trees[0].nodes[grand.id].status, 'waiting')

      // 2. 新子节点完成后，被解锁的 parent 与 grand 均可正常重新锁定
      assert.equal(
        (
          await fetch(`${server.baseUrl}/api/nodes/decide`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              treeId: tree.id,
              nodeId: addUnderLocked.node.id,
              conclusion: '孙调研已完成'
            })
          })
        ).status,
        200
      )
      assert.equal(
        (
          await fetch(`${server.baseUrl}/api/nodes/decide`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ treeId: tree.id, nodeId: parent.id, conclusion: '中层重新定案' })
          })
        ).status,
        200
      )
      assert.equal(
        (
          await fetch(`${server.baseUrl}/api/nodes/decide`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ treeId: tree.id, nodeId: grand.id, conclusion: '顶层重新定案' })
          })
        ).status,
        200
      )

      // 3. POST /api/nodes/add-batch 空/无效 items 严禁误解锁父节点
      const emptyBatchRes = await fetch(`${server.baseUrl}/api/nodes/add-batch`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: tree.id, parentId: parent.id, items: [{ title: '   ', role: 'explore' }] })
      })
      assert.equal(emptyBatchRes.status, 200)
      const emptyBatchJson = (await emptyBatchRes.json()) as {
        unlockedAncestorIds: string[]
        state: { trees: MindTree[] }
      }
      assert.deepEqual(emptyBatchJson.unlockedAncestorIds, [])
      assert.equal(emptyBatchJson.state.trees[0].nodes[parent.id].status, 'decided')
      assert.equal(emptyBatchJson.state.trees[0].nodes[grand.id].status, 'decided')

      // 4. POST /api/nodes/add-batch（含 optionSplit: true 的按父节点选项一键批量建子节点）
      //    在已锁定父节点下批量新增分叉 -> 自动沿父链解锁并去重返回 unlockedAncestorIds，且保留 optionSplit
      const batchRes = await fetch(`${server.baseUrl}/api/nodes/add-batch`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          parentId: parent.id,
          items: [
            { title: '批量分叉 1', role: 'explore', optionSplit: true },
            { title: '批量分叉 2', role: 'implement', optionSplit: true }
          ]
        })
      })
      assert.equal(batchRes.status, 200)
      const batchJson = (await batchRes.json()) as {
        nodes: Array<{ id: string; optionSplit?: boolean }>
        unlockedAncestorIds: string[]
        state: { trees: MindTree[] }
      }
      assert.equal(batchJson.nodes.length, 2)
      assert.equal(batchJson.nodes[0].optionSplit, true)
      assert.equal(batchJson.nodes[1].optionSplit, true)
      assert.deepEqual(batchJson.unlockedAncestorIds, [parent.id, grand.id])
      assert.equal(batchJson.state.trees[0].nodes[parent.id].status, 'todo')
      assert.equal(batchJson.state.trees[0].nodes[parent.id].conclusion, '中层重新定案')
      assert.equal(batchJson.state.trees[0].nodes[grand.id].status, 'waiting')
      assert.equal(batchJson.state.trees[0].nodes[grand.id].conclusion, '顶层重新定案')

      // 5. 普通未锁定父节点（waiting）下新增子节点 -> 状态保持原样
      const normalAdd = await addSingle(normalWaiting.id, '普通子节点', 'explore')
      assert.deepEqual(normalAdd.unlockedAncestorIds, [])
      assert.equal(normalAdd.state.trees[0].nodes[normalWaiting.id].status, 'waiting')

      // 6. 前端静态资源 app.js 同步包含自动解锁提示处理
      const appJsRes = await fetch(`${server.baseUrl}/assets/app.js`, {
        headers: { Authorization: `Bearer ${server.token}` }
      })
      assert.equal(appJsRes.status, 200)
      const appJs = await appJsRes.text()
      assert.ok(appJs.includes('unlockedAncestorIds'))
    } finally {
      await server.close()
    }
  })

  test('formatFinalizeCloseToast 将 Orca 全部 refused / 失败原因转化为准确中文人话并兜底屏蔽裸 Command failed', () => {
    const base = '🟢 已锁定「点击节点自动聚焦」定论'

    assert.equal(formatFinalizeCloseToast(base, undefined), base)
    assert.equal(formatFinalizeCloseToast(base, { closed: true }), `${base}并顺手关闭子聊窗`)
    assert.equal(
      formatFinalizeCloseToast(base, { closed: true, alreadyClosed: true }),
      `${base}（子聊窗先前已自动关闭）`
    )
    assert.equal(
      formatFinalizeCloseToast(base, {
        closed: false,
        refused: true,
        reason: 'Someone is looking at it.'
      }),
      `${base}（子聊窗正在查看，已为你保留）`
    )
    assert.equal(
      formatFinalizeCloseToast(base, {
        closed: false,
        refused: true,
        reason: 'It has open items.'
      }),
      `${base}（子聊窗仍有未关闭事项，已暂留）`
    )
    assert.equal(
      formatFinalizeCloseToast(base, {
        closed: false,
        refused: true,
        reason: 'It has running workers, unread mail or an unanswered request.'
      }),
      `${base}（子聊窗还有运行中任务或未读消息，已暂留）`
    )
    assert.equal(
      formatFinalizeCloseToast(base, {
        closed: false,
        refused: true,
        reason: 'It is working, has a message waiting, or waits for an answer.'
      }),
      `${base}（子聊窗仍在运行或等待回复，已暂留）`
    )
    assert.equal(
      formatFinalizeCloseToast(base, {
        closed: false,
        refused: true,
        reason: 'It is a Home Chat.'
      }),
      `${base}（这是 Bot 主聊窗，已按 Orca 规则保留）`
    )
    assert.equal(
      formatFinalizeCloseToast(base, {
        closed: false,
        refused: true,
        reason: 'It is the chat you are asking from.'
      }),
      `${base}（这是当前所在聊窗，已为你保留）`
    )
    assert.equal(
      formatFinalizeCloseToast(base, {
        closed: false,
        refused: true,
        reason: 'A teammate has it open.'
      }),
      `${base}（该聊窗正被协作成员使用，已为你保留）`
    )
    assert.equal(
      formatFinalizeCloseToast(base, {
        closed: false,
        refused: true,
        reason: 'It belongs to a group chat.'
      }),
      `${base}（该聊窗属于群聊，已为你保留）`
    )
    assert.equal(
      formatFinalizeCloseToast(base, {
        closed: false,
        refused: true,
        reason: 'It answers a conversation in another app, such as Slack.'
      }),
      `${base}（该聊窗关联外部应用对话，已为你保留）`
    )
    assert.equal(
      formatFinalizeCloseToast(base, {
        closed: false,
        refused: true,
        reason: 'An automation runs in it.'
      }),
      `${base}（该聊窗绑定了自动化任务，已为你保留）`
    )
    assert.equal(
      formatFinalizeCloseToast(base, {
        closed: false,
        refused: true,
        reason: 'It is a worker.'
      }),
      `${base}（这是后台助手聊窗，已为你保留）`
    )
    assert.equal(
      formatFinalizeCloseToast(base, {
        closed: false,
        refused: true,
        reason: 'It changed while it was being closed. Try again.'
      }),
      `${base}（子聊窗状态刚变化，暂未自动收起，可稍后手动关闭）`
    )
    assert.equal(
      formatFinalizeCloseToast(base, {
        closed: false,
        refused: false,
        reason: '架构助手 has no such chat here.'
      }),
      `${base}（未在对应 Bot 下找到该子聊窗，可能已换绑或移除）`
    )
    const rawCmdToast = formatFinalizeCloseToast(base, {
      closed: false,
      refused: false,
      reason: '调用 Orca 失败：Command failed: /Applications/Orca.app/Contents/Resources/bin/orca bot chats close 5552487b --bot 架构助手 --json'
    })
    assert.equal(rawCmdToast, `${base}（子聊窗未能自动关闭，可稍后手动关闭）`)
    assert.equal(rawCmdToast.includes('/Applications/'), false)
    assert.equal(
      formatFinalizeCloseToast(base, {
        closed: false,
        refused: false,
        reason: 'CLI timeout'
      }),
      `${base}（子聊窗关闭失败：CLI timeout）`
    )
  })

  test('顶部操作栏干净移除「拆第一层叉 / 派发 / 合回主线」三个按钮与空容器，同时完整保留节点级核心入口', async () => {
    const { backend } = createInMemoryBackend(buildDemoTrees(1_798_372_800_000))
    const server = await startMainViewServer(backend)
    try {
      const [htmlRes, appJsRes, cssRes] = await Promise.all([
        fetch(`${server.baseUrl}/mindtree?token=${server.token}`),
        fetch(`${server.baseUrl}/assets/app.js`, {
          headers: { Authorization: `Bearer ${server.token}` }
        }),
        fetch(`${server.baseUrl}/assets/styles.css`, {
          headers: { Authorization: `Bearer ${server.token}` }
        })
      ])
      assert.equal(htmlRes.status, 200)
      assert.equal(appJsRes.status, 200)
      assert.equal(cssRes.status, 200)

      const [html, appJs, css] = await Promise.all([htmlRes.text(), appJsRes.text(), cssRes.text()])

      // 1. 提取顶部栏 HTML，确认三个顶部按钮与空中间容器已彻底移除
      const toolbarMatch = html.match(/<header class="mv-toolbar">([\s\S]*?)<\/header>/)
      assert.ok(toolbarMatch, '页面应渲染顶部工具栏 <header class="mv-toolbar">')
      const toolbarHtml = toolbarMatch[1]

      for (const removedToken of [
        'action-cluster',
        'mv-toolbar-center',
        'btn-ai-split',
        'btn-batch-dispatch',
        'btn-dispatch-current',
        'btn-merge-main',
        'todo-count-badge',
        'decided-count-badge',
        'mv-count-badge',
        '拆第一层叉',
        '🚀 派发',
        '🚀 派给 Bot',
        '合回主线'
      ]) {
        assert.ok(
          !toolbarHtml.includes(removedToken),
          `顶部操作栏不应残留已移除按钮或容器标识：${removedToken}`
        )
      }

      // 2. 顶部栏保留左右原有控件，布局干净
      for (const keptToolbarId of [
        'id="btn-tree-picker"',
        'id="btn-new-tree"',
        'id="btn-view-mindmap"',
        'id="btn-view-outline"',
        'id="btn-refresh"',
        'id="btn-theme"',
        'id="btn-toggle-drawer"'
      ]) {
        assert.ok(toolbarHtml.includes(keptToolbarId), `顶部栏应保留原有控件：${keptToolbarId}`)
      }

      // 3. 节点级核心功能入口（单节点派发、新增子分叉、提炼定论、锁定定案、否决）完好保留
      for (const keptNodeEntry of [
        'id="btn-insp-dispatch"',
        'id="btn-insp-add-child"',
        'id="btn-insp-distill"',
        'id="btn-insp-decide"',
        'id="btn-insp-reject"'
      ]) {
        assert.ok(html.includes(keptNodeEntry), `节点级核心入口不得受影响：${keptNodeEntry}`)
      }

      // 4. 前端脚本不再引用已删除 DOM ID 与无用弹窗，避免初始化 byId() 抛错；单节点派发弹窗完好保留
      for (const removedJsToken of [
        'action-cluster',
        'btn-ai-split',
        'btn-batch-dispatch',
        'btn-dispatch-current',
        'btn-merge-main',
        'todo-count-badge',
        'decided-count-badge',
        'syncToolbarDispatchButton',
        'openSplitBranchesModal',
        'openMergeModal',
        '可在顶部「🚀 派发」'
      ]) {
        assert.ok(!appJs.includes(removedJsToken), `app.js 不应残留死引用：${removedJsToken}`)
      }
      assert.ok(appJs.includes('async function openDispatchModal('), '单节点/子分叉派发弹窗必须保留')
      assert.ok(appJs.includes('dom.btnInspDispatch.addEventListener('), '单节点派发按钮事件必须保留')

      // 5. 样式表无残留死规则
      assert.ok(!css.includes('.mv-toolbar-center'), 'styles.css 不应残留 .mv-toolbar-center')
      assert.ok(!css.includes('.mv-count-badge'), 'styles.css 不应残留 .mv-count-badge')
    } finally {
      await server.close()
    }
  })

  test('POST /api/nodes/decide 与 /api/nodes/reject 拦截含 queued 子节点的父节点，并允许直接手动锁定/否决/重置 queued 节点且清理 queueMeta', async () => {
    const [demo] = buildDemoTrees(1_798_372_800_000)
    const parentId = 'demo_n_storage'
    const queuedChildId = 'demo_n_storage_queued'
    demo.nodes[parentId].childrenOrder.push(queuedChildId)
    demo.nodes[queuedChildId] = {
      id: queuedChildId,
      parentId,
      role: 'implement',
      status: 'queued',
      title: '排队等待合入的子任务',
      conclusion: '',
      rejectReason: '',
      botName: '架构助手',
      chatId: 'chat-queued-http-1',
      queueMeta: {
        nextRunAt: 1_798_374_000_000,
        reason: '等待主工作区空闲后自动接力',
        source: 'both'
      },
      createdAt: 1_798_372_000_000,
      updatedAt: 1_798_372_500_000,
      childrenOrder: []
    }

    const { backend } = createInMemoryBackend([demo])
    const server = await startMainViewServer(backend)
    const headers = {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json'
    }

    try {
      // 1. Parent decide / reject blocked by queued child
      const blockDecide = await fetch(`${server.baseUrl}/api/nodes/decide`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: demo.id, nodeId: parentId, conclusion: '强锁父节点' })
      })
      assert.equal(blockDecide.status, 400)
      const blockDecJson = (await blockDecide.json()) as {
        code?: string
        error?: string
        incompleteNodeIds?: string[]
      }
      assert.equal(blockDecJson.code, 'INCOMPLETE_CHILDREN')
      assert.ok(blockDecJson.error?.includes(DECIDE_CHILDREN_INCOMPLETE_MESSAGE))
      assert.ok(blockDecJson.error?.includes('排队等待合入的子任务'))
      assert.deepEqual(blockDecJson.incompleteNodeIds, [queuedChildId])

      const blockReject = await fetch(`${server.baseUrl}/api/nodes/reject`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: demo.id, nodeId: parentId, rejectReason: '强否父节点' })
      })
      assert.equal(blockReject.status, 400)
      const blockRejJson = (await blockReject.json()) as { code?: string; error?: string }
      assert.equal(blockRejJson.code, 'INCOMPLETE_CHILDREN')
      assert.ok(blockRejJson.error?.includes(REJECT_CHILDREN_INCOMPLETE_MESSAGE))

      // 2. Direct manual decide on queued child succeeds & clears queueMeta
      const decChild = await fetch(`${server.baseUrl}/api/nodes/decide`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: demo.id,
          nodeId: queuedChildId,
          conclusion: '手动提前拍板定案'
        })
      })
      assert.equal(decChild.status, 200)
      const decChildJson = (await decChild.json()) as { state: { trees: MindTree[] } }
      const updatedChild = decChildJson.state.trees[0].nodes[queuedChildId]
      assert.equal(updatedChild.status, 'decided')
      assert.equal(updatedChild.queueMeta, undefined)

      // 3. Parent now allowed to decide
      const okParent = await fetch(`${server.baseUrl}/api/nodes/decide`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: demo.id, nodeId: parentId, conclusion: '父节点完成定案' })
      })
      assert.equal(okParent.status, 200)
    } finally {
      await server.close()
    }
  })

  test('并发写入串行化：多路 HTTP /api/nodes/add 并发执行且带异步 I/O 延迟时零丢更新、版本号严格递增', async () => {
    const { backend, setIoDelayMs } = createInMemoryBackend()
    const server = await startMainViewServer(backend)
    const headers = {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json'
    }
    try {
      const createRes = await fetch(`${server.baseUrl}/api/trees/create`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: '高并发落盘测试树', rootBotName: '架构助手' })
      })
      const created = (await createRes.json()) as {
        tree: MindTree
        state: { revision: number }
      }
      const startRev = created.state.revision
      assert.equal(startRev, 1)

      // Inject async I/O latency to force overlapping read-modify-write if unserialized
      setIoDelayMs(6)
      const parallelCount = 10
      const responses = await Promise.all(
        Array.from({ length: parallelCount }, (_, i) =>
          fetch(`${server.baseUrl}/api/nodes/add`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              treeId: created.tree.id,
              parentId: created.tree.rootId,
              role: 'explore',
              title: `并发子节点-${i + 1}`
            })
          })
        )
      )
      for (const r of responses) {
        assert.equal(r.status, 200)
      }

      const finalRes = await fetch(`${server.baseUrl}/api/state`, {
        headers: { Authorization: `Bearer ${server.token}` }
      })
      const finalState = (await finalRes.json()) as { revision: number; trees: MindTree[] }
      assert.equal(finalState.revision, startRev + parallelCount)
      const finalTree = finalState.trees.find((t) => t.id === created.tree.id)!
      assert.equal(finalTree.nodes[finalTree.rootId].childrenOrder.length, parallelCount)
    } finally {
      setIoDelayMs(0)
      await server.close()
    }
  })

  test('版本号 + 字段基线冲突检测：非冲突他节点更新放行，同节点同字段并发修改返回 409 且绝不静默覆盖，支持 force 覆盖', async () => {
    const { backend } = createInMemoryBackend()
    const server = await startMainViewServer(backend)
    const headers = {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json'
    }
    try {
      const createRes = await fetch(`${server.baseUrl}/api/trees/create`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: '并发冲突检测树', rootBotName: '架构助手' })
      })
      const { tree } = (await createRes.json()) as { tree: MindTree }

      const addN1 = await fetch(`${server.baseUrl}/api/nodes/add`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: tree.id, parentId: tree.rootId, role: 'decision', title: '节点 A' })
      })
      const n1 = ((await addN1.json()) as { node: { id: string } }).node

      const addN2 = await fetch(`${server.baseUrl}/api/nodes/add`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: tree.id, parentId: tree.rootId, role: 'explore', title: '节点 B' })
      })
      const n2Json = (await addN2.json()) as { node: { id: string }; state: { revision: number } }
      const n2 = n2Json.node
      const revAtStart = n2Json.state.revision

      // Window B updates n2.title -> advances global revision
      const updN2 = await fetch(`${server.baseUrl}/api/nodes/update`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: n2.id,
          patch: { title: '节点 B（已更新）' },
          expectedRevision: revAtStart,
          baseFields: { title: '节点 B' }
        })
      })
      assert.equal(updN2.status, 200)
      const revAfterN2 = ((await updN2.json()) as { state: { revision: number } }).state.revision
      assert.equal(revAfterN2, revAtStart + 1)

      // Window A still holds stale revAtStart, edits n1.conclusion with matching baseline -> allowed (no spurious 409!)
      const updN1Ok = await fetch(`${server.baseUrl}/api/nodes/update`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: n1.id,
          patch: { conclusion: '窗口 A 写入的定论' },
          expectedRevision: revAtStart,
          baseFields: { conclusion: '' }
        })
      })
      assert.equal(updN1Ok.status, 200)
      const revAfterA = ((await updN1Ok.json()) as { state: { revision: number } }).state.revision
      assert.equal(revAfterA, revAfterN2 + 1)

      // Window C also started from baseline conclusion '' and tries to overwrite n1.conclusion -> 409 WRITE_CONFLICT!
      const conflictRes = await fetch(`${server.baseUrl}/api/nodes/update`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: n1.id,
          patch: { conclusion: '窗口 C 的冲突定论' },
          expectedRevision: revAtStart,
          baseFields: { conclusion: '' }
        })
      })
      assert.equal(conflictRes.status, 409)
      const conflictJson = (await conflictRes.json()) as {
        ok: boolean
        code: string
        error: string
        conflict: {
          kind: string
          fields: string[]
          currentRevision: number
          serverValues: Record<string, string>
        }
        state: { revision: number; trees: MindTree[] }
      }
      assert.equal(conflictJson.ok, false)
      assert.equal(conflictJson.code, 'WRITE_CONFLICT')
      assert.equal(conflictJson.conflict.kind, 'node_fields')
      assert.deepEqual(conflictJson.conflict.fields, ['conclusion'])
      assert.equal(conflictJson.conflict.serverValues.conclusion, '窗口 A 写入的定论')
      assert.equal(conflictJson.state.revision, revAfterA)

      // Verify persisted archive was NOT overwritten
      const persistedAfterConflict = await backend.loadState()
      assert.equal(
        persistedAfterConflict.trees[0].nodes[n1.id].conclusion,
        '窗口 A 写入的定论',
        '发生 409 冲突时严禁静默覆盖原存档'
      )

      // Explicit force: true overwrites cleanly and increments revision
      const forcedRes = await fetch(`${server.baseUrl}/api/nodes/update`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: n1.id,
          patch: { conclusion: '窗口 C 合并后确认覆盖' },
          expectedRevision: revAfterA,
          baseFields: { conclusion: '' },
          force: true
        })
      })
      assert.equal(forcedRes.status, 200)
      const forcedJson = (await forcedRes.json()) as { state: { revision: number; trees: MindTree[] } }
      assert.equal(forcedJson.state.revision, revAfterA + 1)
      assert.equal(forcedJson.state.trees[0].nodes[n1.id].conclusion, '窗口 C 合并后确认覆盖')

      // POST /api/state with stale expectedRevision -> 409
      const stateConflict = await fetch(`${server.baseUrl}/api/state`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          trees: forcedJson.state.trees,
          prefs: { viewMode: 'mindmap', closeChildChatOnDecide: false },
          expectedRevision: revAtStart
        })
      })
      assert.equal(stateConflict.status, 409)

      // POST /api/nodes/decide with stale status/conclusion baseline -> 409
      const decideConflict = await fetch(`${server.baseUrl}/api/nodes/decide`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: n1.id,
          conclusion: '旧窗口拍板',
          expectedRevision: revAtStart,
          baseFields: { status: 'todo', conclusion: '窗口 A 写入的定论' }
        })
      })
      assert.equal(decideConflict.status, 409)

      // POST /api/trees/rename with stale baseTitle -> 409
      const renameOk = await fetch(`${server.baseUrl}/api/trees/rename`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          title: '主线新标题',
          expectedRevision: forcedJson.state.revision,
          baseTitle: '并发冲突检测树'
        })
      })
      assert.equal(renameOk.status, 200)

      const renameConflict = await fetch(`${server.baseUrl}/api/trees/rename`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          title: '他窗旧标题改名',
          expectedRevision: forcedJson.state.revision,
          baseTitle: '并发冲突检测树'
        })
      })
      assert.equal(renameConflict.status, 409)
    } finally {
      await server.close()
    }
  })

  test('decide 期间外部 closeChat 慢 I/O 在锁外执行：与并发写入不死锁、不互相覆盖', async () => {
    const { backend } = createInMemoryBackend()
    let releaseCloseChat!: () => void
    const closeChatStarted = new Promise<void>((resolve) => {
      backend.closeChat = async () => {
        resolve()
        await new Promise<void>((r) => {
          releaseCloseChat = r
        })
        return { closed: true }
      }
    })

    const server = await startMainViewServer(backend)
    const headers = {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json'
    }
    try {
      const createRes = await fetch(`${server.baseUrl}/api/trees/create`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: '关窗防死锁测试', rootBotName: '架构助手' })
      })
      const { tree } = (await createRes.json()) as { tree: MindTree }

      const n1 = ((await (
        await fetch(`${server.baseUrl}/api/nodes/add`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ treeId: tree.id, parentId: tree.rootId, role: 'decision', title: '待定案节点' })
        })
      ).json()) as { node: { id: string } }).node
      const n2 = ((await (
        await fetch(`${server.baseUrl}/api/nodes/add`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ treeId: tree.id, parentId: tree.rootId, role: 'explore', title: '并发编辑节点' })
        })
      ).json()) as { node: { id: string } }).node

      const st = await backend.loadState()
      st.trees[0].nodes[n1.id].botName = '架构助手'
      st.trees[0].nodes[n1.id].chatId = 'chat-slow-close'
      st.trees[0].nodes[n1.id].status = 'waiting'
      await backend.saveState(st.trees, st.prefs)

      // Kick off decide (which enters slow closeChat outside the write lock)
      const decidePromise = fetch(`${server.baseUrl}/api/nodes/decide`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: n1.id,
          conclusion: '已锁定定论',
          closeChildChat: true
        })
      })

      await closeChatStarted

      // While closeChat is blocked, concurrently edit n2 -> MUST succeed immediately without deadlocking!
      const concurrentUpdate = await fetch(`${server.baseUrl}/api/nodes/update`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          nodeId: n2.id,
          patch: { title: '关窗期间修改的新标题' }
        })
      })
      assert.equal(concurrentUpdate.status, 200)

      // Now let closeChat finish
      releaseCloseChat()
      const decideRes = await decidePromise
      assert.equal(decideRes.status, 200)
      const finalState = await backend.loadState()
      const finalTree = finalState.trees.find((t) => t.id === tree.id)!
      assert.equal(finalTree.nodes[n1.id].status, 'decided')
      assert.equal(finalTree.nodes[n1.id].chatClosed, true)
      assert.equal(finalTree.nodes[n2.id].title, '关窗期间修改的新标题', 'Phase 3 回写 chatClosed 绝不能覆盖并发编辑')
    } finally {
      await server.close()
    }
  })

  test('老存档无版本号与降级丢版本号后再升级场景：读写与删除节点永不冲突锁死', async () => {
    const { backend, dropRevisionForDowngradeTest } = createInMemoryBackend()
    dropRevisionForDowngradeTest()
    const server = await startMainViewServer(backend)
    const headers = {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json'
    }
    try {
      // 1. Legacy archive with no revision -> GET /api/state normalizes to 0
      const initState = (await (
        await fetch(`${server.baseUrl}/api/state`, {
          headers: { Authorization: `Bearer ${server.token}` }
        })
      ).json()) as { revision: number }
      assert.equal(initState.revision, 0)

      const created = (await (
        await fetch(`${server.baseUrl}/api/trees/create`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ title: '降级兼容树', rootBotName: '架构助手' })
        })
      ).json()) as { tree: MindTree; state: { revision: number } }
      assert.equal(created.state.revision, 1)

      const added = (await (
        await fetch(`${server.baseUrl}/api/nodes/add`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            treeId: created.tree.id,
            parentId: created.tree.rootId,
            role: 'explore',
            title: '待删节点'
          })
        })
      ).json()) as { node: { id: string }; state: { revision: number } }
      assert.equal(added.state.revision, 2)

      // 2. Simulate downgrade to old plugin version overwriting storage without `revision` field
      dropRevisionForDowngradeTest()

      // 3. Re-upgraded client holding old revision 2 still edits & deletes cleanly via field baseline (never stuck!)
      const updAfterDowngrade = await fetch(`${server.baseUrl}/api/nodes/update`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: created.tree.id,
          nodeId: added.node.id,
          patch: { conclusion: '再升级后编辑成功' },
          expectedRevision: 2,
          baseFields: { conclusion: '' }
        })
      })
      assert.equal(updAfterDowngrade.status, 200)
      const afterUpd = (await updAfterDowngrade.json()) as { state: { revision: number } }
      assert.equal(afterUpd.state.revision, 1)

      const delAfterDowngrade = await fetch(`${server.baseUrl}/api/nodes/delete`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: created.tree.id,
          nodeId: added.node.id,
          expectedRevision: 99,
          baseFields: { title: '待删节点', status: 'todo', conclusion: '再升级后编辑成功' }
        })
      })
      assert.equal(delAfterDowngrade.status, 200)
      const afterDel = (await delAfterDowngrade.json()) as { state: { trees: MindTree[] } }
      assert.equal(afterDel.state.trees[0].nodes[added.node.id], undefined)

      // 4. Duplicate delete on already-deleted node is idempotent (never locked!)
      const delAgain = await fetch(`${server.baseUrl}/api/nodes/delete`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: created.tree.id,
          nodeId: added.node.id,
          expectedRevision: 1
        })
      })
      assert.equal(delAgain.status, 200)
    } finally {
      await server.close()
    }
  })

  test('配对设备选择与建树保留来源，错误的设备参数不能静默绑定本机', async () => {
    const { backend } = createInMemoryBackend([])
    const environment = { id: 'peer-a', name: '开发机' }
    backend.listProjectSessionPage = async (scope) => {
      assert.equal(scope, environment.id)
      return { environments: [environment], sessions: [], unavailable: [] }
    }
    const server = await startMainViewServer(backend)
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl
    }
    try {
      const asset = await fetch(`${server.baseUrl}/assets/projectPicker.js`, { headers })
      assert.ok(asset.ok && (await asset.text()).includes('createProjectPicker'))
      const page = await fetch(`${server.baseUrl}/api/project-sessions?scope=peer-a`, { headers })
      assert.deepEqual((await page.json()).environments, [environment])
      const create = (env: unknown) => fetch(`${server.baseUrl}/api/trees/create`, {
        method: 'POST', headers,
        body: JSON.stringify({
          title: '远端主线', rootSessionKind: 'project', rootChatId: 'project-1',
          rootProjectSession: { environment: env, worktreeId: 'wt-one' }
        })
      })
      assert.equal((await create({ id: 'local', name: '错误设备' })).status, 400)
      assert.equal((await create(environment)).status, 200)
      const { trees } = await backend.loadState()
      assert.equal(trees.length, 1)
      assert.deepEqual(trees[0].rootProjectSession?.environment, environment)
      assert.deepEqual(trees[0].nodes[trees[0].rootId].projectSession?.environment, environment)

      // External project-session picker is local-only: a remote node with the same sessionId
      // MUST NOT hide the local session with that ID, while a local node with the same ID IS filtered out.
      backend.listProjectSessions = async () => [
        {
          sessionId: 'project-1',
          title: '同名本机会话',
          state: 'done',
          surface: 'chat',
          worktreeId: 'wt-local',
          worktreeSelector: 'id:wt-local',
          isChildWorker: false,
          updatedAt: 5_000
        },
        {
          sessionId: 'project-local-used',
          title: '已被本机节点占用',
          state: 'done',
          surface: 'chat',
          worktreeId: 'wt-local-2',
          worktreeSelector: 'id:wt-local-2',
          isChildWorker: false,
          updatedAt: 4_000
        }
      ]
      const addLocalRes = await fetch(`${server.baseUrl}/api/nodes/add`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: trees[0].id,
          parentId: trees[0].rootId,
          title: '本机子节点',
          role: 'explore'
        })
      })
      assert.equal(addLocalRes.status, 200)
      const stateAfterAdd = await backend.loadState()
      const localChildId = stateAfterAdd.trees[0].nodes[trees[0].rootId].childrenOrder[0]
      assert.ok(localChildId)
      stateAfterAdd.trees[0].nodes[localChildId].chatId = 'project-local-used'
      stateAfterAdd.trees[0].nodes[localChildId].sessionKind = 'project'
      stateAfterAdd.trees[0].nodes[localChildId].projectSession = { worktreeId: 'wt-local-2' }
      await backend.saveState(stateAfterAdd.trees, stateAfterAdd.prefs)

      const extRes = await fetch(
        `${server.baseUrl}/api/main-plan/external-chats?treeId=${encodeURIComponent(trees[0].id)}&sessionKind=project`,
        { headers }
      )
      assert.equal(extRes.status, 200)
      const extJson = (await extRes.json()) as { chats: Array<{ id: string }> }
      assert.deepEqual(extJson.chats.map((c) => c.id), ['project-1'])

      // POST /api/refresh forwards optional includeRemoteRootTreeId without breaking 1-arg mocks
      const seenRefreshCalls: Array<{ treeId?: string; options?: { includeRemoteRootTreeId?: string } }> = []
      backend.refreshChatting = async (treeId, options) => {
        seenRefreshCalls.push({ treeId, options })
        return { trees: (await backend.loadState()).trees, changedNodeIds: [], waitingNodeIds: [] }
      }
      const refRes = await fetch(`${server.baseUrl}/api/refresh`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ all: true, includeRemoteRootTreeId: trees[0].id })
      })
      assert.equal(refRes.status, 200)
      assert.deepEqual(seenRefreshCalls, [
        { treeId: undefined, options: { includeRemoteRootTreeId: trees[0].id } }
      ])
    } finally {
      await server.close()
    }
  })

  test('Issue #4 HTTP 路由全覆盖：GET /api/project-sessions、项目根建树、重绑会话、项目节点定案严格跳过关窗、分层打开与合回主干 UI 入口', async () => {
    const closeCalls: Array<{ botName: string; chatId: string }> = []
    const openCalls: Array<{ botName: string; chatId: string; sessionKind?: string }> = []
    const dispatchTargets: unknown[] = []
    const { backend } = createInMemoryBackend([])

    backend.listProjectSessions = async () => [
      {
        sessionId: '11111111-1111-4111-8111-111111111111',
        title: '主线项目会话',
        state: 'done',
        surface: 'chat',
        agentType: 'claude',
        worktreeId: 'repo-1::/ws/orca-mindtree/main',
        worktreeSelector: 'id:repo-1::/ws/orca-mindtree/main',
        repoName: 'orca-mindtree',
        workspaceName: 'main',
        isChildWorker: false,
        updatedAt: 5_000
      }
    ]
    backend.openChat = async (botName, chatId, _focus, ctx) => {
      openCalls.push({ botName, chatId, sessionKind: ctx?.sessionKind })
      return {
        chatId,
        mode: 'workspace_only',
        title: '主线项目会话',
        workspaceName: 'orca-mindtree/main'
      }
    }
    backend.closeChat = async (botName, chatId) => {
      closeCalls.push({ botName, chatId })
      return { closed: true }
    }
    backend.dispatchNodes = async (treeId, nodeIds, targetBotName, _refs, opts) => {
      dispatchTargets.push(opts?.target ?? targetBotName)
      const st = await backend.loadState()
      const t = st.trees.find((item) => item.id === treeId)!
      return {
        tree: t,
        results: nodeIds.map((id) => ({
          nodeId: id,
          ok: true,
          botName: '',
          sessionKind: 'project' as const,
          chatId: '22222222-2222-4222-8222-222222222222'
        }))
      }
    }

    const server = await startMainViewServer(backend)
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl
    }

    try {
      // 1. GET /api/project-sessions
      const psRes = await fetch(`${server.baseUrl}/api/project-sessions`, {
        headers: { Authorization: `Bearer ${server.token}` }
      })
      assert.equal(psRes.status, 200)
      const psJson = (await psRes.json()) as { ok: boolean; sessions: Array<{ sessionId: string }> }
      assert.equal(psJson.ok, true)
      assert.equal(psJson.sessions.length, 1)

      // 2. POST /api/trees/create with rootSessionKind: 'project' (rejects missing rootChatId, accepts valid project root)
      const badCreate = await fetch(`${server.baseUrl}/api/trees/create`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: '缺会话ID', rootSessionKind: 'project' })
      })
      assert.equal(badCreate.status, 400)

      const okCreate = await fetch(`${server.baseUrl}/api/trees/create`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          title: '项目脉络测试',
          rootBotName: '',
          rootSessionKind: 'project',
          rootChatId: '11111111-1111-4111-8111-111111111111',
          rootChatTitle: '主线项目会话',
          rootProjectSession: {
            worktreeId: 'repo-1::/ws/orca-mindtree/main',
            repoName: 'orca-mindtree',
            workspaceName: 'main',
            agentType: 'claude',
            surface: 'chat'
          }
        })
      })
      assert.equal(okCreate.status, 200)
      const createdJson = (await okCreate.json()) as { ok: boolean; tree: MindTree }
      const treeId = createdJson.tree.id
      assert.equal(createdJson.tree.rootSessionKind, 'project')
      assert.equal(createdJson.tree.rootBotName, '')

      // 3. Add a child and rebind it to a project session -> decide with closeChildChat: true MUST skip closeChat!
      const addRes = await fetch(`${server.baseUrl}/api/nodes/add`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId,
          parentId: createdJson.tree.rootId,
          role: 'implement',
          title: '项目分叉子任务'
        })
      })
      assert.equal(addRes.status, 200)
      const addJson = (await addRes.json()) as { node: { id: string } }
      const childId = addJson.node.id

      const rebindRes = await fetch(`${server.baseUrl}/api/nodes/rebind-session`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId,
          nodeId: childId,
          sessionId: '22222222-2222-4222-8222-222222222222',
          projectSession: {
            worktreeId: 'repo-2::/ws/matebridge/dev',
            repoName: 'matebridge',
            workspaceName: 'dev',
            agentType: 'codex',
            surface: 'terminal'
          },
          chatTitle: '新绑定终端会话'
        })
      })
      assert.equal(rebindRes.status, 200)
      const rebindJson = (await rebindRes.json()) as { tree: MindTree }
      assert.equal(rebindJson.tree.nodes[childId].sessionKind, 'project')
      assert.equal(rebindJson.tree.nodes[childId].chatId, '22222222-2222-4222-8222-222222222222')

      // 4. Open project session without botName succeeds and returns layered mode
      const openRes = await fetch(`${server.baseUrl}/api/chats/open`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          botName: '',
          chatId: '11111111-1111-4111-8111-111111111111',
          sessionKind: 'project',
          treeId,
          nodeId: createdJson.tree.rootId
        })
      })
      assert.equal(openRes.status, 200)
      const openJson = (await openRes.json()) as { ok: boolean; mode?: string; title?: string }
      assert.equal(openJson.mode, 'workspace_only')
      assert.equal(openJson.title, '主线项目会话')
      assert.equal(openCalls[0].sessionKind, 'project')

      // 5. Decide project node with closeChildChat: true -> MUST NOT call closeChat
      const decRes = await fetch(`${server.baseUrl}/api/nodes/decide`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId,
          nodeId: childId,
          conclusion: '项目分叉已验证通过',
          closeChildChat: true
        })
      })
      assert.equal(decRes.status, 200)
      assert.equal(closeCalls.length, 0, '项目会话节点定案绝不得触发自动关窗')

      // 6. Dispatch with explicit target: { kind: 'project', ... }
      const dispRes = await fetch(`${server.baseUrl}/api/dispatch`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId,
          nodeIds: [childId],
          targetBotName: '',
          target: {
            kind: 'project',
            sessionId: '33333333-3333-4333-8333-333333333333',
            projectSession: {
              worktreeId: 'repo-2::/ws/matebridge/dev',
              repoName: 'matebridge',
              workspaceName: 'dev'
            }
          }
        })
      })
      assert.equal(dispRes.status, 200)
      assert.equal(
        (dispatchTargets[0] as { kind?: string })?.kind,
        'project'
      )

      // 7. MainView HTML exposes unified mainline execution triggers & rebind entry without duplicate inspector button
      const html = await (await fetch(`${server.baseUrl}/mindtree?token=${server.token}`)).text()
      assert.ok(!html.includes('id="btn-insp-merge-trunk"'))
      assert.ok(html.includes('id="btn-outline-merge-trunk"'))
      assert.ok(html.includes('id="btn-main-plan-execute"'))
      assert.ok(html.includes('id="btn-insp-rebind"'))
      assert.ok(html.includes('🚀 发回主线执行'))
    } finally {
      await server.close()
    }
  })

  test('POST /api/distill 在手动重试返回同文本时仍清除残留的 distillMeta.status=error', async () => {
    const demo = buildDemoTrees(1000)[0]
    const targetId = 'demo_n_storage'
    demo.nodes[targetId].conclusion = '优先采用轻量本地存储方案。'
    demo.nodes[targetId].distillMeta = {
      sourceVersion: 'v1:1000',
      lastAutoText: '优先采用轻量本地存储方案。',
      status: 'error',
      errorMessage: '本机静默 AI 提炼超时（超过 30s）',
      updatedAt: 1000
    }
    const { backend } = createInMemoryBackend([demo])
    backend.distillConclusion = async () => ({
      conclusion: '优先采用轻量本地存储方案。',
      source: 'heuristic',
      lastSaid: '优先采用轻量本地存储方案。'
    })

    const server = await startMainViewServer(backend)
    const headers = {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json'
    }

    try {
      const res = await fetch(`${server.baseUrl}/api/distill`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ treeId: demo.id, nodeId: targetId })
      })
      assert.equal(res.status, 200)
      const json = (await res.json()) as {
        state: { trees: MindTree[] }
      }
      const updated = json.state.trees[0].nodes[targetId]
      assert.equal(updated.conclusion, '优先采用轻量本地存储方案。')
      assert.equal(updated.distillMeta?.status, 'idle')
      assert.equal(updated.distillMeta?.errorMessage, undefined)
    } finally {
      await server.close()
    }
  })
})
