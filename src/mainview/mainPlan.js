export function escapeMainPlanHtml(value) {
  return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}
export function getMainPlanDisplayConclusion(tree, node) {
  return node.id === tree.rootId && tree.mainPlan?.summary?.trim() ? tree.mainPlan.summary.trim() : node.conclusion
}
export function hasMainPlanContent(tree) {
  return Boolean(tree.mainPlan?.body?.trim() || tree.mainPlan?.summary?.trim())
}

// Raw HTML and URLs are never interpreted; every user-controlled byte is escaped before markup.
export function renderMainPlanMarkdown(body) {
  const inline = (text) => escapeMainPlanHtml(text).replace(/`([^`]+)`|\*\*([^*]+)\*\*/g, (_match, code, strong) => code !== undefined ? `<code>${code}</code>` : `<strong>${strong}</strong>`)
  const out = []
  let list = '', fence = '', code = []
  const closeList = () => { if (list) out.push(`</${list}>`); list = '' }
  for (const line of String(body ?? '').split('\n')) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) { out.push(`<pre><code>${escapeMainPlanHtml(code.join('\n'))}</code></pre>`); fence = ''; code = [] }
      else code.push(line)
      continue
    }
    if (marker) { closeList(); fence = marker; continue }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line)
    const bullet = /^\s*(?:[-*+]\s+|(\d+)[.)]\s+)(.+)$/.exec(line)
    if (heading) { closeList(); const level = heading[1].length; out.push(`<h${level}>${inline(heading[2])}</h${level}>`) }
    else if (bullet) { const tag = bullet[1] ? 'ol' : 'ul'; if (list !== tag) { closeList(); out.push(`<${tag}>`); list = tag } out.push(`<li>${inline(bullet[2])}</li>`) }
    else { closeList(); if (line.trim()) out.push(`<p>${inline(line)}</p>`) }
  }
  closeList()
  if (fence) out.push(`<pre><code>${escapeMainPlanHtml(code.join('\n'))}</code></pre>`)
  return out.join('')
}

const drafts = new Map()
const el = (doc, tag, className = '', text = '') => {
  const element = doc.createElement(tag)
  element.className = className
  element.textContent = text
  return element
}
function button(doc, text, action, primary = false) {
  const result = el(doc, 'button', `mv-btn ${primary ? 'mv-btn-primary' : 'mv-btn-subtle'} mv-btn-sm`, text)
  result.type = 'button'
  result.addEventListener('click', action)
  return result
}
function field(doc, title, input) {
  const wrap = el(doc, 'div', 'mv-field')
  const label = el(doc, 'label', 'mv-label', title)
  label.append(input)
  wrap.append(label)
  return wrap
}
function check(doc, text, checked = false) {
  const label = el(doc, 'label', 'mv-plan-check')
  const input = el(doc, 'input')
  input.type = 'checkbox'; input.checked = checked
  label.append(input, el(doc, 'span', '', text))
  return { label, input }
}
function rows(tree) {
  const out = [], seen = new Set()
  const walk = (id, depth) => {
    if (seen.has(id)) return
    seen.add(id)
    const node = tree.nodes[id]
    if (!node) return
    out.push({ node, depth })
    for (const child of node.childrenOrder || []) walk(child, depth + 1)
  }
  walk(tree.rootId, 0)
  return out
}
function isProjectRoot(tree) {
  return tree.rootSessionKind === 'project' || (!tree.rootSessionKind && Boolean(tree.rootProjectSession?.worktreeId))
}
function projectRootLabel(tree) {
  const ref = tree.rootProjectSession || tree.nodes[tree.rootId]?.projectSession
  return [ref?.repoName, ref?.workspaceName].filter(Boolean).join('/') || tree.rootChatTitle || tree.rootChatId || '项目会话'
}
function treeSelection(doc, tree, mode, onChange) {
  const wrap = el(doc, 'div', 'mv-plan-tree')
  const entries = []
  let ordered = rows(tree).filter(({ node }) => node.id !== tree.rootId && node.status !== 'rejected' && (mode === 'sources' || (mode === 'chats' ? node.chatId : node.conclusion?.trim())))
  if (mode === 'sources') ordered = [...ordered.filter(({ node }) => node.status === 'decided'), ...ordered.filter(({ node }) => node.status !== 'decided')]
  for (const { node, depth } of ordered) {
    const row = el(doc, 'div', 'mv-plan-tree-row')
    row.style.paddingLeft = `${Math.min(4, Math.max(0, depth - 1)) * 12}px`
    const project = node.sessionKind === 'project' || (!node.sessionKind && node.projectSession?.worktreeId)
    const selected = check(doc, `${node.status === 'decided' ? '✓ 已定案' : '○ 未定案'} · ${node.title}${project ? ' · 💻 项目会话' : ''}`, mode !== 'chats' && node.status === 'decided' && Boolean(node.conclusion?.trim()))
    selected.input.addEventListener('change', onChange)
    row.append(selected.label)
    const entry = { node, selected: selected.input }
    if (mode === 'sources' && node.chatId) {
      const scope = el(doc, 'select', 'mv-select mv-plan-scope')
      scope.setAttribute('aria-label', `${node.title}素材范围`)
      scope.append(new Option('仅带定论', 'conclusion'), new Option('同时读近期对话', 'chat'))
      scope.addEventListener('change', onChange)
      row.append(scope); entry.scope = scope
    }
    entries.push(entry); wrap.append(row)
  }
  if (!entries.length) wrap.append(el(doc, 'p', 'mv-muted', mode === 'chats' ? '当前树没有可选分叉会话。' : '当前树暂无可用素材。'))
  return { wrap, entries, ids: () => entries.filter((entry) => entry.selected.checked).map((entry) => entry.node.id), sources: () => entries.filter((entry) => entry.selected.checked).map((entry) => ({ nodeId: entry.node.id, readChat: entry.scope?.value === 'chat' })) }
}
function externalSelection(doc, tree, host, onChange) {
  const details = el(doc, 'details', 'mv-plan-external')
  details.append(el(doc, 'summary', '', '＋ 引用其他聊窗（树外）'))
  const select = el(doc, 'select', 'mv-select')
  select.setAttribute('aria-label', '树外会话来源（Bot / 项目）')
  const list = el(doc, 'div', 'mv-plan-external-list')
  const selected = new Map()
  const chips = el(doc, 'div', 'mv-plan-external-chips')
  let initialized = false, active = true, request = 0
  details.append(select, chips, list)
  const renderChips = () => {
    chips.replaceChildren()
    for (const [id, ref] of selected) chips.append(button(doc, `× ${ref.title || id}`, () => { selected.delete(id); renderChips(); loadChats(); onChange() }))
  }
  async function loadChats() {
    const seq = ++request
    list.textContent = '正在读取官方 Bot 聊窗列表…'
    try {
      const project = select.value === '__mindtree_project_sessions__'
      const query = project ? 'sessionKind=project' : `botName=${encodeURIComponent(select.value)}`
      const result = await host.api(`/api/main-plan/external-chats?treeId=${encodeURIComponent(tree.id)}&${query}`)
      if (!active || seq !== request) return
      list.replaceChildren()
      for (const chat of result.chats || []) {
        const input = check(doc, `${chat.title || chat.id}${chat.closed ? ' · 已关闭' : ''}`, selected.has(chat.id))
        input.input.addEventListener('change', () => {
          if (input.input.checked && selected.size >= 8 && !selected.has(chat.id)) { input.input.checked = false; host.toast('最多选择 8 个树外聊窗；最终执行包还会与树内会话去重。', true); return }
          if (input.input.checked) selected.set(chat.id, { chatId: chat.id, botName: project ? undefined : select.value, title: chat.title })
          else selected.delete(chat.id)
          renderChips(); onChange()
        })
        list.append(input.label)
      }
      if (!result.chats?.length) list.textContent = project ? '暂无树外项目会话。' : '该 Bot 没有树外近期聊窗。'
    } catch (error) { if (active && seq === request) list.textContent = `加载失败：${error.message}` }
  }
  select.addEventListener('change', loadChats)
  details.addEventListener('toggle', async () => {
    if (!details.open || initialized) return
    initialized = true
    try {
      const result = await host.api('/api/main-plan/external-chats')
      if (!active) return
      for (const bot of result.bots || []) select.append(new Option(bot.name, bot.name))
      select.append(new Option('💻 项目会话', '__mindtree_project_sessions__'))
      if (select.value) await loadChats()
      else list.textContent = '当前没有可用 Bot。'
    } catch (error) { initialized = false; list.textContent = `加载失败：${error.message}` }
  })
  return { wrap: details, refs: () => [...selected.values()], dispose: () => { active = false } }
}
function setupModal(host, title, wrap, footer, dispose) {
  host.openModal(title, wrap, footer)
  host.modal.classList.add('is-dispatch-wide', 'is-main-plan')
  host.setCleanup(dispose)
}

export function openMainPlanEditor(tree, host) {
  const doc = host.doc
  const draft = drafts.get(tree.id) || { body: tree.mainPlan?.body || '', summary: tree.mainPlan?.summary || '', revision: tree.mainPlan?.revision || 0 }
  drafts.set(tree.id, draft)
  let active = true, busy = false, previewMode = false, generation = 0
  const wrap = el(doc, 'div', 'mv-plan-grid')
  const left = el(doc, 'div', 'mv-plan-column mv-plan-editor-column')
  const right = el(doc, 'div', 'mv-plan-column')
  const toolbar = el(doc, 'div', 'mv-plan-toolbar')
  const count = el(doc, 'span', 'mv-muted')
  const body = el(doc, 'textarea', 'mv-textarea mv-plan-body')
  body.setAttribute('aria-label', '主线 Markdown 方案正文'); body.placeholder = '# 主线目标\n\n## 执行方案\n写下你的方案；原自动结论始终保留。'; body.value = draft.body
  const preview = el(doc, 'div', 'mv-plan-markdown'); preview.hidden = true
  const summary = el(doc, 'input', 'mv-input'); summary.value = draft.summary; summary.placeholder = '留空保持原有汇总结论（最多 120 字）'; summary.maxLength = 120
  const message = el(doc, 'div', 'mv-plan-message'); message.setAttribute('role', 'status')
  const conflict = el(doc, 'div', 'mv-plan-conflict'); conflict.hidden = true
  const updateDraft = () => { draft.body = body.value; draft.summary = summary.value; count.textContent = `${body.value.length.toLocaleString()} 字符 · 版本 ${draft.revision}` }
  body.addEventListener('input', updateDraft); summary.addEventListener('input', updateDraft); updateDraft()
  const toggle = button(doc, '👁 预览', () => {
    previewMode = !previewMode; body.hidden = previewMode; preview.hidden = !previewMode
    toggle.textContent = previewMode ? '✏️ 编辑' : '👁 预览'
    if (previewMode) preview.innerHTML = renderMainPlanMarkdown(body.value)
  })
  toolbar.append(el(doc, 'strong', '', '执行蓝图'), count, toggle)
  const summaryButton = button(doc, '✨ 从正文生成一句摘要', async () => {
    if (busy) return
    const originalBody = body.value, originalSummary = summary.value
    summaryButton.disabled = true
    try {
      const result = await host.api('/api/main-plan/summary', { body: { body: originalBody } })
      if (!active) return
      if (body.value !== originalBody || summary.value !== originalSummary) { message.textContent = '正文或摘要已修改，未替换你正在编辑的摘要。'; return }
      summary.value = result.summary; updateDraft(); message.textContent = result.warning || '已生成摘要；保存后才会用于主线卡片。'
    } catch (error) { if (active) message.textContent = error.message }
    finally { summaryButton.disabled = false }
  })
  left.append(toolbar, body, preview, field(doc, '主线卡片自定义摘要（可选）', summary), summaryButton, conflict, message)
  const materials = treeSelection(doc, tree, 'sources', () => {})
  const external = externalSelection(doc, tree, host, () => {})
  right.append(el(doc, 'strong', '', '精选素材'), el(doc, 'p', 'mv-muted', '优先列出已定案；未定案仅作参考。近期对话只走官方读取，最多 8 个会话。'), materials.wrap, external.wrap)
  let suggestions = []
  const suggestionsBox = el(doc, 'div', 'mv-plan-suggestions')
  const suggestionInputs = []
  function showSuggestions() {
    suggestionsBox.replaceChildren(); suggestionInputs.length = 0
    for (const suggestion of suggestions) {
      const card = el(doc, 'div', 'mv-plan-suggestion')
      const selected = check(doc, suggestion.type === 'revise' ? '~ 修订（补充，不覆盖）' : '+ 新增', suggestion.selected !== false)
      const heading = el(doc, 'input', 'mv-input'); heading.value = suggestion.heading; heading.setAttribute('aria-label', '建议归属标题')
      const content = el(doc, 'textarea', 'mv-textarea'); content.rows = 3; content.value = suggestion.content; content.setAttribute('aria-label', '建议内容')
      suggestionInputs.push({ suggestion, selected: selected.input, heading, content })
      card.append(selected.label, heading, content); suggestionsBox.append(card)
    }
    adopt.disabled = !suggestions.length
  }
  const generate = button(doc, '✨ 生成逐条增量建议', async () => {
    if (busy) return
    const seq = ++generation
    generate.disabled = true; message.textContent = '正在后台生成逐条建议，不会新开任何素材聊窗…'
    try {
      const result = await host.api('/api/main-plan/suggestions', { body: { treeId: tree.id, body: body.value, sources: materials.sources(), externalChats: external.refs() } })
      if (!active || seq !== generation) return
      suggestions = result.suggestions; showSuggestions()
      message.textContent = [...(result.warnings || []), `已生成 ${suggestions.length} 条建议；勾选和编辑后再采纳。`].join(' ')
    } catch (error) { if (active) message.textContent = error.message }
    finally { generate.disabled = false }
  })
  const adopt = button(doc, '✓ 采纳勾选并写入正文', async () => {
    const originalBody = body.value
    adopt.disabled = true
    const selectedIds = suggestionInputs.filter((entry) => entry.selected.checked).map((entry) => entry.suggestion.id)
    try {
      const result = await host.api('/api/main-plan/adopt', { body: { body: originalBody, suggestions: suggestionInputs.map((entry) => ({ ...entry.suggestion, heading: entry.heading.value, content: entry.content.value })), selectedIds } })
      if (!active) return
      if (body.value !== originalBody) { message.textContent = '正文在采纳期间发生编辑，未覆盖；请再次采纳。'; return }
      body.value = result.body; updateDraft()
      if (previewMode) preview.innerHTML = renderMainPlanMarkdown(body.value)
      suggestions = suggestionInputs.filter((entry) => !selectedIds.includes(entry.suggestion.id)).map((entry, index) => ({ ...entry.suggestion, heading: entry.heading.value, content: entry.content.value, selected: entry.selected.checked, id: `suggestion-${index + 1}` })); showSuggestions()
      message.textContent = `已无损追加 ${selectedIds.length} 条建议；尚未保存。`
    } catch (error) { if (active) message.textContent = error.message }
    finally { adopt.disabled = !suggestions.length }
  })
  adopt.disabled = true
  right.append(generate, suggestionsBox, adopt)
  wrap.append(left, right)
  const save = button(doc, '保存方案', () => persist(false), true)
  const execute = button(doc, '🚀 保存并发回主线执行 →', () => persist(true), true)
  async function persist(andExecute) {
    if (busy) return
    updateDraft(); busy = true; save.disabled = execute.disabled = true
    const submitted = { body: draft.body, summary: draft.summary, expectedRevision: draft.revision }
    try {
      const result = await host.api('/api/main-plan/save', { body: { treeId: tree.id, ...submitted } })
      host.applyState(result.state)
      draft.revision = result.tree.mainPlan.revision; updateDraft(); conflict.hidden = true
      if (!active) return
      message.textContent = '方案已保存，原自动汇总结论完整保留。'
      if (andExecute) {
        if (body.value !== submitted.body || summary.value !== submitted.summary) { message.textContent = '保存期间又有编辑，已保留你的新输入；请再次保存后发回。'; return }
        openMainExecutionModal(result.tree, host)
      }
    } catch (error) {
      if (!active) return
      message.textContent = error.message
      if (error.code === 'MAIN_PLAN_CONFLICT') {
        conflict.hidden = false; conflict.replaceChildren(el(doc, 'p', '', '另一处已更新。当前输入不会丢失：刷新将替换为已保存方案，覆盖会用当前输入保存到最新版本。'))
        const refresh = async (overwrite) => {
          try {
            const current = await host.api('/api/state')
            const latest = current.trees.find((entry) => entry.id === tree.id)
            if (!active || !latest) return
            draft.revision = latest.mainPlan?.revision || 0
            host.applyState(current)
            if (overwrite) { busy = false; await persist(andExecute) }
            else { body.value = latest.mainPlan?.body || ''; summary.value = latest.mainPlan?.summary || ''; updateDraft(); if (previewMode) preview.innerHTML = renderMainPlanMarkdown(body.value); conflict.hidden = true }
          } catch (failure) { if (active) message.textContent = failure.message }
        }
        conflict.append(button(doc, '刷新已保存方案', () => refresh(false)), button(doc, '用当前输入覆盖最新版本', () => refresh(true)))
      }
    } finally { busy = false; save.disabled = execute.disabled = false }
  }
  setupModal(host, '主线 Markdown 方案', wrap, [button(doc, '关闭（保留草稿）', host.closeModal), save, execute], () => { active = false; generation++; updateDraft(); external.dispose() })
  body.focus()
}

export function openMainExecutionModal(tree, host) {
  const doc = host.doc
  let active = true, timer, previewSeq = 0, previewBody = '', sent = false, sending = false
  const wrap = el(doc, 'div', 'mv-plan-grid is-execution')
  const left = el(doc, 'div', 'mv-plan-column'), right = el(doc, 'div', 'mv-plan-column')
  const project = isProjectRoot(tree)
  const bot = el(doc, 'select', 'mv-select'); bot.setAttribute('aria-label', project ? '目标主线项目会话' : '目标主线 Bot')
  if (project) bot.append(new Option(`💻 ${projectRootLabel(tree)}`, ''))
  else if (tree.rootBotName) bot.append(new Option(tree.rootBotName, tree.rootBotName))
  bot.disabled = project || Boolean(tree.rootChatId)
  left.append(field(doc, '目标主线会话', bot), el(doc, 'p', 'mv-muted', project ? `续发已绑定项目会话 · ${projectRootLabel(tree)}（不会切换为 Bot 或新开聊窗）` : tree.rootChatId ? `续发已绑定主线 · ${tree.rootChatTitle || tree.rootChatId}（关闭时静默恢复）` : '未绑定主线聊窗：确认发送时自动新建并回绑，不会新开素材聊窗。'))
  if (!project && !tree.rootChatId) host.api('/api/bots').then((result) => { if (!active) return; const known = new Set([...bot.options].map((option) => option.value)); for (const item of result.bots || []) if (!known.has(item.name)) bot.append(new Option(item.name, item.name)); schedulePreview() }).catch((error) => { if (active) message.textContent = error.message })
  const plan = check(doc, '主线 Markdown 方案正文', Boolean(tree.mainPlan?.body?.trim())); plan.input.disabled = !tree.mainPlan?.body?.trim()
  const conclusions = check(doc, '精选树内节点定论', true)
  const pointers = check(doc, '精选会话指针（去重后最多 8 个）', true)
  const auto = check(doc, '附带原自动汇总结论', false)
  const nodes = treeSelection(doc, tree, 'conclusions', schedulePreview)
  const chats = treeSelection(doc, tree, 'chats', schedulePreview)
  const external = externalSelection(doc, tree, host, schedulePreview)
  const instruction = el(doc, 'textarea', 'mv-textarea'); instruction.rows = 3; instruction.setAttribute('aria-label', '本次执行指令'); instruction.placeholder = '例如：按方案完成第一阶段改动，运行测试后汇报。'
  const message = el(doc, 'div', 'mv-plan-message'); message.setAttribute('role', 'status')
  const preview = el(doc, 'pre', 'mv-preview-box mv-plan-execution-preview')
  const stats = el(doc, 'span', 'mv-muted')
  left.append(plan.label, conclusions.label, button(doc, '✨ 一键只选已定案精华', () => { for (const entry of nodes.entries) entry.selected.checked = entry.node.status === 'decided'; conclusions.input.checked = true; schedulePreview() }), nodes.wrap, pointers.label, chats.wrap, external.wrap, auto.label, field(doc, '本次执行指令', instruction))
  right.append(el(doc, 'strong', '', '完整发送正文'), stats, preview, message)
  wrap.append(left, right)
  const back = button(doc, '← 返回编辑方案', () => { if (!sending) sent ? host.closeModal() : openMainPlanEditor(host.getTree(tree.id) || tree, host) })
  const send = button(doc, '确认发回主线执行', async () => {
    if (sending) return
    if (sent) {
      try { await host.api('/api/chats/open', { body: { botName: tree.rootBotName, chatId: tree.rootChatId, treeId: tree.id, nodeId: tree.rootId, sessionKind: isProjectRoot(tree) ? 'project' : 'bot' } }) }
      catch (error) { if (active) message.textContent = `打开主线原窗失败：${error.message}` }
      return
    }
    if (!previewBody) return
    sending = true; send.disabled = back.disabled = true
    const controls = [...left.querySelectorAll('input, select, textarea, button')]
    const disabledBefore = controls.map((element) => element.disabled)
    for (const element of controls) element.disabled = true
    message.textContent = '正在发回主线执行，请勿重复发送…'
    const payload = { ...input(), expectedBody: previewBody }
    try {
      const result = await host.api('/api/main-plan/execution/send', { body: payload, retry: false })
      host.applyState(result.state); tree = result.tree; sent = true; external.dispose()
      if (active) { message.textContent = '已成功发回主线执行，并保存执行记录。'; send.textContent = '↗ 打开主线原窗'; back.textContent = '完成'; for (const element of left.querySelectorAll('input, select, textarea, button')) element.disabled = true }
    } catch (error) { if (active) message.textContent = error.message }
    finally {
      sending = false
      if (!sent) controls.forEach((element, index) => { element.disabled = disabledBefore[index] })
      if (active) { send.disabled = false; back.disabled = false }
    }
  }, true)
  function input() { return { treeId: tree.id, targetBotName: bot.value, expectedRevision: tree.mainPlan?.revision || 0, includePlan: plan.input.checked, nodeIds: conclusions.input.checked ? nodes.ids() : [], chatNodeIds: pointers.input.checked ? chats.ids() : [], externalChats: pointers.input.checked ? external.refs() : [], includeAutoConclusion: auto.input.checked, instruction: instruction.value } }
  function schedulePreview() {
    if (!active || sent || sending) return
    clearTimeout(timer); previewBody = ''; send.disabled = true
    const seq = ++previewSeq
    timer = setTimeout(async () => {
      try {
        const result = await host.api('/api/main-plan/execution/preview', { body: input() })
        if (!active || seq !== previewSeq) return
        previewBody = result.body; preview.textContent = result.body
        stats.textContent = `${result.stats.chars.toLocaleString()} 字符 · ${result.stats.nodes} 个定论 · ${result.stats.chats} 个会话 · 方案 ${result.stats.planChars} 字符`
        message.textContent = result.omittedChatCount ? `超过 8 个会话，已忽略 ${result.omittedChatCount} 个；可减少选材。` : ''
        send.disabled = result.sessionKind === 'project' ? !result.chatId : !result.botName
      } catch (error) { if (active && seq === previewSeq) { preview.textContent = ''; message.textContent = error.message } }
    }, 180)
  }
  for (const control of [bot, plan.input, conclusions.input, pointers.input, auto.input, instruction]) control.addEventListener('input', schedulePreview)
  setupModal(host, '选材发回主线执行', wrap, [back, send], () => { active = false; clearTimeout(timer); previewSeq++; external.dispose() })
  schedulePreview()
}
