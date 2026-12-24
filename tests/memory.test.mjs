import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { openStore } from '../src/store.mjs'
import { changeBlock, identify, setOverview } from '../src/projects.mjs'
import { start } from '../src/queue.mjs'
import { find, index, learn, lesson, updateLesson } from '../src/memory.mjs'

const example = {
  title: '内部场景合并', tags: ['场景', '冲突'],
  conditions: '关卡 A 和 B 同时重排了相同的节点',
  practice: '让负责场景的编码者统一整合', evidence: '手工还原了项目 A 的节点',
  source: 'project-A/issue-1',
  portable: { conditions: '多名智能体同时改写同一资源', practice: '错开资源编辑，独立部分并行' },
}
const assessment = {
  source: 'case-2', useful: true, qualityHeld: true,
  outcome: '冲突从 2 次降为 0 次', missed: '回归检查通过', rework: '未返工',
}

function setup(t) {
  const db = openStore(':memory:')
  t.after(() => db.close())
  const root = path.resolve('project')
  const site = { root, identity: 'env/project-A', repository: null }
  const a = identify(db, site)
  const b = identify(db, { ...site, root: root + '-other', identity: 'env/project-B' })
  return { db, site, a, b }
}

test('不同项目只看到明确提炼的条件和做法，来源、索引、历史和本地内容均隔离', t => {
  const { db, a, b } = setup(t)
  const first = learn(db, a.tag, example)
  const own = learn(db, a.tag, { ...example, title: '本机资源', portable: null })
  assert.equal(first.state, 'candidate')
  assert.equal(learn(db, a.tag, example).id, first.id)
  assert.equal(index(db, a.tag).items.length, 2)
  assert.equal(find(db, a.tag, '场景').length, 2)
  assert.equal(find(db, b.tag, '场景').length, 0)
  assert.deepEqual(find(db, b.tag, '资源', true), [example.portable])
  assert.deepEqual(find(db, b.tag, '内部', true), [])
  assert.deepEqual(index(db, b.tag).items, [])
  assert.throws(() => lesson(db, b.tag, first.id), /找不到/)
  assert.throws(() => updateLesson(db, b.tag, own.id, 'retire', { revision: 1, reason: '越界' }), /找不到/)
})

test('经验由后续证据验证，反例可收窄范围，停用后不再召回，仍可追溯', t => {
  const { db, a, b } = setup(t)
  const row = learn(db, a.tag, example)
  const edit = (revision, action, input) => updateLesson(db, a.tag, row.id, action, { revision, ...input })
  assert.throws(() => edit(1, 'assess', { ...assessment, source: example.source }), /重复记录/)
  assert.equal(edit(1, 'assess', { ...assessment, qualityHeld: false }).state, 'candidate')
  assert.throws(() => edit(2, 'assess', assessment), /重复记录/)
  assert.equal(edit(2, 'assess', { ...assessment, source: 'case-3' }).state, 'preferred')
  assert.throws(() => edit(2, 'retire', { reason: '旧版本' }), /revision/)
  const revised = edit(3, 'revise', { conditions: '仅限场景 A', reason: '场景 B 已拆分' })
  assert.equal(revised.state, 'candidate')
  assert.deepEqual(find(db, b.tag, '资源', true), [])
  assert.equal(edit(4, 'retire', { reason: '所有场景均已拆分' }).state, 'retired')
  assert.equal(find(db, a.tag, '场景').length, 0)
  assert.equal(index(db, a.tag).items.length, 0)
  assert.deepEqual(lesson(db, a.tag, row.id).events.map(e => e.event), ['learn', 'assess', 'assess', 'revise', 'retire'])
})

test('多个工作目录共用项目身份，新登记不隐式继承旧经验，移交前核对未结束工作', t => {
  const { db, site, a } = setup(t)
  setOverview(db, a, '原项目的概况')
  const checkout = identify(db, { ...site, root: site.root + '-checkout' })
  assert.equal(checkout.tag, a.tag)
  assert.equal(checkout.overview, '原项目的概况')
  const changed = { ...site, identity: 'env/a-new-id' }
  assert.throws(() => identify(db, changed), /新的 T3 登记/)
  const rebound = identify(db, changed, { reuse: a.tag })
  assert.equal(rebound.tag, a.tag)
  assert.equal(rebound.overview, '原项目的概况')
  const separate = identify(db, site, { separate: true })
  assert.notEqual(separate.tag, rebound.tag)
  assert.equal(separate.overview, '')
  start(db, a.tag, 'owner', { goal: '在做的工作' }, [site.root])
  assert.throws(() => identify(db, { ...site, identity: 'another' }, { reuse: a.tag }), /未结束/)
  assert.throws(() => identify(db, { ...site, identity: null }), /多个项目标签/)
})

test('项目指令可重复接入和精确还原，保护后来修改的内容', () => {
  for (const source of ['', '原文', '团队规范\n', '\uFEFF标题\r\n无结尾换行']) {
    const enabled = changeBlock(source, true)
    assert.equal(changeBlock(enabled, true), enabled)
    assert.equal(changeBlock(enabled, false), source)
    assert.throws(() => changeBlock(enabled + enabled, false), /不完整或重复/)
    assert.throws(() => changeBlock(enabled.replace('动态开发协作', '我的定制内容'), false), /已经被编辑/)
  }
  const created = changeBlock('', true, true)
  assert.equal(changeBlock(created, false), null)
  assert.equal(changeBlock(created + '后来加入的指令', false), '后来加入的指令')
})
