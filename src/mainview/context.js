// 「参考上下文」面板：选材、核对、支线派发与提炼依据。只展示元数据，不展示聊天正文。

const ZONES = ['Asia/Shanghai', 'UTC', 'Asia/Tokyo', 'Europe/London', 'America/New_York', 'America/Los_Angeles']
const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
export const zoneName = (zone) => (zone === 'Asia/Shanghai' ? '北京时间' : zone)

function parts(at, zone) {
  const out = {}
  for (const p of new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  }).formatToParts(at)) out[p.type] = p.value
  return out
}
export function formatAt(at, zone) {
  if (at === undefined || at === null) return '时间未知'
  const p = parts(at, zone)
  return `${p.year}/${p.month}/${p.day} ${p.hour}:${p.minute}`
}
export function toWall(at, zone) {
  const p = parts(at, zone)
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`
}
/** The stored end is exclusive. People pick and read the last included minute. */
export function rangeText(s) {
  if (s.mode === 'recent') return '近期消息'
  if (s.mode === 'reply') return '本轮派发后的回复'
  if (s.mode === 'all') return '全部可用历史'
  return `${formatAt(s.start, s.zone)} 至 ${formatAt(s.end - 60_000, s.zone)}（${zoneName(s.zone)}）`
}
export function actualText(card, zone) {
  if (!card.ok) return card.code === 'PICK' || card.code === 'EMPTY' ? card.error : '来源不可访问：' + card.error
  if (!card.count) return '实际：空，所选范围内没有有效消息'
  return `实际 ${formatAt(card.first, zone)} 至 ${formatAt(card.last, zone)}，${card.count} 条`
}
export const completenessText = (card) =>
  !card.ok ? (card.code === 'PICK' || card.code === 'EMPTY' ? '需要处理' : '不可访问') : { full: '全量可用', gaps: '已知缺口', unknown: '完整性未知' }[card.completeness]

/** What of the range is meant. Always said, so the default is visible too. */
export const UNSAVED = '选择尚未保存，请先保存或放弃更改'
export const pickText = (pick) =>
  !pick ? '范围内全部消息' : pick.mode === 'only' ? '仅所选的 ' + pick.count + ' 条消息' : '范围内全部，排除 ' + pick.count + ' 条'

const PARA = {
  edited: '人工修改，待复核', unsure: '依据待复核', manual: '无来源', batch: '仅有批次依据',
  unrecorded: '历史来源未记录', note: '资料范围说明'
}
const PARA_NOTE = {
  edited: '文字在采纳后改过。下面是原来的依据，仅供参考，不再算作已核验。',
  manual: '人工内容，或由其他途径写入，没有来源记录。',
  batch: '只记录了整批材料，没有记到段落。见上方提炼依据。',
  unrecorded: '写入时没有记录段落来源，不作推断。',
  note: '由插件根据已知缺口写入。'
}
const roleName = (role) => (role === 'user' ? '用户' : '助手')
/** The short mark next to a paragraph. */
export function paragraphBadge(p, audit) {
  if (p.loose?.length || audit?.state === 'unlinked') return '待复核 · 编号无依据'
  if (audit?.state === 'invalid') return '依据已失效'
  if (audit?.state === 'unreadable') return '依据暂时读不到'
  return PARA[p.kind] || p.status + (p.cites?.length ? ' · ' + p.cites.length + ' 条依据' : '')
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value
    else if (key.startsWith('aria-')) node.setAttribute(key, value)
    else node[key] = value
  }
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== ''))
  return node
}
const button = (text, onclick, kind = 'mv-link-btn') => el('button', { type: 'button', class: kind, textContent: text, onclick })
const muted = (text) => el('div', { class: 'mv-muted', textContent: text })

export function createContextUi({ api, notify }) {
  const request = async (body) => (await api('/api/plan', { noRetry: true, body })).result
  const openChat = (s) =>
    request({ action: 'open', botId: s.botId, chatId: s.chatId }).then(
      () => notify('已打开原窗'),
      (e) => notify('打开原窗失败：' + e.message, true)
    )

  /** One cited message: whose, where and when. The host cannot open a chat at a message. */
  function citeLine(c, state) {
    return el('div', { class: 'ctx-cite' },
      el('div', { textContent: c.ref + ' · ' + (c.reply ? '执行 Bot 的本轮回复' : roleName(c.role) + '原消息') + ' · ' + formatAt(c.at, localZone()) }),
      el('div', { class: 'ctx-row' },
        el('span', { class: 'mv-muted', textContent: c.botName + ' / ' + (c.chatTitle || '聊窗') + ' · ' + c.chatId.slice(-8), title: c.chatTitle }),
        c.chatId ? button('打开原窗 ↗', () => void openChat(c)) : null),
      state && state.state !== 'ok'
        ? el('div', { class: 'ctx-error', textContent: (state.state === 'unreadable' ? '暂时读不到，不代表已失效：' : '已失效：') + state.error })
        : state ? muted('原消息仍在，内容未变') : null)
  }
  const LOCATE = 'Orca 不能直达单条消息。请打开原窗，按上面的时间查找。'
  /** `ask` reads the quoted words from the chat. They are not kept with the text. */
  function saidLine(p, ask) {
    if (p.old) return muted('按旧规则标注，未核对原话。')
    if (!p.said) return null
    const words = el('div', { class: 'ctx-quote', textContent: p.quote ? '「' + p.quote + '」' : '' })
    const show = ask && !p.quote ? button('查看用户原话', async () => {
      show.disabled = true
      try {
        const { quote } = await ask()
        words.textContent = '「' + quote.text + '」'
        words.title = '…' + quote.sentence + '…'
      } catch (e) { words.textContent = e.message } finally { show.disabled = false }
    }) : null
    return el('div', { class: 'ctx-cite' },
      el('div', { textContent: '用户原话 · ' + p.said.ref }), words, show,
      muted('判断依据：' + p.said.why + '。'), muted('程序按固定规则检查措辞，不能保证理解正确，请自行核对。'))
  }
  function paragraphItem(p, audit, ask) {
    const badge = el('span', { class: 'mv-pill mv-pill-muted', textContent: paragraphBadge(p, audit) })
    if (p.status === '待核实' || ['edited', 'unsure'].includes(p.kind) || p.loose?.length || p.old || ['invalid', 'unlinked'].includes(audit?.state)) badge.classList.add('ctx-warn')
    return el('details', { class: 'ctx-para' },
      el('summary', {}, el('span', { class: 'ctx-snippet', textContent: p.text }), badge),
      PARA_NOTE[p.kind] ? muted(PARA_NOTE[p.kind] + (p.kind === 'edited' && p.status ? '原类别：' + p.status + '。' : '')) : null,
      p.loose?.length ? el('div', { class: 'ctx-error', textContent: '待复核：正文提到的编号没有对应依据（' + p.loose.join('、') + '）' }) : p.why ? muted('原因：' + p.why) : null,
      p.kind === 'cited' && p.status === '决策' ? saidLine(p, ask) : null,
      ...(p.cites || []).map((c, i) => citeLine(c, audit?.cites[i])),
      p.cites?.length ? muted(LOCATE) : null)
  }

  /** Bot → chat → range form. `submit` gets the raw choice and may throw. */
  function sourceEditor(initial, submit, close) {
    const bot = el('select', { class: 'mv-select', 'aria-label': '来源 Bot' })
    const chat = el('select', { class: 'mv-select', 'aria-label': '来源聊窗', disabled: true })
    const mode = el('select', { class: 'mv-select', 'aria-label': '范围' },
      new Option('全部可用历史', 'all'), new Option('自定义起止时间', 'range'))
    const zones = [...new Set([initial?.zone, localZone(), ...ZONES].filter(Boolean))]
    const zone = el('select', { class: 'mv-select', 'aria-label': '时区' }, ...zones.map((z) => new Option(zoneName(z), z)))
    const start = el('input', { class: 'mv-input', type: 'datetime-local', 'aria-label': '开始时间' })
    const end = el('input', { class: 'mv-input', type: 'datetime-local', 'aria-label': '结束时间（含该分钟）' })
    const fold = (label) => el('select', { class: 'mv-select', hidden: true, 'aria-label': label + '重复时刻' },
      new Option(label + '若重复：请选择', ''), new Option(label + '取前一次', 'first'), new Option(label + '取后一次', 'second'))
    const startFold = fold('开始')
    const endFold = fold('结束')
    const range = el('div', { class: 'ctx-range' },
      el('label', {}, '开始', start), el('label', {}, '结束（含该分钟）', end), zone, startFold, endFold)
    const error = el('div', { class: 'ctx-error', role: 'alert' })
    const dropBox = el('input', { type: 'checkbox' })
    const drop = el('label', { class: 'mv-checkbox-row', hidden: true }, dropBox, '移除上述消息的选择，再保存')
    const ok = button(initial ? '保存来源' : '添加', async () => {
      error.textContent = ''
      if (!bot.value || !chat.value) return void (error.textContent = '请选择来源 Bot 和聊窗。')
      ok.disabled = true
      try {
        await submit({
          ...(initial?.id ? { id: initial.id } : {}),
          botId: bot.value, chatId: chat.value, mode: mode.value, zone: zone.value,
          ...(dropBox.checked ? { dropPicks: true } : {}),
          ...(mode.value === 'range'
            ? { startWall: start.value, endWall: end.value, startFold: startFold.value, endFold: endFold.value }
            : {})
        })
        close()
      } catch (e) {
        error.textContent = e.message
        if (e.code === 'AMBIGUOUS') startFold.hidden = endFold.hidden = false
        dropBox.checked = false
        drop.hidden = e.code !== 'PICK_RANGE'
      } finally {
        ok.disabled = false
      }
    }, 'mv-btn mv-btn-primary mv-btn-sm')
    const sync = () => { range.hidden = mode.value !== 'range' }
    mode.value = initial?.mode || 'all'
    zone.value = initial?.zone || localZone()
    if (initial?.mode === 'range') {
      start.value = toWall(initial.start, initial.zone)
      end.value = toWall(initial.end - 60_000, initial.zone)
    }
    mode.onchange = sync
    sync()
    let seq = 0
    const loadChats = async (selected) => {
      const mine = ++seq
      chat.disabled = true
      chat.replaceChildren(new Option(bot.value ? '正在读取聊窗列表…' : '请先选择 Bot', ''))
      if (!bot.value) return
      try {
        const { chats } = await api('/api/chats?botName=' + encodeURIComponent(bot.selectedOptions[0].dataset.name) + '&includeClosed=1')
        if (mine !== seq) return
        chat.replaceChildren(new Option('请选择聊窗', ''))
        for (const c of chats) {
          const option = new Option(c.title + ' · ' + c.id.slice(-8) + (c.closed ? ' · 已关闭' : ''), c.id)
          option.title = c.title
          chat.add(option)
        }
        chat.value = chats.some((c) => c.id === selected) ? selected : ''
        chat.disabled = false
      } catch (e) {
        if (mine === seq) error.textContent = '聊窗列表读取失败：' + e.message
      }
    }
    bot.onchange = () => void loadChats()
    void (async () => {
      bot.replaceChildren(new Option('正在读取 Bot…', ''))
      try {
        const { bots } = await api('/api/bots')
        bot.replaceChildren(new Option('请选择来源 Bot', ''))
        for (const b of bots) {
          const option = new Option(b.name, b.id)
          option.dataset.name = b.name
          bot.add(option)
        }
        bot.value = bots.some((b) => b.id === initial?.botId) ? initial.botId : ''
        if (initial && !bot.value) error.textContent = '原来源 Bot 已失联，请重新选择。'
        await loadChats(initial?.chatId)
      } catch (e) {
        error.textContent = 'Bot 列表读取失败：' + e.message
      }
    })()
    return el('div', { class: 'ctx-editor' }, bot, chat, mode, range, error, drop,
      el('div', { class: 'ctx-row' }, ok, button('放弃更改', close, 'mv-btn mv-btn-subtle mv-btn-sm')))
  }

  /**
   * Choose single messages of one saved source. Nothing is read before this opens, and
   * nothing changes before it is saved. Filters and pages only change what is listed.
   */
  function messagePicker(source, ask, close) {
    const chosen = { only: new Map(), except: new Map() }
    let mode = source.pick?.mode || 'only'
    let started = false
    let next = null
    let last = null
    let seq = 0
    let busy = false
    const rows = new Map()
    const name = 'ctx-pick-' + source.id
    const radio = (value, text) => {
      const input = el('input', { type: 'radio', name, value, checked: mode === value })
      input.onchange = () => { mode = value; draw() }
      return el('label', { class: 'mv-checkbox-row' }, input, text)
    }
    const role = el('select', { class: 'mv-select', 'aria-label': '按角色筛选' },
      new Option('全部角色', ''), new Option('用户', 'user'), new Option('助手', 'assistant'))
    const order = el('select', { class: 'mv-select', 'aria-label': '排列顺序' }, new Option('从早到晚', 'asc'), new Option('从晚到早', 'desc'))
    const words = el('input', { class: 'mv-input', type: 'search', placeholder: '关键词', maxLength: 200, 'aria-label': '按关键词筛选' })
    const find = button('筛选', () => void load(true), 'mv-btn mv-btn-subtle mv-btn-sm')
    const count = el('strong', { role: 'status', 'aria-live': 'polite' })
    const info = muted('')
    const moved = el('div', { class: 'ctx-error', hidden: true, textContent: '浏览期间前面的消息有新增、删除或改写，列表可能不全。请重新加载，已勾选的不受影响。' })
    const lostBox = el('div', { class: 'ctx-error', role: 'alert', hidden: true })
    const error = el('div', { class: 'ctx-error', role: 'alert' })
    const list = el('ul', { class: 'ctx-messages', 'aria-label': '消息列表' })
    const more = button('加载更多', () => void load(false), 'mv-btn mv-btn-subtle mv-btn-sm')
    const again = button('重新加载', () => void load(true))
    const bulk = {
      loaded: button('', () => { for (const r of rows.values()) if (!r.item.why) chosen[mode].set(r.item.key, r.item.hash); draw() }),
      filter: button('', () => void all('filter')),
      range: button('', () => void all('range')),
      clear: button('', () => { chosen[mode].clear(); draw() })
    }
    const ok = button('', async () => {
      await work(async () => { await ask('pick', { mode, items: mode === 'all' ? [] : [...chosen[mode]] }); close() })
    }, 'mv-btn mv-btn-primary mv-btn-sm')
    const filters = () => ({ role: role.value, q: words.value, order: order.value })
    async function work(body) {
      busy = true
      error.textContent = ''
      draw()
      try { await body() } catch (e) { error.textContent = e.message } finally { busy = false; draw() }
    }
    const all = (scope) => work(async () => {
      const { messages } = await ask('messages', { ...last, all: scope })
      for (const [key, hash] of messages.keys) chosen[mode].set(key, hash)
    })
    function row(item) {
      const box = el('input', { type: 'checkbox', disabled: Boolean(item.why) })
      box.onchange = () => { if (box.checked) chosen[mode].set(item.key, item.hash); else chosen[mode].delete(item.key); draw() }
      const text = el('div', { class: 'ctx-snippet', textContent: item.text })
      const open = button('展开', async () => {
        if (open.textContent === '收起') { text.textContent = item.text; text.className = 'ctx-snippet'; open.textContent = '展开'; return }
        open.disabled = true
        try {
          text.textContent = (await ask('message', { key: item.key })).message.text
          text.className = 'ctx-full'
          open.textContent = '收起'
        } catch (e) { error.textContent = e.message } finally { open.disabled = false }
      })
      open.setAttribute('aria-label', '展开或收起 ' + formatAt(item.at, source.zone) + ' 的消息')
      const extra = [item.length + ' 字', item.nontext ? '附件未纳入' : '', item.truncated ? '已被宿主截断' : '', item.why].filter(Boolean).join(' · ')
      rows.set(item.key, { box, item })
      return el('li', {},
        el('div', { class: 'ctx-row' }, el('label', { class: 'mv-checkbox-row' }, box, formatAt(item.at, source.zone) + ' · ' + roleName(item.role)), el('span', { class: 'mv-muted', textContent: extra }), open),
        text)
    }
    async function load(fresh) {
      const mine = ++seq
      if (fresh) { last = filters(); next = null }
      await work(async () => {
        const { messages: m } = await ask('messages', { ...last, ...(fresh ? {} : { cursor: next }), limit: 50 })
        if (mine !== seq) return
        if (fresh) { rows.clear(); list.replaceChildren(); moved.hidden = true }
        if (m.moved) moved.hidden = false
        if (!started) { started = true; if (source.pick) chosen[source.pick.mode] = new Map(m.picked) }
        if (m.lost) {
          const lost = m.lost.filter((x) => chosen[mode === 'all' ? 'only' : mode].has(x.key))
          lostBox.hidden = !lost.length
          lostBox.replaceChildren(lost.length + ' 条已保存的选择需要处理：' +
            lost.slice(0, 5).map((x) => formatAt(x.at, source.zone) + ' 的' + (x.role === 'U' ? '用户' : '助手') + '消息（' + x.why + '）').join('、') + (lost.length > 5 ? ' 等' : '') + '。',
            button('移除这些选择', () => { for (const x of lost) chosen[mode].delete(x.key); lostBox.hidden = true; draw() }))
        }
        next = m.next
        info.textContent = '范围内 ' + m.total + ' 条，符合筛选 ' + m.matched + ' 条' + (m.hidden ? '。另有 ' + m.hidden + ' 条内部信件或无法读取的不列出' : '')
        Object.assign(info.dataset, { matched: m.matchedSelectable, total: m.selectable })
        list.append(...m.items.map(row))
      })
    }
    function draw() {
      const own = chosen[mode]
      const total = Number(info.dataset.total || 0)
      const n = own?.size ?? 0
      const verb = mode === 'except' ? '排除' : '勾选'
      for (const { box, item } of rows.values()) {
        box.checked = Boolean(own?.has(item.key))
        box.disabled = busy || !own || Boolean(item.why)
      }
      const loaded = [...rows.values()].filter((r) => !r.item.why).length
      count.textContent = mode === 'all' ? '范围内全部，当前 ' + total + ' 条' : mode === 'only' ? '已选 ' + n + ' 条' : '已排除 ' + n + ' 条，剩余 ' + Math.max(0, total - n) + ' 条'
      bulk.loaded.textContent = verb + '已加载的 ' + loaded + ' 条'
      bulk.filter.textContent = verb + '当前筛选结果 ' + (info.dataset.matched || 0) + ' 条'
      bulk.range.textContent = verb + '整个范围 ' + total + ' 条'
      bulk.clear.textContent = '清空' + (mode === 'except' ? '排除项' : '选择')
      for (const b of Object.values(bulk)) { b.hidden = !own; b.disabled = busy || !started }
      bulk.clear.disabled ||= !n
      more.hidden = !next
      more.disabled = again.disabled = find.disabled = busy
      ok.disabled = busy || !started || (mode === 'except' && !n)
      ok.textContent = mode === 'all' ? '保存：范围内全部' : mode === 'only' ? '保存：仅所选 ' + n + ' 条' + (n ? '' : '（不能发送）') : n ? '保存：排除 ' + n + ' 条' : '请先选择要排除的消息'
      element.setAttribute('aria-busy', String(busy))
    }
    const form = el('form', { class: 'ctx-filter' }, role, words, order, find)
    form.onsubmit = (e) => { e.preventDefault(); void load(true) }
    find.type = 'submit'
    find.onclick = null
    const element = el('div', { class: 'ctx-editor ctx-picker', role: 'group', 'aria-label': '选消息' },
      el('strong', { textContent: '选消息 · ' + source.botName + ' · ' + source.chatId.slice(-8) }),
      muted('保存前沿用原设置（' + pickText(source.pick) + '）。筛选和翻页不改变已勾选的消息。'),
      el('div', { class: 'ctx-modes', role: 'radiogroup', 'aria-label': '发送哪些消息' },
        radio('all', '范围内全部'), radio('only', '仅所选消息'), radio('except', '范围内全部，排除所选')),
      form, info, count, lostBox, moved, list,
      el('div', { class: 'ctx-row' }, more, again),
      el('div', { class: 'ctx-row' }, bulk.loaded, bulk.filter, bulk.range, bulk.clear),
      error, el('div', { class: 'ctx-row' }, ok, button('放弃更改', close, 'mv-btn mv-btn-subtle mv-btn-sm')))
    draw()
    void load(true)
    return element
  }

  function sourceCard(source, index, card, actions, locked) {
    const name = card?.ok ? card.chatTitle : source.chatTitle
    const badge = card ? el('span', { class: 'mv-pill mv-pill-muted', textContent: completenessText(card) }) : null
    if (card && card.completeness !== 'full') badge.classList.add('ctx-warn')
    const edit = button('编辑', actions.edit)
    const remove = button('移除', actions.remove)
    const choose = actions.choose ? button('选消息', actions.choose) : null
    edit.disabled = remove.disabled = locked
    if (choose) choose.disabled = locked
    return el('article', { class: 'ctx-card' },
      el('div', { class: 'ctx-row' }, el('strong', { textContent: '来源 ' + (index + 1) + ' · ' + (card?.botName || source.botName) }), badge),
      el('details', { class: 'ctx-name' },
        el('summary', {}, el('span', { textContent: name }), el('span', { class: 'ctx-id', textContent: ' · ' + source.chatId.slice(-8) })),
        el('div', { textContent: name })),
      muted('所选 ' + rangeText(source)),
      actions.choose ? el('div', { class: source.pick && !source.pick.count ? 'ctx-error' : 'mv-muted', textContent: '发送 ' + pickText(source.pick) }) : null,
      card ? el('div', { class: card.ok ? 'mv-muted' : 'ctx-error', textContent: actualText(card, source.zone) }) : null,
      card?.gaps?.length ? muted('缺口：' + card.gaps.join('；')) : null,
      card?.internal ? muted('已排除内部信件 ' + card.internal + ' 条') : null,
      card?.updates ? muted('核对后又新增 ' + card.updates + ' 条') : null,
      card?.fresh ? el('div', { class: 'ctx-warn', textContent: '保存排除项之后又有 ' + card.fresh + ' 条新消息，会一并发送。不需要的请到「选消息」中排除。' }) : null,
      el('div', { class: 'ctx-row' }, button('打开原窗 ↗', () => void openChat(source)), choose, edit, remove))
  }

  /** Same picker for creation dialogs. Nothing is stored until the node is created. */
  function draftPicker() {
    const rows = []
    let editing = null
    let cards = []
    const list = el('div', { class: 'ctx-list' })
    const slot = el('div')
    const summary = el('summary')
    const status = el('div', { class: 'ctx-error', role: 'alert' })
    const add = button('＋ 添加来源', () => edit(-1), 'mv-btn mv-btn-subtle mv-btn-sm')
    const check = button('核对范围', async () => {
      check.disabled = true
      status.textContent = ''
      try {
        cards = (await request({ action: 'draft', inspect: true, sources: rows.map((r) => r.raw) })).inspection.cards
      } catch (e) {
        status.textContent = e.message
      } finally {
        check.disabled = false
        draw()
      }
    })
    function edit(index) {
      const close = () => { editing = null; slot.replaceChildren(); draw() }
      editing = index
      slot.replaceChildren(sourceEditor(rows[index]?.view, async (raw) => {
        delete raw.id
        const { sources } = await request({ action: 'draft', sources: [raw] })
        const row = { raw, view: sources[0] }
        if (index < 0) rows.push(row)
        else rows[index] = row
        cards = []
      }, close))
      draw()
    }
    function draw() {
      summary.textContent = '参考上下文 · ' + (rows.length ? rows.length + ' 个来源' : '可选，未添加')
      list.replaceChildren(...rows.map((r, i) => sourceCard(r.view, i, cards[i], {
        edit: () => edit(i),
        remove: () => { rows.splice(i, 1); cards = []; draw() }
      }, editing !== null)))
      add.hidden = editing !== null
      check.hidden = !rows.length || editing !== null
    }
    draw()
    return {
      element: el('details', { class: 'ctx-panel' }, summary, muted('添加和核对都不会发送消息。来源不改变绑定聊窗或执行 Bot。只想用其中几条消息时，创建后在节点详情里「选消息」。'), list, slot, status,
        el('div', { class: 'ctx-row' }, add, check)),
      sources: () => rows.map((r) => r.raw),
      // An open form is a choice the user has not confirmed yet.
      pending: () => editing !== null
    }
  }

  /** Inspector panel. `host` supplies the current run hooks of the root editor. */
  function panel(hooks) {
    const views = new Map()
    let view = null
    const summary = el('summary')
    const note = muted('')
    const list = el('div', { class: 'ctx-list' })
    const slot = el('div')
    const add = button('＋ 添加来源', () => edit(null), 'mv-btn mv-btn-subtle mv-btn-sm')
    const check = button('核对范围', () => void inspect(view))
    const total = muted('')
    const parentBox = el('input', { type: 'checkbox' })
    const parentText = el('span')
    const parentRow = el('label', { class: 'mv-checkbox-row' }, parentBox, parentText)
    const partialBox = el('input', { type: 'checkbox' })
    const partialRow = el('label', { class: 'mv-checkbox-row' }, partialBox, '已知有缺口，仅使用可用部分')
    const bot = el('select', { class: 'mv-select', 'aria-label': '执行 Bot' })
    const instruction = el('textarea', { class: 'mv-textarea', rows: 2, placeholder: '本轮追加要求（可选）', 'aria-label': '本轮追加要求' })
    const go = button('派发', () => void dispatch(view), 'mv-btn mv-btn-primary mv-btn-sm')
    const unsavedNote = el('div', { class: 'ctx-error', role: 'status', hidden: true, textContent: UNSAVED })
    const runBox = el('div', { class: 'ctx-run' }, el('label', { class: 'mv-label', textContent: '执行 Bot（与来源分开选择）' }), bot, instruction, go, unsavedNote)
    const status = el('div', { class: 'ctx-status', role: 'status', 'aria-live': 'polite' })
    const cancel = button('取消', () => { stop(view); view.message = '已停止。已发出的消息无法撤回，后续回复不再采用。'; draw() }, 'mv-btn mv-btn-subtle mv-btn-sm')
    const retry = button('重试当前段', () => void follow(view, 'retry'), 'mv-btn mv-btn-subtle mv-btn-sm')
    const evidence = el('div')
    const paragraphs = el('div')
    const element = el('details', { class: 'ctx-panel' }, summary, note, list, slot,
      el('div', { class: 'ctx-row' }, add, check), total, parentRow, partialRow, runBox, status,
      el('div', { class: 'ctx-row' }, cancel, retry), evidence, paragraphs)
    element.id = 'ctx'

    const call = (v, action, extra = {}) =>
      request({ action, treeId: v.treeId, rootId: v.rootId, nodeId: v.nodeId, ...extra })
    const empty = (v) => Boolean(v?.meta?.selection.sources.some((s) => s.pick?.mode === 'only' && !s.pick.count))
    const count = (v) => v?.meta?.selection.sources.length || 0
    // An open form is a change that is not saved yet, wherever the user has gone since.
    const unsaved = (v) => Boolean(v?.editor)
    const fieldsOf = (v) => ({ selectionRevision: v.meta?.selection.revision, selectionPrint: v.meta?.selection.print })
    const sameShown = (v, shown) => !unsaved(v) && JSON.stringify(fieldsOf(v)) === JSON.stringify(shown)
    const refuse = (v) => { v.error = true; v.message = UNSAVED; if (view === v) draw() }
    const busy = (v) => Boolean(v.busy || (v.root && hooks.rootBusy()))

    function stop(v) {
      const active = v?.request
      if (!v) return
      v.request = v.busy = ''
      v.retry = false
      if (active) void call(v, 'cancel', { request: active }).catch(() => {})
    }
    async function load(v) {
      try {
        const { context } = await call(v, 'context')
        if (v.meta && v.meta.selection.revision !== context.selection.revision) v.cards = null
        v.meta = context
        v.audit = null
      } catch (e) {
        v.message = e.message
        v.error = true
      }
      if (view === v) { draw(); hooks.changed() }
    }
    async function save(v, sources, includeParent = v.meta.selection.includeParent) {
      saved(v, await call(v, 'sources', { sources, includeParent, selectionRevision: v.meta.selection.revision }))
    }
    function saved(v, { selection }) {
      stop(v)
      v.meta.selection = selection
      v.cards = null
      v.allowPartial = v.partial = v.error = false
      v.message = ''
      if (v.root) hooks.rootInvalidate()
      if (view === v) { draw(); hooks.changed() }
    }
    const keep = (s) => ({ id: s.id })
    const attempt = async (v, work) => {
      try { await work() } catch (e) {
        v.message = e.message
        v.error = true
        if (e.code === 'STALE') await load(v)
        else if (view === v) draw()
      }
    }
    function edit(source) {
      const v = view
      const close = () => closeEditor(v)
      v.editor = sourceEditor(source, (raw) => {
        const rest = v.meta.selection.sources
        return save(v, source ? rest.map((s) => (s.id === source.id ? raw : keep(s))) : [...rest.map(keep), raw])
      }, close)
      draw()
      hooks.changed()
    }
    function closeEditor(v) {
      v.editor = null
      if (v.message === UNSAVED) { v.message = ''; v.error = false }
      if (view === v) draw()
      hooks.changed()
    }
    function choose(source) {
      const v = view
      const close = () => closeEditor(v)
      v.editor = messagePicker(source, async (action, extra) => {
        const answer = await call(v, action, { sourceId: source.id, ...(action === 'pick' ? { selectionRevision: v.meta.selection.revision } : {}), ...extra })
          .catch(async (e) => { if (e.code === 'STALE') await load(v); throw e })
        if (action === 'pick') saved(v, answer)
        return answer
      }, close)
      draw()
      hooks.changed()
      v.editor.scrollIntoView({ block: 'nearest' })
    }
    async function inspect(v) {
      v.busy = 'inspect'
      v.message = '正在只读核对本机历史…'
      v.error = false
      draw()
      const revision = v.meta.selection.revision
      try {
        const { inspection } = await call(v, 'inspect')
        if (v.meta.selection.revision !== revision) return
        v.cards = inspection
        v.message = ''
      } catch (e) {
        v.message = e.message
        v.error = true
      } finally {
        v.busy = ''
        if (view === v) { draw(); hooks.changed() }
      }
    }
    async function loadBots(v) {
      try {
        const { bots } = await api('/api/bots')
        v.bots = bots
        const bound = v.chatId ? bots.find((b) => (v.nodeBotId ? b.id === v.nodeBotId : b.name === v.nodeBot)) : null
        v.locked = Boolean(v.chatId)
        v.botId = v.locked ? bound?.id || '' : v.botId || bots.find((b) => !b.paused && b.name === (v.nodeBot || v.owner))?.id || ''
      } catch (e) {
        v.message = 'Bot 列表读取失败：' + e.message
        v.error = true
      }
      if (view === v) draw()
    }
    async function dispatch(v) {
      if (unsaved(v)) return refuse(v)
      const shown = fieldsOf(v)
      stop(v)
      v.busy = 'prepare'
      v.error = false
      v.message = '正在本机整理材料…'
      draw()
      try {
        const prepared = await call(v, 'prepare', {
          botId: v.botId, instruction: v.locked ? v.instruction : '', allowPartial: v.allowPartial === true, ...shown
        })
        v.request = prepared.request
        v.shown = shown
        if (!sameShown(v, shown)) throw Object.assign(new Error('来源选择已变化，未发送。请重新核对。'), { code: 'STALE' })
        if (view !== v || v.busy !== 'prepare' ||
            !window.confirm(prepared.source + '\n所选 Bot 可能使用云端并保留消息。确认派发？')) {
          stop(v)
          v.message = '已取消，未发送。'
          return
        }
        if (!sameShown(v, shown)) throw Object.assign(new Error('来源选择已变化，未发送。请重新核对。'), { code: 'STALE' })
      } catch (e) {
        stop(v)
        v.busy = ''
        v.message = e.message
        v.error = true
        if (e.code === 'PARTIAL') v.partial = true
        if (e.code === 'STALE') void load(v)
        return
      } finally {
        if (view === v) draw()
      }
      await follow(v, 'send')
    }
    /** Send, then read replies until dispatched. A cleared `request` ends it silently. */
    async function follow(v, action) {
      if (unsaved(v)) return refuse(v)
      const id = v.request
      v.busy = action
      v.retry = v.error = false
      v.message = '正在发送…'
      if (view === v) draw()
      try {
        let last = await call(v, action, { request: id, ...v.shown })
        let until = Date.now() + 600_000
        while (!last.dispatched) {
          if (v.request !== id) return
          if (last.cancelled) {
            v.request = v.busy = ''
            v.error = true
            v.message = last.progress
            return
          }
          if (last.progress) { v.progress = last.progress; until = Date.now() + 600_000 }
          v.message = (v.progress || '等待 Bot 回复') + '… 离开此节点将停止后续发送。'
          if (view === v) draw()
          if (Date.now() >= until) throw Object.assign(new Error('尚未收到完成回执，可稍后继续读取。'), { code: 'WAIT' })
          await new Promise((resolve) => setTimeout(resolve, last.progress ? 300 : 2000))
          if (v.request !== id) return
          last = await call(v, 'result', { request: id })
        }
        if (v.request !== id) return
        v.request = v.busy = ''
        v.message = '已派发。结果会先进入候选区，采纳后才写入定论。'
        notify('已按所选来源派发')
        hooks.refresh()
        await load(v)
      } catch (e) {
        if (v.request !== id) return
        v.busy = ''
        v.error = true
        v.message = e.message
        v.retry = e.code === 'RETRY'
        if (!v.retry) stop(v)
      } finally {
        if (view === v) draw()
      }
    }

    function evidenceItem(v, run, waiting) {
      const result = el('div')
      const zone = run.windows[0]?.ranges[0]?.zone || localZone()
      const kind = { first: '首次生成', changes: '增量更新', summary: '卡片摘要', dispatch: '支线派发', followup: '支线续派' }[run.kind]
      const audit = button('核验当前来源', async () => {
        audit.disabled = true
        try {
          const rows = (await call(v, 'audit', { id: run.id })).audit
          result.replaceChildren(...rows.map((row, i) => el('div', {
            class: row.ok ? 'mv-muted' : 'ctx-error',
            textContent: run.windows[i].botName + ' · ' + run.windows[i].chatId.slice(-8) + '：' +
              (row.ok ? '当前仍可逐条核验' + (row.updates ? '，另有 ' + row.updates + ' 条新增，可更新' : '') : '依据已失效，当前已无法按生成时的状态核验，正文保留。' + row.error)
          })))
        } catch (e) {
          result.replaceChildren(el('div', { class: 'ctx-error', textContent: e.message }))
        } finally {
          audit.disabled = false
        }
      })
      return el('article', { class: 'ctx-card' },
        el('strong', { textContent: (waiting ? (run.outdated ? '已作废 · ' : '待采纳 · ') : '') + kind + ' · ' + formatAt(run.startedAt, zone) }),
        muted('执行 Bot ' + run.bot.name + ' · 发送 ' + run.segments + ' 次' + (run.windows.length ? ' · 生成时使用 ' + run.total + ' 条消息' : ' · 仅使用已保存正文') +
          (run.windows.some((w) => w.tag === 'R') ? '，另有本轮回复 ' + run.windows.find((w) => w.tag === 'R').count + ' 条' : '')),
        run.distill ? muted('候选由' + (run.distill.engine === 'ai' ? '本机 AI' : '本地规则') + '从本轮回复提炼' +
          (run.distill.engine === 'ai' ? (run.distill.material ? '，并对照所选材料原文' : '，材料较长，未附原文') : '')) : null,
        run.outdated ? el('div', { class: 'ctx-error', textContent: run.outdated }) : null,
        run.prev ? muted('承接上一批依据') : null,
        run.edited ? muted('采纳时经人工修改') : null,
        run.parent ? muted('引用了父节点已保存正文') : null,
        ...(run.paragraphs || []).map((p) => paragraphItem(p, undefined, () => call(v, 'quote', { paragraph: p.id, waiting: true }))),
        ...run.windows.map((w) => el('div', { class: 'ctx-window' },
          el('div', { class: 'ctx-row' },
            el('span', { textContent: w.botName + ' / ' + (w.chatTitle || '聊窗') + ' · ' + w.chatId.slice(-8), title: w.chatTitle }),
            button('打开原窗 ↗', () => void openChat(w))),
          ...w.ranges.flatMap((r) => [
            r.pick ? muted('发送 ' + pickText(r.pick)) : null,
            muted(rangeText(r) + (r.first !== undefined ? '；实际 ' + formatAt(r.first, r.zone || zone) + ' 至 ' + formatAt(r.last, r.zone || zone) : '') + '，' + r.count + ' 条'),
            r.internal ? muted('排除内部信件 ' + r.internal + ' 条') : null,
            r.gaps?.length ? muted('缺口：' + r.gaps.join('；')) : null
          ].filter(Boolean)))),
        el('div', { class: 'ctx-row' }, run.windows.length ? audit : null,
          waiting && run.request ? button('放弃本轮', () => void attempt(v, async () => {
            await call(v, 'cancel', { request: run.request })
            v.message = '已放弃本轮。之后收到的回复不会被提炼或采用。'
            await load(v)
          })) : null), result)
    }
    function drawEvidence(v) {
      const { evidence: runs, waiting, unrecorded, earlierUnrecorded, modified } = v.meta
      const key = JSON.stringify([v.nodeId, runs.map((r) => r.id), waiting?.id, waiting?.outdated, waiting?.chats, waiting?.windows.map((w) => w.count), unrecorded, earlierUnrecorded, modified])
      if (evidence.dataset.key === key) return
      evidence.dataset.key = key
      if (!runs.length && !waiting) return void evidence.replaceChildren(unrecorded ? muted('提炼依据：历史来源未记录') : '')
      evidence.replaceChildren(el('details', { class: 'ctx-evidence' },
        el('summary', { textContent: '提炼依据 · ' + (runs.length ? runs.length + ' 批' : '尚无已采纳结果') + (modified ? ' · 之后有修改' : '') }),
        muted('列出所选消息，以及候选所依据的本轮回复。逐段依据见下方「段落依据」。宿主未标明时，消息是否被截断未知。'),
        modified ? muted(v.root ? '采纳后正文经过人工修改，修改部分不在以下依据内。' : '采纳后定论有改动，改动部分不在以下依据内。') : null,
        unrecorded ? muted('当前内容的历史来源未记录') : earlierUnrecorded ? muted('更早内容的来源未记录') : null,
        waiting ? evidenceItem(v, waiting, true) : null,
        ...runs.map((r) => evidenceItem(v, r)).reverse()))
    }

    /** One line per paragraph of the saved text. Reading the chats again is up to the user. */
    function drawParagraphs(v) {
      const all = v.meta.paragraphs || []
      const known = all.some((p) => p.cites.length || p.loose?.length || !['unrecorded', 'batch', 'heading'].includes(p.kind))
      const key = JSON.stringify([v.nodeId, all, v.audit])
      if (paragraphs.dataset.key === key) return
      paragraphs.dataset.key = key
      if (!all.length || !known) return void paragraphs.replaceChildren(all.length && v.meta.evidence.length ? muted('段落依据：未记录到段落，见批次依据') : '')
      const open = paragraphs.querySelector('.ctx-evidence')?.open && paragraphs.dataset.node === v.key
      paragraphs.dataset.node = v.key
      const rows = all.flatMap((p, i) => (p.kind === 'heading' ? [] : [{ p, audit: v.audit?.[i]?.key === p.key ? v.audit[i] : undefined }]))
      const n = (test) => rows.filter(test).length
      const parts = [
        [n(({ p, audit }) => p.kind === 'cited' && p.status !== '待核实' && !p.old && !['invalid', 'unreadable'].includes(audit?.state)), ' 段有依据'], [n(({ p }) => p.kind === 'cited' && p.status === '待核实'), ' 段待核实'],
        [n(({ p }) => p.kind === 'edited' || p.kind === 'unsure' || p.loose?.length || p.old), ' 段待复核'], [n(({ audit }) => audit?.state === 'invalid'), ' 段已失效']
      ].filter(([k]) => k).map(([k, t]) => k + t)
      const failure = el('div', { class: 'ctx-error', role: 'alert' })
      const check = button('核验段落依据', async () => {
        check.disabled = true
        failure.textContent = ''
        try {
          v.audit = (await call(v, 'audit', { paragraphs: true })).paragraphs
          if (view === v) drawParagraphs(v)
        } catch (e) { failure.textContent = e.message } finally { check.disabled = false }
      })
      paragraphs.replaceChildren(el('details', { class: 'ctx-evidence', open: Boolean(open) },
        el('summary', { textContent: '段落依据 · ' + rows.length + ' 段' + (parts.length ? '（' + parts.join('，') + '）' : '') }),
        muted('按已保存的正文列出。编号由 Bot 给出，程序核对了消息存在、来源窗和角色，决策另按固定规则核对用户原话的措辞，不判断含义。核验会只读原窗，不发送。'),
        el('div', { class: 'ctx-row' }, check), failure, ...rows.map(({ p, audit }) => paragraphItem(p, audit, () => call(v, 'quote', { paragraph: p.id })))))
    }

    function draw() {
      const v = view
      if (!v) return
      const n = count(v)
      const locked = busy(v) || Boolean(v.editor) || !v.meta
      summary.textContent = '参考上下文 · ' + (n ? n + ' 个来源' + (v.cards ? ' · 去重后 ' + v.cards.total + ' 条' : '') : '未选择')
      note.textContent = n
        ? (v.root ? '聊天材料只取以下范围，另发送主线标题和已保存正文。' : '聊天材料只取以下范围，另发送节点路径标题和任务说明，不附带树内其他结论。') +
          '来源不改变绑定聊窗或执行 Bot。'
        : v.root ? '未选择来源时，提炼沿用绑定原窗。' : '未选择来源时，派发沿用原有背景。'
      list.replaceChildren(...(v.meta?.selection.sources || []).map((s, i) => sourceCard(s, i, v.cards?.cards[i], {
        edit: () => edit(s),
        choose: () => choose(s),
        remove: () => void attempt(v, () => save(v, v.meta.selection.sources.filter((x) => x.id !== s.id).map(keep)))
      }, locked)))
      if (slot.firstChild !== v.editor) slot.replaceChildren(...(v.editor ? [v.editor] : []))
      add.hidden = Boolean(v.editor)
      add.disabled = locked
      check.hidden = !n || Boolean(v.editor)
      check.disabled = locked
      check.textContent = v.cards ? '重新核对' : '核对范围'
      const cards = v.cards?.cards || []
      const gaps = v.partial || cards.some((c) => c.ok && c.completeness !== 'full')
      total.textContent = v.cards ? '合计 ' + v.cards.total + ' 条（重叠只计一次）。宿主未标明时，消息是否被截断未知。' : n ? '核对只读本机历史，不发送消息。' : ''
      partialRow.hidden = !n || !gaps
      partialBox.checked = Boolean(v.allowPartial)
      partialBox.disabled = locked
      parentRow.hidden = v.root || !n
      parentBox.checked = Boolean(v.meta?.selection.includeParent)
      parentBox.disabled = locked
      parentText.textContent = '引用父节点「' + (v.meta?.parent?.title || '') + '」已保存正文（' + (v.meta?.parent?.chars || 0) + ' 字，不含其聊天）'
      runBox.hidden = v.root || !n
      const list_ = JSON.stringify([v.nodeId, v.bots, v.locked])
      if (bot.dataset.list !== list_) {
        bot.dataset.list = list_
        bot.replaceChildren(new Option('请选择执行 Bot', ''))
        for (const b of v.bots || []) {
          const option = new Option(b.name + (b.paused ? ' · 暂停' : ''), b.id)
          option.disabled = b.paused
          bot.add(option)
        }
      }
      bot.value = v.botId || ''
      bot.disabled = locked || v.locked
      instruction.hidden = !v.locked
      if (instruction.value !== (v.instruction || '')) instruction.value = v.instruction || ''
      instruction.disabled = locked
      go.textContent = v.busy && v.busy !== 'inspect' ? '派发中…' : v.locked ? '在原聊窗续派' : '派发'
      go.disabled = locked || !v.botId || cards.some((c) => !c.ok) || empty(v) || (gaps && !v.allowPartial)
      status.textContent = v.message || ''
      status.classList.toggle('ctx-error', Boolean(v.error))
      cancel.hidden = !v.request
      retry.hidden = !v.retry
      retry.disabled = unsaved(v)
      unsavedNote.hidden = !unsaved(v)
      if (v.meta) { drawEvidence(v); drawParagraphs(v) }
    }

    partialBox.onchange = () => { view.allowPartial = partialBox.checked; draw(); hooks.changed() }
    parentBox.onchange = () => { const v = view; void attempt(v, () => save(v, v.meta.selection.sources.map(keep), parentBox.checked)) }
    bot.onchange = () => { view.botId = bot.value; draw() }
    instruction.oninput = () => { view.instruction = instruction.value }

    return {
      element,
      /** Called on every render. Only a changed node or changed record reloads metadata. */
      show(tree, node) {
        const key = tree && node ? JSON.stringify([tree.id, tree.rootId, tree.createdAt, node.id]) : ''
        if (view && view.key !== key) stop(view)
        if (!key) { view = null; element.hidden = true; return }
        element.hidden = false
        const root = node.id === tree.rootId
        const version = JSON.stringify([node.chatId, node.botId, node.evidenceIds, node.contextRunId, node.distillMeta?.pendingId, root ? '' : [node.conclusion, node.title, node.prompt, node.role]])
        const next = views.get(key) || { key, treeId: tree.id, rootId: tree.rootId, nodeId: node.id, root }
        views.set(key, next)
        const switched = view !== next
        view = next
        const rebound = next.chatId !== node.chatId
        Object.assign(next, { owner: tree.rootBotName, nodeBot: node.botName, nodeBotId: node.botId, chatId: node.chatId })
        if (switched) { element.open = Boolean(next.editor || next.message); draw() }
        if (switched || next.version !== version) {
          next.version = version
          void load(next)
        }
        if (!root && (rebound || !next.bots) && element.open) void loadBots(next)
        if (switched) hooks.changed()
      },
      reload: () => view && void load(view),
      /** Shows a check that was just made elsewhere, on the paragraphs as they are now. */
      async audited(rows) {
        const v = view
        if (!v) return
        await load(v)
        v.audit = rows
        if (view === v) draw()
      },
      redraw: draw,
      /** Root editor: undefined when the default binding applies. */
      rootRun() {
        if (!view?.root || !count(view)) return undefined
        const gaps = view.partial || view.cards?.cards.some((c) => c.ok && c.completeness !== 'full')
        return {
          count: count(view),
          ready: !view.editor && !empty(view) && !view.cards?.cards.some((c) => !c.ok) && (!gaps || view.allowPartial === true),
          fields: { ...fieldsOf(view), allowPartial: view.allowPartial === true }
        }
      },
      /** Whether the shown node, or any of these nodes, has a choice that is not saved. */
      unsaved: () => unsaved(view),
      unsavedAt: (tree, nodeIds) => [...views.values()].some((v) => v.treeId === tree.id && v.rootId === tree.rootId && nodeIds.includes(v.nodeId) && unsaved(v)),
      needPartial() { if (view) { view.partial = true; element.open = true; draw() } },
      hasSources: async (tree, nodeId) =>
        (await request({ action: 'context', treeId: tree.id, rootId: tree.rootId, nodeId })).context.selection.sources.length > 0,
      open() { element.open = true; element.scrollIntoView({ block: 'nearest' }) },
      opened(load_) { element.ontoggle = () => { if (element.open && view && !view.root) void loadBots(view); if (view) draw(); hooks.changed(); load_?.() } }
    }
  }

  /** Evidence of one proposed change of the main line, folded. */
  function changeEvidence(row, cites = []) {
    const find = (refs) => refs.map((ref) => cites.find((c) => c.ref === ref)).filter(Boolean)
    return row.refs ? paragraphItem({ text: '依据 ' + row.refs.join('、'), kind: 'cited', status: row.status, why: row.why, said: row.said, quote: row.quote, cites: find(row.refs) }) : null
  }
  /**
   * The paragraphs of a first text, each to be taken, changed or left. `changed` gets the ids of
   * those taken, with new words only where the user changed them. So two paragraphs that read
   * the same keep their own evidence.
   */
  function firstParagraphs(row, cites = [], changed) {
    const state = muted('')
    const rows = row.paragraphs.map((p) => {
      const box = el('input', { type: 'checkbox', checked: true, 'aria-label': '采纳这一段：' + p.text.slice(0, 30) })
      const text = el('textarea', { class: 'mv-textarea', value: p.text, rows: Math.min(8, Math.ceil(p.text.length / 24)), 'aria-label': '这一段的正文' })
      const note = el('div', { class: 'ctx-warn', hidden: true, textContent: '文字已改，采纳后标为人工修改、待复核。' })
      box.onchange = text.oninput = () => { note.hidden = text.value.trim() === p.text.trim(); compose() }
      const proof = p.status === '标题' ? null
        : paragraphItem({ ...p, text: '依据', kind: 'cited', cites: p.refs.map((ref) => cites.find((c) => c.ref === ref)).filter(Boolean) })
      return { p, box, text, element: el('div', { class: 'ctx-take' }, box, el('div', {}, text, note, proof)) }
    })
    function describe(n) { state.textContent = '采纳 ' + n + ' / ' + rows.length + ' 段。不勾选的段落不写入，也不计入依据。' }
    function compose() {
      const kept = rows.filter((r) => r.box.checked && r.text.value.trim())
      describe(kept.length)
      changed(kept.map((r) => ({ id: r.p.id, ...(r.text.value.trim() === r.p.text.trim() ? {} : { text: r.text.value }) })))
    }
    describe(rows.length)
    return { element: el('div', { class: 'ctx-paras' }, state, ...rows.map((r) => r.element)) }
  }

  return { draftPicker, panel, changeEvidence, firstParagraphs }
}
