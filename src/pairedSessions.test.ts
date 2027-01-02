import { readFileSync } from 'node:fs'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createOrcaCli, listProjectSessionPage, stripRoutingEnvVars, type OrcaCli } from './cli.ts'
import { addChildNode, applyChatStatusRefresh, createTree, getSyncableNodes, markNodeDispatched } from './core/tree.ts'
import { buildMainExecutionPayload } from './core/mainPlan.ts'
import {
  projectSessionKey,
  referenceReadCommand,
  type ProjectSessionPage,
  type ProjectSessionRef,
  type ProjectSessionSnapshot
} from './core/types.ts'
import {
  computeActiveTreeSyncStatus,
  computeGlobalSyncDemand,
  evaluateRefreshFeedback,
  findOccupiedProjectSessionsInTree,
  getSyncableNodes as getSyncableNodesMainView,
  getTreeRemoteEnvironmentsLocal,
  reconcileSyncIndicatorElement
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

  test('handleRefresh 反馈解耦：纯本机树不被无关离线设备弹红框或标红，受影响远端树绝不短路 waitingIds', () => {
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

    // 1. Pure local tree manual refresh with unrelated offline peer & NO waitingIds -> zero red error toast
    const localManualIdle = evaluateRefreshFeedback({
      res: {
        unavailableDevices: [peer.name],
        unavailableEnvironmentIds: [peer.id],
        waitingNodeIds: [],
        changedNodeIds: []
      },
      silent: false,
      hasSyncDemand: true,
      activeTree: localTree
    })
    assert.equal(localManualIdle.syncStatus.offline, false)
    assert.equal(localManualIdle.syncStatus.text, '已实时同步')
    assert.equal(localManualIdle.toast?.isError, false)
    assert.ok(!localManualIdle.toast?.message.includes(peer.name))

    // 2. Pure local tree manual refresh with unrelated offline peer & waitingIds -> clean waiting toast, green dot
    const localManualWaiting = evaluateRefreshFeedback({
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
    assert.equal(localManualWaiting.syncStatus.offline, false)
    assert.equal(localManualWaiting.syncStatus.text, '已实时同步')
    assert.equal(localManualWaiting.toast?.isError, false)
    assert.ok(localManualWaiting.toast?.message.includes('1 个分叉已回复完成，等你拍板'))
    assert.ok(!localManualWaiting.toast?.message.includes(peer.name))

    // 3. Affected remote tree manual refresh with BOTH unavailable AND waitingIds -> BOTH surfaced (never short-circuited)
    const remoteManualCombined = evaluateRefreshFeedback({
      res: {
        unavailableDevices: [peer.name],
        unavailableEnvironmentIds: [peer.id],
        waitingNodeIds: ['n_sibling_done'],
        changedNodeIds: ['n_sibling_done']
      },
      silent: false,
      hasSyncDemand: true,
      activeTree: remoteTree
    })
    assert.equal(remoteManualCombined.syncStatus.offline, true)
    assert.equal(remoteManualCombined.syncStatus.text, '部分设备未同步')
    assert.ok(remoteManualCombined.toast?.message.includes('1 个分叉已回复完成，等你拍板'))
    assert.ok(remoteManualCombined.toast?.message.includes(peer.name))

    // 4. Silent refresh with BOTH unavailable AND waitingIds -> waitingIds still toasted without error spam
    const silentCombined = evaluateRefreshFeedback({
      res: {
        unavailableDevices: [peer.name],
        unavailableEnvironmentIds: [peer.id],
        waitingNodeIds: ['n_local_done'],
        changedNodeIds: ['n_local_done']
      },
      silent: true,
      hasSyncDemand: true,
      activeTree: remoteTree
    })
    assert.equal(silentCombined.syncStatus.offline, true)
    assert.equal(silentCombined.toast?.isError, false)
    assert.ok(silentCombined.toast?.message.includes('1 个分叉已回复完成，等你拍板'))

    // 5. Viewing the remote tree itself whose peer is unavailable (no progress) -> red dot + error toast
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

  test('远端主线下仅有本机或异设备分叉时后台不拉取远端根；离线设备 30s→60s→120s→300s 退避且显式刷新立即清零重试', async () => {
    const peerB = { id: 'peer-b', name: '备机' }
    const remoteRootBase = createTree({
      title: '远端根配本机分叉',
      rootSessionKind: 'project',
      rootProjectSession: project,
      rootChatId: sid
    })
    const withLocalChild = addChildNode(remoteRootBase, remoteRootBase.rootId, {
      id: 'local-branch',
      role: 'explore',
      title: '纯本机等待分叉'
    }).tree
    const remoteRootWithLocalWaiting = {
      ...markNodeDispatched(withLocalChild, 'local-branch', {
        sessionKind: 'project',
        projectSession: { worktreeId: 'wt-local' },
        chatId: 'local-branch-sid',
        dispatchedAt: 1000
      })
    }
    remoteRootWithLocalWaiting.nodes['local-branch'].status = 'waiting'

    // 1. Remote root + ONLY local waiting child -> default getSyncableNodes MUST NOT drag remote root in
    assert.deepEqual(getSyncableNodes(remoteRootWithLocalWaiting).map((n) => n.id), ['local-branch'])
    assert.deepEqual(getSyncableNodesMainView(remoteRootWithLocalWaiting).map((n) => n.id), ['local-branch'])
    // Explicit includeIdleRemoteRoot DOES include remote root
    assert.deepEqual(
      getSyncableNodes(remoteRootWithLocalWaiting, { includeIdleRemoteRoot: true }).map((n) => n.id),
      [remoteRootWithLocalWaiting.rootId, 'local-branch']
    )
    assert.deepEqual(
      getSyncableNodesMainView(remoteRootWithLocalWaiting, { includeIdleRemoteRoot: true }).map((n) => n.id),
      [remoteRootWithLocalWaiting.rootId, 'local-branch']
    )

    // 2. Remote root (peer-a) + branch on DIFFERENT peer (peer-b) -> MUST NOT drag peer-a root in
    const withPeerBChild = addChildNode(remoteRootBase, remoteRootBase.rootId, {
      id: 'peer-b-branch',
      role: 'explore',
      title: '备机分叉'
    }).tree
    const remoteRootWithPeerB = markNodeDispatched(withPeerBChild, 'peer-b-branch', {
      sessionKind: 'project',
      projectSession: { worktreeId: 'wt-b', environment: peerB },
      chatId: 'peer-b-sid',
      dispatchedAt: 1000
    })
    assert.deepEqual(getSyncableNodes(remoteRootWithPeerB).map((n) => n.id), ['peer-b-branch'])
    assert.deepEqual(getSyncableNodesMainView(remoteRootWithPeerB).map((n) => n.id), ['peer-b-branch'])

    // 3. Remote root (peer-a) + branch on SAME peer (peer-a) -> piggybacks root at zero extra CLI cost
    const withSamePeerChild = addChildNode(remoteRootBase, remoteRootBase.rootId, {
      id: 'peer-a-branch',
      role: 'explore',
      title: '同设备远端分叉'
    }).tree
    const remoteTreeActive = markNodeDispatched(withSamePeerChild, 'peer-a-branch', {
      sessionKind: 'project',
      projectSession: project,
      chatId: 'peer-a-child-sid',
      dispatchedAt: 1000
    })
    assert.deepEqual(
      getSyncableNodes(remoteTreeActive).map((n) => n.id),
      [remoteTreeActive.rootId, 'peer-a-branch']
    )
    assert.deepEqual(
      getSyncableNodesMainView(remoteTreeActive).map((n) => n.id),
      [remoteTreeActive.rootId, 'peer-a-branch']
    )

    // 4. Worker backoff progression: 30s -> 60s -> 120s -> 300s (capped), skipping CLI during cooldown
    //    so pure local refresh is never blocked; explicit refresh bypasses & resets backoff immediately.
    const pureLocalBase = createTree({
      title: '纯本机活跃树',
      rootSessionKind: 'project',
      rootProjectSession: { worktreeId: 'wt-pure-local' },
      rootChatId: 'pure-local-root'
    })
    const pureLocalTree = markNodeDispatched(
      addChildNode(pureLocalBase, pureLocalBase.rootId, { id: 'lc1', role: 'implement', title: '本机任务' }).tree,
      'lc1',
      {
        sessionKind: 'project',
        projectSession: { worktreeId: 'wt-lc1' },
        chatId: 'lc1-sid',
        dispatchedAt: 1000
      }
    )

    let clock = 100_000
    let peerOffline = true
    const polledEnvs: string[] = []
    const cli: OrcaCli = {
      ...createOrcaCli({ execFile: async () => { throw new Error('unexpected CLI') } }),
      async listWorktreeRuntimeSnapshot(env) {
        polledEnvs.push(env?.id ?? 'local')
        if (env?.id === peer.id && peerOffline) throw new Error('peer timeout')
        const projectSnapshotsBySessionId: Record<string, ProjectSessionSnapshot> = env
          ? {
              'peer-a-child-sid': {
                sessionId: 'peer-a-child-sid',
                worktreeId: 'wt-one',
                state: 'done',
                lastSaid: '远端已恢复',
                updatedAt: clock
              }
            }
          : {
              'lc1-sid': {
                sessionId: 'lc1-sid',
                worktreeId: 'wt-lc1',
                state: 'working',
                lastSaid: '本机执行中',
                updatedAt: clock
              }
            }
        return { runtimeByChatId: {}, projectSnapshotsBySessionId }
      }
    }

    const host = mockHost({
      storage: {
        'mindtree.state.v1': JSON.parse(JSON.stringify({
          version: 1,
          trees: [pureLocalTree, remoteTreeActive]
        }))
      },
      settings: { enableLocalAiAssist: false, closeChildChatOnDecide: false }
    })
    let handle: RegisteredWorkerHandle
    const worker = await mountWorker({
      default(orca: OrcaWorkerApi) {
        handle = registerWorkerHandlers(orca, {
          cli,
          now: () => clock,
          backgroundSync: { enabled: false },
          autoDistill: { enabled: false }
        })
      },
      async deactivate() { await handle.dispose() }
    }, { host })
    try {
      // Failure #1 at t=100_000 -> backoff 30_000 (nextRetryAt = 130_000)
      const r1 = await worker.request('mindtree.refreshChatting', {})
      assert.deepEqual([...polledEnvs].sort(), ['local', peer.id])
      assert.deepEqual(r1.unavailableDevices, [peer.name])

      // Within 30s cooldown (t=115_000) -> skips peer-a completely, only polls local!
      polledEnvs.length = 0
      clock = 115_000
      const r2 = await worker.request('mindtree.refreshChatting', {})
      assert.deepEqual([...polledEnvs], ['local'])
      assert.deepEqual(r2.unavailableDevices, [peer.name])

      // Failure #2 at t=130_000 -> backoff 60_000 (nextRetryAt = 190_000)
      polledEnvs.length = 0
      clock = 130_000
      await worker.request('mindtree.refreshChatting', {})
      assert.deepEqual([...polledEnvs].sort(), ['local', peer.id])

      polledEnvs.length = 0
      clock = 189_000
      await worker.request('mindtree.refreshChatting', {})
      assert.deepEqual([...polledEnvs], ['local'])

      // Failure #3 at t=190_000 -> backoff 120_000 (nextRetryAt = 310_000)
      polledEnvs.length = 0
      clock = 190_000
      await worker.request('mindtree.refreshChatting', {})
      assert.deepEqual([...polledEnvs].sort(), ['local', peer.id])

      polledEnvs.length = 0
      clock = 309_000
      await worker.request('mindtree.refreshChatting', {})
      assert.deepEqual([...polledEnvs], ['local'])

      // Failure #4 at t=310_000 -> backoff capped at 300_000 (nextRetryAt = 610_000)
      polledEnvs.length = 0
      clock = 310_000
      await worker.request('mindtree.refreshChatting', {})
      assert.deepEqual([...polledEnvs].sort(), ['local', peer.id])

      polledEnvs.length = 0
      clock = 609_000
      await worker.request('mindtree.refreshChatting', {})
      assert.deepEqual([...polledEnvs], ['local'])

      // Failure #5 at t=610_000 -> remains capped at 300_000 (nextRetryAt = 910_000)
      polledEnvs.length = 0
      clock = 610_000
      await worker.request('mindtree.refreshChatting', {})
      assert.deepEqual([...polledEnvs].sort(), ['local', peer.id])

      // Explicit refresh of the remote tree during cooldown (t=620_000) bypasses cooldown & clears backoff!
      peerOffline = false
      polledEnvs.length = 0
      clock = 620_000
      const forced = await worker.request('mindtree.refreshChatting', {
        includeRemoteRootTreeId: remoteTreeActive.id
      })
      assert.deepEqual([...polledEnvs].sort(), ['local', peer.id])
      assert.equal(forced.unavailableDevices, undefined)
      const recovered = forced.trees?.find((t) => t.id === remoteTreeActive.id)
      assert.equal(recovered?.nodes['peer-a-branch'].status, 'waiting')

      // After recovery, subsequent global background poll queries peer-a immediately (backoff cleared)
      polledEnvs.length = 0
      clock = 621_000
      await worker.request('mindtree.refreshChatting', {})
      assert.deepEqual([...polledEnvs].sort(), ['local', peer.id])
    } finally {
      await worker.deactivate()
    }
  })

  test('getTreeRemoteEnvironmentsLocal 忽略已终态（decided/rejected）历史远端分叉，且 applyServerState 状态收敛自动清红灯', () => {
    const localRoot = createTree({
      title: '本机主线含历史远端分叉',
      rootSessionKind: 'project',
      rootProjectSession: { worktreeId: 'wt-local' },
      rootChatId: 'local-root-1'
    })
    const withBranches = addChildNode(
      addChildNode(
        addChildNode(localRoot, localRoot.rootId, { id: 'n_decided', role: 'decision', title: '已定案远端' }).tree,
        localRoot.rootId,
        { id: 'n_rejected', role: 'explore', title: '已否决远端' }
      ).tree,
      localRoot.rootId,
      { id: 'n_active', role: 'implement', title: '活跃远端' }
    ).tree
    const peerOld = { id: 'peer-old', name: '旧机器' }
    const peerRej = { id: 'peer-rej', name: '废弃机器' }
    withBranches.nodes.n_decided = {
      ...withBranches.nodes.n_decided,
      status: 'decided',
      chatId: 's-decided',
      sessionKind: 'project',
      projectSession: { worktreeId: 'wt-d', environment: peerOld }
    }
    withBranches.nodes.n_rejected = {
      ...withBranches.nodes.n_rejected,
      status: 'rejected',
      chatId: 's-rejected',
      sessionKind: 'project',
      projectSession: { worktreeId: 'wt-r', environment: peerRej }
    }
    withBranches.nodes.n_active = {
      ...withBranches.nodes.n_active,
      status: 'chatting',
      chatId: 's-active',
      sessionKind: 'project',
      projectSession: { worktreeId: 'wt-a', environment: peer }
    }

    // 1. Only active non-terminal remote branch is counted; decided & rejected are excluded
    const envs = getTreeRemoteEnvironmentsLocal(withBranches)
    assert.deepEqual([...envs.keys()], [peer.id])
    assert.equal(envs.has(peerOld.id), false)
    assert.equal(envs.has(peerRej.id), false)

    // Offline peerOld / peerRej MUST NOT mark this tree red or pop error toast
    const fb = evaluateRefreshFeedback({
      res: {
        unavailableDevices: [peerOld.name, peerRej.name],
        unavailableEnvironmentIds: [peerOld.id, peerRej.id]
      },
      silent: false,
      hasSyncDemand: true,
      activeTree: withBranches
    })
    assert.equal(fb.syncStatus.offline, false)
    assert.equal(fb.toast?.isError, false)

    // 2. reconcileSyncIndicatorElement clears red '部分设备未同步' across:
    //    (a) switching to newly created pure local tree, (b) empty tree list after deleting remote tree,
    //    (c) rebinding remote node back to local, (d) deciding the last active remote branch;
    //    and NEVER overwrites '后台已断开' / '等待重连…'.
    const makeDom = () => {
      const classes = new Set<string>(['is-offline'])
      return {
        dot: {
          classList: {
            add: (c: string) => { classes.add(c) },
            remove: (c: string) => { classes.delete(c) },
            contains: (c: string) => classes.has(c)
          }
        },
        text: { textContent: '部分设备未同步' as string | null, title: peer.name }
      }
    }
    const unavailableState = { names: [peer.name], envIds: [peer.id] }
    assert.equal(computeActiveTreeSyncStatus(withBranches, unavailableState).syncStatus.offline, true)

    // (a) Newly created pure local tree
    const domNewLocal = makeDom()
    reconcileSyncIndicatorElement(domNewLocal.dot, domNewLocal.text, localRoot, unavailableState)
    assert.equal(domNewLocal.dot.classList.contains('is-offline'), false)
    assert.equal(domNewLocal.text.textContent, '已实时同步')
    assert.equal(domNewLocal.text.title, '')

    // (b) Deleted last remote tree -> empty list (activeTree = null)
    const domEmpty = makeDom()
    reconcileSyncIndicatorElement(domEmpty.dot, domEmpty.text, null, unavailableState)
    assert.equal(domEmpty.dot.classList.contains('is-offline'), false)
    assert.equal(domEmpty.text.textContent, '已实时同步')

    // (c) Rebound active remote node back to local session
    const reboundTree = {
      ...withBranches,
      nodes: {
        ...withBranches.nodes,
        n_active: { ...withBranches.nodes.n_active, projectSession: { worktreeId: 'wt-local-rebound' } }
      }
    }
    const domRebound = makeDom()
    reconcileSyncIndicatorElement(domRebound.dot, domRebound.text, reboundTree, unavailableState)
    assert.equal(domRebound.dot.classList.contains('is-offline'), false)
    assert.equal(domRebound.text.textContent, '已实时同步')

    // (d) Decided the last active remote branch
    const allDecidedTree = {
      ...withBranches,
      nodes: {
        ...withBranches.nodes,
        n_active: { ...withBranches.nodes.n_active, status: 'decided' as const }
      }
    }
    const domDecided = makeDom()
    reconcileSyncIndicatorElement(domDecided.dot, domDecided.text, allDecidedTree, unavailableState)
    assert.equal(domDecided.dot.classList.contains('is-offline'), false)
    assert.equal(domDecided.text.textContent, '已实时同步')

    // (e) Real backend disconnect indicator MUST NOT be overwritten
    const domDisconnected = makeDom()
    domDisconnected.text.textContent = '后台已断开'
    reconcileSyncIndicatorElement(domDisconnected.dot, domDisconnected.text, localRoot, unavailableState)
    assert.equal(domDisconnected.dot.classList.contains('is-offline'), true)
    assert.equal(domDisconnected.text.textContent, '后台已断开')

    // (f) Verify applyServerState wires pruning + reconciliation in both empty and active-tree branches
    const appSource = readFileSync(new URL('./mainview/app.js', import.meta.url), 'utf8')
    const applyBlock = appSource.slice(
      appSource.indexOf('function applyServerState('),
      appSource.indexOf('async function submitNodePatch(')
    )
    assert.ok(applyBlock.includes('pruneUnavailableDevicesForTrees(state.trees)'))
    assert.ok(applyBlock.includes('reconcilePartialSyncIndicator(null)'))
    assert.ok(applyBlock.includes('reconcilePartialSyncIndicator(target)'))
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
