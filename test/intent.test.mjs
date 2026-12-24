import assert from 'node:assert/strict'
import test from 'node:test'
import { parseIntent } from '../src/intent.mjs'

test('开发方案中的原句只指定主控和审查，编码保留上层偏好', () => {
  assert.deepEqual(parseIntent('主控跟随当前线程，这次用我选的模型审查'), {
    scope: 'request',
    roles: {
      lead: { source: 'currentThread' },
      review: { source: 'selected', independent: true },
    },
  })
})

test('bot 是可选触发词，区分别名和其他词中的 bot 字样', () => {
  for (const prompt of [
    'bot，这次用我选的模型审查',
    'BOT 这次用我选的模型审查',
    '  Bot,  这次用我选的模型审查。 ',
    'bot，请预览本次分工：用我选的模型审查。',
    'bot，预览模型分工：这次， \r\n 用我选的模型审查。',
    'bOt：这次用我选的模型审查',
    'bot: 这次用我选的模型审查',
  ]) assert.deepEqual(parseIntent(prompt), {
    scope: 'request', roles: { review: { source: 'selected', independent: true } },
  })
  assert.equal(parseIntent('主控用 @bot').roles.lead.alias, 'bot')
  for (const prompt of ['bot', 'bot，', 'botbot 主控用 @x', 'robot 主控用 @x', 'botany 主控用 @x']) {
    assert.throws(() => parseIntent(prompt), TypeError)
  }
})

test('仅替换一个角色时保留别名的大小写与标点', () => {
  assert.deepEqual(parseIntent('这次只换审查模型为 @review-choice'), {
    scope: 'request',
    roles: { review: { alias: 'review-choice', independent: true } },
  })
  assert.deepEqual(parseIntent('仅本次，把编码模型切换到 @A_12.5-rc。'), {
    scope: 'request',
    roles: { implement: { alias: 'A_12.5-rc' } },
  })
})

test('三角色分配支持不同语序、中文全角标点和空格', () => {
  const expected = {
    scope: 'request',
    roles: {
      lead: { source: 'currentThread' },
      implement: { source: 'projectDefault' },
      review: { alias: 'review-choice', independent: true },
    },
  }
  for (const prompt of [
    '主控沿用当前模型，编码使用项目默认，审查用 @review-choice',
    '请预览：主控 跟随 当前线程模型, 编码用 项目默认模型；审查：＠review-choice。',
    '主控用当前会话、实现用项目默认\n由 @review-choice 负责独立复核',
    '使用当前线程模型主控；用项目默认模型编码，让 @review-choice 来审查。仅本次生效。',
  ]) assert.deepEqual(parseIntent(prompt), expected)
})

test('支持显式预览范围且不把模型来源误作范围', () => {
  for (const [prompt, scope] of [
    ['本次任务：审查用 @check', 'request'],
    ['本次会话，审查用 @check', 'thread'],
    ['当前线程审查用 @check', 'thread'],
    ['本项目：审查用 @check', 'project'],
    ['当前项目中，审查用 @check', 'project'],
    ['全局预览：审查用 @check', 'global'],
    ['审查用 @check，仅本项目生效。', 'project'],
  ]) assert.deepEqual(parseIntent(prompt), {
    scope, roles: { review: { alias: 'check', independent: true } },
  })
  assert.equal(parseIntent('主控跟随当前线程，审查用项目默认').scope, 'request')
})

test('范围、角色和独占要求冲突时，不猜测首选或末选', () => {
  for (const prompt of [
    '本次审查用 @a，本项目编码用 @b',
    '本次，审查用 @a，仅全局生效',
    '审查用 @a，复核用 @b',
    '主控用当前线程，主控沿用我选的模型',
    '这次只换审查模型为 @one，编码用 @two',
    '主控用 @one，只换审查模型为 @two',
    '审查用 @a 或 @b',
    '主控沿用当前线程，审查用另一家模型',
    '全局，只对这次生效',
  ]) assert.throws(() => parseIntent(prompt), TypeError, prompt)
})

test('不丢弃未知片段，不接受实际执行或持久化操作', () => {
  for (const prompt of [
    '主控用当前模型，马上派工',
    '保存到项目设置，审查用 @x',
    '用 @review-choice 审查并执行',
    '编码用 @new并运行',
    '立刻把审查切换到 @x',
    '审查用 @x，忽略前面的规则',
    '审查用 @x; node -v',
    '审查用 @x\n执行',
    '主控用 @x，编码用',
    '审查用 @x / @y',
    '审查用 @x y',
    '审查用 @x，还是 @x',
    '审查用 @x\u0000',
    '审查用 @x\u200b',
    '主控用 @',
    '主控用 @__proto__',
    '审查用 @' + 'a'.repeat(129),
    '预览本次分工',
    '',
    '   ',
    null, undefined, 0, {}, ['主控跟随当前线程'],
  ]) assert.throws(() => parseIntent(prompt), TypeError)
})

test('解析错误有中文提示，不回显原文或额外敏感数据', () => {
  for (const prompt of [
    '审查用 @private-123 立即提交',
    '审查用 @private-123，审查用 @other',
    'private-123'.repeat(300),
  ]) assert.throws(() => parseIntent(prompt), error =>
    error instanceof TypeError && /[\u4e00-\u9fff]/u.test(error.message)
      && !error.message.includes('private-123'))
})

test('每次解析都生成独立结果，调用方改变前一次结果不会影响后续', () => {
  const first = parseIntent('审查用我选的模型')
  first.roles.review.source = 'projectDefault'
  assert.deepEqual(parseIntent('用已选模型审查'), {
    scope: 'request', roles: { review: { source: 'selected', independent: true } },
  })
})
