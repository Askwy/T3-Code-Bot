import assert from 'node:assert/strict'
import { test } from 'node:test'
import path from 'node:path'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { openStore } from '../src/store.mjs'
import { change, start, status } from '../src/queue.mjs'
import { identify, changeBlock } from '../src/projects.mjs'
import { board } from '../src/board.mjs'
import { snapshot } from '../src/panel.mjs'

const report = {
  stage: '联调',
  agents: [
    { id: 'ui', role: '前端', work: '已接通接口', state: 'done' },
    { id: 'api', role: '后端', work: '检查分页', state: 'active', threadId: 'child-1' },
    { id: 'check', role: '独立审查', work: '复核验收条件', state: 'planned' },
  ],
  handoff: { to: 'check', when: '联调通过后', task: '复核导出数据' },
}
const checkpoint = { done: ['接口'], pending: ['空数据'], locations: ['src'], next: '测试边界' }
const finish = { stopped: true, result: '已验收', verified: ['核对导出表格成功'] }

function fixture(t) {
  const db = openStore(':memory:')
  t.after(() => db.close())
  const root = path.resolve('example-panel')
  const site = { root, identity: JSON.stringify(['local', 'panel']), repository: null }
  const { tag } = identify(db, site)
  const add = (owner, goal, extra = {}) => start(db, tag, owner, { goal, ...extra }, [root])
  const update = (id, action, input, owner = 'controller') => change(db, tag, owner, id, action, input)
  const view = () => board(db, { selected: tag })
  return { db, root, tag, add, update, view }
}

test('只有首次成功登记的需求触发打开面板，排队也定位，重试与历史回放不重复打开', t => {
  const { add, update, view } = fixture(t)
  const first = add('controller', '导出', { key: 'export' })
  assert.equal(first.isNew, true)
  assert.equal(add('controller', '导出', { key: 'export' }).isNew, false)
  const second = add('other', '兼容检查')
  assert.equal(second.state, 'queued')
  assert.equal(second.isNew, true)
  assert.equal(add('other', '兼容检查').isNew, false)
  assert.throws(() => add('third', '无效分工', { report: { stage: '' } }), /阶段/)
  assert.equal(view().data.tasks.length, 2)
  update(first.id, 'finish', finish)
  const replay = add('controller', '导出', { key: 'export' })
  assert.equal(replay.state, 'completed')
  assert.equal(replay.isNew, false)
  assert.equal(add('other', '兼容检查').isNew, false)
})

test('分工与下一步同步展示，交接可以给多人，核对线程时不把原始标识发给界面', t => {
  const { add, update, view } = fixture(t)
  const job = add('controller', '导出', { report })
  const { data, links } = view()
  assert.deepEqual(data.tasks[0].agents.map(agent => agent.id), ['main','ui','api','check'])
  assert.deepEqual(data.tasks[0].owners, ['后端'])
  assert.deepEqual(data.tasks[0].next.to, ['check'])
  assert.equal(links.find(item => item.agent === 'api').parent, 'controller')
  assert.equal(JSON.stringify(data).includes('child-1'), false)
  update(job.id, 'report', { ...report, handoff: { to: ['check', 'main'], task: '联合确认' } })
  assert.deepEqual(view().data.tasks[0].next.to, ['check', 'main'])
  update(job.id, 'checkpoint', checkpoint)
  assert.deepEqual(view().data.tasks[0].next, { to: [], task: '测试边界', when: null })
  update(job.id, 'checkpoint', { ...checkpoint, report })
  assert.deepEqual(view().data.tasks[0].next.to, ['check'])
})

test('等待、恢复、交付和排队晋级随同写入权原子切换', t => {
  const { add, update, view } = fixture(t)
  const first = add('controller', '导出', { report })
  const second = add('another', '合并')
  assert.equal(view().data.tasks[1].stage, '等待写入权')
  assert.throws(() => update(second.id, 'report', report, 'another'), /排队/)
  update(first.id, 'hold', { reason: '确认范围' })
  assert.deepEqual(view().data.tasks[0].next.to, ['user'])
  assert.equal(view().data.tasks[0].next.task, '确认范围')
  update(first.id, 'resume', { checked: '已确认' })
  assert.deepEqual(view().data.tasks[0].next.to, ['check'])
  update(first.id, 'finish', finish)
  const [active, closed] = view().data.tasks
  assert.equal(active.id, second.id)
  assert.equal(active.state, 'active')
  assert.equal(active.timeline[0].action, 'grant')
  assert.equal(closed.next, null)
  assert.equal(closed.state, 'completed')
  assert.ok(closed.agents.every(item => ['done','stopped'].includes(item.state)))
  assert.deepEqual(closed.timeline.map(event => event.action), ['finish', 'resume', 'hold', 'start'])
  update(second.id, 'cancel', { stopped: true, reason: '结束' }, 'another')
  assert.equal(view().data.tasks.find(row => row.id === second.id).next, null)
})

test('拒绝过期版本、越权与无效分工，移交后清除旧主控的下一步安排', t => {
  const { add, update, view, db, tag } = fixture(t)
  const job = add('controller', '导出', { report })
  assert.throws(() => update(job.id, 'report', report, 'someone'), /主控/)
  assert.throws(() => update(job.id, 'report', { ...report, revision: 0 }), /revision/)
  assert.throws(() => update(job.id, 'report', { ...report, agents: [...report.agents,report.agents[0]] }), /重复/)
  assert.throws(() => update(job.id, 'report', { ...report, agents: [] }), /接手人/)
  assert.equal(status(db, tag, 'controller', job.id).revision, job.revision)
  assert.equal(view().data.tasks[0].timeline.length, 1)
  update(job.id, 'takeover', { stopped: true, checked: '已核实', revision: job.revision }, 'new')
  const jobAfter = view().data.tasks[0]
  assert.deepEqual(jobAfter.next.to, [])
  assert.deepEqual(jobAfter.agents.map(item=>item.id), ['main'])
})

test('快照只带当前项目，不执行用户内容，不包含其他项目和本机目录', t => {
  const { db, root, add, view } = fixture(t)
  const other = identify(db, { root: root + '-secret', identity: null, repository: null })
  start(db, other.tag, 'other', { goal: '不该出现在这里的需求' }, [other.root])
  add('controller', '</script><script>throw 1</script>')
  const content = snapshot(view().data)
  assert.ok(!content.includes('<script>throw 1'))
  assert.ok(!content.includes('example-panel-secret'))
  assert.ok(!content.includes('不该出现在这里的需求'))
  const payload = JSON.parse(content.match(/id="initial">([\s\S]+?)<\/script>/)[1])
  assert.equal(payload.data.projects.length, 1)
  assert.equal(payload.data.projects[0].path, undefined)
  assert.equal(payload.data.tasks[0].goal, '</script><script>throw 1</script>')
})

test('同名同目录项目可独立选择，模糊或无匹配的快照不能误用其他任务', t => {
  const { db, root, add, tag } = fixture(t)
  add('controller', '第一项工作')
  const second = identify(db, { root, identity: JSON.stringify(['local','another']), repository: null },
    { separate: true })
  const first = board(db, { root, projectId: 'panel', exportOnly: true }).data
  assert.equal(first.selected, tag)
  assert.notEqual(first.projects[0].name, first.projects[1].name)
  assert.equal(board(db, { selected: second.tag }).data.tasks.length, 0)
  assert.throws(() => board(db, { root, exportOnly: true }), /无法确定/)
  assert.throws(() => board(db, { root: root + '-unrelated', exportOnly: true }), /无法确定/)
})

test('旧项目入口可以安全升级和移除，一级数据库升级后保留原进度', t => {
  const legacy = changeBlock('原始内容', true).replace(/首次分工、阶段变化.*\n/, '')
  assert.equal(changeBlock(legacy, false), '原始内容')
  assert.match(changeBlock(legacy, true), /dynamic-dev report/)
  const base = realpathSync.native(tmpdir())
  const temp = mkdtempSync(path.join(base, 'panel-v1-'))
  t.after(() => {
    assert.equal(path.dirname(realpathSync.native(temp)), base)
    assert.equal(realpathSync.native(temp), temp)
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
  })
  const original = openStore(temp)
  const { tag } = identify(original, { root: temp, identity: null, repository: null })
  const job = start(original, tag, 'actor', { goal: '既有需求' }, [temp])
  change(original, tag, 'actor', job.id, 'checkpoint', checkpoint)
  original.exec('DROP TABLE activity; DROP INDEX requests_history; PRAGMA user_version=1')
  original.close()
  const upgraded = openStore(temp)
  try {
    const before = board(upgraded).data.tasks[0]
    assert.deepEqual(before.progress, checkpoint)
    assert.equal(before.next.task, checkpoint.next)
    change(upgraded, tag, 'actor', job.id, 'report', report)
    assert.equal(board(upgraded).data.tasks[0].stage, '联调')
  } finally {
    upgraded.close()
  }
})
