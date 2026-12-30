import { assert, describe, test } from 'orca/testing'
import {
  buildConflictErrorMessage,
  checkNodeMutationConflict,
  checkStateRevisionConflict,
  checkTreeTitleConflict,
  createSerialWriteQueue,
  isWriteConflictError,
  nextRevision,
  normalizeRevision,
  parseNodeFieldBaseline,
  WriteConflictError
} from './concurrency.ts'
import { addChildNode, createTree, updateNode } from './tree.ts'

describe('并发写入串行队列、版本号与字段基线冲突检测', () => {
  test('createSerialWriteQueue 严格串行化并发异步任务，单次失败不污染后续队列', async () => {
    const queue = createSerialWriteQueue()
    const trace: string[] = []
    let counter = 0

    const p1 = queue.run(async () => {
      trace.push('start-1')
      const cur = counter
      await new Promise((r) => setTimeout(r, 25))
      counter = cur + 1
      trace.push('end-1')
      return counter
    })

    const p2 = queue.run(async () => {
      trace.push('start-2')
      throw new Error('simulated failure')
    })

    const p3 = queue.run(async () => {
      trace.push('start-3')
      const cur = counter
      await new Promise((r) => setTimeout(r, 10))
      counter = cur + 10
      trace.push('end-3')
      return counter
    })

    assert.equal(await p1, 1)
    await assert.rejects(() => p2, /simulated failure/)
    assert.equal(await p3, 11)
    assert.deepEqual(trace, ['start-1', 'end-1', 'start-2', 'start-3', 'end-3'])
  })

  test('normalizeRevision 与 nextRevision 无缝兼容老存档无版本号及降级丢版本号场景', () => {
    assert.equal(normalizeRevision(undefined), 0)
    assert.equal(normalizeRevision(null), 0)
    assert.equal(normalizeRevision(-3), 0)
    assert.equal(normalizeRevision(Number.NaN), 0)
    assert.equal(normalizeRevision('5'), 0)
    assert.equal(normalizeRevision(0), 0)
    assert.equal(normalizeRevision(7.9), 7)

    assert.equal(nextRevision(undefined), 1)
    assert.equal(nextRevision(0), 1)
    assert.equal(nextRevision(4), 5)
  })

  test('checkStateRevisionConflict：无版本号兼容放行、版本一致放行、版本落后报冲突、force 放行', () => {
    assert.equal(checkStateRevisionConflict({ currentRevision: 5 }), null)
    assert.equal(checkStateRevisionConflict({ expectedRevision: 5, currentRevision: 5 }), null)

    const conflict = checkStateRevisionConflict({ expectedRevision: 3, currentRevision: 5 })
    assert.ok(conflict)
    assert.equal(conflict.kind, 'state_revision')
    assert.equal(conflict.expectedRevision, 3)
    assert.equal(conflict.currentRevision, 5)
    assert.match(buildConflictErrorMessage(conflict), /暂停保存/)

    assert.equal(
      checkStateRevisionConflict({ expectedRevision: 3, currentRevision: 5, force: true }),
      null
    )
  })

  test('checkNodeMutationConflict：区分无关字段变更放行与同字段并发冲突拦截，支持幂等与删除防锁死', () => {
    let tree = createTree({ id: 't1', title: '架构讨论', rootBotName: 'BotA', now: 1000 })
    const added = addChildNode(tree, tree.rootId, {
      id: 'n1',
      role: 'decision',
      title: '存储选型',
      now: 1100
    })
    tree = updateNode(added.tree, 'n1', { conclusion: '初版结论' }, 1200)

    // 1. Global revision advanced (e.g. background refresh on another node), but edited field still matches baseline -> allowed
    const noConflict = checkNodeMutationConflict({
      tree,
      treeId: 't1',
      nodeId: 'n1',
      currentRevision: 9,
      expectedRevision: 4,
      baseFields: { conclusion: '初版结论' },
      desiredValues: { conclusion: '我的修改' },
      fieldsToCheck: ['conclusion']
    })
    assert.equal(noConflict, null)

    // 2. Another window modified `conclusion` -> detected as node_fields conflict with server preview
    const modifiedTree = updateNode(tree, 'n1', { conclusion: '他窗改的新结论' }, 1300)
    const fieldConflict = checkNodeMutationConflict({
      tree: modifiedTree,
      treeId: 't1',
      nodeId: 'n1',
      currentRevision: 10,
      expectedRevision: 4,
      baseFields: { conclusion: '初版结论' },
      desiredValues: { conclusion: '我的修改' },
      fieldsToCheck: ['conclusion']
    })
    assert.ok(fieldConflict)
    assert.equal(fieldConflict.kind, 'node_fields')
    assert.deepEqual(fieldConflict.fields, ['conclusion'])
    assert.deepEqual(fieldConflict.fieldLabels, ['定论 / 核心记录'])
    assert.equal(fieldConflict.serverValues?.conclusion, '他窗改的新结论')

    // 3. Idempotent write (server already equals desired value) -> allowed
    const idempotent = checkNodeMutationConflict({
      tree: modifiedTree,
      treeId: 't1',
      nodeId: 'n1',
      currentRevision: 10,
      expectedRevision: 4,
      baseFields: { conclusion: '初版结论' },
      desiredValues: { conclusion: '他窗改的新结论' },
      fieldsToCheck: ['conclusion']
    })
    assert.equal(idempotent, null)

    // 4. Target node deleted by another window -> node_deleted conflict unless allowMissingNode/force
    const missingConflict = checkNodeMutationConflict({
      tree,
      treeId: 't1',
      nodeId: 'n_deleted',
      currentRevision: 10,
      expectedRevision: 4,
      baseFields: { title: '旧节点' }
    })
    assert.ok(missingConflict)
    assert.equal(missingConflict.kind, 'node_deleted')

    const allowMissing = checkNodeMutationConflict({
      tree,
      treeId: 't1',
      nodeId: 'n_deleted',
      currentRevision: 10,
      expectedRevision: 4,
      allowMissingNode: true
    })
    assert.equal(allowMissing, null)

    // 5. force: true always bypasses conflict
    const forced = checkNodeMutationConflict({
      tree: modifiedTree,
      treeId: 't1',
      nodeId: 'n1',
      currentRevision: 10,
      expectedRevision: 4,
      baseFields: { conclusion: '初版结论' },
      desiredValues: { conclusion: '强制覆盖' },
      fieldsToCheck: ['conclusion'],
      force: true
    })
    assert.equal(forced, null)
  })

  test('checkTreeTitleConflict 与 parseNodeFieldBaseline / WriteConflictError 正确工作', () => {
    const tree = createTree({ id: 't1', title: '新名称', rootBotName: 'BotA', now: 1000 })
    const c = checkTreeTitleConflict({
      tree,
      treeId: 't1',
      currentRevision: 5,
      expectedRevision: 2,
      baseTitle: '旧名称',
      desiredTitle: '我的名称'
    })
    assert.ok(c)
    assert.equal(c.kind, 'tree_title')
    assert.equal(c.serverValues?.title, '新名称')

    const parsed = parseNodeFieldBaseline({
      title: 'T',
      role: 'decision',
      status: 'waiting',
      conclusion: 'C',
      ignored: 123
    })
    assert.deepEqual(parsed, {
      title: 'T',
      role: 'decision',
      status: 'waiting',
      conclusion: 'C'
    })

    const err = new WriteConflictError('conflict', c, { revision: 5 })
    assert.equal(isWriteConflictError(err), true)
    assert.equal(err.statusCode, 409)
    assert.equal(isWriteConflictError(new Error('other')), false)
  })
})
