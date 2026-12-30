// Nothing runs while a choice is not saved: every button, every way around it.
//   node scripts/ui-unsaved.mjs <screenshot-dir>
// Everything runs on synthetic data, a temporary Chrome profile and local ports.
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const shots = process.argv[2]
if (!shots) throw new Error('usage: node scripts/ui-unsaved.mjs <screenshot-dir>')
await mkdir(shots, { recursive: true })
const profile = await mkdtemp(join(tmpdir(), 'mindtree-ui-'))
const chrome = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const children = []
const start = (cmd, args) => {
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  children.push(child)
  return child
}
const firstMatch = (stream, pattern) => new Promise((resolve, reject) => {
  let text = ''
  const timer = setTimeout(() => reject(new Error('启动超时：' + text.slice(-300))), 15000)
  stream.on('data', (chunk) => {
    const m = pattern.exec((text += chunk))
    if (m) { clearTimeout(timer); resolve(m) }
  })
})
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let failed = 0
const check = (label, ok, detail = '') => {
  if (!ok) failed++
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (ok ? '' : ' ' + detail))
}

try {
  const trial = start(process.execPath, [fileURLToPath(new URL('../src/trial.ts', import.meta.url))])
  trial.stderr.resume()
  const { url, control } = JSON.parse((await firstMatch(trial.stdout, /(\{.*\})\n/))[1])
  const browser = start(chrome, [
    '--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile, '--no-first-run',
    '--disable-background-networking', '--disable-sync', '--lang=zh-CN', 'about:blank'
  ])
  const port = (await firstMatch(browser.stderr, /127\.0\.0\.1:(\d+)\/devtools/))[1]
  const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r) => (ws.onopen = r))
  let id = 0
  const waiting = new Map()
  const dialogs = []
  const errors = []
  let accept = true
  // Runs while the confirmation is open.
  let during
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data)
    if (m.id) { waiting.get(m.id)(m); waiting.delete(m.id) }
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description)
    if (m.method === 'Page.javascriptDialogOpening') {
      dialogs.push(m.params.message)
      void Promise.resolve(during?.()).then(() => cdp('Page.handleJavaScriptDialog', { accept }))
    }
  }
  const cdp = (method, params = {}) => new Promise((resolve) => {
    waiting.set(++id, resolve)
    ws.send(JSON.stringify({ id, method, params }))
  })
  const js = async (expression) => {
    const { result } = await cdp('Runtime.evaluate', { expression: `(async () => { ${expression} })()`, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || 'page error')
    return result.result.value
  }
  const until = async (label, expression, ms = 12000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (await js('return Boolean(' + expression + ')')) return true
      await sleep(100)
    }
    check(label, false, '等待超时：' + (await js('return document.querySelector("#ctx")?.innerText || document.body.innerText.slice(0,400)')))
    return false
  }
  const state = async () => (await fetch(control + '/')).json()
  const shot = async (name) => {
    const { result } = await cdp('Page.captureScreenshot', { format: 'png' })
    await writeFile(join(shots, name + '.png'), Buffer.from(result.data, 'base64'))
  }
  const size = (width, height) => cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
  const C = 'document.querySelector("#ctx")'
  const button = (text, scope = C) => `[...${scope}.querySelectorAll('button')].find(b => b.textContent.includes('${text}') && !b.closest('[hidden]') && b.offsetParent)`
  const press = async (text, scope) => {
    await until('按钮可用：' + text, `${button(text, scope)} && !${button(text, scope)}.disabled`)
    await js(`${button(text, scope)}.scrollIntoView({block:'center'}); ${button(text, scope)}.click()`)
  }
  const pick = (title) => js(`[...document.querySelectorAll('.mv-node-card')].find(n => n.innerText.includes('${title}')).click()`)
  const openPanel = () => js(`${C}.open = true`)
  const addSource = async (scope, bot, chat, range) => {
    await press('添加来源', scope)
    const E = scope + '.querySelector(".ctx-editor")'
    await until('Bot 列表', `${E}?.querySelector('[aria-label="来源 Bot"]').options.length > 1`)
    await js(`const s = ${E}.querySelector('[aria-label="来源 Bot"]'); s.value = '${bot}'; s.onchange()`)
    await until('聊窗列表', `!${E}.querySelector('[aria-label="来源聊窗"]').disabled`)
    await js(`${E}.querySelector('[aria-label="来源聊窗"]').value = '00000000-0000-4000-8000-${String(chat).padStart(12, '0')}'`)
    if (range)
      await js(`const e = ${E}; const m = e.querySelector('[aria-label="范围"]'); m.value = 'range'; m.onchange();
        e.querySelector('[aria-label="时区"]').value = 'Asia/Shanghai';
        e.querySelector('[aria-label="开始时间"]').value = '${range[0]}'; e.querySelector('[aria-label="结束时间（含该分钟）"]').value = '${range[1]}'`)
  }
  const submitSource = async (scope) => {
    await js(`[...${scope}.querySelectorAll('.ctx-editor button')].find(b => b.textContent === '添加' || b.textContent === '保存来源').click()`)
    await until('来源已保存', `!${scope}.querySelector('.ctx-editor')`)
  }

  await cdp('Page.enable')
  await cdp('Runtime.enable')
  await size(1280, 900)
  await cdp('Page.navigate', { url })
  await until('页面就绪', `document.querySelectorAll('.mv-node-card').length === 3 && ${C}`)

  const K = C + '.querySelector(".ctx-picker")'
  const P = 'document.querySelector("#plan")'
  const HINT = '选择尚未保存，请先保存或放弃更改'
  const token = new URL(url).searchParams.get('token')
  const treeId = new URL(url).searchParams.get('tree')
  const api = async (path, body) => (await fetch(new URL('/api/' + path, url), { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })).json()
  const tree = (await api('state')).trees.find((t) => t.id === treeId)
  const ids = { 主线: tree.rootId, 支线: Object.values(tree.nodes).find((n) => n.title === '滴灌还是喷灌').id }
  const titles = { 主线: '花园灌溉方案', 支线: '滴灌还是喷灌' }
  const plan = async (name, action, extra = {}) => (await api('plan', { action, treeId, rootId: tree.rootId, nodeId: ids[name], revision: 0, ...extra })).result
  /** Another page changes the choice of a node. */
  const elsewhere = async (name, n) => {
    const { selection } = (await plan(name, 'context')).context
    const { keys } = (await plan(name, 'messages', { sourceId: selection.sources[0].id, all: 'range' })).messages
    await plan(name, 'pick', { sourceId: selection.sources[0].id, selectionRevision: selection.revision, mode: 'only', items: [keys[n]] })
  }
  const pickerReady = () => until('列表就绪', `${K}?.getAttribute('aria-busy') === 'false' && ${K}.querySelectorAll('.ctx-messages li').length`)
  const row = (n) => `${K}.querySelectorAll('.ctx-messages li')[${n}]`
  const count = async () => (await state()).sent.length
  const goOf = (name) => (name === '主线' ? 'document.querySelector("#plan-prepare")' : 'document.querySelector("#ctx .ctx-run button")')
  const botOf = (name) => (name === '主线' ? 'document.querySelector("#plan-bot")' : `${C}.querySelector('[aria-label="执行 Bot"]')`)
  const hintOf = (name) => (name === '主线' ? 'document.querySelector("#plan-unsaved")' : `[...${C}.querySelectorAll('.ctx-run .ctx-error')].at(-1)`)
  const stopped = async (name, when) => {
    await sleep(60)
    const [disabled, hint] = await js(`return [${goOf(name)}.disabled, !${hintOf(name)}.hidden && ${hintOf(name)}.textContent]`)
    check(name + ' · ' + when + '：停用并说明', disabled && hint === HINT, JSON.stringify([disabled, hint]))
  }
  const ready = async (name, when) => {
    await until(name + '恢复', `!${goOf(name)}.disabled`, 4000)
    check(name + ' · ' + when + '：按钮恢复', await js(`return !${goOf(name)}.disabled && ${hintOf(name)}.hidden`))
  }
  const open = async (name) => {
    await pick(titles[name])
    await openPanel()
    if (name === '主线') await js(`document.querySelector('#plan-tools').open = true`)
  }

  for (const name of ['主线', '支线']) {
    await open(name)
    await addSource(C, 'bot-b', 2)
    await stopped(name, '正在添加来源')
    await submitSource(C)
    await until('执行 Bot', `${botOf(name)}.options.length > 1`)
    await js(`const b = ${botOf(name)}; b.value = 'bot-x'; b.onchange()`)
    await ready(name, '来源已保存')
    await press('选消息')
    await pickerReady()
    await stopped(name, '打开选择面板')
    await js(`${row(1)}.querySelector('input').click()`)
    await stopped(name, '已勾选')
    await js(`const b = ${botOf(name)}; b.value = 'bot-a'; b.onchange(); b.value = 'bot-x'; b.onchange()`)
    await stopped(name, '切换执行 Bot')
    await js(`${C}.open = false; ${C}.open = true`)
    await stopped(name, '折叠再展开')
    await open(name === '主线' ? '支线' : '主线')
    await open(name)
    await stopped(name, '切换节点再回来')
    check(name + ' · 勾选仍在', await js(`return ${K}.innerText.includes('已选 1 条')`))
    await js(`${C}.open = false`)
    if (name === '主线') await stopped(name, '收起参考上下文')
    await openPanel()
    // 绕过按钮状态直接点击，处理函数也要拦住
    const quiet = [await count(), dialogs.length]
    await js(`const g = ${goOf(name)}; g.disabled = false; g.click()`)
    await sleep(300)
    check(name + ' · 强行点击不发送、不弹确认', (await count()) === quiet[0] && dialogs.length === quiet[1])
    await js(`${hintOf(name)}.scrollIntoView({block:'center'})`)
    if (name === '主线') await shot('10-未保存时停用（主线）')
    else await shot('11-未保存时停用（支线）')
    // 保存失败：勾选保留，仍然停用
    await fetch(control + '/unreadable?chat=000000002')
    await press('保存：仅所选 1 条', K)
    await until('保存失败', `${K}.querySelectorAll('.ctx-error[role=alert]')[1].textContent.length > 0`)
    check(name + ' · 保存失败保留勾选', await js(`return ${K}.innerText.includes('已选 1 条')`))
    await stopped(name, '保存失败')
    await fetch(control + '/unreadable?chat=000000002&off')
    await press('放弃更改', K)
    await ready(name, '放弃更改')
    check(name + ' · 放弃后仍为原范围', await js(`return ${C}.innerText.includes('发送 范围内全部消息')`))
    // 清空：未保存时停用，保存后为零条
    await press('选消息')
    await pickerReady()
    await js(`${row(0)}.querySelector('input').click()`)
    await press('清空选择', K)
    await stopped(name, '清空未保存')
    await press('保存：仅所选 0 条', K)
    await until('零条', `!${K} && ${C}.innerText.includes('仅所选的 0 条消息')`)
    check(name + ' · 保存零条后不能执行', await js(`return ${goOf(name)}.disabled`))
    // 只选第 2 条：保存后不用重选 Bot
    await press('选消息')
    await pickerReady()
    await js(`${row(1)}.querySelector('input').click()`)
    await press('保存：仅所选 1 条', K)
    await ready(name, '保存选择')
    const base = await count()
    // 确认框打开时另一页改选
    during = () => elsewhere(name, 0)
    await js(`${goOf(name)}.click()`)
    await until(name + '作废', `(${name === '主线' ? 'document.querySelector("#plan-status")' : C + '.querySelector(".ctx-status")'}).textContent.match(/变化|不一致|失效/)`)
    during = undefined
    check(name + ' · 确认框打开时别处改选：零发送', (await count()) === base)
    // 别处改选后本页仍显示旧选择：重新载入前不能按旧选择发送
    await until('显示新选择', `${C}.innerText.includes('仅所选的 1 条消息')`)
    await ready(name, '载入别处的选择')
    accept = false
    await js(`${goOf(name)}.click()`)
    await sleep(500)
    check(name + ' · 拒绝确认：零发送', (await count()) === base)
    accept = true
    await ready(name, '拒绝确认之后')
    await js(`${goOf(name)}.click()`)
    await until(name + '发出', `(${name === '主线' ? 'document.querySelector("#plan-candidate").hidden === false' : C + '.querySelector(".ctx-status").textContent.includes("已派发")'})`, 15000)
    const sent = (await state()).sent.slice(base)
    const lines = JSON.parse(sent[0].body.split('\n').at(-1)).lines
    check(name + ' · 只发出所见的 1 条', sent.length === 1 && lines.length === 1 && lines[0].id === 'S1-U1', JSON.stringify(lines))
  }

  // 续派、提炼和派发入口：同一节点有未保存的选择时都停用
  await until('候选区', `!document.querySelector('#insp-pending-banner').hidden`, 20000)
  await press('选消息')
  await pickerReady()
  await stopped('支线', '续派前打开选择面板')
  check('提炼与派发入口停用并说明', await js(`const d = document.querySelector('#btn-insp-dispatch'), t = document.querySelector('#btn-insp-distill'), n = document.querySelector('#insp-unsaved'); return d.disabled && t.disabled && !n.hidden && n.textContent === '${HINT}'`))
  const base = await count()
  await js(`for (const id of ['#btn-insp-dispatch', '#btn-insp-distill']) { const b = document.querySelector(id); b.disabled = false; b.click() }`)
  await sleep(400)
  check('强行点击入口：没有派发弹窗、零发送', (await js(`return document.querySelector('#modal-backdrop').hidden`)) && (await count()) === base)
  await press('放弃更改', K)
  await ready('支线', '放弃更改后续派')
  await js(`${goOf('支线')}.click()`)
  await until('续派', `${C}.querySelector(".ctx-status").textContent.includes("已派发")`)
  for (let i = 0; i < 40 && (await count()) === base; i++) await sleep(100)
  const again = (await state()).sent.slice(base)
  check('续派只发出所选 1 条', again.length === 1 && JSON.parse(again[0].body.split('\n').at(-1)).lines.length === 1)

  // 失败后重试：打开选择面板时停用，放弃后可重试
  await fetch(control + '/outcome?is=failure')
  await pick('花园灌溉方案')
  await js(`document.querySelector('#plan-discard').click()`)
  await openPanel()
  await ready('主线', '重试前')
  await js(`${goOf('主线')}.click()`)
  await until('可重试', `!document.querySelector('#plan-retry').hidden`)
  const before = await count()
  await press('选消息')
  await pickerReady()
  check('重试停用', await js(`return document.querySelector('#plan-retry').disabled`))
  await js(`const b = document.querySelector('#plan-retry'); b.disabled = false; b.click()`)
  await sleep(300)
  check('强行重试零发送', (await count()) === before)
  await press('放弃更改', K)
  await fetch(control + '/outcome?is=success')
  await until('重试恢复', `!document.querySelector('#plan-retry').disabled && !document.querySelector('#plan-retry').hidden`)
  await js(`document.querySelector('#plan-retry').click()`)
  await until('重试成功', `!document.querySelector('#plan-candidate').hidden`, 15000)
  check('重试发出 1 次', (await count()) === before + 1)
  check('页面无脚本错误', errors.length === 0, errors.join('\n'))
  ws.close()
} finally {
  for (const child of children) child.kill()
  await sleep(300)
  await rm(profile, { recursive: true, force: true, maxRetries: 5 })
}
console.log(failed ? '失败 ' + failed + ' 项' : '全部通过')
process.exit(failed ? 1 : 0)
