import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createOrcaCli, listProjectSessionPage, type OrcaCli } from './cli.ts'
import { addChildNode, createTree } from './core/tree.ts'
import { buildMainExecutionPayload } from './core/mainPlan.ts'
import { referenceReadCommand, type ProjectSessionRef } from './core/types.ts'
import { findOccupiedProjectSessionsInTree } from './mainview/app.js'
import { sameSession } from './mainview/projectPicker.js'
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

  test('旧版 CLI 无 host list 时仍列出本机，失效的远程选择不回落到本机', async () => {
    const queried: string[] = []
    const cli = {
      ...createOrcaCli(),
      async listProjectEnvironments() { throw new Error('unknown command') },
      async listProjectSessions() { queried.push('local'); return [] }
    }
    const page = await listProjectSessionPage(cli)
    assert.ok(page.unavailable.length)
    await listProjectSessionPage(cli, peer.id)
    assert.deepEqual(queried, ['local'])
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
})
