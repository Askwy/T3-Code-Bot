import assert from 'node:assert/strict'
import test from 'node:test'
import { formatPreview } from '../src/format.mjs'

function sample() {
  const selected = { instanceId: 'alpha', model: 'family/v2', options: { debug: 'private-field' } }
  const candidates = [selected, { instanceId: 'other', model: 'alternative' }]
  const common = { status: 'planned', scope: 'default', access: 'unknown', selected, candidates }
  return {
    status: 'planned', preview: true, executed: false, environmentId: 'local', example: false,
    roles: {
      review: { ...common, role: 'review', origin: 'alias', scope: 'request',
        access: 'summary', independent: true, reason: '审查须独立。', code: 'NEXT_ASSIGNMENT' },
      implement: { ...common, role: 'implement', origin: 'projectDefault', scope: 'project',
        access: 'project', reason: '下一次派工使用。', code: 'NEXT_ASSIGNMENT' },
      lead: { ...common, role: 'lead', origin: 'currentThread', reason: '无需换模。', code: 'LEAD_CURRENT' },
    },
    notices: ['不向外部发送工程资料。', '预算待确认。'],
  }
}

test('小写 bot 标题和只读承诺优先，角色按固定顺序显示', () => {
  const data = sample()
  const before = structuredClone(data)
  const output = formatPreview(data)
  assert.match(output, /^bot .*只读预览/u)
  for (const part of [
    '环境', 'local', '实际运行待验证', '未派工', '未修改配置',
    '主控', '编码', '审查', '当前线程', '项目默认', '模型别名', '本次任务',
    '默认规则', '当前项目', '摘要', '项目资料', '资料范围待核实',
    'alpha', 'family/v2', '无需换模。', '下一次派工使用。', '审查须独立。',
    ...data.notices,
  ]) assert.ok(output.includes(part), part)
  assert.ok(output.indexOf('主控') < output.indexOf('编码'))
  assert.ok(output.indexOf('编码') < output.indexOf('审查'))
  assert.equal(output.match(/2 个候选/g)?.length, 3)
  assert.doesNotMatch(output, /alternative|示例数据|private-field|[：；\x1b]|\n$/u)
  assert.deepEqual(data, before)
  assert.equal(formatPreview(data), output)
})

test('示例数据不得被误读为真实配置，明确列出选择来源与可接触资料', () => {
  const data = sample()
  data.example = true
  data.notices = []
  Object.assign(data.roles.lead, { scope: 'thread', origin: 'explicit' })
  Object.assign(data.roles.review, { scope: 'global', origin: 'selected', access: 'none' })
  const output = formatPreview(data)
  assert.match(output, /示例数据.*真实/u)
  for (const part of ['直接指定', '当前线程', '全局', '用户所选', '禁止传递资料']) {
    assert.ok(output.includes(part), part)
  }
})

test('待选择时以实例和模型区分同名候选，限制长目录展示并标注其余数量', () => {
  const data = sample()
  data.status = 'needs_input'
  Object.assign(data.roles.review, {
    status: 'needs_input', selected: null, reason: '请指定审查模型。', code: 'SELECTION_REQUIRED',
    candidates: Array.from({ length: 8 }, (_, i) => ({ instanceId: 'provider-' + i, model: 'same-model' })),
  })
  const output = formatPreview(data)
  assert.match(output, /待选择/u)
  assert.match(output, /请指定审查模型。/u)
  assert.match(output, /8 个候选/u)
  for (let i = 0; i < 5; i++) assert.ok(output.includes('provider-' + i))
  assert.doesNotMatch(output, /provider-[567]/)
  assert.equal(output.match(/same-model/g)?.length, 5)
  assert.match(output, /另有 3 个/u)
})

test('冲突时展示阻塞原因，不展示未通过核对的选择或原始输入', () => {
  const data = sample()
  data.status = 'blocked'
  data.metadata = { token: 'private-field' }
  data.roles.extra = { origin: 'private-field' }
  Object.assign(data.roles.review, {
    status: 'blocked', reason: '该实例已停用。', code: 'INSTANCE_DISABLED',
    selected: { instanceId: 'private-field', model: 'private-field' },
    candidates: [{ instanceId: 'only-choice', model: 'safe', debug: 'private-field' }],
  })
  const output = formatPreview(data)
  assert.match(output, /阻塞/u)
  assert.match(output, /该实例已停用。/u)
  assert.match(output, /only-choice/u)
  assert.doesNotMatch(output, /private-field/)
  data.roles.review.candidates = []
  assert.match(formatPreview(data), /暂无候选/u)
})

test('拒绝非预览数据、换行和控制字符，错误不含原始输入', () => {
  for (const modify of [
    data => { data.preview = false },
    data => { data.executed = true },
    data => { data.environmentId = 'private-field\nfake' },
    data => { data.roles.review.selected.model = '\x1b[31mprivate-field' },
    data => { data.notices = ['private-field\u202e'] },
  ]) {
    const data = sample()
    modify(data)
    assert.throws(() => formatPreview(data), err =>
      err instanceof TypeError && !err.message.includes('private-field'))
  }
})
