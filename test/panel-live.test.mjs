import assert from 'node:assert/strict'
import { setImmediate as flush } from 'node:timers/promises'
import test from 'node:test'
import { createPanelLive } from '../src/panel-live.mjs'

const start = Date.parse('2026-01-01T00:00:00Z')
const iso = ms => new Date(start + ms).toISOString()
const unknown = (checkedAt = null) => ({ state: 'unavailable', model: null, checkedAt })
const live = (time, state = 'running', model = 'model-a') => ({ state, model, checkedAt: iso(time) })
const owner = { request: 'job', agent: 'main', threadId: 'PRIVATE-thread',
  parent: null, projectId: 'PRIVATE-project' }
const worker = { ...owner, attemptId: 'call', agent: undefined }
const snapshot = (selected = 'current') => ({
  selected,
  tasks: [{ id: 'job', state: 'active', agents: [{ id: 'main', state: 'active' }],
    bot: { attempts: [{ id: 'call', state: 'unknown', actual: null, cost: null }] } }],
})

function fixture() {
  let time = start
  const calls = []
  const render = createPanelLive({
    now: () => time,
    readThread(...args) {
      const result = Promise.withResolvers()
      calls.push({ ...result, args })
      return result.promise
    },
  })
  return {
    calls,
    at(ms) { time = start + ms },
    show(links = [owner, worker], selected) { return render(snapshot(selected), links).tasks[0] },
  }
}

test('B08 · 冷启动、过期、失败和重连只改变 live，保留最后成功时间', async () => {
  const { show, at, calls } = fixture()
  const first = show()
  assert.deepEqual(first.agents[0].live, unknown())
  assert.deepEqual(first.bot.attempts[0].live, unknown())
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args, [owner.threadId, owner.projectId, owner.parent])
  at(25)
  calls[0].resolve({ state: 'running', model: 'model-a', threadId: owner.threadId, raw: 'PRIVATE-secret' })
  await flush()
  assert.deepEqual(first.agents[0].live, unknown(), '异步响应不能直接改写已输出的快照')
  const current = show()
  assert.deepEqual(current.agents[0].live, live(25))
  assert.deepEqual(current.bot.attempts[0].live, live(25))
  assert.doesNotMatch(JSON.stringify(current), /PRIVATE/)
  current.agents[0].live.model = 'edited'
  assert.deepEqual(show().agents[0].live, live(25))

  at(12024)
  assert.deepEqual(show().agents[0].live, live(25))
  assert.equal(calls.length, 1)
  at(12025)
  assert.deepEqual(show().bot.attempts[0].live, unknown(iso(25)))
  for (let i = 0; i < 25; i++) show()
  assert.equal(calls.length, 2)
  calls[1].reject(new Error('PRIVATE-host-message'))
  await flush()
  const down = show()
  assert.deepEqual(down.agents[0].live, unknown(iso(25)))
  assert.deepEqual(down.bot.attempts[0].live, unknown(iso(25)))
  assert.doesNotMatch(JSON.stringify(down), /PRIVATE|model-a/)

  at(24025)
  show()
  calls[2].resolve(null)
  await flush()
  assert.deepEqual(show().agents[0].live, unknown(iso(25)))

  at(36025)
  show()
  calls[3].resolve({ state: 'completed', model: 'model-b' })
  await flush()
  const back = show()
  assert.deepEqual(back.bot.attempts[0], {
    id: 'call', state: 'unknown', actual: null, cost: null, live: live(36025, 'completed', 'model-b'),
  })
  assert.equal(back.agents[0].state, 'active')
  assert.equal(back.state, 'active')
})

test('交接和相同线程的新尝试不继承旧请求的结果，离开后返回也不能接回迟到答复', async () => {
  const { calls, at, show } = fixture()
  show([owner])
  show([])
  show([worker])
  calls[0].resolve({ state: 'completed', model: 'PRIVATE-old' })
  await flush()
  assert.deepEqual(show([worker]).bot.attempts[0].live, unknown())
  assert.equal(calls.length, 2)
  at(1)
  calls[1].resolve({ state: 'waiting', model: null })
  await flush()
  const both = show()
  assert.deepEqual(both.agents[0].live, unknown())
  assert.deepEqual(both.bot.attempts[0].live, live(1, 'waiting', null))
  assert.equal(calls.length, 3)
  show([])
  show([owner])
  calls[2].reject(new Error('PRIVATE'))
  await flush()
  assert.equal(calls.length, 4)
  assert.deepEqual(show([owner]).agents[0].live, unknown())
})

test('无宿主项目编号的不同项目、父线程和子线程均单独核对', async () => {
  const { show, calls, at } = fixture()
  let link = { ...owner, projectId: null }
  let project = 'one'
  for (const [n, patch, selected] of [
    [0, {}, 'one'], [1, {}, 'two'], [2, { parent: 'PRIVATE-parent' }, 'two'],
    [3, { projectId: 'PRIVATE-new' }, 'two'], [4, { threadId: 'PRIVATE-next' }, 'two'],
  ]) {
    link = { ...link, ...patch }
    project = selected
    at(n)
    assert.deepEqual(show([link], project).agents[0].live, unknown())
    assert.deepEqual(calls[n].args, [link.threadId, link.projectId, link.parent])
    calls[n].resolve({ state: 'idle', model: null })
    await flush()
    assert.deepEqual(show([link], project).agents[0].live, live(n, 'idle', null))
  }
})

test('相同绑定只读一次，慢调用不阻塞独立队列，撤销的排队项不再查询', async () => {
  const { show, calls } = fixture()
  const link = { ...worker, threadId: 'PRIVATE-B' }
  const other = { ...owner, threadId: 'PRIVATE-C' }
  show([owner, owner, link])
  assert.equal(calls.length, 2)
  show([other, link])
  assert.equal(calls.length, 2)
  calls[1].resolve({ state: 'waiting' })
  await flush()
  assert.equal(calls.length, 3)
  assert.equal(calls[2].args[0], other.threadId)
  show([owner, worker])
  show([])
  calls[0].resolve({ state: 'running', model: 'PRIVATE-old' })
  calls[2].resolve({ state: 'running', model: 'PRIVATE-other' })
  await flush()
  assert.equal(calls.length, 3)
  assert.deepEqual(show().agents[0].live, unknown())
})

test('未知状态、错项目、异常内容与同步抛错均按不可用处理，不能带出标识或日志', async () => {
  for (const value of [
    {}, null, 'running', { state: 'PRIVATE-error', model: 'PRIVATE-m' },
    { state: 'completed', projectId: 'PRIVATE-wrong-project' },
    { state: 'waiting', threadId: 'PRIVATE-wrong-thread' },
    { state: 'running', parentThreadId: 'PRIVATE-wrong-parent' },
    { state: 'running', model: 'PRIVATE-message\nlog' },
    { state: 'idle', error: 'PRIVATE-error' },
    { get state() { throw new Error('PRIVATE-getter') } },
    () => { throw new Error('PRIVATE-sync') },
  ]) {
    const render = createPanelLive({ readThread: () => typeof value === 'function' ? value() : value })
    const active = { ...owner, parent: 'PRIVATE-parent' }
    render(snapshot(), [active])
    await flush()
    const data = render(snapshot(), [active])
    assert.deepEqual(data.tasks[0].agents[0].live, unknown())
    assert.doesNotMatch(JSON.stringify(data), /PRIVATE/)
  }
})

test('耗时超过观测周期的读回不能刷新可信时间，未绑定实体无需查询', async () => {
  const { show, at, calls } = fixture()
  const none = show([{ ...owner, agent: 'unrelated' }, { ...worker, request: 'unrelated' }])
  assert.equal(calls.length, 0)
  assert.ok(!Object.hasOwn(none.agents[0], 'live'))
  show()
  at(12005)
  calls[0].resolve({ state: 'completed', model: 'PRIVATE-stale' })
  await flush()
  const data = show()
  assert.deepEqual(data.agents[0].live, unknown())
  assert.doesNotMatch(JSON.stringify(data), /PRIVATE/)
})

test('慢速失败队列公平排空，桌面不再读取时不会无限查询', async () => {
  let time = start
  const calls = []
  const render = createPanelLive({
    concurrency: 1, ttl: 10, now: () => time,
    readThread(id) {
      const call = Promise.withResolvers()
      calls.push({ id, ...call })
      return call.promise
    },
  })
  const links = [0, 1, 2, 3].map(i => ({ ...owner, agent: String(i), threadId: 'PRIVATE-' + i }))
  function read() {
    const data = snapshot()
    data.tasks[0].agents = links.map(row => ({ id: row.agent }))
    return render(data, links).tasks[0].agents
  }
  read()
  for (let i = 0; i < links.length; i++) {
    assert.equal(calls.length, i + 1)
    assert.equal(calls[i].id, links[i].threadId)
    time += 6
    calls[i].reject(new Error('PRIVATE-failure'))
    await flush()
  }
  assert.equal(calls.length, 4, '只有下一次桌面读取才能触发重查')
  assert.ok(read().every(item => item.live.state === 'unavailable'))
  assert.equal(calls[4].id, links[0].threadId)
  calls[4].resolve({ state: 'running', model: 'model-a' })
  await flush()
  assert.equal(calls[5].id, links[1].threadId)
  assert.deepEqual(read()[0].live, live(24))
  calls[5].resolve(null)
  await flush()
  assert.equal(calls.length, 6)
})

test('同一线程复用角色、需求或尝试标识时不继承旧观测', async () => {
  const render = createPanelLive({ readThread: () => ({ state: 'running', model: 'model-a' }), now: () => start })
  const data = snapshot()
  const job = data.tasks[0]
  const agent = job.agents[0]
  agent.role = '编码'
  const refresh = () => render(data, [{ ...owner, request: job.id }])
  refresh()
  await flush()
  refresh()
  assert.deepEqual(agent.live, live(0))
  agent.role = '审查'
  refresh()
  assert.deepEqual(agent.live, unknown())
  await flush()
  refresh()
  assert.deepEqual(agent.live, live(0))
  job.id = 'another'
  refresh()
  assert.deepEqual(agent.live, unknown())
  await flush()
  render(data, [{ ...worker, request: job.id }])
  assert.ok(!Object.hasOwn(agent, 'live'))
  assert.deepEqual(job.bot.attempts[0].live, unknown())
})

test('跨项目切换期间的迟到结果不得冒充新项目状态', async () => {
  const { calls, show } = fixture()
  show([owner], 'old')
  show([owner], 'new')
  assert.equal(calls.length, 2)
  calls[1].resolve({ state: 'starting', model: 'new-model' })
  await flush()
  const latest = live(0, 'starting', 'new-model')
  assert.deepEqual(show([owner], 'new').agents[0].live, latest)
  calls[0].resolve({ state: 'completed', model: 'PRIVATE-model' })
  await flush()
  assert.deepEqual(show([owner], 'new').agents[0].live, latest)
  assert.deepEqual(show([owner], 'old').agents[0].live, unknown())
})

test('私有型号字段、不合法绑定和访问器都不会泄露到界面', async () => {
  let lookups = 0
  for (const value of [
    { state: 'waiting', model: owner.threadId }, { state: 'waiting', model: 'PRIVATE token=abc' },
    { state: 'idle', model: 'D:\\PRIVATE\\model' }, { state: 'running', model: 'thread:PRIVATE' },
    { get state() { lookups++; return 'running' } }, { state: 'idle', get model() { lookups++; return 'PRIVATE' } },
  ]) {
    const render = createPanelLive({ readThread: () => value })
    render(snapshot(), [owner])
    await flush()
    const result = render(snapshot(), [owner])
    assert.deepEqual(result.tasks[0].agents[0].live, unknown())
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
  }
  assert.equal(lookups, 0)
  const { calls, show } = fixture()
  show([{ ...owner, threadId: '' }, { ...owner, attemptId: 'call' }])
  assert.equal(calls.length, 0)
})

test('离线恢复参数拒绝无效时钟、探测器、并发和缓存周期', () => {
  for (const invalid of [{ readThread: null }, { now: 1 }, { ttl: -1 }, { ttl: 0 }, { concurrency: 1.5 }]) {
    assert.throws(() => createPanelLive({ readThread: () => null, ...invalid }), TypeError)
  }
})
