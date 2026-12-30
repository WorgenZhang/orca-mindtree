// Message picker and paragraph evidence in headless Chrome, on the isolated trial.
//   node scripts/ui-cite.mjs <screenshot-dir>
// Everything runs on synthetic data, a temporary Chrome profile and local ports.
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const shots = process.argv[2]
if (!shots) throw new Error('usage: node scripts/ui-cite.mjs <screenshot-dir>')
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

  const K = C + '.querySelector(".ctx-picker")'
  const P = 'document.querySelector("#plan")'
  const N = 'document.querySelector("#plan-preview")'
  const pickerReady = () => until('列表就绪', `${K}?.getAttribute('aria-busy') === 'false' && ${K}.querySelectorAll('.ctx-messages li').length`)
  const said = () => js(`return ${K}.querySelector('strong[role=status]').textContent`)
  const stateOf = async () => (await state()).storage
  const row = (n) => `${K}.querySelectorAll('.ctx-messages li')[${n}]`
  const fits = async (name) => {
    const [a, b, right, w] = await js(`const d = document.querySelector('#inspector'); return [d.scrollWidth, d.clientWidth, ${C}.getBoundingClientRect().right, innerWidth]`)
    check(name, a <= b && right <= w, JSON.stringify([a, b, right, w]))
  }

  // 选消息：打开前不读，筛选、翻页、排除、清空、键盘
  await pick('花园灌溉方案')
  await openPanel()
  await addSource(C, 'bot-a', 4)
  await submitSource(C)
  check('默认显示范围内全部', await js(`return ${C}.innerText.includes('发送 范围内全部消息')`))
  await press('选消息')
  await pickerReady()
  check('首屏只列 50 条片段', await js(`return ${K}.querySelectorAll('.ctx-messages li').length === 50 && [...${K}.querySelectorAll('.ctx-snippet')].every(e => e.textContent.length <= 82)`))
  check('全选写明三种范围和数量', await js(`const t = ${K}.innerText; return ['勾选已加载的 50 条','勾选当前筛选结果 120 条','勾选整个范围 120 条'].every(x => t.includes(x))`))
  await js(`${row(0)}.querySelector('input').focus()`)
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' })
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 })
  check('键盘可勾选', (await said()) === '已选 1 条', await said())
  await js(`${K}.querySelector('[aria-label="按角色筛选"]').value = 'user'; const q = ${K}.querySelector('[aria-label="按关键词筛选"]'); q.value = '水压'; q.focus()`)
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' })
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
  await until('回车筛选', `${K}.innerText.includes('符合筛选 12 条')`)
  await pickerReady()
  check('筛选不改变已选', (await said()) === '已选 1 条', await said())
  await press('勾选当前筛选结果 12 条', K)
  await until('筛选全选', `${K}.querySelector('strong[role=status]').textContent === '已选 12 条'`)
  await js(`${K}.scrollIntoView()`)
  await shot('01-选消息面板-筛选（宽）')
  await js(`${K}.querySelector('[aria-label="按关键词筛选"]').value = ''; ${K}.querySelector('[aria-label="按角色筛选"]').value = ''`)
  await press('筛选', K + '.querySelector("form")')
  await until('筛选已清除', `${K}.innerText.includes('符合筛选 120 条')`)
  await press('加载更多', K)
  await until('第二页', `${K}.querySelectorAll('.ctx-messages li').length === 100`)
  await pickerReady()
  check('翻页不改变已选', (await said()) === '已选 12 条', await said())
  await js(`${row(0)}.querySelector('button').click()`)
  await until('单条展开', `${row(0)}.querySelector('.ctx-full')?.textContent.length > 100`)
  await press('清空选择', K)
  check('清空后为零条并说明不能发送', (await said()) === '已选 0 条' && await js(`return ${K}.innerText.includes('仅所选 0 条（不能发送）')`))
  await press('保存：仅所选 0 条', K)
  await until('零条已保存', `!${K} && ${C}.innerText.includes('仅所选的 0 条消息')`)
  await js(`document.querySelector('#plan-tools').open = true`)
  await until('执行 Bot', `document.querySelector('#plan-bot').options.length > 1`)
  await js(`const b = document.querySelector('#plan-bot'); b.value = 'bot-x'; b.onchange()`)
  check('零条时不能提炼', await js(`return document.querySelector('#plan-prepare').disabled`))
  await press('选消息')
  await pickerReady()
  await js(`[...${K}.querySelectorAll('input[type=radio]')].find(r => r.value === 'except').click()`)
  await js(`${row(1)}.querySelector('input').click()`)
  check('排除模式写明剩余条数', (await said()) === '已排除 1 条，剩余 119 条', await said())
  await press('保存：排除 1 条', K)
  await until('排除已保存', `${C}.innerText.includes('范围内全部，排除 1 条')`)
  check('选消息全程零发送', (await state()).sent.length === 0)

  // 范围改动时的选择
  await press('编辑')
  const E = C + '.querySelector(".ctx-editor")'
  await until('编辑表单', `${E}?.querySelector('[aria-label="来源聊窗"]') && !${E}.querySelector('[aria-label="来源聊窗"]').disabled`)
  await js(`const e = ${E}; const m = e.querySelector('[aria-label="范围"]'); m.value = 'range'; m.onchange(); e.querySelector('[aria-label="时区"]').value = 'Asia/Shanghai';
    e.querySelector('[aria-label="开始时间"]').value = '2026-12-26T10:00'; e.querySelector('[aria-label="结束时间（含该分钟）"]').value = '2026-12-26T10:30'`)
  await press('保存来源', E)
  await until('范围外提示', `${E}.querySelector('.ctx-error').textContent.includes('不包含原来排除的 1 条')`)
  check('范围外的选择须确认才能移除', await js(`return ${E}.innerText.includes('移除上述消息的选择，再保存')`))
  await js(`${E}.scrollIntoView()`)
  await shot('02-改范围后须处理已选')
  await press('放弃更改', E)
  await press('移除')
  await until('已移除', `${C}.innerText.includes('未选择来源时')`)

  // 段落依据：引用被拒、逐段采纳、待核实、手改、单段失效
  await addSource(C, 'bot-a', 1)
  await submitSource(C)
  await addSource(C, 'bot-b', 2)
  await submitSource(C)
  await press('核对范围')
  await until('核对', `${C}.innerText.includes('合计 5 条')`)
  await js(`[...${C}.querySelectorAll('.mv-checkbox-row')].find(l => l.textContent.includes('仅使用可用部分')).querySelector('input').click()`)
  await fetch(control + '/cited?bad')
  await press('生成完整正文', P)
  await until('引用被拒', `document.querySelector('#plan-status').textContent.includes('S1-U99')`)
  check('引用被拒时说明原因且未写入', await js(`return document.querySelector('#plan-status').textContent.includes('该来源中没有这条') && !document.querySelector('#plan-body').value && document.querySelector('#plan-candidate').hidden`))
  await js(`document.querySelector('#plan-status').scrollIntoView({block:'center'})`)
  await shot('03-引用被拒')
  await fetch(control + '/cited')
  await press('生成完整正文', P)
  await until('候选', `!document.querySelector('#plan-candidate').hidden`)
  check('只有助手依据的决策降为待核实', await js(`return [...${N}.querySelectorAll('textarea')].some(t => t.value.startsWith('【待核实】试验结束后全面改用滴灌'))`))
  await js(`[...${N}.querySelectorAll('.ctx-take')].at(-1).querySelector('input').click()`)
  check('逐段勾选改变采纳数', await js(`return ${N}.innerText.includes('采纳 4 / 5 段')`))
  await js(`[...${N}.querySelectorAll('.ctx-para')][2].open = true; ${N}.scrollIntoView()`)
  await shot('04-逐段采纳与待核实')
  await js(`${N}.querySelector('input[type=checkbox]').click()`)
  await press('采纳并保存正文', P)
  const L = C + '.querySelectorAll(".ctx-evidence")[1]'
  await until('段落依据', `${C}.textContent.includes('段落依据 · 4 段')`)
  await js(`${L}.open = true; [...${L}.querySelectorAll('.ctx-para')][1].open = true; ${L}.scrollIntoView()`)
  check('段落显示来源 Bot、窗名、时间和定位说明', await js(`const t = ${L}.innerText; return ['研究助手','讨论窗','原消息','不能直达单条消息','请自行核对','判断依据','打开原窗'].every(x => t.includes(x))`), await js(`return ${L}.innerText`))
  await press('查看用户原话', L)
  await until('原话显示', `${L}.innerText.includes('「确认先试滴灌两周」')`)
  check('原话按需读取，不存进正文记录', !JSON.stringify(await stateOf()).includes('确认先试滴灌两周'))
  await shot('05-段落依据展开')
  const body = await js(`return document.querySelector('#plan-body').value`)
  await js(`const b = document.querySelector('#plan-body'); b.value = b.value.replace('试用滴灌两周', '试用滴灌三周') + '\\n\\n联系物业确认施工时间。'; b.dispatchEvent(new Event('input', { bubbles: true }))`)
  await press('保存修改', P)
  await until('手改标记', `${L}.textContent.includes('人工修改，待复核') && ${L}.textContent.includes('无来源')`)
  await js(`${L}.open = true; [...${L}.querySelectorAll('.ctx-para')].find(p => p.textContent.includes('三周')).open = true; ${L}.scrollIntoView()`)
  check('改过的段落保留原依据供参考', await js(`return ${L}.innerText.includes('仅供参考')`))
  await shot('06-人工修改待复核')
  await fetch(control + '/edit?chat=000000002&line=1')
  await press('核验段落依据')
  await until('单段失效', `[...${L}.querySelectorAll('.ctx-para')].filter(p => p.textContent.includes('依据已失效')).length === 1`)
  check('只有一段失效，正文不变', await js(`return document.querySelector('#plan-body').value.includes('预算不足时缩小试验面积')`) && body.includes('预算不足'))
  await js(`${L}.open = true; [...${L}.querySelectorAll('.ctx-para')].find(p => p.textContent.includes('依据已失效')).open = true; ${L}.scrollIntoView()`)
  await shot('07-单段失效')
  await fetch(control + '/unreadable?chat=000000001')
  await press('核验段落依据')
  await until('读不到', `${L}.textContent.includes('依据暂时读不到') && ${L}.textContent.includes('不代表已失效')`)
  check('读不到与已失效分开', true)
  await fetch(control + '/unreadable?chat=000000001&off')
  check('存储不含聊天正文', !/先看两块空地|确认先试滴灌两周|水压记录 第/.test(JSON.stringify(await stateOf())))

  // 窄屏：支线选消息并派发，核对实际发出的内容
  await fetch(control + '/cited?off')
  await fetch(control + '/reset')
  await size(390, 844)
  await js(`document.querySelector('#btn-toggle-drawer').click()`)
  await sleep(200)
  await pick('滴灌还是喷灌')
  await openPanel()
  await addSource(C, 'bot-a', 4)
  await submitSource(C)
  await press('选消息')
  await pickerReady()
  await js(`${row(0)}.querySelector('input').click(); ${row(3)}.querySelector('input').click(); ${K}.scrollIntoView()`)
  await fits('窄屏选消息无横向溢出')
  check('控件都有名称', await js(`return [...${K}.querySelectorAll('input,select,button')].every(e => (e.getAttribute('aria-label') || e.textContent || e.closest('label')?.textContent || '').trim())`))
  await shot('08-选消息面板（窄屏）')
  await press('保存：仅所选 2 条', K)
  await until('支线选择已保存', `${C}.innerText.includes('仅所选的 2 条消息')`)
  await until('支线执行 Bot', `${C}.querySelector('[aria-label="执行 Bot"]').options.length > 1`)
  await js(`const b = ${C}.querySelector('[aria-label="执行 Bot"]'); b.value = 'bot-x'; b.onchange()`)
  await press('派发', C + '.querySelector(".ctx-run")')
  await until('已派发', `${C}.querySelector('.ctx-status').textContent.includes('已派发')`)
  const sent = (await state()).sent
  const lines = JSON.parse(sent[0].body.split('\n').at(-1)).lines
  check('实际只发出所选 2 条', sent.length === 1 && lines.length === 2 && lines[0].text.startsWith('水压记录 第 1 条') && lines[1].text.startsWith('第 4 条'), JSON.stringify(lines).slice(0, 200))
  check('确认框写明仅所选', dialogs.at(-1).includes('2 条（仅所选）'), dialogs.at(-1))
  await until('候选区', `!document.querySelector('#insp-pending-banner').hidden`, 20000)
  await js(`document.querySelector('#btn-insp-pending-accept').click()`)
  await until('采纳后有段落依据', `${C}.textContent.includes('段落依据 · 1 段')`)
  await js(`const e = ${L}; e.open = true; e.querySelector('.ctx-para').open = true; e.scrollIntoView()`)
  check('支线段落指向本轮回复', await js(`return ${L}.innerText.includes('执行 Bot 的本轮回复')`), await js(`return ${L}.innerText`))
  await fits('窄屏段落依据无横向溢出')
  await shot('09-支线段落依据（窄屏）')
  check('页面无脚本错误', errors.length === 0, errors.join('\n'))
  ws.close()
} finally {
  for (const child of children) child.kill()
  await sleep(300)
  await rm(profile, { recursive: true, force: true, maxRetries: 5 })
}
console.log(failed ? '失败 ' + failed + ' 项' : '全部通过')
process.exit(failed ? 1 : 0)
