import { assert, describe, test } from 'orca/testing'
import {
  createWriteConflictGuard,
  formatConflictServerPreview,
  isWriteConflictApiError
} from './app.js'

describe('主视图前端并发冲突草稿保留与恢复状态机', () => {
  test('用户编辑中遇到外部 SSE 推送（即使失焦）完整保留用户输入，绝不静默冲掉', () => {
    const guard = createWriteConflictGuard()

    guard.recordFieldEdit({
      treeId: 't1',
      nodeId: 'n1',
      field: 'conclusion',
      value: '我刚打了一半的长定论',
      serverValue: '旧定论',
      baseRevision: 3
    })

    // External SSE pushes a newer server value while user's input may not be focused
    const shown = guard.getFieldInputValue({
      treeId: 't1',
      nodeId: 'n1',
      field: 'conclusion',
      serverValue: '其他窗口刚写的新定论'
    })
    assert.equal(shown, '我刚打了一半的长定论')

    // Unedited fields still reflect server latest immediately
    const shownTitle = guard.getFieldInputValue({
      treeId: 't1',
      nodeId: 'n1',
      field: 'title',
      serverValue: '服务端新标题'
    })
    assert.equal(shownTitle, '服务端新标题')

    // Update payload preserves original pre-edit baseline even after multiple keystrokes
    guard.recordFieldEdit({
      treeId: 't1',
      nodeId: 'n1',
      field: 'conclusion',
      value: '我刚打了一半的长定论（继续补充）',
      serverValue: '其他窗口刚写的新定论',
      baseRevision: 4
    })
    const payload = guard.buildUpdatePayload({
      treeId: 't1',
      nodeId: 'n1',
      patch: { conclusion: '我刚打了一半的长定论（继续补充）' },
      currentRevision: 4
    })
    assert.equal(payload.expectedRevision, 3)
    assert.deepEqual(payload.baseFields, { conclusion: '旧定论' })
  })

  test('触发 409 冲突时保留输入、暂停自动防抖骚扰，支持预览、复制、采用最新与确认覆盖恢复', async () => {
    const guard = createWriteConflictGuard()
    guard.recordFieldEdit({
      treeId: 't1',
      nodeId: 'n1',
      field: 'conclusion',
      value: '我的本地定论',
      serverValue: '基线定论',
      baseRevision: 2
    })

    const conflictErr = {
      status: 409,
      code: 'WRITE_CONFLICT',
      message: '节点「选型」的定论 / 核心记录已被其他窗口更新，已暂停保存以防覆盖，你输入的内容已保留。',
      conflict: {
        kind: 'node_fields',
        treeId: 't1',
        nodeId: 'n1',
        fields: ['conclusion'],
        fieldLabels: ['定论 / 核心记录'],
        currentRevision: 3,
        expectedRevision: 2,
        summary: '节点「选型」的定论 / 核心记录已被其他窗口更新',
        serverValues: { conclusion: '他窗新定论' }
      },
      serverState: { revision: 3, trees: [] }
    }
    assert.equal(isWriteConflictApiError(conflictErr), true)
    assert.match(formatConflictServerPreview(conflictErr.conflict), /最新定论 \/ 核心记录：他窗新定论/)

    let retried = false
    guard.enterConflict({
      error: conflictErr,
      treeId: 't1',
      nodeId: 'n1',
      retryAction: async () => {
        retried = true
      }
    })

    assert.equal(guard.isAutoSavePaused('t1', 'n1'), true)
    assert.equal(guard.hasAnyProtectedDraft(), true)
    assert.equal(
      guard.getFieldInputValue({
        treeId: 't1',
        nodeId: 'n1',
        field: 'conclusion',
        serverValue: '他窗新定论'
      }),
      '我的本地定论'
    )
    assert.equal(guard.getCopyableDraftText('t1', 'n1'), '我的本地定论')

    // User edits/merges text while conflict banner is visible -> draft stays updated
    guard.recordFieldEdit({
      treeId: 't1',
      nodeId: 'n1',
      field: 'conclusion',
      value: '合并后的完整定论',
      serverValue: '他窗新定论',
      baseRevision: 3
    })
    assert.equal(guard.getCopyableDraftText('t1', 'n1'), '合并后的完整定论')

    // Option A: Retry with force succeeds -> clears conflict & draft
    const active = guard.getActiveConflict('t1', 'n1')
    assert.ok(active?.retryAction)
    await active.retryAction()
    assert.equal(retried, true)

    guard.markPatchSaved({
      treeId: 't1',
      nodeId: 'n1',
      savedPatch: { conclusion: '合并后的完整定论' },
      nextRevision: 4
    })
    assert.equal(guard.isAutoSavePaused('t1', 'n1'), false)
    assert.equal(guard.hasProtectedDraft('t1', 'n1'), false)
    assert.equal(guard.getActiveConflict('t1', 'n1'), null)

    // Option B: Another conflict resolved via acceptServerLatest clears draft and returns cached server state
    guard.recordFieldEdit({
      treeId: 't1',
      nodeId: 'n1',
      field: 'title',
      value: '我改的标题',
      serverValue: '原标题',
      baseRevision: 4
    })
    guard.enterConflict({
      error: conflictErr,
      treeId: 't1',
      nodeId: 'n1'
    })
    const latest = guard.acceptServerLatest('t1', 'n1')
    assert.deepEqual(latest, { revision: 3, trees: [] })
    assert.equal(guard.hasProtectedDraft('t1', 'n1'), false)
    assert.equal(guard.getActiveConflict('t1', 'n1'), null)
  })

  test('保存请求在途期间用户继续输入新内容：只推进基线，绝不清空用户新敲字符', () => {
    const guard = createWriteConflictGuard()
    guard.recordFieldEdit({
      treeId: 't1',
      nodeId: 'n1',
      field: 'conclusion',
      value: '第一段',
      serverValue: '原始',
      baseRevision: 1
    })

    // User keeps typing while request for "第一段" is in flight
    guard.recordFieldEdit({
      treeId: 't1',
      nodeId: 'n1',
      field: 'conclusion',
      value: '第一段 + 第二段',
      serverValue: '原始',
      baseRevision: 1
    })

    // In-flight request for "第一段" succeeds at revision 2
    guard.markPatchSaved({
      treeId: 't1',
      nodeId: 'n1',
      savedPatch: { conclusion: '第一段' },
      nextRevision: 2
    })

    assert.equal(guard.hasProtectedDraft('t1', 'n1'), true)
    assert.equal(
      guard.getFieldInputValue({
        treeId: 't1',
        nodeId: 'n1',
        field: 'conclusion',
        serverValue: '第一段'
      }),
      '第一段 + 第二段'
    )
    const nextPayload = guard.buildUpdatePayload({
      treeId: 't1',
      nodeId: 'n1',
      patch: { conclusion: '第一段 + 第二段' },
      currentRevision: 2
    })
    assert.equal(nextPayload.expectedRevision, 2)
    assert.deepEqual(nextPayload.baseFields, { conclusion: '第一段' })
  })
})
