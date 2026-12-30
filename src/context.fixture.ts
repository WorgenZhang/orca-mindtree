// Synthetic Orca for tests and the isolated UI trial. It sits below the real CLI
// adapter, so `sent` holds what would actually have left the machine.
import crypto from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createOrcaCli, type OrcaCli } from './cli.ts'
import type { RecordLine } from './core/context.ts'

export type SyntheticChat = {
  id: string
  botId: string
  title: string
  lines: RecordLine[]
  closed?: boolean
  cleared?: boolean
  clearedAt?: number
  removedAt?: (number | undefined)[]
  imported?: boolean
  unreadable?: boolean
  outcome?: string
  asked?: string
}
export type Sent = { bot: string; chat: string; type: string; subject: string; body: string }
export const chatId = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')

export function payloadOf(body: string) {
  return JSON.parse(body.split('\n').at(-1)!)
}

/** Default Bot: valid JSON for each request type, plain prose for a dispatch. */
export function syntheticReply(body: string): string {
  let data
  try {
    data = payloadOf(body)
  } catch {
    return '结论：已收到任务，按现有背景推进。'
  }
  if (data.mode === 'notes') return JSON.stringify({ request: data.request, notes: '分段笔记 ' + data.index + '：要点已整理。' })
  if (data.mode === 'first')
    return JSON.stringify({ request: data.request, markdown: '# 合成方案\n\n## 现行方法与参数\n\n依据所选材料整理。' })
  if (data.mode === 'summary')
    return JSON.stringify({
      request: data.request,
      items: [{ target: 'CARD', status: '正文摘要', text: '合成摘要', ref: 'D1', quote: data.evidence[0].text.slice(0, 20) }]
    })
  if (data.mode === 'changes') {
    const line = data.lines?.find((l: { id: string }) => l.id.includes('A'))
    return JSON.stringify({
      request: data.request,
      items: line
        ? [{ target: 'NEW', status: '助手建议', text: '按建议补充一项验证。', ref: line.id, quote: line.text.slice(0, 20) }]
        : []
    })
  }
  return '结论：采用方案甲，先小范围验证再扩大。'
}

export function createSyntheticOrca() {
  const bots = [
    { id: 'bot-a', name: '研究助手', agent: 'claude', paused: false },
    { id: 'bot-b', name: '评审助手', agent: 'claude', paused: false },
    { id: 'bot-x', name: '执行助手', agent: 'codex', paused: false }
  ]
  const chats: SyntheticChat[] = []
  const sent: Sent[] = []
  const reads: string[] = []
  const state = {
    bots, chats, sent, reads,
    reply: syntheticReply as (body: string, nth: number) => string,
    outcome: 'success',
    // Marks put on the next replies, such as `truncated`.
    flaw: {} as Partial<RecordLine>,
    // Runs before each CLI call, to change the world in the middle of a flow.
    before: undefined as undefined | ((args: readonly string[]) => void | Promise<void>)
  }
  const ok = (result: unknown) => ({ stdout: JSON.stringify({ ok: true, result }), stderr: '' })
  const arg = (args: readonly string[], name: string) => args[args.indexOf(name) + 1]
  const base = createOrcaCli({
    binary: 'synthetic-orca',
    lookupRetryDelayMs: 0,
    closeRetryDelayMs: 0,
    async execFile(_, args) {
      await state.before?.(args)
      const cmd = args.slice(0, 2).join(' ')
      if (cmd === 'bot list') return ok({ bots: state.bots })
      if (cmd === 'bot chats' && (args[2] === 'open' || args[2] === 'close')) return ok({ chats: [] })
      if (cmd === 'bot chats') {
        const own = state.bots.filter((b) => b.name === arg(args, '--bot')).map((b) => b.id)
        return ok({
          chats: chats
            .filter((c) => own.includes(c.botId) && (args.includes('--all') || !c.closed))
            .map((c) => ({
              id: c.id, title: c.title, closed: Boolean(c.closed), lastAsked: c.asked,
              lastSaid: c.lines.filter((l) => l.role === 'assistant').at(-1)?.text,
              lastActivityAt: c.lines.at(-1)?.at ?? 0,
              lastTurn: { state: c.outcome === 'open' ? 'open' : 'settled', outcome: c.outcome ?? 'success', at: c.lines.at(-1)?.at ?? 0 }
            }))
        })
      }
      if (cmd === 'orchestration send') {
        const body = await readFile(arg(args, '--body-file'), 'utf8')
        const bot = arg(args, '--to').slice(4)
        const message = { bot, chat: arg(args, '--chat'), type: arg(args, '--type'), subject: arg(args, '--subject'), body }
        sent.push(message)
        let chat = chats.find((c) => c.id === message.chat)
        if (!chat) {
          chat = {
            id: crypto.randomUUID(), botId: state.bots.find((b) => b.name === bot)!.id,
            title: message.subject, lines: [], asked: body.slice(0, 200)
          }
          chats.push(chat)
        }
        chat.outcome = state.outcome
        const at = Date.now()
        chat.lines.push(
          { id: crypto.randomUUID(), role: 'user', text: body, at, nontext: 0 },
          { id: crypto.randomUUID(), role: 'assistant', text: state.reply(body, sent.length), at: at + 1, nontext: 0, ...state.flaw }
        )
        return ok({ message: { id: 'msg_' + sent.length, from_handle: 'plugin:mindtree' }, chatId: chat.id })
      }
      if (cmd === 'agent read') {
        const chat = chats.find((c) => 'orca_session_id:' + c.id === args[2])
        const limit = Number(arg(args, '--limit'))
        return ok({
          entries: (chat?.lines ?? []).slice(-limit).map((l) => ({ kind: 'message', role: l.role, text: l.text })),
          limited: (chat?.lines.length ?? 0) > limit, state: 'idle'
        })
      }
      if (cmd === 'orchestration inbox') return ok({ messages: [] })
      if (cmd === 'worktree ps') return ok({ worktrees: [] })
      if (cmd === 'automations list') return ok({ automations: [] })
      if (cmd === 'bot item') return ok({ items: [] })
      if (cmd === 'browser tab') return ok({ tabs: [] })
      throw new Error('unexpected CLI: ' + args.join(' '))
    }
  })
  const cli: OrcaCli = {
    ...base,
    async readChatRecord(id) {
      reads.push(id)
      const chat = chats.find((c) => c.id === id)
      if (!chat || chat.unreadable) throw new Error('无法完整读取本机 Orca 历史。')
      return structuredClone({
        lines: chat.lines, cleared: Boolean(chat.cleared), clearedAt: chat.clearedAt,
        removedAt: chat.removedAt ?? [], imported: Boolean(chat.imported)
      })
    },
    // One by one through the hook above, so tests can change a chat between two reads.
    async readChatRecords(ids) {
      const records = []
      for (const id of ids) records.push(await cli.readChatRecord!(id))
      return records
    },
    async readPlanHistory(id) {
      const record = await cli.readChatRecord!(id)
      return { messages: record.lines.map(({ id, role, text, at }) => ({ id, role, text, at })), excluded: 0, gaps: [] }
    }
  }
  return Object.assign(state, {
    cli,
    addChat(n: number, botId: string, title: string, lines: RecordLine[], extra: Partial<SyntheticChat> = {}) {
      const chat = { id: chatId(n), botId, title, lines, ...extra }
      chats.push(chat)
      return chat
    }
  })
}

let serial = 0
export const line = (role: 'user' | 'assistant', text: string, at: number, nontext = 0): RecordLine => ({
  id: 'item-' + ++serial, role, text, at, nontext
})
