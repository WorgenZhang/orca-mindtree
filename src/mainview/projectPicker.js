// Shared by the sidebar, main canvas, dispatch and rebind dialogs. Each dialog
// owns its request counter so a slow peer cannot replace a newer selection or
// show a late toast after the dialog closes.
export function createProjectPicker(input, request, onChange, warn) {
  const select = document.createElement('select')
  select.className = input.className
  select.setAttribute('aria-label', '项目会话设备')
  select.hidden = true
  select.addEventListener('change', onChange)
  input.before(select)
  let revision = 0
  let disposed = false

  const fetchSessions = async () => {
    if (disposed) return null
    const current = ++revision
    const wasConnected = select.isConnected === true
    const scope = select.value || 'local'
    const isStale = () =>
      disposed || revision !== current || (wasConnected && select.isConnected === false)
    try {
      const page = await request(scope)
      if (isStale()) return null
      const devices = page.environments ?? []
      const options = [new Option('本机', 'local'), new Option('全部设备', 'all')]
      for (const { id, name } of devices) {
        const duplicate = devices.some((d) => d.id !== id && d.name === name)
        options.push(new Option(duplicate ? name + ' · ' + id.slice(0, 8) : name, id))
      }
      if (!options.some((option) => option.value === scope)) {
        options.push(new Option('设备不可用', scope))
      }
      select.replaceChildren(...options)
      select.value = scope
      select.hidden = devices.length === 0 && scope === 'local'
      if (page.unavailable?.length) warn('暂时无法读取：' + page.unavailable.join('、'))
      return page.sessions ?? []
    } catch (err) {
      if (isStale()) return null
      warn('获取项目会话失败：' + err.message)
      return []
    }
  }
  fetchSessions.dispose = () => {
    disposed = true
    revision += 1
  }
  return fetchSessions
}

export function sameSession(a, b) {
  return !!a && !!b && a.sessionId === b.sessionId && a.environment?.id === b.environment?.id
}
