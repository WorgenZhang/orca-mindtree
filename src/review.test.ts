// AI distillation is on, with a recorded stand-in model. Nothing leaves the process.
import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, test } from 'orca/testing'
import { chatId, line, payloadOf } from './context.fixture.ts'
import { readChatRecord } from './history.ts'
import { ANSWER, PARENT_TEXT, SIBLING_TEXT, deferred, long, pick, rejects, T, untouched, world } from './review.fixture.ts'

describe('来源、回复和采纳边界', () => {
  test('A 的晚回不得进入 B 的候选、正文或依据', () => world(true, async (w) => {
    await w.set([pick()])
    await w.run()
    const started = deferred<void>()
    const finish = deferred<string>()
    w.hooks.model = async () => { started.resolve(); return finish.promise }
    const inflight = w.distill()
    await started.promise
    await w.set([pick(2)])
    await w.run()
    finish.resolve('旧批次标记 OLDANSWER 决定采用绿色车道。')
    await inflight
    assert.equal((await w.node()).distillMeta?.pendingAutoConclusion, undefined)
    await w.accept()
    await w.restart()
    assert.ok(!(await w.node()).conclusion.includes('OLDANSWER'))
    assert.equal((await w.ctx()).evidence.length, 0)
    // B 自己的回复仍可正常提炼和采纳。
    w.hooks.model = async () => ANSWER
    assert.equal((await w.distill()).status, 200)
    assert.equal((await w.accept()).status, 200)
    assert.deepEqual((await w.ctx()).evidence[0].windows.map((x: any) => x.botId), ['bot-b', 'bot-x'])
  }))

  test('发送进入 CLI 后取消：已发 1 次，模型 0 次，无候选、无写回', () => world(false, async (w) => {
    await w.set([pick()])
    const { request } = await w.plan('prepare', { botId: 'bot-x' })
    w.orca.before = async (args: string[]) => { if (args[1] === 'send') await w.plan('cancel', { request }) }
    await w.plan('send', { request }).catch(() => undefined)
    w.orca.before = undefined
    await w.sync()
    await w.accept()
    assert.equal(w.orca.sent.length, 1)
    assert.equal(w.prompts.length, 0)
    await untouched(w)
    assert.equal((await w.node()).contextRunId, undefined)
  }))

  test('旧派发准备期间改选来源：0 次发送', () => world(false, async (w) => {
    let changed = false
    w.orca.before = async (args: string[]) => {
      if (changed || args[1] !== 'chats' || !args.includes('执行助手')) return
      changed = true
      await w.set([pick(2)])
    }
    const { results } = await w.legacy()
    assert.ok(changed)
    assert.equal(results[0].ok, false)
    assert.equal(w.orca.sent.length, 0)
  }))

  test('已选来源但尚未按此派发：旧提炼入口不读、不调模型、不写', () => world(true, async (w) => {
    await w.set([pick(2)])
    w.b.unreadable = true
    const { status } = await w.distill()
    assert.notEqual(status, 200)
    assert.equal(w.prompts.length, 0)
    await untouched(w)
  }))

  test('派发后来源清空：自动提炼不调用模型', () => world(false, async (w) => {
    await w.set([pick()])
    await w.run()
    w.a.lines = []
    w.a.cleared = true
    await w.sync()
    assert.equal(w.prompts.length, 0)
    await untouched(w)
  }))

  test('移除来源后手动提炼不再使用旧原文', () => world(false, async (w) => {
    await w.set([pick()])
    await w.run()
    await w.set([])
    await w.distill()
    assert.ok(!w.prompts.some((p: string) => p.includes('IN_ALPHA')))
    await untouched(w)
  }))

  test('树内锁定结论不进入派发，确认后改动也不进入', () => world(false, async (w) => {
    await w.set([pick()])
    const { request } = await w.plan('prepare', { botId: 'bot-x' })
    await w.post('nodes/update', { nodeId: w.sibling, patch: { conclusion: 'OUT_LOCK_AFTER 确认以后的新定论。' }, base: { conclusion: SIBLING_TEXT } })
    await w.plan('send', { request })
    assert.equal(w.orca.sent.length, 1)
    assert.ok(w.orca.sent[0].body.includes('IN_ALPHA'))
    assert.ok(!/OUT_/.test(w.orca.sent[0].body))
  }))

  test('提炼不含未勾选父正文和运行后的无关对话，但含本轮回复', () => world(false, async (w) => {
    await w.set([pick()])
    await w.run()
    const now = Date.now()
    w.child().lines.push(line('user', '后来的决定 OUT_LATER_U 放弃旧方案。', now + 10), line('assistant', '后续回复 OUT_LATER_A 改道。', now + 12))
    await w.sync()
    assert.equal(w.prompts.length, 1)
    assert.ok(w.prompts[0].includes('先小范围验证再扩大'))
    assert.ok(!/OUT_/.test(w.prompts[0]))
    assert.equal((await w.accept()).status, 200)
  }))

  test('续派后的提炼不含旧窗内容，正文不要求沿用旧上下文，确认框说明旧对话可见', () => world(true, async (w) => {
    await w.set([pick(2)])
    const { source } = await w.run()
    assert.equal(w.orca.sent[0].chat, chatId(5))
    assert.ok(!/OUT_|原会话已有上下文|已有讨论/.test(w.orca.sent[0].body))
    assert.match(source, /旧对话/)
    assert.equal((await w.distill()).status, 200)
    assert.equal(w.prompts.length, 1)
    assert.ok(w.prompts[0].includes('IN_BRAVO') && !/OUT_/.test(w.prompts[0]))
  }))

  test('两轮来源编号不混同，提炼只见本轮', () => world(false, async (w) => {
    await w.set([pick()])
    await w.run()
    await w.set([pick(2)])
    await w.run()
    const ids = w.orca.sent.map((s: any) => payloadOf(s.body).lines[0].id)
    assert.equal(new Set(ids).size, 2)
    await w.distill()
    assert.equal(w.prompts.length, 1)
    assert.ok(!w.prompts[0].includes('IN_ALPHA') && !w.prompts[0].includes('"' + ids[0] + '"'))
    // 回复引用上一轮编号：拒绝。
    w.child().lines.at(-1)!.text = '依据 ' + ids[0] + ' 采用方案甲。'
    assert.equal((await w.distill()).status, 409)
    assert.equal(w.prompts.length, 1)
  }))

  test('参与生成的子窗清空或改写后不能采纳，也不显示可核验', async () => {
    for (const change of [(c: any) => { c.lines = []; c.cleared = true }, (c: any) => { c.lines.at(-1).text = '改写后的回复。' }])
      await world(false, async (w) => {
        await w.set([pick()])
        await w.run()
        await w.sync()
        change(w.child())
        assert.equal((await w.accept()).status, 409)
        assert.equal((await w.node()).conclusion, '')
        const { waiting } = await w.ctx()
        assert.ok((await w.plan('audit', { id: waiting.id })).audit.some((x: any) => x.tag === 'R' && !x.ok))
      })
  })

  test('伪造编号在回复或模型输出中都拒绝', async () => {
    for (const where of ['reply', 'model', 'range'])
      await world(false, async (w) => {
        await w.set([pick()])
        const text = where === 'range' ? '依据 S1-U1、U9 继续试行绿色车道。' : '依据 S99-U777 继续试行绿色车道。'
        if (where === 'model') w.hooks.model = async () => text
        else w.orca.reply = () => text
        await w.run()
        await w.sync()
        await w.accept()
        assert.equal(w.prompts.length, where === 'model' ? 1 : 0)
        await untouched(w)
      })
  })

  test('分段笔记越段引用即停，主线与支线都不进入下一段', async () => {
    for (const root of [true, false])
      await world(false, async (w) => {
        long(w)
        const node = root ? w.root : w.branch
        await w.set([pick()], false, node)
        w.orca.reply = (body: string) => JSON.stringify({ request: payloadOf(body).request, notes: '依据 S1-U3 评估。' })
        assert.match(await rejects(w.run(node)), /编号/)
        assert.equal(w.orca.sent.length, 1)
      })
  })

  test('子窗超过 100 条仍完整读取本轮回复，全部记入依据', () => world(true, async (w) => {
    await w.set([pick()])
    await w.run()
    for (let i = 0; i < 106; i++) w.old.lines.push(line('assistant', '额外内容 CHILD_' + i + ' 需要继续验证。', Date.now() + i))
    assert.equal((await w.distill()).status, 200)
    assert.ok(['先小范围验证', 'CHILD_0 ', 'CHILD_105'].every((t) => w.prompts[0].includes(t)))
    assert.equal((await w.accept()).status, 200)
    assert.equal((await w.ctx()).evidence[0].windows.find((x: any) => x.tag === 'R').count, 107)
  }))

  test('正文只取开头时单独说明，且须先同意', () => world(false, async (w) => {
    await w.plan('save', { markdown: '# 已保存\n\n' + '绿'.repeat(5999) + '\n\nDOC_END' }, w.root)
    await w.set([pick()], false, w.root)
    assert.match(await rejects(w.plan('prepare', { botId: 'bot-x' }, w.root)), /正文有截断/)
    const { source } = await w.plan('prepare', { botId: 'bot-x', allowPartial: true }, w.root)
    assert.match(source, /仅开头 \d+ 字符/)
    assert.equal(w.orca.sent.length, 0)
  }))

  test('确认后新增附件缺口：停止并要求重新确认', () => world(false, async (w) => {
    for (const node of [w.root, w.branch]) {
      w.a.lines[0].nontext = 0
      await w.set([pick()], false, node)
      const { request } = await w.plan('prepare', { botId: 'bot-x' }, node)
      w.a.lines[0].nontext = 1
      assert.match(await rejects(w.plan('send', { request }, node)), /缺口/)
      assert.equal(w.orca.sent.length, 0)
    }
  }))
})

if (existsSync('/usr/bin/sqlite3'))
  test('宿主截断标记单独计数并须同意；信件按编号识别，不作材料', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mindtree-review-'))
    const db = join(dir, 'test.db')
    const id = chatId(1)
    try {
      const rows = [
        { body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: '甲', truncated: true }] } },
        { body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: '信件' }], from: { orchestration: { messages: [{ messageId: 'msg_9' }] } } } },
        { body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: '乙' }] } }
      ].map((p, i) => `('${id}',1,${i + 1},0,0,0,0,1,0,'message','user','${JSON.stringify({ observedAt: T + i, ...p })}',${i},${i},0)`)
      execFileSync('/usr/bin/sqlite3', ['-init', '/dev/null', db], { input: `
        CREATE TABLE journal_chat_state(session_id,epoch,history_origin_json);
        CREATE TABLE journal_removed_turns(session_id,epoch,turn_id);
        CREATE TABLE journal_items(session_id,epoch,sequence,sequence_index,ordinal,hidden,context_clear,root,subagent_row,kind,message_role,payload_json,turn_id,item_id,revision);
        CREATE TABLE journal_text_tail(session_id,epoch,item_id,seq,text);
        CREATE TABLE agent_session_store_meta(key);
        INSERT INTO journal_chat_state VALUES ('${id}',1,NULL);
        INSERT INTO journal_items VALUES ${rows.join(',')};` })
      await world(false, async (w) => {
        w.orca.cli.readChatRecord = (key: string) => readChatRecord(key, db)
        await w.set([pick()], false, w.root)
        const card = (await w.plan('inspect', {}, w.root)).inspection.cards[0]
        assert.deepEqual([card.count, card.truncated, card.internal, card.completeness], [2, 1, 1, 'gaps'])
        assert.match(await rejects(w.plan('prepare', { botId: 'bot-x' }, w.root)), /截断/)
        assert.deepEqual((await readChatRecord(id, db)).lines[1].mail, ['msg_9'])
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

describe('同类路径', () => {
  test('主线、父节点和面板入口：选了来源后旧提炼与旧派发都不调用模型、不发送', () => world(true, async (w) => {
    for (const node of [w.root, w.parent]) {
      await w.set([pick()], false, node)
      assert.equal((await w.post('distill', { nodeId: node })).status, 409)
    }
    // 兄弟定论变化会触发父级自动汇总，已选来源的父级不得跟着调用模型。
    await w.post('nodes/decide', { nodeId: w.sibling, conclusion: '兄弟新定论。' })
    await new Promise((r) => setTimeout(r, 1400))
    await w.sync()
    await w.set([pick(2)])
    assert.match(await rejects(w.rpc('mindtree.distillConclusion', { treeId: w.tree.id, nodeId: w.branch })), /参考来源/)
    const { results } = await w.rpc('mindtree.dispatchNodes', { treeId: w.tree.id, nodeIds: [w.branch], targetBotName: '执行助手', followUpInstruction: '继续' })
    assert.equal(results[0].ok, false)
    assert.equal(w.prompts.length, 0)
    assert.equal(w.orca.sent.length, 0)
  }))

  test('旧提炼途中选了来源：模型调用前停止，或结果作废', async () => {
    for (const when of ['reading', 'model'])
      await world(true, async (w) => {
        if (when === 'reading') w.orca.before = async (args: string[]) => {
          if (args[1] !== 'read') return
          w.orca.before = undefined
          await w.set([pick()])
        }
        else w.hooks.model = async () => { await w.set([pick()]); return ANSWER }
        assert.equal((await w.distill()).status, 409)
        assert.equal(w.prompts.length, when === 'reading' ? 0 : 1)
        await untouched(w)
      })
  })

  test('旧续派在 CLI 内被改选：已发 1 次，不改节点', () => world(true, async (w) => {
    w.orca.before = async (args: string[]) => {
      if (args[1] !== 'send') return
      w.orca.before = undefined
      await w.set([pick()])
    }
    const { results } = await w.legacy({ followUpInstruction: '继续' })
    assert.equal(w.orca.sent.length, 1)
    assert.equal(results[0].ok, false)
    assert.equal((await w.node()).dispatchCount, undefined)
  }))

  test('模型返回后写入前，来源、父正文、选择、子窗、执行 Bot、取消或删树任一变化都不写', async () => {
    const changes: Record<string, (w: any, r: any) => unknown> = {
      来源: (w) => { w.a.lines[0].text = '改写' },
      父正文: (w) => w.post('nodes/update', { nodeId: w.parent, patch: { conclusion: '父正文新版。' }, base: { conclusion: PARENT_TEXT } }),
      选择: (w) => w.set([pick(2)], true),
      子窗: (w) => { w.child().lines.at(-1).text = '改写' },
      执行Bot: (w) => { w.orca.bots[2].id = 'bot-new' },
      取消: (w, r) => w.plan('cancel', { request: r.request }),
      删树: (w) => w.post('trees/delete')
    }
    for (const [name, change] of Object.entries(changes))
      await world(false, async (w) => {
        await w.set([pick()], true)
        const r = await w.run()
        assert.ok(w.orca.sent[0].body.includes('OUT_PARENT'))
        w.hooks.model = async () => { await change(w, r); return ANSWER }
        assert.notEqual((await w.distill()).status, 200, name)
        assert.equal(w.prompts.length, 1, name)
        if (name !== '删树') await untouched(w)
      })
  })

  test('勾选的父正文变化后不能采纳；放弃本轮后也不能采纳或再提炼', async () => {
    for (const mode of ['parent', 'cancel'])
      await world(false, async (w) => {
        await w.set([pick()], true)
        const { request } = await w.run()
        await w.sync()
        if (mode === 'parent') await w.post('nodes/update', { nodeId: w.parent, patch: { conclusion: '父正文新版。' }, base: { conclusion: PARENT_TEXT } })
        else await w.plan('cancel', { request })
        assert.equal((await w.accept()).status, 409)
        assert.equal((await w.distill()).status, 409)
        assert.equal(w.prompts.length, 1)
        assert.equal((await w.node()).conclusion, '')
      })
  })

  test('主线采纳：核验通过后、写入前来源变化也不写', () => world(false, async (w) => {
    await w.set([pick()], false, w.root)
    const { request, candidate } = await w.run(w.root)
    const read = w.orca.cli.readChatRecord
    let reads = 0
    // 第一次核验读完即清空，第二次核验在写入锁内。
    w.orca.cli.readChatRecord = async (id: string) => {
      const record = await read(id)
      if (++reads === 1) w.a.lines = []
      return record
    }
    const selected = [{ index: 0, confirmed: true, text: candidate[0].text }]
    assert.match(await rejects(w.plan('adopt', { request, selected }, w.root)), /清空/)
    assert.equal((await w.plan('read', {}, w.root)).doc.markdown, '')
  }))

  test('主线已有候选在来源清空后不再返回，同刻换序也停止', () => world(false, async (w) => {
    await w.set([pick()], false, w.root)
    const { request, candidate } = await w.run(w.root)
    assert.ok(candidate)
    const kept = w.a.lines
    w.a.lines = []
    assert.match(await rejects(w.plan('result', { request }, w.root)), /清空/)
    w.a.lines = [...kept, line('user', 'IN_ALPHA2', T)]
    for (const node of [w.root, w.branch]) {
      await w.set([pick()], false, node)
      const next = await w.plan('prepare', { botId: 'bot-x' }, node)
      w.a.lines.reverse()
      assert.match(await rejects(w.plan('send', { request: next.request }, node)), /顺序/)
    }
    assert.equal(w.orca.sent.length, 1)
  }))

  test('分不清哪条回复属于本轮时停止；按信件编号可以认出', () => world(true, async (w) => {
    await w.set([pick()])
    await w.run()
    const [mail, reply] = w.old.lines.splice(-2)
    // 发送行不可见，中间又插入了别的提问。
    w.old.lines.push(line('user', '另一个问题', Date.now()), reply)
    const lost = await w.distill()
    assert.equal(lost.status, 409)
    assert.match(lost.error, /无法确认/)
    assert.equal(w.prompts.length, 0)
    // 宿主把派发记成信件，正文不含运行编号，只有回执编号。
    w.old.lines.splice(-1, 0, { ...mail, text: '信件', mail: ['msg_1'] })
    assert.equal((await w.distill()).status, 200)
    assert.ok(!w.prompts[0].includes('另一个问题'))
  }))

  test('原窗正在回复时不续派，等完成后可重试', () => world(true, async (w) => {
    await w.set([pick()])
    w.old.outcome = 'open'
    assert.match(await rejects(w.plan('prepare', { botId: 'bot-x' })), /正在回复/)
    assert.equal(w.orca.sent.length, 0)
    w.old.outcome = 'success'
    assert.ok((await w.run()).dispatched)
  }))

  test('汇总引用未出现在笔记里的编号时不采用；材料过长时提炼不附原文并如实记录', async () => {
    await world(false, async (w) => {
      long(w)
      await w.set([pick()], false, w.root)
      w.orca.reply = (body: string) => {
        const r = payloadOf(body)
        return JSON.stringify(r.mode === 'notes' ? { request: r.request, notes: '依据 S1-U' + (r.index === 1 ? 1 : 3) + '。' } : { request: r.request, markdown: '# 方案\n\n依据 S1-U2。' })
      }
      assert.match(await rejects(w.run(w.root)), /编号/)
      assert.equal(w.orca.sent.length, 3)
    })
    await world(false, async (w) => {
      long(w)
      await w.set([pick()])
      await w.run()
      await w.sync()
      assert.ok(!w.prompts[0].includes('绿绿绿'))
      assert.equal((await w.accept()).status, 200)
      assert.deepEqual((await w.ctx()).evidence[0].distill, { engine: 'ai', material: false })
    })
  })

  test('来源选择不变、同窗再次续派：上一轮的晚回仍按运行编号作废', () => world(true, async (w) => {
    await w.set([pick()])
    await w.run()
    const started = deferred<void>()
    const finish = deferred<string>()
    w.hooks.model = async () => { started.resolve(); return finish.promise }
    const inflight = w.distill()
    await started.promise
    await w.run()
    finish.resolve('上一轮的 OLDANSWER 采用绿色车道。')
    const late = await inflight
    assert.equal(late.status, 409)
    assert.match(late.error, /新的派发/)
    await untouched(w)
  }))

  test('CLI 执行期间来源被改写：已发 1 次，不绑定节点，不提炼', () => world(false, async (w) => {
    await w.set([pick()])
    w.orca.before = async (args: string[]) => { if (args[1] === 'send') w.a.lines[0].text = '改写' }
    const r = await w.run()
    assert.ok(r.cancelled && !r.dispatched)
    await w.sync()
    assert.equal(w.orca.sent.length, 1)
    assert.equal(w.prompts.length, 0)
    assert.equal((await w.node()).contextRunId, undefined)
  }))

  test('候选生成后本轮回复新增附件：文字未变也须重新提炼', () => world(false, async (w) => {
    await w.set([pick()])
    await w.run()
    await w.sync()
    w.child().lines.at(-1)!.nontext = 1
    assert.equal((await w.accept()).status, 409)
    assert.equal((await w.distill()).status, 200)
    assert.match((await w.accept()).error, /缺口/)
    assert.equal((await w.accept({ acceptGaps: true })).status, 200)
    assert.equal((await w.ctx()).evidence[0].windows.at(-1).ranges[0].completeness, 'gaps')
  }))

  test('候选写入期间用户保存的手改不丢，也不会被候选覆盖', () => world(false, async (w) => {
    await w.set([pick()])
    await w.run()
    let saving: Promise<unknown> | undefined
    w.hooks.model = async () => {
      // 模型返回后的第一次 CLI 调用发生在写入锁内。
      w.orca.before = async () => {
        w.orca.before = undefined
        saving = w.post('nodes/update', { patch: { conclusion: '手改保留' } })
        await new Promise((r) => setTimeout(r, 60))
      }
      return ANSWER
    }
    await w.distill()
    await saving
    assert.equal((await w.node()).conclusion, '手改保留')
    await w.accept()
    assert.equal((await w.node()).conclusion, '手改保留')
  }))

  test('来源移除后改用旧续派：之后的提炼不读上一轮材料', () => world(true, async (w) => {
    await w.set([pick()])
    await w.run()
    await w.set([])
    await new Promise((r) => setTimeout(r, 5))
    const { results } = await w.legacy({ followUpInstruction: '按新要求继续' })
    assert.ok(results[0].ok)
    assert.equal((await w.distill()).status, 200)
    assert.ok(!w.prompts[0].includes('IN_ALPHA'))
  }))
})
