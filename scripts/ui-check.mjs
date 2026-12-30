// Drives the isolated trial in headless Chrome over CDP and saves screenshots.
//   node scripts/ui-check.mjs <screenshot-dir>
// Everything runs on synthetic data, a temporary Chrome profile and local ports.
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const shots = process.argv[2]
if (!shots) throw new Error('usage: node scripts/ui-check.mjs <screenshot-dir>')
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
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data)
    if (m.id) { waiting.get(m.id)(m); waiting.delete(m.id) }
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description)
    if (m.method === 'Page.javascriptDialogOpening') {
      dialogs.push(m.params.message)
      void cdp('Page.handleJavaScriptDialog', { accept })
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

  // 主线：添加、校验错误、核对、取消确认、提炼、采纳
  await pick('花园灌溉方案')
  await openPanel()
  check('打开节点零发送', (await state()).sent.length === 0)
  await addSource(C, 'bot-a', 1, ['2026-12-27T18:00', '2026-12-24T09:00'])
  await js(`[...${C}.querySelectorAll('.ctx-editor button')].find(b => b.textContent === '添加').click()`)
  await until('就近报错', `${C}.querySelector('.ctx-editor .ctx-error').textContent.includes('早于')`)
  check('时间倒置就近报错', true)
  await js(`const e = ${C}.querySelector('.ctx-editor'); e.querySelector('[aria-label="开始时间"]').value='2026-12-24T09:00'; e.querySelector('[aria-label="结束时间（含该分钟）"]').value='2026-12-27T18:00'`)
  await submitSource(C)
  await addSource(C, 'bot-b', 2)
  await submitSource(C)
  await press('核对范围')
  await until('核对结果', `${C}.innerText.includes('合计 5 条')`)
  const cardText = await js(`return ${C}.querySelector('.ctx-list').innerText`)
  check('卡片含 Bot、短 ID、所选与实际时间、条数和缺口',
    ['研究助手', '00000001', '所选 2026/12/24 09:00 至 2026/12/27 18:00（北京时间）', '实际 2026/12/24 09:08 至 2026/12/27 17:52，3 条', '附件', '已知缺口', '评审助手', '全量可用'].every((t) => cardText.includes(t)), cardText)
  check('长窗名不挤掉短 ID', await js(`return [...${C}.querySelectorAll('.ctx-id')].every(e => e.getBoundingClientRect().right <= e.closest('.ctx-card').getBoundingClientRect().right)`))
  await press('打开原窗')
  await until('打开原窗', `document.querySelector('#toast').textContent.includes('已打开原窗')`)
  check('不展示聊天正文或提示词', !/滴灌两周|request|MINDTREE|evidence/.test(await js(`return ${C}.innerText`)))
  await js(`${C}.scrollIntoView()`)
  await shot('01-主线来源卡片')
  check('核对与添加零发送', (await state()).sent.length === 0)
  const P = 'document.querySelector("#plan")'
  await js(`document.querySelector('#plan-tools').open = true`)
  await until('执行 Bot 列表', `document.querySelector('#plan-bot').options.length > 1`)
  await js(`const b = document.querySelector('#plan-bot'); b.value = 'bot-x'; b.onchange()`)
  check('有缺口时须先明确同意', await js(`return document.querySelector('#plan-prepare').disabled`))
  await js(`${C}.querySelectorAll('.mv-checkbox-row input')[1].click()`)
  accept = false
  await press('生成完整正文', P)
  await until('撤销提示', `document.querySelector('#plan-status').textContent.includes('未发送')`)
  check('拒绝确认零发送', (await state()).sent.length === 0)
  check('确认框列明接收方、来源和条数', ['执行助手', '研究助手', '评审助手', '共 5 条'].every((t) => dialogs.at(-1).includes(t)), dialogs.at(-1))
  accept = true
  await press('生成完整正文', P)
  await until('候选出现', `!document.querySelector('#plan-candidate').hidden`)
  check('主线短材料发送 1 次', (await state()).sent.length === 1)
  check('候选未写入', !(await js(`return document.querySelector('#plan-body').value`)))
  await js(`document.querySelector('#plan-candidate').scrollIntoView()`)
  await shot('02-主线候选待采纳')
  await js(`document.querySelector('#plan-preview input[type=checkbox]').click()`)
  await press('采纳并保存正文', P)
  await until('依据出现', `${C}.innerText.includes('提炼依据 · 1 批')`)
  await js(`${C}.querySelector('.ctx-evidence').open = true`)
  await press('核验当前来源')
  await until('依据可核验', `${C}.innerText.includes('当前仍可逐条核验')`)
  await js(`${C}.querySelector('.ctx-evidence').scrollIntoView()`)
  await shot('03-提炼依据')

  // 支线：窄屏，长材料三次发送，结果先进候选
  await fetch(control + '/reset')
  await size(390, 844)
  await js(`document.querySelector('#btn-toggle-drawer').click()`)
  await sleep(200)
  await pick('滴灌还是喷灌')
  await until('支线面板', `${C}.innerText.includes('参考上下文')`)
  await openPanel()
  await addSource(C, 'bot-a', 3, ['2026-12-26T09:00', '2026-12-26T09:20'])
  await shot('04-窄屏添加来源')
  await submitSource(C)
  await press('核对范围')
  await until('支线核对', `${C}.innerText.includes('合计 3 条')`)
  await until('支线执行 Bot', `${C}.querySelector('[aria-label="执行 Bot"]').options.length > 1`)
  await js(`const b = ${C}.querySelector('[aria-label="执行 Bot"]'); b.value = 'bot-x'; b.onchange()`)
  const wide = await js(`const d = document.querySelector('#inspector'); return [d.scrollWidth, d.clientWidth, ${C}.getBoundingClientRect().right, innerWidth]`)
  check('窄屏无横向溢出', wide[0] <= wide[1] && wide[2] <= wide[3], JSON.stringify(wide))
  await js(`${C}.querySelector('.ctx-run').scrollIntoView({block:'center'})`)
  await shot('05-窄屏支线派发')
  for (const how of ['取消', '离开节点']) {
    await fetch(control + '/reset')
    await fetch(control + '/outcome?is=open')
    await press('派发', C + '.querySelector(".ctx-run")')
    await until('首段在等待', `${C}.querySelector('.ctx-status').textContent.includes('1/2')`)
    if (how === '取消') await press('取消')
    else { await pick('旧数据支线'); await sleep(200); await pick('滴灌还是喷灌'); await openPanel() }
    await fetch(control + '/outcome?is=success&settle=1')
    await sleep(2600)
    check('执行中' + how + '后停在 1 次', (await state()).sent.length === 1)
  }
  await fetch(control + '/reset')
  await fetch(control + '/outcome?is=failure')
  await press('派发', C + '.querySelector(".ctx-run")')
  await until('失败可重试', `${button('重试当前段')}`)
  check('支线确认框说明只发所选材料', dialogs.at(-1).includes('不附带树内其他结论'), dialogs.at(-1))
  check('失败原因就近显示', await js(`return ${C}.querySelector('.ctx-status').textContent.includes('未成功')`))
  await js(`${C}.querySelector('.ctx-status').scrollIntoView({block:'center'})`)
  await shot('06-窄屏失败重试')
  await fetch(control + '/outcome?is=success')
  await press('重试当前段')
  await until('派发完成', `${C}.querySelector('.ctx-status').textContent.includes('已派发')`, 20000)
  const sent = (await state()).sent
  check('失败 1 次加两段和派发，共 4 次', sent.length === 4 && sent.at(-1).type === 'handoff', String(sent.length))
  await until('候选区', `!document.querySelector('#insp-pending-banner').hidden`, 20000)
  await until('待采纳依据含本轮回复', `${C}.textContent.includes('待采纳') && ${C}.querySelector('.ctx-evidence').textContent.includes('另有本轮回复 1 条')`)
  check('候选未写入定论', !(await js(`return document.querySelector('#insp-conclusion').value`)))
  await js(`document.querySelector('#insp-pending-banner').scrollIntoView({block:'center'})`)
  await shot('07-窄屏支线候选')

  // 采纳前原窗清空：拒绝写回，就近报错
  await fetch(control + '/clear?chat=000000003')
  await js(`document.querySelector('#btn-insp-pending-accept').click()`)
  await until('拒绝采纳', `document.querySelector('#insp-pending-error').textContent.includes('清空')`)
  check('来源清空后不写回', !(await js(`return document.querySelector('#insp-conclusion').value`)))
  await js(`document.querySelector('#insp-pending-banner').scrollIntoView({block:'center'})`)
  await shot('08-来源清空拒绝采纳')

  await size(1280, 900)
  await openPanel()
  await js(`${C}.querySelector('.ctx-evidence').open = true`)
  await press('核验当前来源')
  await until('失效标志', `${C}.innerText.includes('依据已失效')`)
  await press('放弃本轮')
  await until('放弃本轮', `${C}.innerText.includes('已放弃本轮') && !${C}.textContent.includes('待采纳')`)
  check('放弃本轮后不再列为待采纳', true)
  // 本轮回复有缺口：横幅列出，勾选后才能采纳
  await fetch(control + '/flaw?on')
  await press('移除')
  await until('来源已移除', `${C}.innerText.includes('未选择来源时')`)
  await addSource(C, 'bot-b', 2)
  await submitSource(C)
  await press('核对范围')
  await until('已核对', `${C}.innerText.includes('合计 2 条')`)
  const asked = dialogs.length
  await press('在原聊窗续派', C + '.querySelector(".ctx-run")')
  for (let i = 0; i < 50 && dialogs.length === asked; i++) await sleep(100)
  check('续派确认框说明会读取原窗', dialogs.length > asked && dialogs.at(-1).includes('本机会读取原窗来定位本轮回复'), dialogs.at(-1))
  await until('缺口候选', `!document.querySelector('#insp-pending-banner').hidden && !document.querySelector('#insp-pending-gaps').hidden`, 20000)
  check('新候选不残留上一条的错误', !(await js(`return document.querySelector('#insp-pending-error').textContent`)))
  check('缺口列明且未同意时不能采纳', await js(`return document.querySelector('#insp-pending-gaps').innerText.includes('截断') && document.querySelector('#btn-insp-pending-accept').disabled`))
  await js(`document.querySelector('#insp-pending-banner').scrollIntoView({block:'center'})`)
  await shot('11-回复缺口须同意')
  await js(`document.querySelector('#chk-pending-gaps').click()`)
  await js(`document.querySelector('#btn-insp-pending-accept').click()`)
  await until('同意后采纳', `document.querySelector('#insp-conclusion').value.length > 0`)
  check('同意缺口后采纳成功', true)
  await fetch(control + '/flaw')

  // 另一页改了正文：本页基于旧文的编辑被拒，文字保留，可载入最新
  await js(`const t = document.querySelector('#insp-conclusion'); t.focus();
    const tree = new URL(location.href).searchParams.get('tree')
    const token = ${JSON.stringify(new URL(url).searchParams.get('token'))}
    const call = (path, body) => fetch('/api/' + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }).then(r => r.json())
    const node = Object.values((await call('state')).trees.find(x => x.id === tree).nodes).find(n => n.title === '滴灌还是喷灌')
    await call('nodes/update', { treeId: tree, nodeId: node.id, patch: { conclusion: '另一页的新正文' }, base: { conclusion: node.conclusion } })`)
  await sleep(300)
  await js(`const t = document.querySelector('#insp-conclusion'); t.value = '本页基于旧文的改写'; t.dispatchEvent(new Event('input', { bubbles: true }))`)
  await until('编辑冲突提示', `!document.querySelector('#insp-conflict').hidden`)
  check('过期编辑被拒且文字保留', await js(`return document.querySelector('#insp-conclusion').value === '本页基于旧文的改写'`))
  await js(`document.querySelector('#insp-conflict').scrollIntoView({block:'center'})`)
  await shot('12-过期编辑被拒')
  await js(`document.activeElement.blur(); document.querySelector('#btn-insp-conflict').click()`)
  await until('载入最新', `document.querySelector('#insp-conclusion').value === '另一页的新正文'`)
  await js(`const t = document.querySelector('#insp-conclusion'); t.focus(); t.value = '另一页的新正文，本页续写'; t.dispatchEvent(new Event('input', { bubbles: true }))`)
  await sleep(700)
  await js(`const t = document.querySelector('#insp-conclusion'); t.value += '再写'; t.dispatchEvent(new Event('input', { bubbles: true }))`)
  await sleep(700)
  check('载入最新后可连续编辑保存', JSON.stringify((await state()).storage).includes('本页续写再写') && await js(`return document.querySelector('#insp-conflict').hidden`))
  await js(`document.activeElement.blur()`)

  await pick('旧数据支线')
  await openPanel()
  await until('旧数据标记', `${C}.innerText.includes('历史来源未记录')`)
  check('旧数据标历史来源未记录', true)
  await js(`document.querySelector('#btn-new-tree').click()`)
  const M = 'document.querySelector("#modal-dialog")'
  await until('新建弹窗', `${M}.querySelector('.ctx-panel')`)
  await js(`${M}.querySelector('.ctx-panel').open = true`)
  await addSource(M, 'bot-b', 2)
  await submitSource(M)
  await js(`${M}.querySelector('.ctx-panel').scrollIntoView()`)
  await shot('09-新建主线附带来源')
  await js(`[...${M}.querySelectorAll('.mv-field input.mv-input')][0].value = '新主线'`)
  await press('创建脉络', M)
  await until('新主线来源已保存', `${C}.innerText.includes('1 个来源')`)
  check('新建主线来源随节点保存', true)
  check('存储不含聊天正文', !/先看两块空地|确认先试滴灌两周/.test(JSON.stringify((await state()).storage)))
  // 右侧插件栏的新建弹窗使用同一个选材组件
  await size(340, 760)
  await cdp('Page.navigate', { url: control + '/side/panel.html' })
  await until('侧栏就绪', `document.querySelector('#btn-foot-new') && document.body.innerText.includes('花园灌溉方案')`)
  await js(`document.querySelector('#btn-foot-new').click()`)
  const S = 'document.querySelector(".ctx-panel").parentElement'
  await until('侧栏弹窗', `document.querySelector('.ctx-panel')`)
  await js(`document.querySelector('.ctx-panel').open = true`)
  await addSource(S, 'bot-a', 1, ['2026-12-24T09:00', '2026-12-27T18:00'])
  await submitSource(S)
  await press('核对范围', S)
  await until('侧栏核对', `${S}.innerText.includes('实际 2026/12/24 09:08')`)
  const narrow = await js(`const b = document.querySelector('.ctx-panel').getBoundingClientRect(); return [b.left, b.right, innerWidth]`)
  check('侧栏无横向溢出', narrow[0] >= 0 && narrow[1] <= narrow[2], JSON.stringify(narrow))
  await js(`document.querySelector('.ctx-panel').scrollIntoView()`)
  await shot('10-侧栏新建附带来源')
  await js(`[...document.querySelectorAll('input.mt-input')].at(-1).value = '侧栏主线'`)
  await press('创建并打开大视图', 'document')
  await sleep(400)
  const saved = Object.entries((await state()).storage)
  const side = JSON.parse(saved.find(([k]) => k === 'mindtree.state.v1')[1]).trees.find((t) => t.title === '侧栏主线')
  check('侧栏新建保存来源', Boolean(side) && saved.some(([k, v]) => k.startsWith('mindtree.context.') && v.includes(side.rootId)))
  // 侧栏改名时别处已改名：明确失败，弹窗和输入保留
  const renameAs = async (title) => {
    const { storage } = await state()
    const tree = storage['mindtree.state.v1']
    const t = JSON.parse(tree).trees.find((x) => x.title === title || x.title === '别处改名')
    return t
  }
  await until('侧栏列出新树', `document.body.innerText.includes('侧栏主线')`)
  await js(`const row = [...document.querySelectorAll('.mt-tree-card')].find(e => e.innerText.includes('侧栏主线'));
    [...row.querySelectorAll('button')].find(b => /重命名|改名|✎|✏/.test(b.title + b.textContent)).click()`)
  await until('改名弹窗', `document.querySelector('.mt-modal-body input')`)
  const target = await renameAs('侧栏主线')
  await fetch(control + '/rpc', { method: 'POST', body: JSON.stringify({ name: 'mindtree.editTrees', input: { rename: { treeId: target.id, title: '别处改名' } } }) })
  await js(`document.querySelector('.mt-modal-body input').value = '我的新名字'; [...document.querySelectorAll('.mt-modal-foot button')].find(b => b.textContent === '保存名称').click()`)
  await until('改名被拒', `document.body.innerText.includes('已在别处改为')`)
  check('侧栏改名被拒后输入保留', await js(`return document.querySelector('.mt-modal-body input')?.value === '我的新名字'`))
  check('别处的名字未被覆盖', (await renameAs('侧栏主线')).title === '别处改名')
  await shot('13-侧栏改名被拒')
  check('页面无脚本错误', errors.length === 0, errors.join('\n'))
  ws.close()
} finally {
  for (const child of children) child.kill()
  await sleep(300)
  await rm(profile, { recursive: true, force: true, maxRetries: 5 })
}
console.log(failed ? '失败 ' + failed + ' 项' : '全部通过')
process.exit(failed ? 1 : 0)
