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
function button(doc, text, action, primary = false, extraClass = '') {
  const cls = `mv-btn ${primary ? 'mv-btn-primary' : 'mv-btn-subtle'} mv-btn-sm${extraClass ? ` ${extraClass}` : ''}`
  const result = el(doc, 'button', cls, text)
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
  const location = [ref?.repoName, ref?.workspaceName].filter(Boolean).join('/') || tree.rootChatTitle || tree.rootChatId || '项目会话'
  return ref?.environment ? `${ref.environment.name} · ${location}` : location
}
function isProjectNode(node) {
  return node.sessionKind === 'project' || (!node.sessionKind && Boolean(node.projectSession?.worktreeId))
}
function formatOpenMainSessionFeedback(tree, openRes) {
  const isProject = isProjectRoot(tree)
  const label = openRes?.workspaceName || projectRootLabel(tree) || '项目工作区'
  const title = openRes?.title || tree.rootChatTitle || tree.title || '主线会话'
  if (openRes?.mode === 'manual_guide' || openRes?.mode === 'unconfirmed') {
    const text = openRes.message || `请在 Orca 左侧栏打开「${label}」并查看会话「${title}」`
    return { statusText: text, toastText: text, durationMs: 5000 }
  }
  if (openRes?.mode === 'workspace_only') {
    const text = openRes.message || `💻 已切到项目工作区「${label}」，请查看会话「${title}」`
    return { statusText: text, toastText: text, durationMs: 4400 }
  }
  if (openRes?.message) {
    return { statusText: openRes.message, toastText: openRes.message, durationMs: 4400 }
  }
  if (isProject) {
    const text = openRes?.mode === 'terminal'
      ? `⌨️ 已切换到项目终端会话「${title}」`
      : `💻 已定位项目会话「${title}」`
    return { statusText: text, toastText: text }
  }
  const botLabel = tree.rootBotName || 'Bot'
  const text = openRes?.healed
    ? `已自动修复聊窗链接并切回「${botLabel}」原聊窗`
    : `已切回「${botLabel}」原聊窗`
  return { statusText: text, toastText: text }
}

function treeSelection(doc, tree, mode, onChange) {
  const wrap = el(doc, 'div', 'mv-plan-tree')
  const entries = []
  let ordered = rows(tree).filter(({ node }) =>
    node.id !== tree.rootId &&
    node.status !== 'rejected' &&
    (mode === 'sources' || (mode === 'chats' ? Boolean(node.chatId) : Boolean(node.conclusion?.trim())))
  )
  ordered = [
    ...ordered.filter(({ node }) => node.status === 'decided'),
    ...ordered.filter(({ node }) => node.status !== 'decided')
  ]
  const emptyFiltered = el(doc, 'p', 'mv-muted mv-plan-empty', '没有匹配的分支。')
  emptyFiltered.hidden = true

  for (const { node, depth } of ordered) {
    const row = el(doc, 'div', 'mv-plan-tree-row')
    const indent = Math.min(3, Math.max(0, depth - 1)) * 10
    if (indent > 0) row.style.paddingLeft = `${8 + indent}px`

    const mainLabel = el(doc, 'label', 'mv-plan-row-main')
    const checkbox = el(doc, 'input')
    checkbox.type = 'checkbox'
    // Always start unchecked so users explicitly pick only the branches they want.
    checkbox.checked = false

    const decided = node.status === 'decided'
    const badge = el(doc, 'span', `mv-plan-status-badge ${decided ? 'is-decided' : 'is-open'}`, decided ? '✓' : '○')
    badge.title = decided ? '已定案' : '未定案（仅供参考）'

    const titleText = `${node.title}${isProjectNode(node) ? ' 💻' : ''}`
    const titleSpan = el(doc, 'span', 'mv-plan-row-title', titleText)
    titleSpan.title = `${decided ? '已定案' : '未定案'} · ${node.title}`

    mainLabel.append(checkbox, badge, titleSpan)
    row.append(mainLabel)

    const entry = { node, row, selected: checkbox, readChat: false, chatChip: null }

    if (mode === 'sources' && node.chatId) {
      const chip = el(doc, 'button', 'mv-plan-chat-chip', '含聊天记录')
      chip.type = 'button'
      chip.setAttribute('aria-pressed', 'false')
      chip.setAttribute('aria-label', `${node.title}附带读取近期聊天记录`)
      chip.title = '勾选此分支时默认附带读取近期聊天记录；点一下可切换为仅看定论'
      const syncChip = () => {
        chip.className = entry.readChat ? 'mv-plan-chat-chip is-active' : 'mv-plan-chat-chip'
        chip.setAttribute('aria-pressed', entry.readChat ? 'true' : 'false')
      }
      chip.addEventListener('click', () => {
        entry.readChat = !entry.readChat
        if (entry.readChat && !checkbox.checked) checkbox.checked = true
        syncChip()
        onChange()
      })
      checkbox.addEventListener('change', () => {
        entry.readChat = checkbox.checked
        syncChip()
        onChange()
      })
      entry.chatChip = chip
      entry.resetChat = () => { entry.readChat = false; syncChip() }
      row.append(chip)
    } else {
      checkbox.addEventListener('change', onChange)
    }

    entries.push(entry)
    wrap.append(row)
  }

  if (!entries.length) {
    wrap.append(el(doc, 'p', 'mv-muted mv-plan-empty', mode === 'chats' ? '当前树没有可附带的分支聊窗。' : '当前树暂无可选分支。'))
  } else {
    wrap.append(emptyFiltered)
  }

  const filter = (keyword) => {
    const q = String(keyword || '').trim().toLowerCase()
    let visible = 0
    for (const entry of entries) {
      const matched = !q || entry.node.title.toLowerCase().includes(q)
      entry.row.hidden = !matched
      if (matched) visible += 1
    }
    emptyFiltered.hidden = !entries.length || visible > 0
  }

  const clear = () => {
    for (const entry of entries) {
      entry.selected.checked = false
      entry.resetChat?.()
    }
  }

  return {
    wrap,
    entries,
    filter,
    clear,
    count: () => entries.filter((entry) => entry.selected.checked).length,
    ids: () => entries.filter((entry) => entry.selected.checked).map((entry) => entry.node.id),
    sources: () => entries.filter((entry) => entry.selected.checked).map((entry) => ({ nodeId: entry.node.id, readChat: entry.readChat }))
  }
}

function externalSelection(doc, tree, host, onChange, summaryText = '+ 顺手引用树外其他聊窗') {
  const details = el(doc, 'details', 'mv-plan-external')
  const summaryEl = el(doc, 'summary', '', summaryText)
  details.append(summaryEl)
  const select = el(doc, 'select', 'mv-select')
  select.setAttribute('aria-label', '树外聊窗来源')
  const list = el(doc, 'div', 'mv-plan-external-list')
  const selected = new Map()
  const chips = el(doc, 'div', 'mv-plan-external-chips')
  let initialized = false, active = true, request = 0
  details.append(select, chips, list)

  const syncSummary = () => {
    summaryEl.textContent = selected.size > 0 ? `${summaryText} · 已选 ${selected.size} 个` : summaryText
  }
  const renderChips = () => {
    chips.replaceChildren()
    for (const [id, ref] of selected) {
      chips.append(button(doc, `× ${ref.title || id}`, () => {
        selected.delete(id)
        renderChips(); syncSummary(); loadChats(); onChange()
      }))
    }
  }
  async function loadChats() {
    if (!initialized || !select.value) return
    const seq = ++request
    list.textContent = '正在读取聊窗列表…'
    try {
      const project = select.value === '__mindtree_project_sessions__'
      const query = project ? 'sessionKind=project' : `botName=${encodeURIComponent(select.value)}`
      const result = await host.api(`/api/main-plan/external-chats?treeId=${encodeURIComponent(tree.id)}&${query}`)
      if (!active || seq !== request) return
      list.replaceChildren()
      for (const chat of result.chats || []) {
        const row = el(doc, 'label', 'mv-plan-tree-row mv-plan-ext-row')
        const checkbox = el(doc, 'input')
        checkbox.type = 'checkbox'
        checkbox.checked = selected.has(chat.id)
        const title = el(doc, 'span', 'mv-plan-row-title', `${chat.title || chat.id}${chat.closed ? ' · 已关闭' : ''}`)
        title.title = chat.title || chat.id
        checkbox.addEventListener('change', () => {
          if (checkbox.checked && selected.size >= 8 && !selected.has(chat.id)) {
            checkbox.checked = false
            host.toast('最多顺手引用 8 个树外聊窗。', true)
            return
          }
          if (checkbox.checked) selected.set(chat.id, { chatId: chat.id, botName: project ? undefined : select.value, title: chat.title })
          else selected.delete(chat.id)
          renderChips(); syncSummary(); onChange()
        })
        row.append(checkbox, title)
        list.append(row)
      }
      if (!result.chats?.length) list.textContent = project ? '暂无树外项目会话。' : '该 Bot 没有其他近期聊窗。'
    } catch (error) {
      if (active && seq === request) list.textContent = `读取失败：${error.message}`
    }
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
    } catch (error) {
      initialized = false
      list.textContent = `读取失败：${error.message}`
    }
  })
  return {
    wrap: details,
    count: () => selected.size,
    refs: () => [...selected.values()],
    clear: () => {
      if (!selected.size) return
      selected.clear()
      renderChips(); syncSummary()
      if (initialized) void loadChats()
    },
    dispose: () => { active = false }
  }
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
  let active = true, busy = false, generating = false, previewMode = false, generation = 0, currentStep = 1

  const wrap = el(doc, 'div', 'mv-plan-grid')
  const left = el(doc, 'div', 'mv-plan-column mv-plan-editor-column')
  const right = el(doc, 'div', 'mv-plan-column mv-plan-wizard-column')

  // ===== Left Column: Clean Markdown Plan Editor =====
  const toolbar = el(doc, 'div', 'mv-plan-toolbar')
  const count = el(doc, 'span', 'mv-muted')
  const body = el(doc, 'textarea', 'mv-textarea mv-plan-body')
  body.setAttribute('aria-label', '主线方案正文')
  body.placeholder = '# 主线目标\n\n## 执行方案\n在这里编写或调整主线方案；右侧勾选分支，让 AI 逐个帮你写成大白话总结。'
  body.value = draft.body

  const preview = el(doc, 'div', 'mv-plan-markdown')
  preview.hidden = true

  const toggle = button(doc, '👁 预览', () => {
    previewMode = !previewMode
    body.hidden = previewMode
    preview.hidden = !previewMode
    toggle.textContent = previewMode ? '✏️ 编辑' : '👁 预览'
    if (previewMode) preview.innerHTML = renderMainPlanMarkdown(body.value)
  })
  toolbar.append(el(doc, 'strong', '', '主线方案'), count, toggle)

  // Collapsible custom canvas card summary at bottom of left column
  const summaryFold = el(doc, 'details', 'mv-plan-summary-fold')
  const summaryTrigger = el(doc, 'summary', 'mv-plan-summary-trigger')
  const summaryTriggerText = el(doc, 'span', '')
  const summaryCustomBadge = el(doc, 'span', 'mv-plan-custom-badge', '已自定义')
  summaryTrigger.append(summaryTriggerText, summaryCustomBadge)

  const summaryBody = el(doc, 'div', 'mv-plan-summary-body')
  const summaryRow = el(doc, 'div', 'mv-plan-summary-row')
  const summary = el(doc, 'input', 'mv-input')
  summary.setAttribute('aria-label', '自定义画布主线卡片摘要')
  summary.value = draft.summary
  summary.placeholder = '留空保持原样（最多 120 字）'
  summary.maxLength = 120

  const summaryStatus = el(doc, 'div', 'mv-plan-summary-status')
  summaryStatus.setAttribute('role', 'status')
  summaryStatus.hidden = true
  const setSummaryStatus = (text) => {
    summaryStatus.textContent = text
    summaryStatus.hidden = !text
  }

  const summaryButton = button(doc, '✨ 从正文浓缩一句', async () => {
    if (busy) return
    const originalBody = body.value, originalSummary = summary.value
    if (!originalBody.trim()) {
      setSummaryStatus('请先在上方填写一些方案正文，再浓缩摘要。')
      return
    }
    summaryButton.disabled = true
    setSummaryStatus('正在浓缩一句话摘要…')
    try {
      const result = await host.api('/api/main-plan/summary', { body: { body: originalBody } })
      if (!active) return
      if (body.value !== originalBody || summary.value !== originalSummary) {
        setSummaryStatus('正文或摘要已修改，未替换你正在编辑的内容。')
        return
      }
      summary.value = result.summary
      updateDraft()
      setSummaryStatus(result.warning || '已生成摘要；点「保存方案」后会显示在画布主线卡片上。')
    } catch (error) {
      if (active) setSummaryStatus(error.message)
    } finally {
      summaryButton.disabled = false
    }
  })

  summaryRow.append(summary, summaryButton)
  summaryBody.append(summaryRow, summaryStatus)
  summaryFold.append(summaryTrigger, summaryBody)

  // Save-only feedback and conflict banner (never receives right-pane AI errors!)
  const conflict = el(doc, 'div', 'mv-plan-conflict')
  conflict.hidden = true
  const saveStatus = el(doc, 'div', 'mv-plan-save-status')
  saveStatus.setAttribute('role', 'status')
  saveStatus.hidden = true
  const setSaveStatus = (text, isError = false) => {
    saveStatus.textContent = text
    saveStatus.hidden = !text
    saveStatus.className = isError ? 'mv-plan-save-status is-error' : 'mv-plan-save-status'
  }

  const updateDraft = () => {
    draft.body = body.value
    draft.summary = summary.value
    count.textContent = `${body.value.length.toLocaleString()} 字`
    const hasCustom = Boolean(summary.value.trim())
    summaryTriggerText.textContent = hasCustom
      ? '自定义画布主线卡片摘要'
      : '自定义画布主线卡片摘要（可选 · 留空保持原样）'
    summaryCustomBadge.hidden = !hasCustom
  }
  body.addEventListener('input', updateDraft)
  summary.addEventListener('input', updateDraft)
  updateDraft()

  left.append(toolbar, body, preview, summaryFold, conflict, saveStatus)

  // ===== Right Column: Clear Two-Step Wizard =====
  const stepper = el(doc, 'div', 'mv-plan-stepper')
  const step1Tab = el(doc, 'button', 'mv-plan-step-pill is-active', '① 挑分支素材')
  step1Tab.type = 'button'
  const stepArrow = el(doc, 'span', 'mv-plan-step-arrow', '→')
  const step2Tab = el(doc, 'button', 'mv-plan-step-pill', '② 看总结并放入')
  step2Tab.type = 'button'
  step2Tab.disabled = true
  stepper.append(step1Tab, stepArrow, step2Tab)

  // --- Step 1: Pick Materials ---
  const step1Pane = el(doc, 'div', 'mv-plan-step')
  const step1Hint = el(doc, 'p', 'mv-plan-step-hint', '勾几个想沉淀的分支，让 AI 逐个帮你总结成大白话')

  const filterBar = el(doc, 'div', 'mv-plan-filter-bar')
  const searchInput = el(doc, 'input', 'mv-input mv-plan-search')
  searchInput.type = 'search'
  searchInput.setAttribute('aria-label', '搜索分支')
  searchInput.placeholder = '搜索分支…'
  const selectedCounter = el(doc, 'span', 'mv-plan-sel-count', '已选 0 项')
  const clearMaterialsBtn = button(doc, '清空', () => {
    materials.clear()
    external.clear()
    syncSelectionState()
  }, false, 'mv-btn-xs')
  clearMaterialsBtn.disabled = true
  filterBar.append(searchInput, selectedCounter, clearMaterialsBtn)

  const step1Scroll = el(doc, 'div', 'mv-plan-step-scroll')
  let suggestions = []
  const suggestionInputs = []

  const step1Notice = el(doc, 'div', 'mv-plan-step-notice')
  step1Notice.setAttribute('role', 'status')
  step1Notice.hidden = true
  const setStep1Notice = (text, tone = 'info') => {
    step1Notice.textContent = text
    step1Notice.hidden = !text
    step1Notice.className = tone === 'error'
      ? 'mv-plan-step-notice is-error'
      : tone === 'warn'
        ? 'mv-plan-step-notice is-warn'
        : 'mv-plan-step-notice'
  }

  const materials = treeSelection(doc, tree, 'sources', () => syncSelectionState())
  const external = externalSelection(doc, tree, host, () => syncSelectionState(), '+ 顺手引用树外其他聊窗')
  searchInput.addEventListener('input', () => materials.filter(searchInput.value))
  step1Scroll.append(materials.wrap, external.wrap)

  const step1Foot = el(doc, 'div', 'mv-plan-sticky-foot')
  const step1EmptyTip = el(doc, 'div', 'mv-plan-foot-tip', '先在上方勾 1 个以上分支或聊窗')
  const step1Actions = el(doc, 'div', 'mv-plan-foot-actions')

  const viewExistingBtn = button(doc, '查看已生成总结 →', () => setStep(2))
  viewExistingBtn.hidden = true

  const generateBtn = button(doc, '✨ 让 AI 逐个总结所选分支', async () => {
    if (busy || generating) return
    const sources = materials.sources()
    const externalChats = external.refs()
    if (!sources.length && !externalChats.length) {
      setStep1Notice('请先在上方勾选至少 1 个分支或聊窗。', 'warn')
      return
    }
    const seq = ++generation
    generating = true
    generateBtn.disabled = true
    generateBtn.textContent = '⏳ 正在逐个总结所选分支…'
    setStep1Notice('正在后台逐个总结所选分支，不会新建任何聊窗…', 'info')
    try {
      const result = await host.api('/api/main-plan/suggestions', {
        body: { treeId: tree.id, body: body.value, sources, externalChats }
      })
      if (!active || seq !== generation) return
      suggestions = (result.suggestions || []).map((item) => ({ ...item, selected: true }))
      setStep1Notice('')
      renderSuggestions()
      const warnings = result.warnings || []
      if (warnings.length) {
        setStep2Notice(warnings.join(' '), 'warn')
      } else if (suggestions.length) {
        setStep2Notice(`已为 ${suggestions.length} 个勾选分支各生成 1 份大白话总结，可随手微调后放进左边方案。`, 'ok')
      } else {
        setStep2Notice('暂未生成可放入的分支总结，请返回重新勾选分支。', 'info')
      }
      setStep(2)
    } catch (error) {
      if (active && seq === generation) {
        setStep1Notice(error.message || '生成失败，请稍后重试。', 'error')
      }
    } finally {
      if (seq === generation) {
        generating = false
        generateBtn.textContent = '✨ 让 AI 逐个总结所选分支'
        syncSelectionState()
      }
    }
  }, true, 'mv-plan-primary-cta')
  generateBtn.disabled = true

  step1Actions.append(generateBtn, viewExistingBtn)
  step1Foot.append(step1Notice, step1EmptyTip, step1Actions)
  step1Pane.append(step1Hint, filterBar, step1Scroll, step1Foot)

  // --- Step 2: Review & Insert Branch Summaries ---
  const step2Pane = el(doc, 'div', 'mv-plan-step')
  step2Pane.hidden = true

  const step2Head = el(doc, 'div', 'mv-plan-step2-head')
  const backToStep1Btn = button(doc, '← 返回重选分支', () => setStep(1), false, 'mv-btn-xs')
  const step2Count = el(doc, 'span', 'mv-plan-step2-count', '共 0 个分支 · 已勾 0 个')
  const toggleAllBtn = button(doc, '全不选', () => {
    if (!suggestionInputs.length) return
    const allChecked = suggestionInputs.every((entry) => entry.selected.checked)
    for (const entry of suggestionInputs) entry.selected.checked = !allChecked
    syncStep2State()
  }, false, 'mv-btn-xs')
  step2Head.append(backToStep1Btn, step2Count, toggleAllBtn)

  const step2Notice = el(doc, 'div', 'mv-plan-step-notice')
  step2Notice.setAttribute('role', 'status')
  step2Notice.hidden = true
  const setStep2Notice = (text, tone = 'info') => {
    step2Notice.textContent = text
    step2Notice.hidden = !text
    step2Notice.className = tone === 'error'
      ? 'mv-plan-step-notice is-error'
      : tone === 'warn'
        ? 'mv-plan-step-notice is-warn'
        : tone === 'ok'
          ? 'mv-plan-step-notice is-ok'
          : 'mv-plan-step-notice'
  }

  const step2Scroll = el(doc, 'div', 'mv-plan-step-scroll')
  const suggestionsBox = el(doc, 'div', 'mv-plan-suggestions')
  step2Scroll.append(suggestionsBox)

  const step2Foot = el(doc, 'div', 'mv-plan-sticky-foot')
  const adoptBtn = button(doc, '✓ 把勾中的 0 个分支总结放进左边方案', async () => {
    const selectedEntries = suggestionInputs.filter((entry) => entry.selected.checked)
    if (!selectedEntries.length) return
    const originalBody = body.value
    const selectedIds = selectedEntries.map((entry) => entry.suggestion.id)
    adoptBtn.disabled = true
    try {
      const payloadSuggestions = suggestionInputs.map((entry) => ({
        ...entry.suggestion,
        heading: entry.heading.value,
        content: entry.content.value
      }))
      const result = await host.api('/api/main-plan/adopt', {
        body: { body: originalBody, suggestions: payloadSuggestions, selectedIds }
      })
      if (!active) return
      if (body.value !== originalBody) {
        setStep2Notice('左边正文在放入期间刚被改动，已中止以避免覆盖；请再点一次放入。', 'warn')
        return
      }
      body.value = result.body
      updateDraft()
      if (previewMode) preview.innerHTML = renderMainPlanMarkdown(body.value)
      suggestions = suggestionInputs
        .filter((entry) => !selectedIds.includes(entry.suggestion.id))
        .map((entry, index) => ({
          ...entry.suggestion,
          heading: entry.heading.value,
          content: entry.content.value,
          selected: entry.selected.checked,
          id: `suggestion-${index + 1}`
        }))
      renderSuggestions()
      setStep2Notice(`已把 ${selectedIds.length} 个分支总结放进左边方案；确认无误后点左下角「保存方案」即可保存。`, 'ok')
    } catch (error) {
      if (active) setStep2Notice(error.message || '放入失败，请检查内容后重试。', 'error')
    } finally {
      syncStep2State()
    }
  }, true, 'mv-plan-primary-cta')
  adoptBtn.disabled = true
  step2Foot.append(adoptBtn)
  step2Pane.append(step2Head, step2Notice, step2Scroll, step2Foot)

  function syncSelectionState() {
    const total = materials.count() + external.count()
    selectedCounter.textContent = `已选 ${total} 项`
    clearMaterialsBtn.disabled = total === 0
    step1EmptyTip.hidden = total > 0 || generating
    if (!generating) generateBtn.disabled = total === 0
    viewExistingBtn.hidden = suggestions.length === 0
    if (suggestions.length > 0) {
      viewExistingBtn.textContent = `查看已生成总结 (${suggestions.length}) →`
    }
    step2Tab.disabled = suggestions.length === 0 && currentStep !== 2
  }

  function syncStep2State() {
    const total = suggestionInputs.length
    const checked = suggestionInputs.filter((entry) => entry.selected.checked).length
    step2Count.textContent = `共 ${total} 个分支 · 已勾 ${checked} 个`
    toggleAllBtn.disabled = total === 0
    toggleAllBtn.textContent = total > 0 && checked === total ? '全不选' : '全选'
    adoptBtn.textContent = `✓ 把勾中的 ${checked} 个分支总结放进左边方案`
    adoptBtn.disabled = checked === 0
    syncSelectionState()
  }

  function renderSuggestions() {
    suggestionsBox.replaceChildren()
    suggestionInputs.length = 0
    if (!suggestions.length) {
      const emptyCard = el(doc, 'div', 'mv-plan-empty-card')
      emptyCard.append(
        el(doc, 'p', '', '所选分支总结都已放进左边方案，点左下角「保存方案」即可保存。'),
        button(doc, '← 返回继续挑分支', () => setStep(1))
      )
      suggestionsBox.append(emptyCard)
      syncStep2State()
      return
    }
    for (const suggestion of suggestions) {
      const card = el(doc, 'div', 'mv-plan-suggestion')
      const head = el(doc, 'div', 'mv-plan-suggestion-head')
      const isExternal = suggestion.sourceKind === 'external_chat'
      const sourceText = suggestion.sourceLabel || (isExternal ? `树外聊窗 · ${suggestion.heading}` : `分支 · ${suggestion.heading}`)
      const sourceWrap = el(doc, 'div', 'mv-plan-sug-source-wrap')
      const sourceBadge = el(doc, 'span', `mv-plan-sug-source ${isExternal ? 'is-external' : 'is-node'}`, sourceText)
      sourceBadge.title = sourceText
      sourceWrap.append(sourceBadge)
      if (suggestion.fallback) {
        const fallbackBadge = el(doc, 'span', 'mv-plan-sug-fallback', '本地整理')
        fallbackBadge.title = '由该分支本地素材自动整理，可直接微调'
        sourceWrap.append(fallbackBadge)
      }
      const pickLabel = el(doc, 'label', 'mv-plan-sug-pick')
      const pickInput = el(doc, 'input')
      pickInput.type = 'checkbox'
      pickInput.checked = suggestion.selected !== false
      pickInput.addEventListener('change', syncStep2State)
      pickLabel.append(pickInput, el(doc, 'span', '', '采纳'))
      head.append(sourceWrap, pickLabel)

      const headingWrap = el(doc, 'div', 'mv-plan-sug-field')
      const headingLabel = el(doc, 'label', 'mv-plan-sug-label', '小标题')
      const heading = el(doc, 'input', 'mv-input')
      heading.value = suggestion.heading
      heading.placeholder = '写入左边方案时的二级标题（## 小标题）'
      heading.setAttribute('aria-label', '小标题')
      headingLabel.append(heading)
      headingWrap.append(headingLabel)

      const contentWrap = el(doc, 'div', 'mv-plan-sug-field')
      const contentLabel = el(doc, 'label', 'mv-plan-sug-label', '分支总结（大白话，可随手微调）')
      const content = el(doc, 'textarea', 'mv-textarea mv-plan-sug-textarea')
      content.rows = 5
      content.value = suggestion.content
      content.placeholder = '可直接微调这段大白话总结，采纳后会无损写入左边主线方案'
      content.setAttribute('aria-label', '分支总结')
      contentLabel.append(content)
      contentWrap.append(contentLabel)

      suggestionInputs.push({ suggestion, selected: pickInput, heading, content })
      card.append(head, headingWrap, contentWrap)
      suggestionsBox.append(card)
    }
    syncStep2State()
  }

  function setStep(nextStep) {
    currentStep = nextStep
    step1Pane.hidden = nextStep !== 1
    step2Pane.hidden = nextStep !== 2
    step1Tab.className = nextStep === 1 ? 'mv-plan-step-pill is-active' : 'mv-plan-step-pill'
    step2Tab.className = nextStep === 2 ? 'mv-plan-step-pill is-active' : 'mv-plan-step-pill'
    syncSelectionState()
  }

  step1Tab.addEventListener('click', () => setStep(1))
  step2Tab.addEventListener('click', () => {
    if (suggestions.length > 0 || currentStep === 2) setStep(2)
  })

  right.append(stepper, step1Pane, step2Pane)
  wrap.append(left, right)
  syncSelectionState()

  // ===== Modal Footer: Save & Execute =====
  const save = button(doc, '保存方案', () => persist(false), true)
  const execute = button(doc, '🚀 保存并发回主线执行 →', () => persist(true), true)
  async function persist(andExecute) {
    if (busy) return
    updateDraft(); busy = true; save.disabled = execute.disabled = true
    const submitted = { body: draft.body, summary: draft.summary, expectedRevision: draft.revision }
    try {
      const result = await host.api('/api/main-plan/save', { body: { treeId: tree.id, ...submitted } })
      host.applyState(result.state)
      draft.revision = result.tree.mainPlan.revision
      updateDraft()
      conflict.hidden = true
      if (!active) return
      setSaveStatus('✓ 方案已保存（原自动结论仍完整保留）。')
      if (andExecute) {
        if (body.value !== submitted.body || summary.value !== submitted.summary) {
          setSaveStatus('保存期间正文又有新改动，已保留你的输入；请再次保存后发回。', true)
          return
        }
        openMainExecutionModal(result.tree, host)
      }
    } catch (error) {
      if (!active) return
      setSaveStatus(error.message, true)
      if (error.code === 'MAIN_PLAN_CONFLICT') {
        conflict.hidden = false
        conflict.replaceChildren(el(doc, 'p', '', '方案已在另一处被更新，你的当前输入已保留。请选择刷新加载最新版，或用当前内容覆盖保存：'))
        const refresh = async (overwrite) => {
          try {
            const current = await host.api('/api/state')
            const latest = current.trees.find((entry) => entry.id === tree.id)
            if (!active || !latest) return
            draft.revision = latest.mainPlan?.revision || 0
            host.applyState(current)
            if (overwrite) {
              busy = false
              await persist(andExecute)
            } else {
              body.value = latest.mainPlan?.body || ''
              summary.value = latest.mainPlan?.summary || ''
              updateDraft()
              if (previewMode) preview.innerHTML = renderMainPlanMarkdown(body.value)
              conflict.hidden = true
              setSaveStatus('已加载最新保存的方案。')
            }
          } catch (failure) {
            if (active) setSaveStatus(failure.message, true)
          }
        }
        conflict.append(
          button(doc, '刷新已保存方案', () => refresh(false)),
          button(doc, '用当前输入覆盖最新版本', () => refresh(true))
        )
      }
    } finally {
      busy = false
      save.disabled = execute.disabled = false
    }
  }

  setupModal(host, '主线方案', wrap, [button(doc, '关闭（保留草稿）', host.closeModal), save, execute], () => {
    active = false; generation++; updateDraft(); external.dispose()
  })
  body.focus()
}

export function openMainExecutionModal(tree, host) {
  const doc = host.doc
  let active = true, timer, previewSeq = 0, previewBody = '', sent = false, sending = false
  const wrap = el(doc, 'div', 'mv-plan-grid is-execution')
  const left = el(doc, 'div', 'mv-plan-column')
  const right = el(doc, 'div', 'mv-plan-column mv-plan-exec-preview-col')

  const project = isProjectRoot(tree)
  const bot = el(doc, 'select', 'mv-select')
  bot.setAttribute('aria-label', project ? '目标主线项目会话' : '目标主线 Bot')
  if (project) bot.append(new Option(`💻 ${projectRootLabel(tree)}`, ''))
  else if (tree.rootBotName) bot.append(new Option(tree.rootBotName, tree.rootBotName))
  bot.disabled = project || Boolean(tree.rootChatId)

  const rootDisconnected = project && Boolean(tree.nodes[tree.rootId]?.sessionDisconnected)
  const targetHint = project
    ? rootDisconnected
      ? `主线项目会话当前已失联 · ${projectRootLabel(tree)}（建议先在主线右侧点「重绑会话」）`
      : `续发已绑定项目会话 · ${projectRootLabel(tree)}`
    : tree.rootChatId
      ? `续发已绑定主线聊窗 · ${tree.rootChatTitle || tree.rootChatId}`
      : '尚未绑定主线聊窗：确认发送时会自动新建并绑定'
  left.append(field(doc, '发给哪个主线窗口', bot), el(doc, 'p', 'mv-muted', targetHint))

  if (!project && !tree.rootChatId) {
    host.api('/api/bots').then((result) => {
      if (!active) return
      const known = new Set([...bot.options].map((option) => option.value))
      for (const item of result.bots || []) if (!known.has(item.name)) bot.append(new Option(item.name, item.name))
      schedulePreview()
    }).catch((error) => { if (active) message.textContent = error.message })
  }

  const hasBody = Boolean(tree.mainPlan?.body?.trim())
  const plan = check(doc, '附带主线方案正文', hasBody)
  plan.input.disabled = !hasBody
  plan.label.hidden = !hasBody
  const conclusions = check(doc, '附带分支定论', true)
  const pointers = check(doc, '附带参考聊窗链接（最多 8 个）', true)
  const auto = check(doc, '附带原自动汇总结论', false)

  const nodes = treeSelection(doc, tree, 'conclusions', () => { syncExecCounts(); schedulePreview() })
  const chats = treeSelection(doc, tree, 'chats', () => { syncExecCounts(); schedulePreview() })
  const external = externalSelection(doc, tree, host, () => { syncExecCounts(); schedulePreview() }, '+ 顺手附带树外其他聊窗')

  const nodesToolbar = el(doc, 'div', 'mv-plan-exec-bar')
  const pickDecidedBtn = button(doc, '✨ 一键只选已定案精华', () => {
    for (const entry of nodes.entries) entry.selected.checked = entry.node.status === 'decided'
    conclusions.input.checked = true
    syncExecCounts()
    schedulePreview()
  }, false, 'mv-btn-xs')
  const clearNodesBtn = button(doc, '清空', () => {
    nodes.clear()
    syncExecCounts()
    schedulePreview()
  }, false, 'mv-btn-xs')
  const nodesCountSpan = el(doc, 'span', 'mv-plan-sel-count', '已选 0 个')
  nodesToolbar.append(pickDecidedBtn, clearNodesBtn, nodesCountSpan)

  const syncExecCounts = () => {
    const count = nodes.count()
    nodesCountSpan.textContent = `已选 ${count} 个`
    clearNodesBtn.disabled = count === 0
  }
  syncExecCounts()

  const instruction = el(doc, 'textarea', 'mv-textarea')
  instruction.rows = 3
  instruction.setAttribute('aria-label', '本次执行指令')
  instruction.placeholder = '例如：按方案完成第一阶段改动，跑完测试后汇报结果。'

  const message = el(doc, 'div', 'mv-plan-message')
  message.setAttribute('role', 'status')
  const preview = el(doc, 'pre', 'mv-preview-box mv-plan-execution-preview')
  const stats = el(doc, 'span', 'mv-muted')

  left.append(
    plan.label,
    conclusions.label,
    nodesToolbar,
    nodes.wrap,
    pointers.label,
    chats.wrap,
    external.wrap,
    auto.label,
    field(doc, '本次执行指令', instruction)
  )
  right.append(el(doc, 'strong', '', '发给主线的完整内容'), stats, preview, message)
  wrap.append(left, right)

  const back = button(doc, '← 返回编辑方案', () => {
    if (!sending) sent ? host.closeModal() : openMainPlanEditor(host.getTree(tree.id) || tree, host)
  })
  const send = button(doc, '确认发回主线执行', async () => {
    if (sending) return
    if (sent) {
      try {
        const isProject = isProjectRoot(tree)
        const openRes = await host.api('/api/chats/open', {
          body: {
            botName: isProject ? '' : tree.rootBotName,
            chatId: tree.rootChatId,
            treeId: tree.id,
            nodeId: tree.rootId,
            sessionKind: isProject ? 'project' : 'bot'
          }
        })
        if (openRes?.state) host.applyState?.(openRes.state)
        const feedback = formatOpenMainSessionFeedback(tree, openRes)
        if (active && feedback.statusText) message.textContent = feedback.statusText
        if (feedback.toastText) host.toast?.(feedback.toastText, false, feedback.durationMs)
      } catch (error) {
        if (active) message.textContent = `打开主线原窗失败：${error.message}`
      }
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
      if (active) {
        message.textContent = '已发回主线执行，并记录本次发回历史。'
        send.textContent = '↗ 打开主线原窗'
        back.textContent = '完成'
        for (const element of left.querySelectorAll('input, select, textarea, button')) element.disabled = true
      }
    } catch (error) {
      if (active) message.textContent = error.message
    } finally {
      sending = false
      if (!sent) controls.forEach((element, index) => { element.disabled = disabledBefore[index] })
      if (active) { send.disabled = false; back.disabled = false }
    }
  }, true)

  function input() {
    return {
      treeId: tree.id,
      targetBotName: bot.value,
      expectedRevision: tree.mainPlan?.revision || 0,
      includePlan: plan.input.checked,
      nodeIds: conclusions.input.checked ? nodes.ids() : [],
      chatNodeIds: pointers.input.checked ? chats.ids() : [],
      externalChats: pointers.input.checked ? external.refs() : [],
      includeAutoConclusion: auto.input.checked,
      instruction: instruction.value
    }
  }
  function schedulePreview() {
    if (!active || sent || sending) return
    clearTimeout(timer); previewBody = ''; send.disabled = true
    const seq = ++previewSeq
    const payload = input()
    const hasAnyContent = Boolean(
      (payload.includePlan && hasBody) ||
      payload.nodeIds.length ||
      payload.chatNodeIds.length ||
      payload.externalChats.length ||
      (payload.includeAutoConclusion && tree.nodes[tree.rootId]?.conclusion?.trim()) ||
      payload.instruction.trim()
    )
    if (!hasAnyContent) {
      stats.textContent = '尚未勾选发送素材'
      preview.textContent = '请在左侧勾选分支定论（可点「✨ 一键只选已定案精华」）、附带聊窗或填写本次执行指令，这里会实时展示完整发送内容。'
      message.textContent = ''
      return
    }
    timer = setTimeout(async () => {
      try {
        const result = await host.api('/api/main-plan/execution/preview', { body: payload })
        if (!active || seq !== previewSeq) return
        previewBody = result.body
        preview.textContent = result.body
        stats.textContent = `${result.stats.chars.toLocaleString()} 字 · ${result.stats.nodes} 条定论 · ${result.stats.chats} 个聊窗 · 方案 ${result.stats.planChars.toLocaleString()} 字`
        message.textContent = result.omittedChatCount ? `超过 8 个参考聊窗，已自动忽略多出的 ${result.omittedChatCount} 个。` : ''
        send.disabled = result.sessionKind === 'project' ? !result.chatId : !result.botName
      } catch (error) {
        if (active && seq === previewSeq) {
          preview.textContent = ''
          message.textContent = error.message
        }
      }
    }, 180)
  }

  for (const control of [bot, plan.input, conclusions.input, pointers.input, auto.input, instruction]) {
    control.addEventListener('input', schedulePreview)
    if (control.type === 'checkbox') control.addEventListener('change', schedulePreview)
  }
  setupModal(host, '选材发回主线执行', wrap, [back, send], () => {
    active = false; clearTimeout(timer); previewSeq++; external.dispose()
  })
  schedulePreview()
}
