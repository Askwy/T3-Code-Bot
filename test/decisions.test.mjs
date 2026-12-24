import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openStore, write } from '../src/store.mjs'
import {
  installDecisions, openDecision, answerDecision, invalidateDecision, decisionsFor, acceptedGap,
} from '../src/decisions.mjs'

const question = { question: '保留兼容逻辑吗？', choices: ['保留', '移除'] }
const gap = { question: '接受未验证旧设备的缺口吗？', purpose: 'gap', artifact: 'v1', criterion: 'legacy' }

function setup(t) {
  const db = openStore(':memory:')
  t.after(() => db.close())
  installDecisions(db)
  for (const project of ['p', 'q']) {
    db.prepare('INSERT INTO projects(tag,root,created) VALUES (?,?,?)').run(project, 'root', 'today')
  }
  for (const [id, project] of [['r', 'p'], ['other', 'p'], ['foreign', 'q']]) {
    db.prepare(`INSERT INTO requests(id,project,owner,goal,roots,state,risk,created,updated)
      VALUES (?,?,'owner','demo','[]','active','normal','today','today')`).run(id, project)
  }
  const row = (id = 'r') => db.prepare('SELECT * FROM requests WHERE id=?').get(id)
  function transition(id, state, operation) {
    return write(db, () => {
      const result = operation(row(id))
      db.prepare('UPDATE requests SET state=?,revision=revision+1 WHERE id=?').run(state, id)
      return result
    })
  }
  const ask = (input = question, id = 'r') =>
    transition(id, 'waiting', request => openDecision(db, request, input, 'user'))
  const answer = (decision, choice, user = 'user', id = 'r') =>
    transition(id, 'active', request => answerDecision(db, request, {
      decisionId: decision.id, answer: choice,
    }, user))
  return { db, row, ask, answer }
}

function refuses(callback, code) {
  assert.throws(callback, error => error.code === code && /[\p{Script=Han}]/u.test(error.message) &&
    !error.message.includes('DO-NOT-ECHO'))
}

test('问题只绑定下一等待版本，由主控在同一事务提交状态，回答只消费一次', t => {
  const { db, row, ask, answer } = setup(t)
  const decision = ask()
  assert.equal(decision.revision, row().revision)
  assert.equal(decision.owner, 'owner')
  assert.equal(decision.userId, 'user')
  assert.equal(decision.state, 'open')
  assert.deepEqual(decision.choices, question.choices)
  const consumed = answer(decision, '保留')
  assert.equal(consumed.state, 'answered')
  assert.equal(consumed.answer, '保留')
  assert.deepEqual(decisionsFor(db, 'r'), [consumed])
  refuses(() => answer(decision, '保留'), 'DECISION_STATE')
  const other = ask()
  refuses(() => answer(decision, '移除'), 'DECISION_STALE')
  assert.equal(answer(other, '移除').answer, '移除')
})

test('替换问题后旧回复、错误用户、其他任务和项目都不能消费当前问题', t => {
  const { db, ask, answer } = setup(t)
  const before = ask()
  const next = ask({ ...question, question: '保留旧界面吗？' })
  const history = decisionsFor(db, 'r')
  assert.deepEqual(history.map(d => d.state), ['invalidated', 'open'])
  assert.notEqual(before.id, next.id)
  refuses(() => answer(before, '保留'), 'DECISION_STALE')
  refuses(() => answer(next, '保留', 'DO-NOT-ECHO'), 'DECISION_STALE')
  for (const id of ['other', 'foreign']) {
    ask(question, id)
    refuses(() => answer(next, '保留', 'user', id), 'DECISION_STALE')
    assert.equal(decisionsFor(db, id)[0].state, 'open')
  }
  assert.deepEqual(decisionsFor(db, 'r'), history)
  assert.equal(answer(next, '保留').state, 'answered')
})

test('移交或修订后保留历史，过时主控不能提交，新主控必须重新提问', t => {
  const { db, row, ask, answer } = setup(t)
  const original = ask()
  const stale = row()
  db.prepare('UPDATE requests SET revision=revision+1 WHERE id=?').run('r')
  refuses(() => answer(original, '保留'), 'DECISION_STALE')
  refuses(() => write(db, () =>
    answerDecision(db, stale, { decisionId: original.id, answer: '保留' }, 'user')), 'DECISION_STALE')
  const next = ask()
  db.prepare("UPDATE requests SET owner='new' WHERE id=?").run('r')
  refuses(() => answer(next, '保留'), 'DECISION_STALE')
  const closed = write(db, () => invalidateDecision(db, row(), '主控已移交'))
  assert.equal(closed.state, 'invalidated')
  assert.equal(write(db, () => invalidateDecision(db, row(), '重复移交')), null)
  const replacement = ask()
  assert.equal(replacement.owner, 'new')
  assert.equal(answer(replacement, '移除').state, 'answered')
})

test('回答和替换都随外层事务回滚，不会丢失待确认项', t => {
  const { db, row, ask, answer } = setup(t)
  const first = ask()
  for (const operation of [
    () => answerDecision(db, row(), { decisionId: first.id, answer: '保留' }, 'user'),
    () => openDecision(db, row(), question, 'user'),
    () => invalidateDecision(db, row(), '取消'),
  ]) {
    assert.throws(() => write(db, () => {
      operation()
      throw new Error('模拟中断')
    }), /模拟中断/)
    assert.deepEqual(decisionsFor(db, 'r'), [first])
    assert.equal(row().revision, first.revision)
  }
  answer(first, '移除')
})

test('旧版本不能覆盖或撤销新问题，同版本重复开题原子拒绝', t => {
  const { db, row, ask } = setup(t)
  installDecisions(db)
  const old = row()
  refuses(() => write(db, () => {
    openDecision(db, old, question, 'user')
    openDecision(db, old, question, 'user')
  }), 'DECISION_STALE')
  assert.deepEqual(decisionsFor(db, 'r'), [])
  const current = ask(gap)
  refuses(() => write(db, () => openDecision(db, old, question, 'user')), 'DECISION_STALE')
  refuses(() => write(db, () => invalidateDecision(db, old, '原会话离开')), 'DECISION_STALE')
  assert.equal(acceptedGap(db, old, 'v1', 'legacy', 'user'), null)
  assert.deepEqual(decisionsFor(db, 'r'), [current])
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('数据库中止消费时拒绝恢复，保留待答状态', t => {
  const { db, ask, answer } = setup(t)
  const open = ask()
  db.exec(`CREATE TRIGGER skip_answer BEFORE UPDATE ON bot_decisions
    WHEN NEW.state='answered' BEGIN SELECT RAISE(IGNORE); END`)
  refuses(() => answer(open, '移除'), 'DECISION_STALE')
  assert.deepEqual(decisionsFor(db, 'r'), [open])
})

test('只有当前成果、验收项和身份匹配的最新 gap 明确 accept 才能放行', t => {
  const { db, row, ask, answer } = setup(t)
  const accepted = (artifact = 'v1', criterion = 'legacy', userId = 'user') =>
    acceptedGap(db, row(), artifact, criterion, userId)
  const normal = ask({ ...gap, purpose: 'question', choices: ['accept', 'reject'] })
  answer(normal, 'accept')
  assert.equal(accepted(), null)
  const first = ask(gap)
  assert.deepEqual(first.choices, ['accept', 'reject'])
  assert.equal(accepted(), null)
  refuses(() => answer(first, ' accept '), 'DECISION_INVALID')
  refuses(() => answer(first, 'DO-NOT-ECHO'), 'DECISION_INVALID')
  const ack = answer(first, 'accept')
  assert.deepEqual(accepted(), ack)
  assert.equal(accepted('v2'), null)
  assert.equal(accepted('v1', 'different'), null)
  assert.equal(accepted('v1', 'legacy', 'other'), null)
  const followUp = ask(gap)
  assert.equal(accepted(), null)
  answer(followUp, 'reject')
  assert.equal(accepted(), null)
  answer(ask(gap), 'accept')
  db.prepare("UPDATE requests SET owner='another' WHERE id=?").run('r')
  assert.equal(accepted(), null)
})

test('错误字段、空值、重复选项或 gap 约束不完整时原问题不失效', t => {
  const { db, ask, answer, row } = setup(t)
  const original = ask()
  for (const bad of [
    null, '', [], {}, { ...question, userId: 'DO-NOT-ECHO' }, { ...question, purpose: 'approval' },
    { ...question, question: '' }, { ...question, question: '访问\u0000凭据' }, { ...question, choices: [] },
    { ...question, choices: ['同意', '同意'] }, { ...question, choices: [1] },
    { ...question, choices: ['DO-NOT-ECHO\n'] }, { ...question, choices: '同意' },
    { ...gap, artifact: null }, { ...gap, criterion: '' }, { ...gap, choices: ['reject', 'accept'] },
    { ...gap, choices: ['accept'] }, { ...gap, choices: null },
  ]) refuses(() => ask(bad), 'DECISION_INVALID')
  refuses(() => answer(original, '保留', ''), 'DECISION_INVALID')
  refuses(() => write(db, () => answerDecision(db, row(), {
    decisionId: original.id, answer: '保留', owner: 'DO-NOT-ECHO',
  }, 'user')), 'DECISION_INVALID')
  assert.deepEqual(decisionsFor(db, 'r'), [original])
  for (const state of ['queued', 'completed', 'cancelled']) {
    db.prepare('UPDATE requests SET state=? WHERE id=?').run(state, 'r')
    refuses(() => ask(), 'DECISION_STATE')
  }
})
