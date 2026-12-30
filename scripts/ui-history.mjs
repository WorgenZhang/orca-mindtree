// Versions, comparison, restore and clearing in headless Chrome, on the isolated trial.
//   node scripts/ui-history.mjs <screenshot-dir>
// Everything runs on synthetic data, a temporary Chrome profile and local ports.
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const shots = process.argv[2]
if (!shots) throw new Error('usage: node scripts/ui-history.mjs <screenshot-dir>')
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
    // 上一步的浮动提示会盖住画面，也和这张图无关
    await until('提示已消失', `document.querySelector('#toast').hidden`)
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

  const P = 'document.querySelector("#plan")'
  const V = 'document.querySelector("#history")'
  const text = () => js(`return ${V}.innerText`)
  const openHistory = async () => {
    await js(`${V}.open = true`)
    await until('历史载入', `${V}.getAttribute('aria-busy') === 'false' && /历史版本 · \\d+ 个/.test(${V}.querySelector('summary').textContent)`)
  }
  const idle = () => until('空闲', `${V}.getAttribute('aria-busy') === 'false'`)
  const item = (n) => `${V}.querySelectorAll('.his-list > li')[${n}]`
  const inItem = async (n, label) => { await idle(); await js(`[...${item(n)}.querySelectorAll('button')].find(b => b.textContent.includes('${label}')).click()`) }
  const typeRoot = (value) => js(`const b = document.querySelector('#plan-body'); b.value = ${JSON.stringify('')} + ${'`'}${'$'}{value}${'`'}; b.dispatchEvent(new Event('input', { bubbles: true }))`.replace('${value}', value.replaceAll('\n', '\\n')))
  const saveRoot = async (value) => { await typeRoot(value); await press('保存修改', P); await until('已保存', `document.querySelector('#plan-status').textContent.includes('已保存')`) }
  const token = new URL(url).searchParams.get('token')
  const treeId = new URL(url).searchParams.get('tree')
  const api = async (path, body) => (await fetch(new URL('/api/' + path, url), { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })).json()
  const fits = async (name) => {
    const [a, b, right, w] = await js(`const d = document.querySelector('#inspector'); return [d.scrollWidth, d.clientWidth, ${V}.getBoundingClientRect().right, innerWidth]`)
    check(name, a <= b && right <= w, JSON.stringify([a, b, right, w]))
  }

  // 版本的编号、时间、类别另从接口按标识算出，与页面各处的写法逐字比较
  const KIND = { manual: '人工修改', adopted: '采纳模型建议', restored: '恢复', existing: '升级前已有内容', import: '新建时带入', external: '外部或旧版写入' }
  const theTree = async () => (await api('state')).trees.find((t) => t.id === treeId)
  const nodeId = async (title) => { const t = await theTree(); return title ? Object.values(t.nodes).find((n) => n.title === title).id : t.rootId }
  const facts = async (title, chain) => {
    const t = await theTree()
    const { versions: v } = (await api('plan', { action: 'versions', treeId, rootId: t.rootId, nodeId: await nodeId(title), ...(chain ? { chain } : {}) })).result
    const two = (n) => String(n).padStart(2, '0')
    return v.items.map((m, i) => {
      const d = new Date(m.at)
      const time = d.getFullYear() + '/' + two(d.getMonth() + 1) + '/' + two(d.getDate()) + ' ' + two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds())
      const no = '第 ' + ((v.cleared?.count ?? 0) + v.items.length - i) + ' 版'
      return { id: m.id, from: m.from, no, time, kind: KIND[m.kind], full: no + ' · ' + time + ' · ' + KIND[m.kind] }
    })
  }
  /** 列表每一行、两个下拉框和「恢复自」都与接口一致 */
  const sameList = async (label, all) => {
    const seen = await js(`return { rows: [...${V}.querySelectorAll('.his-list > li')].map(e => e.innerText), a: [...${V}.querySelectorAll('.his-pick select')].map(s => [...s.options].slice(1).map(o => [o.value, o.textContent])) }`)
    const rows = seen.rows.length === all.length && all.every((m, i) => seen.rows[i].startsWith(m.no + ' · ' + m.kind) && seen.rows[i].includes(m.time) &&
      (!m.from || seen.rows[i].includes('恢复自 ' + (all.find((x) => x.id === m.from)?.full ?? '已清理的版本'))))
    const want = JSON.stringify(all.map((m) => [m.id, m.full]))
    check(label, rows && seen.a.every((o) => JSON.stringify(o) === want), JSON.stringify([seen, all]))
  }
  const heading = () => js(`return ${V}.querySelector('.ctx-editor strong')?.textContent ?? ''`)
  const sameTitle = async (label, want) => { const got = await heading(); check(label, got === want, got + ' ≠ ' + want) }

  // 主线：打开只读，保存与采纳建版
  await pick('花园灌溉方案')
  await until('主线载入', `document.querySelector('#plan-version').textContent.includes('已保存')`)
  const quiet = JSON.stringify((await state()).storage)
  await openHistory()
  check('没有版本时如实说明，打开不写入', (await text()).includes('还没有版本') && JSON.stringify((await state()).storage) === quiet)
  await saveRoot('# 花园灌溉方案\n\n先看两块空地的水压。')
  await until('第一版', `${V}.querySelector('summary').textContent.includes('1 个')`)
  await openPanel()
  await addSource(C, 'bot-a', 1)
  await submitSource(C)
  await addSource(C, 'bot-b', 2)
  await submitSource(C)
  await press('核对范围')
  await until('核对', `${C}.innerText.includes('合计 5 条')`)
  await js(`[...${C}.querySelectorAll('.mv-checkbox-row')].find(l => l.textContent.includes('仅使用可用部分')).querySelector('input').click()`)
  await js(`document.querySelector('#plan-tools').open = true`)
  await until('执行 Bot 列表', `document.querySelector('#plan-bot').options.length > 1`)
  await js(`const b = document.querySelector('#plan-bot'); b.value = 'bot-x'; b.onchange()`)
  // 有缺口的材料不能标决策，因此清空后走首次生成
  await saveRoot('')
  await fetch(control + '/cited')
  await press('生成完整正文', P)
  await until('候选', `!document.querySelector('#plan-candidate').hidden`)
  await js(`document.querySelector('#plan-preview input[type=checkbox]').click()`)
  await press('采纳并保存正文', P)
  await until('三版', `${V}.querySelector('summary').textContent.includes('3 个')`)
  const body = await js(`return document.querySelector('#plan-body').value`)
  await saveRoot(body.replace('试用滴灌两周', '试用滴灌三周') + '\n\n联系物业确认施工时间。')
  await until('四版', `${V}.querySelector('summary').textContent.includes('4 个')`)
  await idle()
  const listed = await text()
  check('列表含类别、执行 Bot、父版本、变化概要和占用', ['人工修改', '采纳模型建议', '执行 Bot 执行助手', '第一个版本', '第 4 版', '相对上一版', '占用约', '最新版本'].every((t) => listed.includes(t)), listed)
  await js(`${V}.scrollIntoView()`)
  await shot('01-历史列表')

  // 对比：默认只显示变化
  await inItem(0, '与上一版对比')
  await until('对比', `${V}.querySelector('.his-rows')`)
  await idle()
  check('段内改动标出，未变化折叠', await js(`const r = ${V}.querySelector('.his-rows'); return [...r.querySelectorAll('del')].some(e => e.textContent === '两') && [...r.querySelectorAll('ins')].some(e => e.textContent === '三') && r.querySelector('details.his-same') && !r.querySelector('details.his-same').open`), await text())
  check('来源变化写明', (await text()).includes('状态：有依据 → 人工修改，待复核'))
  let all = await facts()
  await sameList('主线列表的编号、时间、类别与接口一致', all)
  await sameTitle('主线对比标题就是所选两版', '对比：' + all[1].full + ' → ' + all[0].full)
  await js(`${V}.querySelector('.ctx-editor').scrollIntoView()`)
  await shot('02-正文对比')
  await js(`const [a, b] = ${V}.querySelectorAll('.his-pick select'); a.value = a.options[a.options.length - 1].value; b.value = b.options[2].value`)
  await press('对比', V + '.querySelector(".his-pick")')
  await until('任意两版', `${V}.querySelector('.his-rows').innerText.includes('依据：')`)
  check('新增段落列出依据的窗、角色和时间', /S1-U3（研究助手 \/ 讨论窗.*用户，2026\/12\/27 17:52）/.test(await text()), await text())
  await js(`${V}.querySelector('.ctx-editor').scrollIntoView()`)
  await shot('03-来源变化')
  await press('关闭对比', V)

  // 恢复：未保存时先提示
  await typeRoot('# 还没保存的文字')
  const before = JSON.stringify((await state()).storage)
  await inItem(1, '恢复…')
  await until('恢复确认', `${V}.innerText.includes('确认恢复')`)
  await idle()
  check('未保存的修改不会被丢掉：说明、停用，可先保存', await js(`const b = [...${V}.querySelectorAll('button')]; return ${V}.innerText.includes('正文有未保存的修改') && b.find(x => x.textContent === '确认恢复').disabled && b.some(x => x.textContent === '先保存修改')`))
  await js(`${V}.querySelector('.ctx-editor').scrollIntoView()`)
  await shot('04-恢复前有未保存修改')
  check('确认前不写入、不发送', JSON.stringify((await state()).storage) === before && (await state()).sent.length === 1)
  await press('先保存修改', V)
  await until('保存后可恢复', `[...${V}.querySelectorAll('button')].some(x => x.textContent === '确认恢复' && !x.disabled)`)
  all = await facts()
  await sameTitle('主线恢复确认写的是所选那一版，保存出新版后也不变', '恢复到：' + all[2].full)
  await sameList('确认框打开时，列表与接口一致', all)
  check('先保存的文字成为一版', (await text()).includes('历史版本 · 5 个'))
  await js(`${V}.querySelector('.ctx-editor').scrollIntoView()`)
  await shot('05-恢复确认')
  await fetch(control + '/edit?chat=000000001&line=1')
  await press('确认恢复', V)
  await until('已恢复', `${V}.innerText.includes('已恢复为新版本')`)
  check('正文换成旧版，依据失效如实标注', await js(`return document.querySelector('#plan-body').value.includes('试用滴灌两周') && ${V}.innerText.includes('段依据已失效')`), await text())
  check('失效逐段标在段落依据里', await js(`const e = ${C}.querySelectorAll('.ctx-evidence')[1]; e.open = true; return [...e.querySelectorAll('.ctx-para')].filter(p => p.textContent.includes('依据已失效')).length === 2`))
  check('恢复记为新版本并写明来源', /恢复\n.*最新版本[\s\S]*恢复自 第 3 版/.test(await text()) && (await text()).includes('6 个'), (await text()).slice(0, 400))
  await sameList('恢复来源与列表中同一版一致', await facts())
  check('恢复不发送', (await state()).sent.length === 1)
  await js(`${C}.querySelectorAll('.ctx-evidence')[1].scrollIntoView()`)
  await shot('06-恢复后依据失效')

  // 另一页改过：旧的确认被拒
  await inItem(3, '恢复…')
  await until('再次确认', `[...${V}.querySelectorAll('button')].some(x => x.textContent === '确认恢复' && !x.disabled)`)
  await idle()
  const rootId = (await api('state')).trees.find((t) => t.id === treeId).rootId
  const doc = (await api('plan', { action: 'read', treeId, rootId })).result.doc
  const asked = (await facts())[3]
  await sameTitle('再次确认写的是所选那一版', '恢复到：' + asked.full)
  await api('plan', { action: 'save', treeId, rootId, revision: doc.revision, markdown: '# 另一页保存的' })
  await sameTitle('主线在别处保存后，标题仍是同一版', '恢复到：' + (await facts()).find((m) => m.id === asked.id).full)
  await press('确认恢复', V)
  await until('被拒', `${V}.querySelector('[role=alert]').textContent.includes('已变化')`)
  check('过期恢复被拒，另一页的正文还在', JSON.stringify((await state()).storage).includes('另一页保存的'))
  await js(`${V}.querySelector('[role=alert]').scrollIntoView({ block: 'center' })`)
  await shot('07-过期恢复被拒')
  await js(`window.confirm = () => true; document.querySelector('#plan-reload').click()`)
  await until('载入另一页', `document.querySelector('#plan-body').value.includes('另一页保存的')`)
  await idle()

  // 清理
  const many = await js(`return ${V}.querySelectorAll('.his-list > li').length`)
  await press('清空旧版本…', V)
  await until('清理确认', `${V}.innerText.includes('不可撤销')`)
  check('清理前写明数量与大小', (await text()).includes('将删除 ' + (many - 1) + ' 个旧版本，约 '), await text())
  await js(`${V}.querySelector('.ctx-editor').scrollIntoView()`)
  await shot('08-清理确认')
  await press('确认删除', V)
  await until('清理完成', `${V}.innerText.includes('已清理 ${many - 1} 个旧版本')`)
  check('清理后保留最新版和正文', (await text()).includes('更早的历史已清理') && await js(`return document.querySelector('#plan-body').value.includes('另一页保存的') && ${V}.querySelectorAll('.his-list > li').length === 1`))

  // 清理之后编号不从 1 开始
  await saveRoot('# 清理后第一次保存')
  await saveRoot('# 清理后第二次保存')
  await until('清理后三版', `${V}.querySelector('summary').textContent.includes('3 个')`)
  await idle()
  all = await facts()
  check('清理后编号接着往下数', all.map((m) => m.no).join() === [many + 2, many + 1, many].map((n) => '第 ' + n + ' 版').join(), all.map((m) => m.no).join())
  await sameList('清理后列表与接口一致', all)
  await inItem(1, '清理更早的…')
  await until('清理更早', `${V}.innerText.includes('不可撤销')`)
  check('清理确认写明保留的正是所选那一版', (await text()).includes('保留「' + all[1].full + '」及之后的版本') && (await text()).includes('将删除 1 个旧版本'), await text())
  await js(`${V}.querySelector('.ctx-editor').scrollIntoView()`)
  await shot('11-清理后再清理更早的')
  await press('取消', V)
  await inItem(2, '恢复…')
  await until('清理后恢复确认', `${V}.innerText.includes('确认恢复')`)
  await idle()
  await sameTitle('清理后恢复确认写的是所选那一版', '恢复到：' + all[2].full)
  await js(`${V}.querySelector('.ctx-editor').scrollIntoView()`)
  await shot('12-清理后恢复确认')
  await press('取消', V)
  await inItem(0, '与当前对比')
  await until('与当前对比', `${V}.querySelector('.his-rows')`)
  await idle()
  await sameTitle('清理后对比标题一致', '对比：' + all[0].full + ' → 当前正文')
  // 列表还没刷新，那一版已被别处清理
  const h = (await api('plan', { action: 'versions', treeId, rootId })).result.versions
  await api('plan', { action: 'clear', treeId, rootId, mode: 'all', count: 2, now: h.now })
  const kept = JSON.stringify((await state()).storage)
  for (const [n, what] of [[2, '恢复…'], [1, '清理更早的…'], [2, '与当前对比']]) {
    // 把旧列表留在页面上，模拟还没刷新
    if (what !== '恢复…') {
      const r = (await api('plan', { action: 'read', treeId, rootId })).result.doc
      for (const [i, t] of ['# 又一版', '# 再一版'].entries()) await api('plan', { action: 'save', treeId, rootId, revision: r.revision + i, markdown: t + what })
      await js(`window.confirm = () => true; document.querySelector('#plan-reload').click()`)
      await until('列表三版', `${V}.querySelector('summary').textContent.includes('3 个')`)
      await idle()
      const x = (await api('plan', { action: 'versions', treeId, rootId })).result.versions
      await api('plan', { action: 'clear', treeId, rootId, mode: 'all', count: x.items.length - 1, now: x.now })
    }
    const quiet = JSON.stringify((await state()).storage)
    await inItem(n, what)
    await until('说明已不在', `${V}.querySelector('[role=alert]').textContent.includes('这个版本已不在')`)
    await idle()
    check('那一版已不在：' + what + ' 停止并说明，不出现确认框', (await heading()) === '' && JSON.stringify((await state()).storage) === quiet, await heading())
    if (what === '恢复…') { check('没有执行任何写入', quiet === kept); check('不残留上一个操作的结果', (await js(`return ${V}.querySelector('[role=status]').textContent`)) === ''); await js(`${V}.querySelector('[role=alert]').scrollIntoView({ block: 'center' })`); await shot('13-版本已不在') }
  }
  await sameList('载入后的列表与接口一致', await facts())

  // 核心记录是另一条链
  for (const [was, now] of [['', '核心一'], ['核心一', '核心二'], ['核心二', '核心三']]) {
    await api('nodes/update', { treeId, nodeId: rootId, patch: { conclusion: now }, base: { conclusion: was } })
    await api('plan', { action: 'settle', treeId, rootId })
  }
  await until('可选核心记录', `!${V}.querySelector('[aria-label="哪一份正文的历史"]').hidden`)
  await js(`const s = ${V}.querySelector('[aria-label="哪一份正文的历史"]'); s.value = 'core'; s.onchange()`)
  await until('核心记录三版', `${V}.querySelector('summary').textContent.includes('3 个') && ${V}.querySelectorAll('.his-list > li').length === 3`)
  await idle()
  const core = await facts('', 'core')
  await sameList('核心记录列表与接口一致', core)
  await inItem(2, '恢复…')
  await until('核心记录恢复确认', `${V}.innerText.includes('确认恢复')`)
  await idle()
  await sameTitle('核心记录恢复确认写的是所选那一版', '恢复到：' + core[2].full)
  await press('确认恢复', V)
  await until('核心记录已恢复', `${V}.innerText.includes('已恢复为新版本')`)
  await idle()
  const after = await facts('', 'core')
  check('核心记录恢复自所选那一版', after[0].from === core[2].id && (await theTree()).nodes[rootId].conclusion === '核心一')
  await sameList('核心记录恢复来源一致', after)
  await inItem(1, '清理更早的…')
  await until('核心记录清理确认', `${V}.innerText.includes('不可撤销')`)
  check('核心记录清理确认一致', (await text()).includes('保留「' + after[1].full + '」'), await text())
  await press('取消', V)

  // 支线窄屏：手改、失焦定稿、键盘恢复
  await size(390, 844)
  await js(`document.querySelector('#btn-toggle-drawer').click()`)
  await sleep(200)
  await pick('滴灌还是喷灌')
  await openHistory()
  const typeNode = (t) => js(`const b = document.querySelector('#insp-conclusion'); b.focus(); b.value = '${t}'; b.dispatchEvent(new Event('input', { bubbles: true }))`)
  await typeNode('先用滴灌')
  await sleep(500)
  await typeNode('先用滴灌，试两周')
  await sleep(500)
  check('输入时已保存但不逐次建版', JSON.stringify((await state()).storage).includes('先用滴灌，试两周') && !JSON.stringify((await state()).storage).includes('mindtree.version.'.padEnd(18)) && (await js(`return ${V}.querySelectorAll('.his-list > li').length`)) === 0)
  await js(`document.querySelector('#insp-conclusion').blur()`)
  await until('失焦定稿', `${V}.querySelector('summary').textContent.includes('1 个')`)
  await typeNode('改用喷灌')
  await sleep(400)
  await pick('旧数据支线')
  await until('旧数据', `!${V}.querySelector('summary').textContent.includes(' 2 个')`)
  await pick('滴灌还是喷灌')
  await openHistory()
  await until('切换节点定稿', `${V}.querySelector('summary').textContent.includes('2 个')`)
  await idle()
  check('控件都有名称', await js(`return [...${V}.querySelectorAll('select,button')].every(e => (e.getAttribute('aria-label') || e.textContent || '').trim())`))
  await js(`[...${item(1)}.querySelectorAll('button')].find(b => b.textContent.includes('恢复…')).focus()`)
  for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}) })
  await until('键盘打开确认', `${V}.innerText.includes('恢复到：')`)
  await idle()
  check('打开后焦点在确认标题上', await js(`return document.activeElement.textContent.startsWith('恢复到：')`))
  all = await facts('滴灌还是喷灌')
  await sameTitle('支线恢复确认写的是所选那一版', '恢复到：' + all[1].full)
  await sameList('支线列表与接口一致', all)
  await js(`${V}.querySelector('.ctx-editor').scrollIntoView()`)
  await fits('窄屏恢复确认无横向溢出')
  await shot('09-恢复确认（窄屏）')
  // 确认框开着，另一页又定稿了一版
  const branch = await nodeId('滴灌还是喷灌')
  await api('nodes/update', { treeId, nodeId: branch, patch: { conclusion: '另一页写的' }, base: { conclusion: '改用喷灌' } })
  await api('plan', { action: 'settle', treeId, rootId, nodeId: branch })
  await until('提示有变化', `${V}.querySelector('[role=status]').textContent.includes('有变化')`)
  const later = await facts('滴灌还是喷灌')
  check('打开期间确实多了一版', later.length === 3 && later[2].id === all[1].id)
  await sameTitle('确认框打开期间列表变化，标题仍是同一版', '恢复到：' + later[2].full)
  await press('取消', V)
  await until('取消后载入新列表', `${V}.querySelectorAll('.his-list > li').length === 3`)
  await sameList('取消后列表已是最新', later)
  await inItem(2, '恢复…')
  await until('重新确认', `${V}.innerText.includes('确认恢复')`)
  await idle()
  await sameTitle('重新确认仍是同一版', '恢复到：' + later[2].full)
  await press('确认恢复', V)
  await until('支线已恢复', `document.querySelector('#insp-conclusion').value === '先用滴灌，试两周'`)
  await idle()
  await sameList('支线恢复来源与列表一致', await facts('滴灌还是喷灌'))
  await js(`${V}.scrollIntoView()`)
  await fits('窄屏历史列表无横向溢出')
  await shot('10-历史列表（窄屏）')
  check('历史里没有聊天原文、提示词或 JSON', !/先看两块空地的灌溉方式|MINDTREE|\{"/.test(await text()))
  check('存储不含聊天正文', !/先看两块空地的灌溉方式|确认先试滴灌两周/.test(JSON.stringify((await state()).storage)))
  check('页面无脚本错误', errors.length === 0, errors.join('\n'))
  ws.close()
} finally {
  for (const child of children) child.kill()
  await sleep(300)
  await rm(profile, { recursive: true, force: true, maxRetries: 5 })
}
console.log(failed ? '失败 ' + failed + ' 项' : '全部通过')
process.exit(failed ? 1 : 0)
