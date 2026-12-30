import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { readChatRecord, readPlanHistory } from './history.ts'
import { splitHistory } from './core/rebuild.ts'

if (existsSync('/usr/bin/sqlite3'))
  test('本地原窗严格按完整 ID、可见轮次与 epoch 读取，跨压缩保留长消息，过滤信件和工具', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mindtree-history-'))
    const db = join(dir, 'test.db')
    const id = '00000000-0000-4000-8000-0000abcd1234'
    const other = '11111111' + id.slice(8)
    try {
      const rows: string[] = []
      const add = (
        text: string,
        session = id,
        kind = 'message',
        role = 'user',
        extra = {},
        hidden = 0,
        epoch = 1
      ) => {
        const n = rows.length + 1
        const payload = JSON.stringify({
          observedAt: 1000 + n,
          body: { kind, role, blocks: [{ type: 'text', text }], ...extra }
        })
        rows.push(
          "('" +
            session +
            "'," +
            epoch +
            ',' +
            n +
            ',0,0,' +
            hidden +
            ",0,1,0,'" +
            kind +
            "','" +
            role +
            "','" +
            payload +
            "'," +
            n +
            ',' +
            n +
            ',0)'
        )
      }
      add('早期')
      add('其他窗', other)
      add('压缩', id, 'compaction')
      add('工具', id, 'tool')
      add('内部', id, 'message', 'user', { from: {} })
      add('──── From: internal')
      add('隐藏', id, 'message', 'user', {}, 1)
      add('删除')
      add('旧版本', id, 'message', 'user', {}, 0, 0)
      add('嵌套')
      add('子代理')
      add('图片', id, 'message', 'user', {
        blocks: [{ type: 'text', text: '隐式图片', presentation: 'image-operation' }]
      })
      add('[Agent mail] 通知')
      for (let n = 0; n < 120; n++) add('消息' + n)
      const long = '长'.repeat(35000)
      add(long, id, 'message', 'assistant')
      execFileSync('/usr/bin/sqlite3', [db], {
        input: `
      CREATE TABLE journal_chat_state(session_id,epoch,history_origin_json);
      CREATE TABLE journal_removed_turns(session_id,epoch,turn_id);
      CREATE TABLE journal_items(session_id,epoch,sequence,sequence_index,ordinal,hidden,context_clear,root,subagent_row,kind,message_role,payload_json,turn_id,item_id,revision);
      CREATE TABLE journal_text_tail(session_id,epoch,item_id,seq,text);
      CREATE TABLE agent_session_store_meta(key);
      INSERT INTO journal_chat_state VALUES ('${id}',1,NULL),('${other}',1,NULL);
      INSERT INTO journal_items VALUES ${rows.join(',')};
      UPDATE journal_items SET root=0 WHERE sequence=10;
      UPDATE journal_items SET subagent_row=1 WHERE sequence=11;
      INSERT INTO journal_removed_turns VALUES ('${id}',1,8);
      INSERT INTO journal_text_tail VALUES ('${id}',1,${rows.length},1,'尾');
    `
      })
      const history = await readPlanHistory(id, db)
      assert.equal(history.messages.length, 122)
      assert.equal(history.messages[0].text, '早期')
      assert.equal(history.messages.at(-1)?.text, long + '尾')
      assert.ok(history.gaps.includes('有已移除轮次'))
      assert.ok(splitHistory(history).length > 1)
      const record = await readChatRecord(id, db)
      assert.equal(new Set(record.lines.map((l) => l.id)).size, record.lines.length)
      assert.deepEqual(record.removedAt, [1008])
      assert.equal(record.lines.filter((l) => l.nontext).length, 1)
      assert.ok(!record.cleared && !record.imported)
      await assert.rejects(readPlanHistory(id.slice(-8), db), /完整/)
      execFileSync('/usr/bin/sqlite3', [db, 'UPDATE journal_items SET context_clear=1,hidden=1 WHERE sequence=3'])
      assert.equal((await readPlanHistory(id, db)).messages[0].text, '消息0')
      assert.equal((await readChatRecord(id, db)).clearedAt, 1003)
      // 存在但没有可见消息的窗是空，不是读失败。
      execFileSync('/usr/bin/sqlite3', [db, `UPDATE journal_items SET hidden=1 WHERE session_id='${other}'`])
      assert.deepEqual((await readChatRecord(other, db)).lines, [])
      execFileSync('/usr/bin/sqlite3', [
        db,
        `INSERT INTO agent_session_store_meta VALUES ('journal.forgotten-chat:${id}')`
      ])
      await assert.rejects(readPlanHistory(id, db), /未找到/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
