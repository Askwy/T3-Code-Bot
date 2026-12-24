import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { pilotDemo } from '../src/pilot-demo.mjs'

// Minimal text-only WebView for the focus / disconnect protocol. The production
// HTML runs unchanged. No user JS, native window, network or timers are required.
class Element {
  constructor() {
    this.nodes = []
    this.style = { setProperty() {} }
    this.classList = { add() {}, remove() {}, toggle() {} }
  }
  append(...children) { this.nodes.push(...children) }
  add(option) { this.nodes.push(option) }
  replaceChildren(...children) { this.nodes = children }
  setAttribute() {}
  get textContent() { return this.nodes.map(n => n instanceof Element ? n.textContent : n).join(' ') }
  set textContent(value) { this.nodes = [value] }
}
function fakeWindow() {
  const nodes = new Map()
  const get = name => {
    if (!nodes.has(name)) nodes.set(name, new Element())
    return nodes.get(name)
  }
  get('initial').textContent = '{"live":true}'
  let message
  let sent
  const webview = {
    addEventListener(_, handler) { message = handler },
    postMessage(value) { if (value.startsWith('{')) sent = JSON.parse(value) },
  }
  const html = readFileSync(new URL('../panel/view.html', import.meta.url), 'utf8')
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1]
  runInNewContext(script, {
    document: { getElementById: get, documentElement: new Element(),
      createElement: () => new Element(), createElementNS: () => new Element() },
    window: { chrome: { webview }, addEventListener() {} },
    Option: class {}, ResizeObserver: class { observe() {} }, setInterval() {},
  }, { timeout: 2000 })
  return {
    focus: key => message({ data: JSON.stringify({ type: 'focus', root: key, project: key, projectId: key }) }),
    emit: (data, sequence = sent.sequence) => message({ data: { sequence, ...data } }),
    text: () => ['toolbar', 'warning', 'tasks', 'work'].map(id => get(id).textContent).join('\n'),
    seq: () => sent.sequence,
  }
}
function project(key) {
  const data = pilotDemo()
  data.selected = key
  data.projects = [{ id: key, name: key + ' 工程' }]
  data.tasks[0].goal = key + ' 访问范围内的目标'
  data.tasks[0].bot.attempts[0].live = { state: 'running', model: 'test-only', checkedAt: new Date().toISOString() }
  return data
}

test('B08 · 当前工程断线隐藏过期实时状态，重连后即使内容未变也恢复', () => {
  const w = fakeWindow()
  w.focus('甲')
  const data = project('甲')
  w.emit({ data })
  assert.match(w.text(), /T3 · 运行中/)
  w.emit({ error: '本机错误详情不应显示' })
  assert.match(w.text(), /甲 访问范围内的目标/)
  assert.match(w.text(), /状态未知.*上次核实/)
  assert.doesNotMatch(w.text(), /实时同步|T3 · 运行中|本机错误详情/)
  w.emit({ data })
  assert.match(w.text(), /实时同步/)
  assert.match(w.text(), /T3 · 运行中/)
})

test('切换工程先清空旧视图，新工程断线时旧标题和迟到消息都不应重现', () => {
  const w = fakeWindow()
  w.focus('甲')
  const a = project('甲')
  w.emit({ data: a })
  const first = w.seq()
  assert.match(w.text(), /甲 访问范围内的目标/)
  w.focus('乙')
  assert.doesNotMatch(w.text(), /甲 工程|甲 访问范围|实时同步/)
  w.emit({ error: '临时不可达' })
  w.emit({ data: a }, first)
  assert.doesNotMatch(w.text(), /甲 工程|甲 访问范围|实时同步/)
  assert.match(w.text(), /连接中断/)
  w.emit({ data: project('乙') })
  assert.match(w.text(), /乙 访问范围内的目标/)
  assert.doesNotMatch(w.text(), /甲 访问范围/)
})
