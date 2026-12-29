import crypto from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { isPlanChat, type OrcaCli } from './cli.ts'
import { isValidChatId, normalizeChatId, type MindTree } from './core/types.ts'
import {
  applyChanges,
  type Change,
  PLAN_SUBJECT,
  planMaterial,
  planPrompt,
  parsePlanReply,
  type PlanDoc
} from './core/plan.ts'

import {
  splitHistory,
  groupNotes,
  firstCandidate,
  parseRebuild,
  rebuildPrompt,
  type Batch
} from './core/rebuild.ts'
import type { PlanHistory } from './history.ts'
type Round = { batches: Batch[]; index: number; notes: string[]; token: string; gaps: string[]; level: number }
function coverage(h: PlanHistory) {
  const stamp = (at?: number) => (at ? new Date(at).toISOString() : '')
  return {
    start: stamp(h.messages[0]?.at),
    end: stamp(h.messages.at(-1)?.at),
    count: h.messages.length,
    gaps: h.gaps,
    excluded: h.excluded
  }
}
function progress(r: Round) {
  return r.batches.length === 1
    ? '正在生成完整正文'
    : '第 ' + r.level + ' 轮整理 · ' + (r.index + 1) + '/' + r.batches.length
}
type Snapshot = {
  agent?: string
  historyHash?: string
  round?: Round
  material: ReturnType<typeof planMaterial>
  signature: string
  prompt: string
  source: string
  bot: string
  botId: string
  withChat: boolean
}
type Job = Snapshot & {
  binding: string
  messageId?: string
  reading?: boolean
  request: string
  expires: number
  chatId?: string
  candidate?: Change[]
  sent?: boolean
}
type Input = Record<string, unknown>
const stale = '正文版本、主线或材料已变化，请重新加载并核对。'
function bindingFor(tree: MindTree) {
  const root = tree.nodes[tree.rootId]
  return JSON.stringify([tree.title, tree.rootBotName, tree.rootChatId, root.botName, root.chatId])
}
const keyFor = (tree: MindTree) =>
  'mindtree.plan.' +
  crypto
    .createHash('sha256')
    .update(JSON.stringify([tree.id, tree.rootId, tree.createdAt]))
    .digest('hex')
    .slice(0, 32)

export function createPlanService(
  storage: OrcaWorkerApi['storage'],
  cli: OrcaCli,
  getTree: (id: string) => Promise<MindTree | undefined>,
  serialize: <T>(fn: () => Promise<T>) => Promise<T>,
  now = Date.now
) {
  const jobs = new Map<string, Job>()
  // Release abandoned snapshots even if this worker receives no further requests.
  const expiryTimer = setInterval(() => {
    for (const [id, job] of jobs) if (job.expires <= now()) jobs.delete(id)
  }, 60_000)
  expiryTimer.unref()
  async function load(input: Input) {
    const tree = typeof input.treeId === 'string' ? await getTree(input.treeId) : undefined
    if (!tree || tree.rootId !== input.rootId) throw new Error('主线已移除或切换，请刷新。')
    const key = keyFor(tree)
    const doc = ((await storage.get(key)) ?? { revision: 0, markdown: '' }) as PlanDoc
    if (
      (doc.summary !== undefined && typeof doc.summary !== 'string') ||
      typeof doc.markdown !== 'string' ||
      !Number.isSafeInteger(doc.revision) ||
      doc.revision < 0
    )
      throw new Error('正文存储异常，请先备份。')
    if (input.action !== 'read' && doc.revision !== input.revision) throw new Error(stale)
    return { tree, key, doc }
  }

  async function original(tree: MindTree) {
    const root = tree.nodes[tree.rootId]
    const id = normalizeChatId(tree.rootChatId || root.chatId || '')
    const owner = tree.rootBotName || root.botName
    if (
      !isValidChatId(id) ||
      !owner ||
      (root.botName && root.botName !== owner) ||
      (root.chatId && normalizeChatId(root.chatId) !== id)
    )
      throw new Error('请先核对主线绑定。')
    const chats = (await cli.listChats(owner, true)).filter((c) => c.id === id)
    const chat = chats[0]
    if (chats.length !== 1 || isPlanChat(chat)) throw new Error('原聊窗不存在或属于提炼任务，请检查主线绑定。')
    return { owner, id, title: chat.title }
  }
  function historyHash(origin: Awaited<ReturnType<typeof original>>, h: PlanHistory) {
    return crypto
      .createHash('sha256')
      .update(JSON.stringify([origin, h]))
      .digest('hex')
  }
  async function full(id: string) {
    if (!cli.readPlanHistory) throw new Error('无法读取完整本地历史。')
    return cli.readPlanHistory(id)
  }
  async function snapshot(
    tree: MindTree,
    doc: PlanDoc,
    withChat: boolean,
    botId: string,
    request: string,
    summary: boolean
  ): Promise<Snapshot> {
    if (summary && (withChat || !doc.markdown.trim())) throw new Error('摘要仅可使用已保存的非空正文。')
    const bots = await cli.listBots()
    const selected = bots.find((b) => b.id === botId && !b.paused)
    if (
      !selected ||
      bots.filter((b) => b.id === botId).length !== 1 ||
      bots.filter((b) => b.name === selected.name).length !== 1
    )
      throw new Error('所选 Bot 不可用或已暂停，请刷新列表。')
    let history
    const root = tree.nodes[tree.rootId]
    const chatId = normalizeChatId(tree.rootChatId || root.chatId || '')
    const owner = tree.rootBotName || root.botName
    if (!doc.markdown.trim()) {
      const origin = await original(tree)
      const h = await full(origin.id)
      const hash = historyHash(origin, h)
      const batches = splitHistory(h)
      const round = { batches, index: 0, notes: [], token: request, gaps: h.gaps, level: 1 }
      const signature = crypto
        .createHash('sha256')
        .update(JSON.stringify([origin, tree.title, doc, selected.id, selected.name, selected.agent, hash]))
        .digest('hex')
      return {
        round,
        historyHash: hash,
        signature,
        bot: selected.name,
        agent: selected.agent,
        botId,
        withChat: true,
        material: { mode: 'changes', title: tree.title, limited: false, excluded: h.excluded, evidence: [] },
        prompt: rebuildPrompt(request, tree.title, h.gaps, batches, 0),
        source:
          owner +
          ' · ' +
          chatId.slice(-8) +
          ' · 主线标题及本地文字 ' +
          h.messages.length +
          ' 条 · ' +
          batches.length +
          ' 段' +
          (batches.length > 1 ? '及后续汇总' : '') +
          ' · ' +
          (h.gaps.join('、') || '本地可见文字完整') +
          ' → ' +
          selected.name
      }
    }
    if (!summary && !withChat) throw new Error('增量建议需要原窗近期消息，请明确勾选后再发送。')
    if (withChat) {
      await original(tree)
      if (!cli.readChatHistory) throw new Error('无法读取近期消息。')
      history = await cli.readChatHistory(chatId, { limit: 40, verbatim: true })
    }
    const material = planMaterial(tree, doc, history, summary)
    const prompt = planPrompt(material, request)
    const source = [
      selected.name + ' · ' + (selected.agent || 'Orca Bot'),
      summary ? '仅正文 → 卡片摘要' : '标题',
      doc.markdown.trim()
        ? '已保存正文 · ' + material.evidence.filter((e) => e.role === 'document').length + ' 段'
        : '缺少正文',
      withChat
        ? owner +
          ' 主聊窗 ' +
          chatId.slice(-8) +
          ' · 最近 ' +
          material.evidence.filter((x) => x.role !== 'document').length +
          ' 条消息'
        : '未引用聊天',
      material.limited ? '材料有截断，可能缺少历史或正文' : '所取材料未截断',
      '过滤 ' + material.excluded + ' 条'
    ]
      .filter(Boolean)
      .join(' / ')
    const signature = crypto
      .createHash('sha256')
      .update(
        JSON.stringify([
          tree.id,
          tree.rootId,
          tree.title,
          doc.revision,
          doc.markdown,
          owner,
          chatId,
          selected.id,
          selected.name,
          selected.agent,
          prompt
        ])
      )
      .digest('hex')
    return { material, signature, prompt, source, bot: selected.name, agent: selected.agent, botId, withChat }
  }

  async function handle(input: Input) {
    const { tree, key, doc } = await load(input)
    const action = input.action
    if (
      action !== 'read' &&
      action !== 'save' &&
      action !== 'cancel' &&
      (process.env.ORCA_PAIRING_CODE || (process.env.ORCA_ENVIRONMENT && process.env.ORCA_ENVIRONMENT !== 'local'))
    )
      throw new Error('方案提炼仅支持本机 Orca。')
    if (action === 'read') return { doc }
    if (action === 'origin') {
      const origin = await original(tree)
      const history = await full(origin.id)
      return {
        origin: {
          ...origin,
          ...coverage(history),
          hash: historyHash(origin, history),
          segments: splitHistory(history).length
        }
      }
    }
    for (const [id, job] of jobs) if (job.expires <= now()) jobs.delete(id)
    if (action === 'cancel') {
      if (typeof input.request === 'string' && jobs.get(key)?.request === input.request) jobs.delete(key)
      return { cancelled: true }
    }
    if (action === 'prepare') {
      if (!doc.markdown.trim() && input.summaryOnly !== true && !input.historyHash)
        throw new Error('请先读取并核对主线原窗的历史范围。')
      const request = crypto.randomUUID()
      const snap = await snapshot(
        tree,
        doc,
        input.withChat === true,
        String(input.botId),
        request,
        input.summaryOnly === true
      )
      if (snap.round && input.historyHash !== snap.historyHash)
        throw new Error('历史已变化，请重新读取并核对范围。')
      if (jobs.size >= 32 && !jobs.has(key)) throw new Error('同时提炼过多，请稍后重试。')
      jobs.set(key, { ...snap, binding: bindingFor(tree), request, expires: now() + 15 * 60_000 })
      return { request, source: snap.source }
    }

    const job = jobs.get(key)
    if (action !== 'save') {
      if (!job || job.request !== input.request) throw new Error('候选已失效，请重新提炼。')
      const checkBinding = async () => {
        const current = await load(input)
        if (
          current.key !== key ||
          job.binding !== bindingFor(current.tree) ||
          jobs.get(key) !== job ||
          job.expires <= now()
        )
          throw new Error(stale)
        return current
      }
      const verify = async () => {
        const current = await checkBinding()
        const fresh = await snapshot(
          current.tree,
          current.doc,
          job.withChat,
          job.botId,
          job.request,
          job.material.mode === 'summary'
        )
        if (job.signature !== fresh.signature) throw new Error(stale)
        await checkBinding()
      }
      if (action === 'adopt') await verify()
      const send = async (token: string, prompt: string) => {
        if (!cli.sendPlanChat) throw new Error('提炼接口不可用。')
        await verify()
        // Recheck a cancellation or a Bot replacement during CLI preparation.
        const beforeSend = async () => {
          const bots = (await cli.listBots()).filter((b) => b.name === job.bot)
          if (bots.length !== 1 || bots[0].paused || bots[0].id !== job.botId || bots[0].agent !== job.agent)
            throw new Error(stale)
          await checkBinding()
        }
        job.chatId = undefined
        const { chatId, messageId } = await cli.sendPlanChat(
          job.bot,
          PLAN_SUBJECT + ' ' + token,
          prompt,
          beforeSend
        )
        if (
          !isValidChatId(chatId) ||
          Object.values(tree.nodes).some((n) => n.chatId && normalizeChatId(n.chatId) === chatId) ||
          normalizeChatId(tree.rootChatId || '') === chatId
        )
          throw new Error('独立聊窗校验失败。')
        job.chatId = chatId
        job.messageId = messageId
        return chatId
      }
      if (action === 'send') {
        if (job.sent || !cli.sendPlanChat) throw new Error('请求已发出或接口不可用，请检查独立聊窗。')
        if (job.expires <= now()) throw new Error('本次请求已过期。')
        job.sent = true
        const id = await send(job.request, job.prompt)
        return { chatId: id, progress: job.round ? progress(job.round) : '等待 Bot 回复' }
      }
      if (action === 'result') {
        if (job.binding !== bindingFor(tree)) throw new Error(stale)
        if (job.candidate) return { candidate: job.candidate }
        if (!job.chatId || !cli.readChatHistory) throw new Error('未确认提炼会话。')
        if (job.reading) return { pending: true }
        job.reading = true
        try {
          const chat = (await cli.listChats(job.bot, true)).find((c) => c.id === job.chatId)
          if (!chat || chat.home || !isPlanChat(chat)) throw new Error('找不到独立聊窗，请核对 Bot。')
          if (chat.lastTurn?.state !== 'settled') return { pending: true }
          if (chat.lastTurn.outcome !== 'success') throw new Error('Bot 未成功完成，请检查独立聊窗后重试。')
          const history = await cli.readChatHistory(job.chatId, { limit: 20, verbatim: true })
          const reply = history.messages.filter((m) => m.role === 'assistant').at(-1)
          if (history.state === 'working') return { pending: true }
          const raw =
            !reply || reply.text.trim() === 'NO_REPLY'
              ? job.messageId
                ? await cli.readPlanAnswer?.(job.chatId, job.messageId)
                : undefined
              : reply.text
          if (!raw) throw new Error('Bot 未返回可核验的正文，请检查独立聊窗后重新读取。')
          const r = job.round
          if (r) {
            const final = r.batches.length === 1
            const text = parseRebuild(raw, r.token, final)
            if (final) job.candidate = [firstCandidate(text, r.gaps)]
            else {
              const notes = [...r.notes, text]
              const next = notes.length === r.batches.length
              const batches = next ? groupNotes(notes) : r.batches
              const index = next ? 0 : notes.length
              const token = crypto.randomUUID()
              const prompt = rebuildPrompt(token, job.material.title, r.gaps, batches, index)
              const id = await send(token, prompt)
              job.round = {
                batches,
                index,
                notes: next ? [] : notes,
                token,
                gaps: r.gaps,
                level: r.level + Number(next)
              }
              job.expires = now() + 15 * 60_000
              return { pending: true, progress: progress(job.round), chatId: id }
            }
          } else job.candidate = parsePlanReply(raw, job.request, job.material, doc.summary)
          if (jobs.get(key) !== job) throw new Error(stale)
          return { candidate: job.candidate }
        } finally {
          job.reading = false
        }
      }
      if (action !== 'adopt' || !job.candidate) throw new Error('候选校验失败。')
    }
    const { markdown, summary } =
      action === 'adopt'
        ? applyChanges(doc, job!.candidate!, input.selected)
        : { markdown: input.markdown, summary: input.summary ?? doc.summary }
    if (summary !== undefined && (typeof summary !== 'string' || summary.length > 120 || /[\r\n]/.test(summary)))
      throw new Error('卡片摘要须为 120 字以内的单行文本。')
    if (typeof markdown !== 'string' || markdown.length > 60000)
      throw new Error('正文须为 60000 字符以内的 Markdown。')
    return serialize(async () => {
      const current = await load(input)
      if (
        key !== current.key ||
        current.doc.markdown !== doc.markdown ||
        current.doc.summary !== doc.summary ||
        (action === 'adopt' &&
          (!job || jobs.get(key) !== job || job.expires <= now() || job.binding !== bindingFor(current.tree)))
      )
        throw new Error(stale)
      const next = {
        revision: doc.revision + 1,
        markdown,
        ...(summary !== undefined ? { summary } : {}),
        ...(action === 'adopt' && job ? { source: job.source + ' · ' + job.chatId } : {})
      }
      await storage.set(key, next)
      jobs.delete(key)
      return { doc: next }
    })
  }
  async function remove(tree: MindTree) {
    const key = keyFor(tree)
    await serialize(async () => {
      jobs.delete(key)
      await storage.delete(key)
    })
  }
  async function summary(tree: MindTree) {
    const doc = (await storage.get(keyFor(tree))) as PlanDoc | undefined
    return typeof doc?.summary === 'string' ? doc.summary : ''
  }
  return {
    handle,
    remove,
    summary,
    dispose: () => {
      clearInterval(expiryTimer)
      jobs.clear()
    }
  }
}
