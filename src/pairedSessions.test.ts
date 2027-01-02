import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createOrcaCli, listProjectSessionPage, stripRoutingEnvVars, type OrcaCli } from './cli.ts'
import { addChildNode, applyChatStatusRefresh, createTree, getSyncableNodes, markNodeDispatched } from './core/tree.ts'
import { buildMainExecutionPayload } from './core/mainPlan.ts'
import { projectSessionKey, referenceReadCommand, type ProjectSessionPage, type ProjectSessionRef } from './core/types.ts'
import {
  computeGlobalSyncDemand,
  evaluateRefreshFeedback,
  findOccupiedProjectSessionsInTree,
  getSyncableNodes as getSyncableNodesMainView
} from './mainview/app.js'
import { createProjectPicker, sameSession } from './mainview/projectPicker.js'
import { registerWorkerHandlers, type RegisteredWorkerHandle } from './worker.ts'
import './protocol.ts'

const peer = { id: 'peer-a', name: '开发机' }
const sid = 'session-123'
const project: ProjectSessionRef = { worktreeId: 'wt-one', environment: peer, hostId: 'local' }

describe('配对设备项目会话', () => {
  test('本机默认不联系远端，按 ID 查询同名设备，单台不可用时保留其余列表', async () => {
    const calls: string[][] = []
    const cli = createOrcaCli({
      binary: 'mock',
      async execFile(_, args) {
        calls.push([...args])
        const scope = args.includes('--environment') ? args[args.indexOf('--environment') + 1] : 'local'
        if (scope === 'peer-b') throw new Error('offline')
        const agent = { orcaSessionId: sid, hostId: 'local', kind: 'chat', state: 'done', worktreeId: 'wt-one' }
        const host = { kind: 'environment', ...peer }
        const result = args[0] === 'host'
          ? { hosts: [host, host, { ...host, id: 'peer-b' }, { ...host, kind: 'ssh', id: 'ssh-one' }] }
          : args[0] === 'agent'
            ? { agents: [agent] }
            : { worktrees: [
                { worktreeId: 'wt-one', environment: { id: scope }, agents: [agent] },
                { worktreeId: 'wt-two', environment: { id: 'peer-x' }, agents: [{ ...agent, orcaSessionId: 'other' }] }
              ] }
        return { stdout: JSON.stringify({ ok: true, result }), stderr: '' }
      }
    })
    const local = await listProjectSessionPage(cli)
    assert.equal(local.sessions.length, 1)
    assert.equal(local.environments.length, 2)
    assert.ok(!calls.some((args) => args.includes('--environment')))
    const all = await listProjectSessionPage(cli, 'all')
    assert.equal(all.sessions.length, 2)
    assert.equal(all.unavailable.length, 1)
    assert.ok(!sameSession(all.sessions[0], all.sessions[1]))
    const remote = await listProjectSessionPage(cli, peer.id)
    assert.deepEqual(remote.sessions.map((s) => s.environment), [peer])
    assert.equal(remote.sessions[0].sessionId, sid)
    const missing = await listProjectSessionPage(cli, 'removed')
    assert.equal(missing.sessions.length, 0)
    assert.equal(missing.unavailable.length, 1)
    assert.ok(!calls.some((args) => args.includes('removed')))
  })

  test('旧版 CLI 无 host list 时静默降级无红框，本机与 host list 并行不阻塞，真实通信异常仍提示且失效远程不回落本机', async () => {
    const queried: string[] = []
    const legacyMockCli = {
      ...createOrcaCli(),
      async listProjectEnvironments() { throw new Error('Unknown command: host') },
      async listProjectSessions() { queried.push('local'); return [] }
    }
    const localPage = await listProjectSessionPage(legacyMockCli)
    assert.deepEqual(localPage.environments, [])
    assert.deepEqual(localPage.unavailable, [])
    const staleRemotePage = await listProjectSessionPage(legacyMockCli, peer.id)
    assert.deepEqual(staleRemotePage.unavailable, ['所选设备'])
    assert.deepEqual(queried, ['local'])

    // Verify real createOrcaCli silently downgrades & caches unsupported `host list`
    let hostListCalls = 0
    const order: string[] = []
    let releaseHostList!: () => void
    const hostListGate = new Promise<void>((resolve) => { releaseHostList = resolve })
    const oldOrcaCli = createOrcaCli({
      binary: 'mock',
      async execFile(_, args) {
        if (args[0] === 'host' && args[1] === 'list') {
          hostListCalls += 1
          order.push('host:start')
          await hostListGate
          return {
            stdout: JSON.stringify({
              ok: false,
              error: { code: 'invalid_argument', message: 'Unknown command: host' }
            }),
            stderr: ''
          }
        }
        order.push(`${args[0]}:${args[1]}`)
        if (args[0] === 'agent') {
          releaseHostList()
          return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
        }
        return { stdout: JSON.stringify({ ok: true, result: { worktrees: [] } }), stderr: '' }
      }
    })
    const page1 = await listProjectSessionPage(oldOrcaCli, 'local')
    assert.deepEqual(page1.environments, [])
    assert.deepEqual(page1.unavailable, [])
    assert.equal(hostListCalls, 1)
    assert.ok(order.includes('agent:list'), 'scope=local 应与 host list 并行启动本机列表，不被其串行阻塞')
    // Second call skips spawning unsupported `host list`
    const page2 = await listProjectSessionPage(oldOrcaCli, 'local')
    assert.deepEqual(page2.unavailable, [])
    assert.equal(hostListCalls, 1)

    // Real communication error (not unknown command) still surfaces unavailable
    const flakyCli = {
      ...createOrcaCli(),
      async listProjectEnvironments() { throw new Error('daemon socket timeout') },
      async listProjectSessions() { return [] }
    }
    const flakyLocal = await listProjectSessionPage(flakyCli, 'local')
    assert.deepEqual(flakyLocal.unavailable, ['配对设备列表'])
    const flakyAll = await listProjectSessionPage(flakyCli, 'all')
    assert.deepEqual(flakyAll.unavailable, ['配对设备列表'])
  })

  test('stripRoutingEnvVars 与 createOrcaCli 大小写不敏感剥离路由环境变量（兼容 Windows）', async () => {
    const cleaned = stripRoutingEnvVars({
      PATH: '/usr/bin',
      Orca_Environment: 'peer-a',
      orca_pairing_code: 'secret-123',
      ORCA_ENVIRONMENT: 'peer-b',
      KEEP_ME: '1'
    })
    assert.equal(cleaned.Orca_Environment, undefined)
    assert.equal(cleaned.orca_pairing_code, undefined)
    assert.equal(cleaned.ORCA_ENVIRONMENT, undefined)
    assert.equal(cleaned.KEEP_ME, '1')

    const prevMixed = process.env.Orca_Environment
    const prevCode = process.env.orca_pairing_code
    process.env.Orca_Environment = 'leaked-peer'
    process.env.orca_pairing_code = 'leaked-code'
    try {
      let seenEnv: NodeJS.ProcessEnv | undefined
      const cli = createOrcaCli({
        binary: 'mock',
        async execFile(_, __, opts) {
          seenEnv = opts.env
          return { stdout: '{"ok":true,"result":{"hosts":[]}}', stderr: '' }
        }
      })
      await cli.listProjectEnvironments!()
      assert.ok(seenEnv)
      const lowerKeys = Object.keys(seenEnv).map((k) => k.toLowerCase())
      assert.ok(!lowerKeys.includes('orca_environment'))
      assert.ok(!lowerKeys.includes('orca_pairing_code'))
    } finally {
      if (prevMixed === undefined) delete process.env.Orca_Environment
      else process.env.Orca_Environment = prevMixed
      if (prevCode === undefined) delete process.env.orca_pairing_code
      else process.env.orca_pairing_code = prevCode
    }
  })

  test('查看和读历史走 --environment，投递走 --on，跨设备引用不生成指向错误设备的命令', async () => {
    const calls: string[][] = []
    const cli = createOrcaCli({
      binary: 'mock',
      async execFile(_, args) {
        calls.push([...args])
        return { stdout: '{"ok":true,"result":{}}', stderr: '' }
      }
    })
    await cli.inspectAgentSession!(sid, peer)
    await cli.readChatHistory!(sid, { environment: peer })
    await cli.sendToProjectSession!(sid, 'test', 'test', { environment: peer })
    for (const call of calls.slice(0, 2)) {
      assert.equal(call[call.indexOf('--environment') + 1], peer.id)
    }
    assert.equal(calls[2][calls[2].indexOf('--on') + 1], peer.id)
    assert.ok(!calls[2].includes('--environment'))
    assert.ok(calls[2].includes('orca_session_id:' + sid))
    await assert.rejects(() => cli.listProjectSessions!({ ...peer, id: '--wrong' }))
    assert.equal(calls.length, 3)
    assert.ok(referenceReadCommand(sid, peer).includes('--environment peer-a'))
    assert.ok(!referenceReadCommand(sid, peer, peer).includes('--environment'))
    assert.ok(!referenceReadCommand(sid, undefined, peer).includes('orca agent read'))
  })

  test('同 ID 的本地与配对会话各自同步，续派不换设备，离线不会误判完成', async () => {
    const root = createTree({
      title: '回归', rootSessionKind: 'project', rootProjectSession: { worktreeId: 'wt-one' },
      rootChatId: sid
    })
    const tree = addChildNode(root, root.rootId, { title: '分支', role: 'explore', id: 'child' }).tree
    const treeId = tree.id
    const reads: string[] = [], sends: string[] = [], polls: string[] = []
    let offline = false
    const cli: OrcaCli = {
      ...createOrcaCli({ execFile: async () => { throw new Error('unexpected CLI operation') } }),
      async listWorktreeRuntimeSnapshot(env) {
        polls.push(env?.id ?? 'local')
        if (env && offline) throw new Error('disconnected')
        return {
          runtimeByChatId: {},
          projectSnapshotsBySessionId: { [sid]: {
            sessionId: sid, updatedAt: 5000, state: 'done', hostId: 'local',
            lastSaid: env ? '配对回复' : '本机回复', worktreeId: 'wt-one'
          } }
        }
      },
      async inspectAgentSession(sessionId, env) {
        reads.push(env?.id ?? 'local')
        return { sessionId, found: true, activePlaces: [{}], places: [{}], updatedAt: 1000, lastSaid: '旧消息' }
      },
      async sendToProjectSession(_, __, ___, options) {
        sends.push(options?.environment?.id ?? 'local')
        return { raw: {}, recipient: sid }
      }
    }
    const host = mockHost({
      storage: { 'mindtree.state.v1': JSON.parse(JSON.stringify({ version: 1, trees: [tree] })) },
      settings: { enableLocalAiAssist: false, closeChildChatOnDecide: false }
    })
    let handle: RegisteredWorkerHandle
    const worker = await mountWorker({
      default(orca: OrcaWorkerApi) {
        handle = registerWorkerHandlers(orca, {
          cli, now: () => 2000, backgroundSync: { enabled: false }, autoDistill: { enabled: false }
        })
      },
      async deactivate() { await handle.dispose() }
    }, { host })
    try {
      const target = { kind: 'project' as const, sessionId: sid, projectSession: project }
      const request = { treeId, nodeIds: ['child'] }
      const initial = await worker.request('mindtree.dispatchNodes', { ...request, target })
      assert.equal(initial.results[0].ok, true)
      assert.equal(initial.tree.nodes.child.projectSession?.environment?.id, peer.id)
      assert.equal(findOccupiedProjectSessionsInTree(initial.tree).size, 2)
      const preview = buildMainExecutionPayload(initial.tree, { treeId, chatNodeIds: [tree.rootId, 'child'] })
      assert.equal(preview.chats.length, 2)
      assert.ok(preview.body.includes('--environment peer-a'))

      offline = true
      const stale = await worker.request('mindtree.refreshChatting', { treeId })
      assert.deepEqual(stale.unavailableDevices, [peer.name])
      assert.equal(stale.tree?.nodes.child.status, 'chatting')
      assert.equal(stale.tree?.nodes.child.sessionDisconnected, undefined)
      assert.deepEqual(reads, [peer.id])
      offline = false
      polls.length = 0
      const synced = (await worker.request('mindtree.refreshChatting', { treeId })).tree!
      assert.deepEqual(polls.sort(), ['local', peer.id])
      assert.equal(synced.nodes[synced.rootId].lastSaid, '本机回复')
      assert.equal(synced.nodes.child.lastSaid, '配对回复')
      assert.equal(synced.nodes.child.projectSession?.runtimeState, 'done')
      assert.equal(synced.nodes.child.status, 'waiting')
      const wrong = await worker.request('mindtree.dispatchNodes', {
        ...request, target: { ...target, projectSession: { worktreeId: 'wt-one' } }
      })
      assert.equal(wrong.results[0].ok, false)
      const followUp = await worker.request('mindtree.dispatchNodes', { ...request, followUpInstruction: '补充' })
      assert.ok(followUp.results[0].ok)
      const opened = await worker.request('mindtree.openChat', {
        treeId, nodeId: 'child', sessionKind: 'project', chatId: sid
      })
      assert.equal(opened.mode, 'manual_guide')
      assert.ok(opened.message?.includes(peer.name))
      const rebound = await worker.request('mindtree.rebindNodeSession', {
        treeId, nodeId: tree.rootId, sessionId: 'another', projectSession: project
      })
      assert.equal(rebound.tree.rootProjectSession?.environment?.id, peer.id)
      await worker.request('mindtree.mergeToMain', { treeId, nodeIds: [], summaryText: '测试汇总' })
      assert.deepEqual(sends, [peer.id, peer.id, peer.id])
      assert.ok(reads.every((id) => id === peer.id))
    } finally {
      await worker.deactivate()
    }
  })

  test('已归档/无活跃分叉的远端根节点不触发常驻轮询；手动/活跃树/含活跃分叉时正常同步，且回退 rootChatId', async () => {
    const archivedRemoteBase = createTree({
      title: '历史远端树',
      rootSessionKind: 'project',
      rootProjectSession: project,
      rootChatId: sid
    })
    // Simulate a legacy/partial root where only tree.rootChatId & tree.rootProjectSession exist
    const archivedRemote = {
      ...archivedRemoteBase,
      nodes: {
        ...archivedRemoteBase.nodes,
        [archivedRemoteBase.rootId]: {
          ...archivedRemoteBase.nodes[archivedRemoteBase.rootId],
          chatId: undefined,
          projectSession: undefined
        }
      }
    }
    const localTreeBase = createTree({
      title: '纯本机树',
      rootSessionKind: 'project',
      rootProjectSession: { worktreeId: 'wt-local' },
      rootChatId: 'local-root'
    })
    const localWithChild = addChildNode(localTreeBase, localTreeBase.rootId, {
      id: 'local-child',
      role: 'explore',
      title: '本机活跃分叉'
    }).tree
    const activeLocalTree = markNodeDispatched(localWithChild, 'local-child', {
      sessionKind: 'project',
      projectSession: { worktreeId: 'wt-local-child' },
      chatId: 'local-child-session',
      dispatchedAt: 1000
    })

    // 1. Default sync demand MUST exclude idle remote root (both core & mainview)
    assert.deepEqual(getSyncableNodes(archivedRemote), [])
    assert.deepEqual(getSyncableNodesMainView(archivedRemote), [])
    assert.equal(computeGlobalSyncDemand([archivedRemote]).hasAny, false)

    // 2. Explicit includeIdleRemoteRoot picks up root even when only tree.rootChatId is populated
    assert.deepEqual(
      getSyncableNodes(archivedRemote, { includeIdleRemoteRoot: true }).map((n) => n.id),
      [archivedRemote.rootId]
    )
    assert.deepEqual(
      getSyncableNodesMainView(archivedRemote, { includeIdleRemoteRoot: true }).map((n) => n.id),
      [archivedRemote.rootId]
    )

    // 3. Worker background sync stays completely idle when only archived remote-root tree exists
    const polled: string[] = []
    const cli: OrcaCli = {
      ...createOrcaCli({ execFile: async () => { throw new Error('unexpected CLI') } }),
      async listWorktreeRuntimeSnapshot(env) {
        polled.push(env?.id ?? 'local')
        return {
          runtimeByChatId: {},
          projectSnapshotsBySessionId: {
            [sid]: {
              sessionId: sid,
              worktreeId: 'wt-one',
              state: 'working',
              lastSaid: '远端根节点最新状态',
              updatedAt: 9000
            },
            'local-child-session': {
              sessionId: 'local-child-session',
              worktreeId: 'wt-local-child',
              state: 'done',
              lastSaid: '本机分叉已完成',
              updatedAt: 9000
            }
          }
        }
      }
    }

    const idleHost = mockHost({
      storage: { 'mindtree.state.v1': JSON.parse(JSON.stringify({ version: 1, trees: [archivedRemote] })) },
      settings: { enableLocalAiAssist: false, closeChildChatOnDecide: false }
    })
    let idleHandle: RegisteredWorkerHandle
    const idleWorker = await mountWorker({
      default(orca: OrcaWorkerApi) {
        idleHandle = registerWorkerHandlers(orca, {
          cli,
          now: () => 10_000,
          backgroundSync: { enabled: true, chattingIntervalMs: 20, queuedIntervalMs: 20, waitingIntervalMs: 20 },
          autoDistill: { enabled: false }
        })
      },
      async deactivate() { await idleHandle.dispose() }
    }, { host: idleHost })
    try {
      await new Promise((r) => setTimeout(r, 80))
      assert.deepEqual([...polled], [], '仅存在无活跃分叉的历史远端树时，后台定时器绝不应触发轮询')

      // Global background refresh also skips idle remote root
      await idleWorker.request('mindtree.refreshChatting', {})
      assert.deepEqual([...polled], [])

      // Explicit single-tree refresh (active tree) DOES sync the remote root without washing environment
      const singleRes = await idleWorker.request('mindtree.refreshChatting', { treeId: archivedRemote.id })
      assert.deepEqual([...polled], [peer.id])
      assert.deepEqual(singleRes.tree?.rootProjectSession?.environment, peer)
      assert.equal(singleRes.tree?.rootProjectSession?.runtimeState, 'working')
      assert.equal(singleRes.tree?.nodes[archivedRemote.rootId].lastSaid, '远端根节点最新状态')
    } finally {
      await idleWorker.deactivate()
    }

    // 4. Global refresh with an active local tree + an archived remote tree MUST NOT query the archived peer;
    //    manual refresh with includeRemoteRootTreeId DOES refresh the viewed remote root.
    polled.length = 0
    const mixedHost = mockHost({
      storage: {
        'mindtree.state.v1': JSON.parse(JSON.stringify({
          version: 1,
          trees: [activeLocalTree, archivedRemote]
        }))
      },
      settings: { enableLocalAiAssist: false, closeChildChatOnDecide: false }
    })
    let mixedHandle: RegisteredWorkerHandle
    const mixedWorker = await mountWorker({
      default(orca: OrcaWorkerApi) {
        mixedHandle = registerWorkerHandlers(orca, {
          cli,
          now: () => 10_000,
          backgroundSync: { enabled: false },
          autoDistill: { enabled: false }
        })
      },
      async deactivate() { await mixedHandle.dispose() }
    }, { host: mixedHost })
    try {
      const bgRes = await mixedWorker.request('mindtree.refreshChatting', {})
      assert.deepEqual([...polled], ['local'], '静默刷新纯本机活跃分叉时绝不能附带查询历史远端树')
      assert.deepEqual(bgRes.waitingNodeIds, ['local-child'])

      polled.length = 0
      const manualRemote = await mixedWorker.request('mindtree.refreshChatting', {
        includeRemoteRootTreeId: archivedRemote.id
      })
      assert.ok(polled.includes(peer.id), '手动刷新当前查看的远端树应刷新其远端根节点')
      const refreshedRemote = manualRemote.trees?.find((t) => t.id === archivedRemote.id)
      assert.equal(refreshedRemote?.rootProjectSession?.runtimeState, 'working')
      assert.deepEqual(refreshedRemote?.rootProjectSession?.environment, peer)
    } finally {
      await mixedWorker.deactivate()
    }
  })

  test('applyChatStatusRefresh 仅存 tree.rootProjectSession 时保留远端 environment 不被洗成本机', () => {
    const base = createTree({
      title: '仅存 rootProjectSession',
      rootSessionKind: 'project',
      rootProjectSession: { worktreeId: 'wt-one', repoName: 'repo', workspaceName: 'main', environment: peer },
      rootChatId: sid
    })
    const tree = {
      ...base,
      nodes: {
        ...base.nodes,
        [base.rootId]: {
          ...base.nodes[base.rootId],
          projectSession: undefined
        }
      }
    }
    const key = projectSessionKey(sid, peer)
    const refreshed = applyChatStatusRefresh(
      tree,
      {},
      6000,
      undefined,
      undefined,
      {
        [key]: {
          sessionId: sid,
          worktreeId: 'wt-one',
          repoName: 'repo',
          workspaceName: 'main',
          state: 'working',
          lastSaid: '远端新回复',
          updatedAt: 5500
        }
      }
    )
    assert.deepEqual(refreshed.tree.rootProjectSession?.environment, peer)
    assert.deepEqual(refreshed.tree.nodes[tree.rootId].projectSession?.environment, peer)
    assert.equal(refreshed.tree.rootProjectSession?.runtimeState, 'working')
    assert.equal(refreshed.tree.nodes[tree.rootId].lastSaid, '远端新回复')
  })

  test('handleRefresh 反馈解耦：离线设备警告绝不短路 waitingIds 提示，纯本机视图不因无关离线设备标红', () => {
    const localTree = createTree({
      title: '本机树',
      rootSessionKind: 'project',
      rootProjectSession: { worktreeId: 'wt-local' },
      rootChatId: 'local-1'
    })
    const remoteTree = createTree({
      title: '远端树',
      rootSessionKind: 'project',
      rootProjectSession: project,
      rootChatId: sid
    })

    // Manual refresh: BOTH unavailable AND waitingIds -> BOTH surfaced, local tree dot stays green
    const manualCombined = evaluateRefreshFeedback({
      res: {
        unavailableDevices: [peer.name],
        unavailableEnvironmentIds: [peer.id],
        waitingNodeIds: ['n_local_done'],
        changedNodeIds: ['n_local_done']
      },
      silent: false,
      hasSyncDemand: true,
      activeTree: localTree
    })
    assert.equal(manualCombined.syncStatus.offline, false)
    assert.equal(manualCombined.syncStatus.text, '已实时同步')
    assert.ok(manualCombined.toast?.message.includes('1 个分叉已回复完成，等你拍板'))
    assert.ok(manualCombined.toast?.message.includes(peer.name))

    // Silent refresh: BOTH unavailable AND waitingIds -> waitingIds still toasted without error spam
    const silentCombined = evaluateRefreshFeedback({
      res: {
        unavailableDevices: [peer.name],
        unavailableEnvironmentIds: [peer.id],
        waitingNodeIds: ['n_local_done'],
        changedNodeIds: ['n_local_done']
      },
      silent: true,
      hasSyncDemand: true,
      activeTree: localTree
    })
    assert.equal(silentCombined.syncStatus.offline, false)
    assert.equal(silentCombined.toast?.isError, false)
    assert.ok(silentCombined.toast?.message.includes('1 个分叉已回复完成，等你拍板'))

    // Viewing the remote tree itself whose peer is unavailable -> syncStatus marks offline
    const remoteAffected = evaluateRefreshFeedback({
      res: {
        unavailableDevices: [peer.name],
        unavailableEnvironmentIds: [peer.id],
        waitingNodeIds: [],
        changedNodeIds: []
      },
      silent: false,
      hasSyncDemand: true,
      activeTree: remoteTree
    })
    assert.equal(remoteAffected.syncStatus.offline, true)
    assert.equal(remoteAffected.syncStatus.text, '部分设备未同步')
    assert.equal(remoteAffected.syncStatus.title, peer.name)
    assert.equal(remoteAffected.toast?.isError, true)
  })

  test('createProjectPicker 快速切换设备丢弃乱序 revision，弹窗关闭后慢请求不弹迟到 Toast', async () => {
    class FakeOption {
      text: string
      value: string
      constructor(text: string, value: string) { this.text = text; this.value = value }
    }
    class FakeSelect {
      className = ''
      hidden = false
      value = 'local'
      isConnected = true
      attrs: Record<string, string> = {}
      children: FakeOption[] = []
      listeners: Record<string, Array<() => void>> = {}
      setAttribute(k: string, v: string) { this.attrs[k] = v }
      addEventListener(k: string, fn: () => void) { (this.listeners[k] ??= []).push(fn) }
      replaceChildren(...opts: FakeOption[]) { this.children = opts }
    }
    const prevDoc = (globalThis as Record<string, unknown>).document
    const prevOption = (globalThis as Record<string, unknown>).Option
    let createdSelect: FakeSelect | null = null
    ;(globalThis as Record<string, unknown>).Option = FakeOption
    ;(globalThis as Record<string, unknown>).document = {
      createElement() {
        createdSelect = new FakeSelect()
        return createdSelect
      }
    }
    try {
      const warns: string[] = []
      const pending = new Map<string, { resolve: (v: ProjectSessionPage) => void; reject: (e: Error) => void }>()
      const fakeInput = {
        className: 'mv-input',
        before() {}
      } as unknown as HTMLInputElement

      const fetchSessions = createProjectPicker(
        fakeInput,
        (scope) => new Promise<ProjectSessionPage>((resolve, reject) => { pending.set(scope, { resolve, reject }) }),
        () => {},
        (msg) => warns.push(msg)
      )

      // 1. Rapid switch: request #1 ('local') is slow, request #2 ('peer-a') settles first
      const p1 = fetchSessions()
      createdSelect!.value = peer.id
      const p2 = fetchSessions()

      pending.get(peer.id)!.resolve({
        environments: [peer],
        sessions: [{
          sessionId: 'remote-fresh', title: '远端最新', state: 'done', surface: 'chat',
          worktreeId: 'wt-1', worktreeSelector: 'id:wt-1', isChildWorker: false, updatedAt: 200, environment: peer
        }],
        unavailable: []
      })
      const r2 = await p2
      assert.equal(r2?.[0].sessionId, 'remote-fresh')

      // Slow request #1 arrives late with an unavailable warning -> MUST be discarded silently
      pending.get('local')!.resolve({
        environments: [],
        sessions: [{
          sessionId: 'stale-local', title: '旧本机', state: 'done', surface: 'chat',
          worktreeId: 'wt-0', worktreeSelector: 'id:wt-0', isChildWorker: false, updatedAt: 100
        }],
        unavailable: ['过期提示']
      })
      assert.equal(await p1, null)
      assert.deepEqual([...warns], [])

      // 2. Dialog closed via DOM detach while slow request is in flight -> no late warn Toast
      pending.clear()
      const p3 = fetchSessions()
      createdSelect!.isConnected = false
      pending.get(peer.id)!.reject(new Error('late network error'))
      assert.equal(await p3, null)
      assert.deepEqual([...warns], [])

      // 3. Explicit dispose() cancels in-flight request and suppresses late unavailable warning
      createdSelect!.isConnected = true
      pending.clear()
      const fetchSessions2 = createProjectPicker(
        fakeInput,
        (scope) => new Promise<ProjectSessionPage>((resolve, reject) => { pending.set(scope, { resolve, reject }) }),
        () => {},
        (msg) => warns.push(msg)
      )
      const p4 = fetchSessions2()
      fetchSessions2.dispose()
      pending.get('local')!.resolve({ environments: [], sessions: [], unavailable: ['迟到设备'] })
      assert.equal(await p4, null)
      assert.deepEqual([...warns], [])
    } finally {
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document
      else (globalThis as Record<string, unknown>).document = prevDoc
      if (prevOption === undefined) delete (globalThis as Record<string, unknown>).Option
      else (globalThis as Record<string, unknown>).Option = prevOption
    }
  })

  test('远端 distillConclusion、sendMainExecution 与无参 mindtree.listProjectSessions 协议兼容', async () => {
    const base = createTree({
      title: '远端全链路',
      rootSessionKind: 'project',
      rootProjectSession: { worktreeId: 'wt-root', repoName: 'repo', workspaceName: 'main', environment: peer },
      rootChatId: 'root-remote-1'
    })
    const withChild = addChildNode(base, base.rootId, { id: 'c1', role: 'decision', title: '远端分支' }).tree
    const tree = markNodeDispatched(withChild, 'c1', {
      sessionKind: 'project',
      projectSession: project,
      chatId: sid,
      dispatchedAt: 1000
    })

    const historyEnvs: Array<string | undefined> = []
    const snapEnvs: Array<string | undefined> = []
    const inspectEnvs: Array<string | undefined> = []
    const sendEnvs: Array<string | undefined> = []

    const cli: OrcaCli = {
      ...createOrcaCli({ execFile: async () => { throw new Error('unexpected CLI') } }),
      async listProjectEnvironments() { return [peer] },
      async listProjectSessions(env) {
        return [{
          sessionId: env ? sid : 'local-s1',
          title: env ? '远端会话' : '本机会话',
          state: 'done',
          surface: 'chat',
          worktreeId: 'wt-one',
          worktreeSelector: 'id:wt-one',
          isChildWorker: false,
          updatedAt: 3000,
          ...(env ? { environment: env } : {})
        }]
      },
      async listWorktreeRuntimeSnapshot(env) {
        snapEnvs.push(env?.id)
        return {
          runtimeByChatId: {},
          projectSnapshotsBySessionId: {
            [sid]: {
              sessionId: sid,
              worktreeId: 'wt-one',
              state: 'done',
              lastSaid: '远端分支最终定论：优先采用按设备 ID 隔离快照并保留离线状态。',
              updatedAt: 4000
            }
          }
        }
      },
      async readChatHistory(_chatId, opts) {
        historyEnvs.push(opts?.environment?.id)
        return {
          messages: [
            { role: 'assistant', text: '远端分支最终定论：优先采用按设备 ID 隔离快照并保留离线状态。' }
          ],
          limited: false,
          state: 'done'
        }
      },
      async inspectAgentSession(sessionId, env) {
        inspectEnvs.push(env?.id)
        return { sessionId, found: true, activePlaces: [{}], places: [{}], title: '远端主线', updatedAt: 4000 }
      },
      async sendToProjectSession(sessionId, _subject, _body, opts) {
        sendEnvs.push(opts?.environment?.id)
        return { raw: {}, recipient: sessionId }
      }
    }

    const host = mockHost({
      storage: { 'mindtree.state.v1': JSON.parse(JSON.stringify({ version: 1, trees: [tree] })) },
      settings: { enableLocalAiAssist: false, closeChildChatOnDecide: false }
    })
    let handle: RegisteredWorkerHandle
    const worker = await mountWorker({
      default(orca: OrcaWorkerApi) {
        handle = registerWorkerHandlers(orca, {
          cli,
          now: () => 5000,
          backgroundSync: { enabled: false },
          autoDistill: { enabled: false }
        })
      },
      async deactivate() { await handle.dispose() }
    }, { host })
    try {
      // Optional input on mindtree.listProjectSessions (no args) works and compiles
      const defaultPage = await worker.request('mindtree.listProjectSessions')
      assert.equal(defaultPage.sessions.length, 1)
      assert.equal(defaultPage.sessions[0].sessionId, 'local-s1')

      // Remote distillConclusion passes --environment on both snapshot and history read
      const distilled = await worker.request('mindtree.distillConclusion', {
        treeId: tree.id,
        nodeId: 'c1'
      })
      assert.ok(distilled.conclusion.includes('按设备 ID 隔离快照'))
      assert.deepEqual(snapEnvs, [peer.id])
      assert.deepEqual(historyEnvs, [peer.id])

      // Remote sendMainExecution via HTTP server (real worker backend) routes via --environment + --on
      // and preserves rootProjectSession.environment
      await handle!.ensureServerRunning()
      const status = await worker.request('mindtree.getMainViewStatus')
      assert.ok(status.url)
      const parsedUrl = new URL(status.url!)
      const token = parsedUrl.searchParams.get('token') ?? ''
      const baseUrl = `${parsedUrl.protocol}//${parsedUrl.host}`
      const headers = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        Origin: baseUrl
      }
      const previewRes = await fetch(`${baseUrl}/api/main-plan/execution/preview`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          includePlan: false,
          nodeIds: ['c1'],
          chatNodeIds: ['c1'],
          instruction: '按远端方案执行'
        })
      })
      assert.equal(previewRes.status, 200)
      const previewJson = (await previewRes.json()) as { body: string }

      const sendRes = await fetch(`${baseUrl}/api/main-plan/execution/send`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          treeId: tree.id,
          includePlan: false,
          nodeIds: ['c1'],
          chatNodeIds: ['c1'],
          instruction: '按远端方案执行',
          expectedBody: previewJson.body
        })
      })
      assert.equal(sendRes.status, 200)
      const sendJson = (await sendRes.json()) as { tree: typeof tree }
      assert.deepEqual(inspectEnvs, [peer.id])
      assert.deepEqual(sendEnvs, [peer.id])
      assert.deepEqual(sendJson.tree.rootProjectSession?.environment, peer)
      assert.deepEqual(sendJson.tree.nodes[tree.rootId].projectSession?.environment, peer)
    } finally {
      await worker.deactivate()
    }
  })
})
