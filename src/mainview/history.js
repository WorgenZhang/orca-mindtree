// 「历史版本」：列表只读元数据，对比、恢复和清理都要用户点了才做。
import { formatAt } from './context.js'

const KIND = {
  manual: '人工修改', adopted: '采纳模型建议', 'adopted-edited': '采纳时改过的模型建议', auto: '自动提炼写入，未经采纳',
  restored: '恢复', existing: '升级前已有内容', external: '外部或旧版写入', import: '新建时带入'
}
const STATE = {
  recorded: '', empty: '', draft: '当前有手改尚未定稿，已保存。停止编辑、切换节点或派发时会记为一个版本。',
  existing: '当前内容来自升级之前，下次改动时会记为第一个版本。', external: '当前内容与最新版本不同，由旧版插件或其他途径写入，下次改动时会补记。'
}
const PARA = { cited: '有依据', edited: '人工修改，待复核', unsure: '依据待复核', manual: '无来源', batch: '仅有批次依据', unrecorded: '历史来源未记录', note: '资料范围说明', heading: '标题' }
const when = (at) => formatAt(at, zone()) + ':' + String(new Date(at).getSeconds()).padStart(2, '0')
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
export const sizeText = (n) => (n < 1024 ? n + ' 字节' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB')
export function deltaText({ added, removed, changed, sources, moved, blank, batch }) {
  const parts = [[added, '新增 '], [removed, '删除 '], [changed, '改动 ']].filter(([n]) => n).map(([n, t]) => t + n + ' 段')
  if (sources) parts.push(sources + ' 段依据有变化')
  if (moved) parts.push('调整 ' + moved + ' 段位置')
  if (blank) parts.push('只有空行或空白不同')
  if (batch) parts.push('只有关联的提炼批次不同')
  return parts.join('，') || '没有差异'
}
export const kindText = (m) => KIND[m.kind] + (m.via && !['保存正文', '采纳候选', '采纳派发结果', '恢复历史版本', '编辑正文'].includes(m.via) ? ' · ' + m.via : '')

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value
    else if (key.startsWith('aria-') || key === 'for') node.setAttribute(key, value)
    else node[key] = value
  }
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== ''))
  return node
}
const button = (text, onclick, kind = 'mv-link-btn') => el('button', { type: 'button', class: kind, textContent: text, onclick })
const muted = (text) => el('div', { class: 'mv-muted', textContent: text })

const cite = (c) => (c.reply ? '本轮回复 ' : '') + c.ref + '（' + (c.botName ? c.botName + ' / ' + (c.chatTitle || '聊窗') + ' · ' + c.chatId.slice(-8) : '来源记录已清理') + '，' + (c.role === 'user' ? '用户' : '助手') + '，' + formatAt(c.at, zone()) + '）'
function sourceText(s) {
  const all = (s.cites || []).map(cite).join('、')
  if (s.what === 'added') return '新增依据：' + all
  if (s.what === 'removed') return '移除依据：' + all
  if (s.what === 'window') return '依据换了聊窗：' + s.before + ' → ' + s.after + '，消息文字相同'
  if (s.what === 'batch') return '依据的消息相同，来自另一批提炼'
  if (s.what === 'status') return '类别：' + (s.before || '无') + ' → ' + (s.after || '无')
  if (s.what === 'kind') return '状态：' + PARA[s.before] + ' → ' + PARA[s.after]
  return '决策原话：' + (s.before === 'checked' ? '已核对' : '按旧规则标注，未核对') + ' → ' + (s.after === 'checked' ? '已核对' : '按旧规则标注，未核对')
}
/** Changed paragraphs in full, runs of unchanged ones folded. */
export function comparisonView(c) {
  const list = el('div', { class: 'his-rows' })
  let same = []
  const flush = () => {
    if (!same.length) return
    list.append(el('details', { class: 'his-same' }, el('summary', { textContent: same.length + ' 段未变化' }), ...same.map((r) => el('p', { textContent: r.after.text }))))
    same = []
  }
  const LABEL = { added: '新增', removed: '删除', changed: '改动', unclear: '无法对应' }
  for (const row of c.rows) {
    if (row.state === 'same') { same.push(row); continue }
    flush()
    const text = el('p', {})
    if (row.pieces)
      for (const [k, t] of row.pieces) text.append(k === 0 ? t : el(k < 0 ? 'del' : 'ins', { textContent: t }))
    else text.append(row.state === 'removed' ? el('del', { textContent: row.before.text }) : row.state === 'added' ? el('ins', { textContent: row.after.text }) : (row.after || row.before).text)
    const label = !row.pieces && row.state === 'changed' ? (row.sources ? '正文未变，依据变化' : '位置移动') : LABEL[row.state] + (row.moved ? '，位置移动' : '')
    list.append(el('article', { class: 'his-row is-' + row.state },
      el('span', { class: 'mv-pill mv-pill-muted', textContent: label + (row.state === 'unclear' ? (row.side === 'before' ? ' · 前' : ' · 后') : '') }), text,
      row.state === 'unclear' ? muted('两边有多条文字相同、依据不同的段落，无法确定谁对应谁。依据：' + ((row.after || row.before).cites.map(cite).join('、') || '无')) : null,
      ...(row.sources || []).map((s) => muted(sourceText(s))),
      ...(['added', 'removed'].includes(row.state) && (row.after || row.before).cites.length ? [muted('依据：' + (row.after || row.before).cites.map(cite).join('、'))] : [])))
  }
  flush()
  if (!c.rows.some((r) => r.state !== 'same')) list.prepend(muted(c.delta.blank ? '段落文字和依据都相同，只有空行或空白不同。' : c.delta.batch ? '正文和段落依据都相同，只有关联的提炼批次不同。' : '正文和段落依据都没有差异。'))
  if (c.batches.added || c.batches.removed) list.append(muted('批次依据：新增 ' + c.batches.added + ' 批，移除 ' + c.batches.removed + ' 批'))
  return list
}

/**
 * `hooks`: `unsaved()` says what the page holds that is not stored yet, `save()` stores it,
 * `flush()` finishes an autosave that is under way, `restored(doc)` shows the new text.
 */
export function createHistoryUi({ api, notify, hooks }) {
  let view = null
  let seq = 0
  // The text changed while a question or a comparison was open.
  let stale = false
  const summary = el('summary', { textContent: '历史版本' })
  const which = el('select', { class: 'mv-select', 'aria-label': '哪一份正文的历史', hidden: true }, new Option('方案正文', ''), new Option('核心记录', 'core'))
  const note = muted('')
  const error = el('div', { class: 'ctx-error', role: 'alert' })
  const status = el('div', { class: 'mv-muted', role: 'status', 'aria-live': 'polite' })
  const from = el('select', { class: 'mv-select', 'aria-label': '对比的前一版' })
  const to = el('select', { class: 'mv-select', 'aria-label': '对比的后一版' })
  const go = button('对比', () => void work(() => showCompare(from.value, to.value)), 'mv-btn mv-btn-subtle mv-btn-sm')
  const picker = el('div', { class: 'his-pick' }, el('label', {}, '从', from), el('label', {}, '到', to), go)
  const panel = el('div', {})
  const list = el('ol', { class: 'his-list', 'aria-label': '版本列表，新的在前' })
  const foot = el('div', { class: 'ctx-row' })
  const element = el('details', { class: 'ctx-panel', id: 'history' }, summary,
    muted('只记录正文和段落依据。标题、摘要、锁定状态和来源选择不在内。'), which, note, picker, error, status, panel, list, foot)

  /** An answer for a node that is no longer shown ends whatever was waiting for it. */
  const call = async (action, extra = {}) => {
    const mine = view
    const { result } = await api('/api/plan', { noRetry: true, body: { action, treeId: mine.treeId, rootId: mine.rootId, nodeId: mine.nodeId, ...(which.value ? { chain: which.value } : {}), ...extra } })
    if (mine !== view) throw new Error('已离开这个节点。')
    return result
  }
  // Belongs to the node it was started for.
  let busy = null
  async function work(body) {
    if (busy && busy === view) return
    busy = view
    // What an earlier action reported says nothing about this one.
    error.textContent = status.textContent = ''
    const mine = view
    draw()
    try { await body() } catch (e) {
      if (mine !== view) return
      error.textContent = e.message
      if (e.code === 'STALE' || e.code === 'GONE') {
        panel.replaceChildren()
        await load().catch(() => {})
        error.textContent = e.message + '（列表已重新载入）'
      }
    } finally { if (busy === mine) busy = null; if (mine === view) draw() }
  }
  /** The last request counts. Another node may be shown by the time an earlier one answers. */
  async function load() {
    const mine = ++seq
    const { versions } = await call('versions').catch((e) => { if (mine === seq) throw e; return {} })
    if (mine !== seq) return
    view.data = versions
    stale = false
    draw()
  }
  // Not held up by whatever is still running for the node shown before.
  const open = () => { const mine = view; return load().catch((e) => { if (mine === view) error.textContent = '历史载入失败：' + e.message }) }
  // Everything shown about a version goes by its id in the list as it is now. Each load makes new
  // objects, so one kept from before says nothing about its place.
  const find = (id) => view.data?.items.find((x) => x.id === id)
  // Counted from the first version ever kept, so clearing does not renumber the others.
  const number = (id) => '第 ' + ((view.data.cleared?.count || 0) + view.data.items.length - view.data.items.findIndex((x) => x.id === id)) + ' 版'
  const label = (id) => { const m = find(id); return number(id) + ' · ' + when(m.at) + ' · ' + kindText(m) }
  const name = (id) => (find(id) ? label(id) : '已清理的版本')
  /** Loads the list again. A version that is no longer in it ends the question, nothing is guessed. */
  async function reload(...ids) {
    await load()
    if (ids.every((id) => id === undefined || id === 'current' || find(id))) return
    panel.replaceChildren()
    throw new Error('这个版本已不在，没有执行。它可能已在别处清理，请从当前列表重新选择。')
  }

  async function showCompare(a, b) {
    await reload(a, b)
    const { compare } = await call('compare', { from: a, to: b })
    const title = el('strong', { textContent: '对比：' + (a === 'current' ? '当前正文' : name(a)) + ' → ' + (b === 'current' ? '当前正文' : name(b)), tabIndex: -1 })
    panel.replaceChildren(el('section', { class: 'ctx-editor', 'aria-label': '版本对比' }, title, muted(deltaText(compare.delta)), comparisonView(compare),
      button('关闭对比', dismiss, 'mv-btn mv-btn-subtle mv-btn-sm')))
    title.focus({ preventScroll: true })
    panel.scrollIntoView({ block: 'nearest' })
  }
  function close() { panel.replaceChildren(); draw() }
  /** Closed by the user. What changed while it was open is loaded now. */
  function dismiss() { close(); if (stale) void open() }

  /** Shows what a restore would change and what it would end. Nothing happens before the button. */
  async function askRestore(id) {
    await hooks.flush()
    await reload(id)
    // Taken together, so the name shown and what is confirmed are of the same list.
    const { now, effects } = view.data
    const target = label(id)
    const { compare } = await call('compare', { from: 'current', to: id })
    const unsaved = hooks.unsaved()
    const warn = [
      effects.draft ? '未定稿的手改会先记为一个版本，不会丢失。' : '',
      effects.running ? '进行中的提炼或派发会作废。已发出的消息无法撤回，后续回复不再采用。' : '',
      effects.candidate ? '待采纳的候选会作废。' : ''
    ].filter(Boolean)
    const yes = button('确认恢复', () => void work(async () => {
      if (hooks.unsaved()) throw new Error('页面上有未保存的修改，请先保存或取消。')
      const result = await call('restore', { version: id, now })
      close()
      await hooks.restored(result.doc, which.value ? undefined : result.restored.paragraphs)
      await load()
      const { changed, paragraphs = [], unchecked } = result.restored
      const n = (s) => paragraphs.filter((p) => p.state === s).length
      status.textContent = !changed ? '与当前内容相同，没有变化。' : '已恢复为新版本，中间的版本都保留。' + (unchecked ? '依据未能核验：' + unchecked
        : [[n('invalid'), ' 段依据已失效'], [n('unreadable'), ' 段依据暂时读不到'], [n('unlinked'), ' 段编号无依据']].filter(([k]) => k).map(([k, t]) => k + t).join('，') || (paragraphs.some((p) => p.cites.length) ? '依据已核验，都在。' : '')) +
        (n('invalid') || n('unreadable') ? '。已逐段标在上方「段落依据」中。' : '')
      notify(changed ? '已恢复历史版本' : '没有变化')
    }), 'mv-btn mv-btn-primary mv-btn-sm')
    yes.disabled = Boolean(unsaved)
    const title = el('strong', { textContent: '恢复到：' + target, tabIndex: -1 })
    panel.replaceChildren(el('section', { class: 'ctx-editor', 'aria-label': '确认恢复' }, title,
      muted('将追加一个新版本，只改正文和段落依据。不发送消息，不改来源选择和锁定状态。确认后会只读原窗，核验依据是否仍在。'),
      ...warn.map((t) => el('div', { class: 'ctx-warn', textContent: t })),
      unsaved ? el('div', { class: 'ctx-error', textContent: unsaved.text }) : null,
      unsaved?.save ? button('先保存修改', () => void work(async () => { await unsaved.save(); await askRestore(id) }), 'mv-btn mv-btn-subtle mv-btn-sm') : null,
      el('strong', { textContent: '当前正文将这样变化：' + deltaText(compare.delta) }), comparisonView(compare),
      el('div', { class: 'ctx-row' }, yes, button('取消', dismiss, 'mv-btn mv-btn-subtle mv-btn-sm'))))
    title.focus({ preventScroll: true })
    panel.scrollIntoView({ block: 'nearest' })
  }

  async function askClear(id) {
    await reload(id)
    const { items, head, now } = view.data
    const at = items.findIndex((x) => x.id === id)
    const gone = (id ? items.slice(at + 1) : items).filter((x) => x.id !== head)
    if (!gone.length) throw new Error('没有可清理的旧版本。')
    const title = el('strong', { textContent: id ? '清理更早的历史' : '清空旧版本', tabIndex: -1 })
    panel.replaceChildren(el('section', { class: 'ctx-editor', 'aria-label': '确认清理' }, title,
      el('div', { class: 'ctx-error', textContent: '将删除 ' + gone.length + ' 个旧版本，约 ' + sizeText(gone.reduce((n, x) => n + x.bytes, 0)) + '，不可撤销。' }),
      muted((id ? '保留「' + label(id) + '」及之后的版本。' : '只保留最新版本。') + '当前正文和它的依据不受影响。'),
      el('div', { class: 'ctx-row' }, button('确认删除 ' + gone.length + ' 个版本', () => void work(async () => {
        const { cleared } = await call('clear', { mode: id ? 'before' : 'all', ...(id ? { version: id } : {}), count: gone.length, now })
        close()
        await load()
        status.textContent = '已清理 ' + cleared + ' 个旧版本。'
      }), 'mv-btn mv-btn-danger mv-btn-sm'), button('取消', dismiss, 'mv-btn mv-btn-subtle mv-btn-sm'))))
    title.focus({ preventScroll: true })
    panel.scrollIntoView({ block: 'nearest' })
  }

  function row(m, i, items) {
    const parent = m.parent === 'none' ? '第一个版本' : m.parent === 'cleared' ? '更早的历史已清理' : ''
    const act = (text, what, fn) => { const b = button(text, () => void work(fn)); b.setAttribute('aria-label', what + '：' + label(m.id)); b.disabled = Boolean(busy); return b }
    return el('li', { class: 'ctx-card' },
      el('div', { class: 'ctx-row' }, el('strong', { textContent: number(m.id) + ' · ' + kindText(m) }), m.id === view.data.head ? el('span', { class: 'mv-pill mv-pill-muted', textContent: '最新版本' }) : null),
      muted((m.kind === 'existing' || m.kind === 'external' ? '原写入时间未知，记录于 ' : '') + when(m.at) + ' · ' + m.chars + ' 字' + (m.bot ? ' · 执行 Bot ' + m.bot.name : '')),
      m.kind === 'restored' ? muted('恢复自 ' + name(m.from)) : null,
      muted([parent, m.parent === 'none' ? '' : (m.sameText ? '正文未变，依据变化。' : '') + '相对上一版：' + deltaText(m.delta)].filter(Boolean).join(' · ')),
      el('div', { class: 'ctx-row' },
        act('与当前对比', '与当前正文对比', () => showCompare(m.id, 'current')),
        i < items.length - 1 ? act('与上一版对比', '与上一版对比', () => showCompare(items[i + 1].id, m.id)) : null,
        act('恢复…', '恢复到这个版本', () => askRestore(m.id)),
        i < items.length - 1 ? act('清理更早的…', '清理早于此版本的历史', () => askClear(m.id)) : null))
  }
  function draw() {
    const d = view?.data
    element.setAttribute('aria-busy', String(Boolean(busy && busy === view)))
    go.disabled = Boolean(busy) || !d
    if (!d) return
    summary.textContent = '历史版本 · ' + d.items.length + ' 个'
    which.hidden = !d.core && !which.value
    note.textContent = STATE[d.state] || (d.items.length ? '' : '还没有版本。保存或采纳后开始记录。')
    const options = () => [new Option('当前正文', 'current'), ...d.items.map((m) => new Option(label(m.id), m.id))]
    const keep = [from.value, to.value]
    from.replaceChildren(...options())
    to.replaceChildren(...options())
    from.value = d.items.some((m) => m.id === keep[0]) ? keep[0] : d.items[1]?.id ?? d.items[0]?.id ?? 'current'
    to.value = d.items.some((m) => m.id === keep[1]) ? keep[1] : 'current'
    picker.hidden = !d.items.length
    list.replaceChildren(...d.items.map(row))
    const clear = button('清空旧版本…', () => void work(() => askClear()))
    clear.disabled = Boolean(busy) || d.items.length < 2
    foot.replaceChildren(...[muted('占用约 ' + sizeText(d.bytes) + (d.cleared ? '。已清理过 ' + d.cleared.count + ' 个，最近一次 ' + formatAt(d.cleared.at, zone()) : '')),
      d.large ? el('div', { class: 'ctx-warn', textContent: '历史较多，建议清理旧版本。不清理也不影响保存。' }) : null, clear].filter(Boolean))
  }
  which.onchange = () => { close(); status.textContent = ''; void open() }
  element.ontoggle = () => { if (element.open && view && !view.data) void open() }

  return {
    element,
    /** Called on every render. Reads nothing unless the section is open. */
    show(tree, node, revision) {
      const key = tree && node ? JSON.stringify([tree.id, tree.rootId, tree.createdAt, node.id]) : ''
      element.hidden = !key
      if (!key) { view = null; return }
      const version = JSON.stringify([node.versionId, node.draft?.at, node.evidenceIds, node.distillMeta?.pendingId, node.contextRunId, node.id === tree.rootId ? revision : 0])
      if (view?.key !== key) {
        stale = false
        view = { key, version, treeId: tree.id, rootId: tree.rootId, nodeId: node.id }
        seq++
        which.value = ''
        which.hidden = true
        summary.textContent = '历史版本'
        for (const e of [error, status, note]) e.textContent = ''
        panel.replaceChildren(); list.replaceChildren(); foot.replaceChildren()
        picker.hidden = true
        if (element.open) void open()
      } else if (view.version !== version) {
        view.version = version
        // An open question keeps what it shows. Its answer is refused if that no longer holds.
        if (panel.childElementCount) { stale = true; if (!busy) status.textContent = '内容在别处或刚刚有变化，执行前会再次核对。' }
        else if (element.open) void open()
        else view.data = undefined
      }
    }
  }
}
