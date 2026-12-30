import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { PLAN_MARKER, PLAN_SUBJECT, skipPlanMessage } from './core/plan.ts'
import type { ChatRecord, RecordLine } from './core/context.ts'

export type HistoryLine = { role: 'user' | 'assistant'; text: string; at?: number; id?: string; ref?: string }
export type PlanHistory = { messages: HistoryLine[]; excluded: number; gaps: string[] }
const run = promisify(execFile)

function mailIds(from: unknown): string[] {
  const mail = (from as { orchestration?: { message?: unknown; messages?: unknown } } | null)?.orchestration
  return [mail?.message, ...(Array.isArray(mail?.messages) ? mail.messages : [])]
    .map((m) => (typeof m === 'string' ? m : (m as { messageId?: unknown; id?: unknown })?.messageId ?? (m as { id?: unknown })?.id))
    .filter((id): id is string => typeof id === 'string')
}

// Read one snapshot of the current visible journal. Model compaction is not
// a boundary. Explicit clears, removed turns, hidden and nested rows are.
// A chat that exists without visible messages still returns one head row.
export async function readChatRecord(id: string, db?: string): Promise<ChatRecord> {
  return (await readChatRecords([id], db))[0]
}

/** Several chats as of one instant: all statements share one read transaction. */
export async function readChatRecords(ids: readonly string[], db?: string): Promise<ChatRecord[]> {
  for (const id of ids)
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))
      throw new Error('需要原窗的完整会话 ID，请重新绑定。')
  if (!db && process.platform !== 'darwin') throw new Error('完整历史目前仅支持本机 macOS 版 Orca。')
  const database = db ?? join(homedir(), 'Library/Application Support/Orca/agent-session-domain.db')
  let tables: unknown[][]
  try {
    const script = ['BEGIN', ...ids.flatMap((id, i) => [`SELECT ${i} AS part`, recordSql(id)]), 'COMMIT'].join(';\n') + ';'
    const { stdout } = await run('/usr/bin/sqlite3', ['-init', '/dev/null', '-readonly', '-json', database, script], {
      timeout: 15000,
      maxBuffer: 64 * 1024 * 1024,
      encoding: 'utf8'
    })
    // One JSON array per statement with rows. Line breaks inside strings are escaped.
    tables = ids.map(() => [])
    let part = -1
    for (const text of stdout.trim().split(/\n(?=\[)/)) {
      if (!text) continue
      const rows = JSON.parse(text)
      if (rows.length === 1 && typeof rows[0].part === 'number') part = rows[0].part
      else tables[part] = rows
    }
  } catch {
    throw new Error('无法完整读取本机 Orca 历史。请检查数据库版本、权限或大小（64 MiB），未发送。')
  }
  return ids.map((id, i) => parseRecord(id, tables[i] as Record<string, string>[]))
}

const recordSql = (id: string) => `
    WITH base AS MATERIALIZED (
      SELECT session_id,epoch,history_origin_json IS NOT NULL AS imported,
        (SELECT MAX(sequence) FROM journal_items WHERE session_id=c.session_id AND epoch=c.epoch
          AND context_clear=1) AS cleared
      FROM journal_chat_state c WHERE session_id='${id}' AND epoch IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM agent_session_store_meta WHERE key='journal.forgotten-chat:' || c.session_id)
    ), removed AS MATERIALIZED (
      SELECT r.turn_id, MIN(json_extract(x.payload_json,'$.observedAt')) AS at
      FROM base b JOIN journal_removed_turns r ON r.session_id=b.session_id AND r.epoch=b.epoch
        LEFT JOIN journal_items x ON x.session_id=b.session_id AND x.epoch=b.epoch AND x.turn_id=r.turn_id
      GROUP BY r.turn_id
    ), source AS MATERIALIZED (
      -- Once per chat. Repeating these per message is quadratic on long chats.
      SELECT s.*, (SELECT json_extract(x.payload_json,'$.observedAt') FROM journal_items x WHERE x.session_id=s.session_id
        AND x.epoch=s.epoch AND x.sequence=s.cleared AND x.context_clear=1 LIMIT 1) AS clearedAt,
        (SELECT json_group_array(at) FROM removed) AS removed
      FROM base s
    )
    SELECT s.session_id AS id, s.imported,s.cleared,s.clearedAt,
      CASE WHEN row_number() OVER (ORDER BY i.sequence,i.sequence_index,i.ordinal)=1 THEN s.removed END AS removed,
      i.item_id AS item, i.message_role AS role, i.payload_json AS payload,
      (SELECT group_concat(text,'') FROM (
        SELECT text FROM journal_text_tail t WHERE t.session_id=i.session_id AND t.epoch=i.epoch
          AND t.item_id=i.item_id AND t.seq>i.revision ORDER BY t.seq
      )) AS tail
    FROM source s LEFT JOIN journal_items i ON i.session_id=s.session_id AND i.epoch=s.epoch
      AND i.hidden=0 AND i.root=1 AND i.subagent_row=0 AND i.kind='message'
      AND i.message_role IN ('user','assistant') AND (s.cleared IS NULL OR i.sequence>s.cleared)
      AND NOT EXISTS (SELECT 1 FROM journal_removed_turns r WHERE r.session_id=i.session_id
        AND r.epoch=i.epoch AND r.turn_id=i.turn_id)
    ORDER BY i.sequence,i.sequence_index,i.ordinal`

function parseRecord(id: string, rows: Record<string, any>[]): ChatRecord {
  if (!rows.length) throw new Error('本机未找到原窗的历史记录，请核对绑定和本地历史。')
  const time = (value: unknown) =>
    Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= 8640000000000000
      ? (value as number)
      : undefined
  const lines: RecordLine[] = []
  for (const row of rows) {
    if (row.id !== id) throw new Error('原窗 ID 不匹配，已停止。')
    if (!row.payload) continue
    const base = { id: String(row.item), role: row.role as RecordLine['role'] }
    let body, at
    let cut = false
    try {
      const payload = JSON.parse(row.payload)
      body = payload.body
      at = time(payload.observedAt)
      cut = payload.truncated === true
    } catch {
      // Counted below as unreadable.
    }
    if (body?.kind !== 'message' || body.role !== row.role || !Array.isArray(body.blocks)) {
      lines.push({ ...base, text: '', at, nontext: 0, unreadable: true })
      continue
    }
    const flagged = (value: unknown) => (value as { truncated?: unknown } | null)?.truncated === true
    const truncated = cut || flagged(body) || body.blocks.some(flagged)
    const parts: string[] = []
    let nontext = 0
    for (const block of body.blocks) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.presentation !== 'image-operation')
        parts.push(block.text)
      else nontext++
    }
    const partial = Boolean(row.tail && (parts.length !== 1 || row.role !== 'assistant'))
    // Mail from agents is not material. It is kept to tell turns apart.
    const mail = body.from == null ? undefined : mailIds(body.from)
    lines.push({
      ...base, text: parts.join('\n') + (row.tail || ''), at, nontext,
      ...(partial ? { partial } : {}), ...(truncated ? { truncated } : {}), ...(mail ? { mail } : {})
    })
  }
  return {
    lines,
    cleared: rows[0].cleared != null,
    clearedAt: time(rows[0].clearedAt),
    removedAt: (JSON.parse(rows[0].removed || '[]') as unknown[]).map(time),
    imported: Boolean(rows[0].imported)
  }
}

/** Default binding: the whole readable chat, as one history. */
export async function readPlanHistory(id: string, db?: string): Promise<PlanHistory> {
  const record = await readChatRecord(id, db)
  const messages: HistoryLine[] = []
  const gaps = new Set<string>()
  if (record.cleared) gaps.add('原窗曾清空，仅含清空后记录')
  if (record.removedAt.length) gaps.add('有已移除轮次')
  if (record.imported) gaps.add('迁入前历史未核实')
  for (const line of record.lines) {
    if (line.mail) continue
    if (line.unreadable) {
      gaps.add('存在无法解析的消息')
      continue
    }
    if (line.nontext) gaps.add('未含附件或非文字内容')
    if (line.partial) throw new Error('原窗消息尚未写完，请稍后重试。')
    if (skipPlanMessage(line.role, line.text)) continue
    if (line.text.includes(PLAN_MARKER) || line.text.includes(PLAN_SUBJECT))
      throw new Error('检测到递归提炼材料，请核对主线绑定。')
    if (!line.at) gaps.add('有消息缺时间')
    messages.push({ id: line.id, role: line.role, text: line.text, at: line.at })
  }
  if (!messages.length) throw new Error('本机未找到原窗的有效文字，请核对绑定和本地历史。')
  return { messages, gaps: [...gaps], excluded: record.lines.filter((l) => !l.mail).length - messages.length }
}
