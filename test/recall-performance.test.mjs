import test from 'node:test'
import assert from 'node:assert/strict'
import { prepareRecall, recallPlan } from '../src/knowledge.mjs'
import { editMemories, encodeMemories, importMemories, parseMemories, prepareRanking, rankMemories } from '../src/role-memory.mjs'
import { hasPrivateText } from '../src/public-text.mjs'

const note = (key, text, scope = 'project', pinned = false) => ({ key, text, scope, pinned })

test('连续输入只复用当前窗口的有效资料，排序、解释、预算和项目遮蔽与发送前复核一致', () => {
  const notes = Array.from({length: 400}, (_, i) =>
    note('任务 ' + i, '英语 中文 资料 ' + i + '，检查 build-cache 😀', i < 200 ? 'shared' : 'project', i % 13 === 0))
  notes.push(note('任务 0', '同名项目项优先'), note(' 全角０１ ', '中英文界面'), note('隐去', '已到期'))
  notes.at(-1).meta = {expiresAt: '2020-01-01T00:00:00.000Z'}
  const preview = prepareRecall(notes)
  const text = '如何用 BUILD_CACHE 验证 中英文界面 ０１？'
  for (let i = 0; i <= text.length; i++) {
    const query = text.slice(0,i)
    assert.deepEqual(preview(query), recallPlan(notes,query))
  }
  assert.equal(preview('任务 0').hits[0].note.text,'同名项目项优先')
})

test('同一数组上的撤销、更正、删除、重排、角色授予和冲突均不返回旧值', () => {
  const notes = [note('优先顺序','中文'), note('优先顺序','英文','shared'), note('语音','日语')]
  const preview = prepareRecall(notes)
  const compare = () => assert.deepEqual(preview('优先顺序'),recallPlan(notes,'优先顺序'))
  compare()
  notes[0].text='双语'
  compare()
  notes[0].pinned=true
  compare()
  notes.reverse()
  compare()
  notes.pop()
  compare()
  notes[1].masked=true
  compare()
  notes[1].scope='project'
  notes[1].masked=false
  notes[1].receivedFrom='lan'
  notes.push({...note('优先顺序','冲突值'),receivedFrom:'ze'})
  compare()
  assert.equal(preview('优先顺序').conflicts.length,1)
  notes.splice(1,1)
  compare()
  notes.length=0
  assert.deepEqual(preview('优先顺序'),{hits:[],conflicts:[],omitted:0})
})

test('在过期边界、调整时间或更换期限后重新判断，不要求用户先编辑别的字段', t => {
  const notes = [{...note('配音','仅在有效期内'),meta:{expiresAt:new Date(2000).toISOString()}},note('配音','回退项','shared')]
  const now = t.mock.method(Date,'now',()=>1999)
  const preview = prepareRecall(notes)
  assert.equal(preview('配音').hits[0].note.text,'仅在有效期内')
  now.mock.mockImplementation(()=>2000)
  assert.equal(preview('配音').hits[0].note.text,'回退项')
  now.mock.mockImplementation(()=>1900)
  assert.equal(preview('配音').hits[0].note.text,'仅在有效期内')
  notes[0].meta.expiresAt = new Date(1899).toISOString()
  assert.equal(preview('配音').hits[0].note.text,'回退项')
})

test('预览结果可丢弃，改变返回的分数或文本不能污染下一次查询', () => {
  const rows = [{key:'模式',text:'甲',pinned:true},{key:'别名',text:'乙',pinned:false}]
  const rank = prepareRanking(rows)
  const first = rank('模式')
  first.hits[0].entry.text = '错误'
  first.hits[0].score = -1
  assert.deepEqual(rank('模式'),rankMemories(rows,'模式'))
  assert.throws(()=>rank('\0'),{code:'INVALID_MEMORY_QUERY'})
})

test('不相关的同键冲突不阻挡其余资料，冲突名单只按本次输入决定', () => {
  const notes = [note('布局', '左边'), { ...note('布局', '右边'), receivedFrom:'other' },
    note('布局', '跨项目', 'shared'), note('答案', '普通结果'), note('音量', '适中'),
    { ...note('音量', '静音'), receivedFrom:'third' }]
  const search = prepareRecall(notes)
  for (const query of ['', '布局', '右边', '跨项目', '答案', '静音', '布局和音量']) {
    const plan = search(query)
    assert.deepEqual(plan, recallPlan(notes, query))
    plan.conflicts.forEach(conflict => conflict.choices.pop())
    assert.deepEqual(search(query), recallPlan(notes, query))
  }
})

test('批量追加与逐条 remember 行为一致，保留原顺序和大小写并执行遗忘检查', () => {
  const before = '## ! English\n英文\n'
  const check = () => {}
  function sequential(markdown,inspect) {
    let entries = parseMemories(before)
    for (const n of parseMemories(markdown)) {
      inspect(n.key)
      entries=editMemories(entries,{op:'remember',...n})
    }
    return encodeMemories(entries)
  }
  const incoming = '## ! Ｅnglish\n英文\n\n## 中文\n第二行\n'
  const checks=[]
  assert.equal(importMemories(before,incoming,k=>checks.push(k)),sequential(incoming,check))
  assert.deepEqual(checks,['Ｅnglish','中文'])
  assert.throws(()=>importMemories(before,incoming,()=>{ throw Error('已遗忘') }),/已遗忘/)
  assert.throws(()=>importMemories(before,'## english\n英文',check),{code:'MEMORY_EXISTS'})
  for (const [size,length] of [[200,1],[88,990]]) {
    const doc=encodeMemories(Array.from({length:size},(_,i)=>({key:String(i),text:'好'.repeat(length)})))
    const existing=encodeMemories([{key:'原条目',text:'中'.repeat(999)}])
    assert.throws(()=>importMemories(existing,doc,check),{code:'MEMORY_LIMIT'})
  }
})

test('先做全半角规范化再过滤，保留跨字段、路径、不可见字符和敏感赋值检查', () => {
  for (const text of ['读取／home／test', '项目 key＝sample','密码为虚构值','令牌是虚构值','taskId：sample',
    'bearer sample','--token sample','x\u200cy']) assert.equal(hasPrivateText(text),true,text)
  for (const text of ['## api key\n虚构值', '## 步骤\n登录密码\n虚构值','## 帮助\n读取／home／test']) {
    assert.throws(()=>parseMemories(text))
  }
})
