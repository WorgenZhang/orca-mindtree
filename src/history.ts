import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { PLAN_MARKER, PLAN_SUBJECT, skipPlanMessage } from './core/plan.ts'

export type HistoryLine = { role: 'user' | 'assistant'; text: string; at?: number }
export type PlanHistory = { messages: HistoryLine[]; excluded: number; gaps: string[] }
const run = promisify(execFile)

// Read one snapshot of the current visible journal. Model compaction is not
// a boundary. Explicit clears, removed turns, hidden and nested rows are.
export async function readPlanHistory(id: string, db?: string): Promise<PlanHistory> {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))
    throw new Error('需要主线原窗的完整会话 ID，请重新绑定。')
  if (!db && process.platform !== 'darwin') throw new Error('完整历史目前仅支持本机 macOS 版 Orca。')
  const database = db ?? join(homedir(), 'Library/Application Support/Orca/agent-session-domain.db')
  const sql = `
    WITH source AS (
      SELECT session_id,epoch,history_origin_json IS NOT NULL AS imported,
        (SELECT MAX(sequence) FROM journal_items WHERE session_id=c.session_id AND epoch=c.epoch
          AND context_clear=1) AS cleared,
        (SELECT COUNT(*) FROM journal_removed_turns WHERE session_id=c.session_id AND epoch=c.epoch) AS removed
      FROM journal_chat_state c WHERE session_id='${id}' AND epoch IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM agent_session_store_meta WHERE key='journal.forgotten-chat:' || c.session_id)
    )
    SELECT i.session_id AS id, s.imported,s.cleared,s.removed, i.message_role AS role,
      i.payload_json AS payload,
      (SELECT group_concat(text,'') FROM (
        SELECT text FROM journal_text_tail t WHERE t.session_id=i.session_id AND t.epoch=i.epoch
          AND t.item_id=i.item_id AND t.seq>i.revision ORDER BY t.seq
      )) AS tail
    FROM journal_items i JOIN source s USING(session_id,epoch)
    WHERE json_extract(i.payload_json,'$.body.from') IS NULL AND i.hidden=0 AND i.root=1 AND i.subagent_row=0 AND i.kind='message'
      AND i.message_role IN ('user','assistant') AND (s.cleared IS NULL OR i.sequence>s.cleared)
      AND NOT EXISTS (SELECT 1 FROM journal_removed_turns r WHERE r.session_id=i.session_id
        AND r.epoch=i.epoch AND r.turn_id=i.turn_id)
    ORDER BY i.sequence,i.sequence_index,i.ordinal`
  let rows
  try {
    const { stdout } = await run('/usr/bin/sqlite3', ['-init', '/dev/null', '-readonly', '-json', database, sql], {
      timeout: 15000,
      maxBuffer: 64 * 1024 * 1024,
      encoding: 'utf8'
    })
    rows = JSON.parse(stdout.trim() || '[]')
  } catch {
    throw new Error('无法完整读取本机 Orca 历史。请检查数据库版本、权限或大小（64 MiB），未发送。')
  }
  const messages: HistoryLine[] = []
  const gaps = new Set<string>()
  if (rows[0]?.cleared != null) gaps.add('原窗曾清空，仅含清空后记录')
  if (rows[0]?.removed) gaps.add('有已移除轮次')
  if (rows[0]?.imported) gaps.add('迁入前历史未核实')
  for (const row of rows) {
    if (row.id !== id) throw new Error('原窗 ID 不匹配，已停止。')
    if (!row.payload) continue
    const { body, observedAt } = JSON.parse(row.payload)
    if (body?.kind !== 'message' || body.role !== row.role || !Array.isArray(body.blocks)) {
      gaps.add('存在无法解析的消息')
      continue
    }
    const parts: string[] = []
    for (const block of body.blocks) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.presentation !== 'image-operation')
        parts.push(block.text)
      else gaps.add('未含附件或非文字内容')
    }
    if (row.tail && (parts.length !== 1 || row.role !== 'assistant'))
      throw new Error('原窗消息尚未写完，请稍后重试。')
    const text = parts.join('\n') + (row.tail || '')
    if (skipPlanMessage(row.role, text)) continue
    if (text.includes(PLAN_MARKER) || text.includes(PLAN_SUBJECT))
      throw new Error('检测到递归提炼材料，请核对主线绑定。')
    const at =
      Number.isSafeInteger(observedAt) && observedAt > 0 && observedAt <= 8640000000000000 ? observedAt : undefined
    if (!at) gaps.add('有消息缺时间')
    messages.push({ role: row.role, text, at })
  }
  if (!messages.length) throw new Error('本机未找到原窗的有效文字，请核对绑定和本地历史。')
  return { messages, gaps: [...gaps], excluded: rows.length - messages.length }
}
