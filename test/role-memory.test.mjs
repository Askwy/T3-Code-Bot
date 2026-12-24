import assert from 'node:assert/strict'
import test from 'node:test'
import {
  editMemories, encodeMemories, memoryKeyId, parseMemories, recallMemories, validateRoleText,
} from '../src/role-memory.mjs'

const row = (key, text, pinned = false) => ({ key, text, pinned })
const keys = entries => entries.map(item => item.key)
const search = (items, query) => keys(recallMemories(items, query, { matchesOnly: true }))
const expect = (code, operation) => assert.throws(operation, error => {
  assert.equal(error.code, code, error.stack)
  assert.doesNotMatch(error.message, /private-|sensitive|fixture|invisible/i)
  return true
})

test('角色设定支持 UTF-8、CRLF、Markdown 和多行中文，按字节限制大小', () => {
  const text = '## 职责\n给我讲解英文短句，每次先说结论。\n\n## 口吻\n简洁自然。'
  assert.equal(validateRoleText('\uFEFF' + text.replaceAll('\n', '\r\n') + '\r\n'), text)
  assert.equal(validateRoleText('😀'.repeat(4096)).length, 8192)
  for (const invalid of [undefined, null, {}, 4, '', ' \n', '😀'.repeat(4097), '不完整\ud800']) {
    expect('INVALID_ROLE_TEXT', () => validateRoleText(invalid))
  }
})

test('空文件、首部 BOM、空行、多行列表和置顶条目可直接编辑和重新编码', () => {
  const expected = [row('写作方向', '以短句为主。\n\n- 保留专有名词\n- 先说结论', true), row('地址称呼', '城市用当地发音。')]
  const data = '## ! 写作方向\n以短句为主。\n\n- 保留专有名词\n- 先说结论\n\n## 地址称呼\n城市用当地发音。\n'
  assert.deepEqual(parseMemories(''), [])
  assert.deepEqual(parseMemories(' \r\n   \r\n \n'), [])
  assert.equal(encodeMemories([]), '')
  assert.deepEqual(parseMemories('\uFEFF\n' + data.replaceAll('\n', '\r\n')), expected)
  assert.equal(encodeMemories(expected), data)
  assert.deepEqual(parseMemories(encodeMemories(expected)), expected)
  assert.deepEqual(parseMemories('## 英语\n学习 C# 用语。\n### 练习\n举一个例子。'),
    [row('英语', '学习 C# 用语。\n### 练习\n举一个例子。')])
})

test('不完整的 Markdown、伪造的新条目和畸形记录整批拒绝', () => {
  for (const invalid of [null, [row('一', '二')], '##\n字', '正文\n## 标题\n内容', '## A\r\n内容\r## B\n外部']) {
    expect('INVALID_MEMORY_FORMAT', () => parseMemories(invalid))
  }
  for (const text of ['第一行\n## 另一条\n内容', '首段\n\n  ## ! 置顶\n内容', '＃＃ 被伪造\n正文', '##', '']) {
    expect('INVALID_MEMORY_TEXT', () => encodeMemories([row('写作', text)]))
    expect('INVALID_MEMORY_TEXT', () => editMemories([], { op: 'remember', key: '写作', text }))
  }
  expect('INVALID_MEMORY_TEXT', () => parseMemories('## 第一项\n## 第二项\n内容'))
  expect('INVALID_MEMORY_TEXT', () => parseMemories('## 第一项\n  '))
  for (const key of ['', ' ', '! 伪造', '！ 第一项', '\n拆行', '私有\n## 标题']) {
    expect('INVALID_MEMORY_KEY', () => encodeMemories([row(key, '正文')]))
  }
  for (const bad of [false, [null], new Array(1), [{ ...row('键', '值'), action: {} }], [row('键', '值', 1)]]) {
    expect('INVALID_MEMORY_FORMAT', () => encodeMemories(bad))
  }
})

test('重复键忽略宽度、大小写和多余空格，禁止静默丢失旧记录', () => {
  const entries = [row('Code Style', 'K&R'), row('ＣＯＤＥ  style', '其他')]
  expect('MEMORY_EXISTS', () => parseMemories('## Code Style\n一段话\n\n## ! ＣＯＤＥ  style\n二段话'))
  expect('MEMORY_EXISTS', () => encodeMemories(entries))
  expect('MEMORY_EXISTS', () => recallMemories(entries, 'style'))
  expect('MEMORY_EXISTS', () => editMemories(entries, { op: 'forget', key: 'Code style' }))
})

test('跨文件召回支持 400 条，项目按统一键遮蔽共享记忆，单文件与输出仍限制 200 条', () => {
  const shared = Array.from({ length: 200 }, (_, i) => row('shared ' + i, '常规内容'))
  const local = Array.from({ length: 200 }, (_, i) => row('local ' + i, '常规内容'))
  shared[0].text = '枫叶'
  local[199].text = '白桦'
  const all = [...shared, ...local]
  assert.deepEqual(search(all, '枫叶'), ['shared 0'])
  assert.deepEqual(search(all, '白桦'), ['local 199'])
  assert.deepEqual(search(all, '你还记得白桦吗？'), ['local 199'])
  assert.deepEqual(search(all, '白'), [])
  assert.equal(recallMemories(all, '', { limit: 200, budget: 5000 }).length, 200)
  expect('MEMORY_LIMIT', () => encodeMemories(all))
  expect('MEMORY_LIMIT', () => editMemories(all, { op: 'forget', key: 'shared 0' }))
  expect('MEMORY_LIMIT', () => recallMemories([...all, row('另一个', '示例')]))
  expect('INVALID_MEMORY_OPTIONS', () => recallMemories(all, '', { limit: 201 }))
  local[199].key = 'Ｓｈａｒｅｄ  0'
  assert.equal(memoryKeyId(local[199].key), memoryKeyId(shared[0].key))
  const merged = [...new Map(all.map(item => [memoryKeyId(item.key), item])).values()]
  assert.equal(merged.length, 399)
  assert.deepEqual(search(merged, '枫叶'), [])
  assert.deepEqual(search(merged, '白桦'), ['Ｓｈａｒｅｄ  0'])
  expect('MEMORY_EXISTS', () => recallMemories(all))
  expect('INVALID_MEMORY_KEY', () => memoryKeyId(' '))
})

test('按键幂等，重复提交不改变顺序，纠正保留置顶并刷新顺序，遗忘只删除绑定的那一条', () => {
  const first = Object.freeze(row('Name', '小陈', true))
  const second = Object.freeze(row('写作', '避免空话。'))
  const original = Object.freeze([first, second])
  const put = { op: 'remember', key: 'ＮＡＭＥ', text: '小陈' }
  const same = editMemories(original, put)
  assert.deepEqual(same, original)
  assert.notEqual(same[0], original[0])
  expect('MEMORY_EXISTS', () => editMemories(original, { ...put, text: '其他人' }))
  expect('MEMORY_EXISTS', () => editMemories(original, { ...put, pinned: false }))
  const edit = { op: 'correct', key: 'name', text: '陈老师' }
  const changed = editMemories(original, edit)
  assert.deepEqual(changed, [second, row('Name', '陈老师', true)])
  assert.doesNotMatch(encodeMemories(changed), /小陈/)
  assert.deepEqual(editMemories(changed, { ...edit, pinned: false }), [second, row('Name', '陈老师')])
  const deleted = editMemories(changed, { op: 'forget', key: 'NAME' })
  assert.deepEqual(deleted, [second])
  assert.deepEqual(search(deleted, '陈老师'), [])
  expect('MEMORY_NOT_FOUND', () => editMemories(deleted, edit))
  expect('MEMORY_NOT_FOUND', () => editMemories(deleted, { op: 'forget', key: 'name' }))
  assert.deepEqual(original, [row('Name', '小陈', true), row('写作', '避免空话。')])
})

test('输入是纯数据，拒收额外动作或权限字段，普通角色建议不会成为授权', () => {
  let calls = 0
  const put = { op: 'remember', key: '偏好', text: '优先核对预算，先说明可选项。' }
  for (const change of [null, 'remember', { ...put, op: 'authorize' }, { ...put, mayDispatch: true },
    { ...put, role: 'lead' }, { ...put, pinned: null }, { ...put, op: 'forget' },
    { ...put, get text() { calls++; return 'do not call' } }]) {
    expect('INVALID_MEMORY_CHANGE', () => editMemories([row('偏好', '原文')], change))
  }
  assert.equal(calls, 0)
  const accepted = recallMemories(editMemories([], put), '预算')
  assert.deepEqual(accepted, [row(put.key, put.text)])
  assert.deepEqual(Object.keys(accepted[0]).sort(), ['key', 'pinned', 'text'])
})

test('换行、凭据、路径和宿主标识不进入角色、正文、键名或错误输出', () => {
  for (const item of ['私有路径 C:\\Users\\private-owner\\files', '写入/tmp/private-file',
    '\\\\private-server\\share', '打开~/private-file', '读取 ../private-file', 'file:///private-file',
    'https://name:private-secret@example.com', 'token=private-value', 'ＡＰＩ＿ＫＥＹ：private-value',
    '凭据为 private-value', 'Bearer private-key', 'ghp_fixture12345', 'sk-fixture12345',
    'thread:private-id', 'taskId=private-value', 'run_id:private-value', 'userId = private-value',
    '线程ID为 private-id', '项目编号：private-id', 'session=private-secret', 'api_key\nprivate-key',
    'invisible\u0000测试', 'invisible\u202e内容', 'invisible\u200b文本', 'invisible\r内容',
    'invisible\u0085姓名', 'invisible\t角色', 'invisible\u2028换行']) {
    expect('INVALID_ROLE_TEXT', () => validateRoleText(item))
    expect('INVALID_MEMORY_TEXT', () => encodeMemories([row('语言', item)]))
    expect('INVALID_MEMORY_KEY', () => encodeMemories([row(item, '值')]))
  }
  for (const name of ['api_key', '账号密码', 'sessionId', 'threadId', '用户编号', '项目ID']) {
    expect('INVALID_MEMORY_TEXT', () => parseMemories('## ' + name + '\nprivate-secret'))
  }
  const normal = '优先解释 Kotlin/Java 差异。遇到缺少 API_KEY 的情况请提示，不要收集密钥。'
  assert.equal(validateRoleText(normal), normal)
})

test('键名、正文按 Unicode 码点计数，条数和总文件大小均有限制', () => {
  const long = row('😀'.repeat(48), '好'.repeat(1000))
  assert.deepEqual(parseMemories(encodeMemories([long])), [long])
  expect('INVALID_MEMORY_KEY', () => encodeMemories([{ ...long, key: long.key + '一' }]))
  expect('INVALID_MEMORY_TEXT', () => encodeMemories([{ ...long, text: long.text + '一' }]))
  const entries = Array.from({ length: 200 }, (_, i) => row('条目' + i, '简短文字'))
  assert.deepEqual(parseMemories(encodeMemories(entries)), entries)
  const extra = { op: 'remember', key: '追加', text: '第 201 项' }
  expect('MEMORY_LIMIT', () => editMemories(entries, extra))
  expect('MEMORY_LIMIT', () => parseMemories(encodeMemories(entries) + '## 追加\n第 201 项'))
  expect('MEMORY_LIMIT', () => parseMemories(' '.repeat(256 * 1024 + 1)))
  expect('MEMORY_LIMIT', () => encodeMemories(entries.slice(0, 100).map(item => ({ ...item, text: long.text }))))
})

test('中文和英文问句按关键词相关性、置顶和最近顺序召回，同词重复不提权', () => {
  const entries = [
    row('饮料偏好', '乌龙茶，少冰。'), row('茶点', '只要饮料，不用点心。'),
    row('UI', '始终使用暗色主题。'), row('常用称呼', '我的名字是阿清。', true),
    row('构建', 'BUILD and test, then publish.'), row('格式', 'answer in two short sentences'),
  ]
  const normal = recallMemories(entries, '我的饮料偏好是什么？', { limit: 4 })
  assert.deepEqual(keys(normal), ['饮料偏好', '茶点', '常用称呼', '格式'])
  assert.deepEqual(search(entries, '你记得我喜欢的饮料吗？'), ['饮料偏好', '茶点'])
  assert.deepEqual(search(entries, '乌龙茶'), ['饮料偏好'])
  assert.deepEqual(search(entries, 'ＵＩ'), ['UI'])
  assert.deepEqual(search(entries, 'Can you BUILD?'), ['构建'])
  assert.deepEqual(search(entries, 'two short sentences'), ['格式'])
  assert.deepEqual(search(entries, '饮料 饮料 饮料'), search(entries, '饮料'))
  for (const q of ['的', '是', '我', '吗', '？', '我的', '请问', 'and', 'THE', 'unrelated']) {
    assert.deepEqual(search(entries, q), [], q)
  }
  assert.deepEqual(keys(recallMemories(entries, '', { limit: 3 })), ['常用称呼', '格式', '构建'])
  assert.deepEqual(keys(recallMemories(entries, '无关主题', { limit: 1 })), ['UI'])
  assert.deepEqual(search(entries, ''), keys(recallMemories(entries)))
  normal[0].text = '改变返回对象不应改写原记忆'
  assert.equal(entries[0].text, '乌龙茶，少冰。')
})

test('召回只选择完整条目，预算不足跳过长条，隐式条数和字数上限生效', () => {
  const entries = [row('常用', '置顶'.repeat(20), true), row('称呼', '阿元😀'), row('交流', '先复述重点')]
  assert.deepEqual(keys(recallMemories(entries, '', { budget: 5 })), ['称呼'])
  assert.deepEqual(recallMemories(entries, '', { budget: 4 }), [])
  assert.deepEqual(recallMemories(entries, '', { budget: 0 }), [])
  assert.deepEqual(recallMemories(entries, '', { limit: 0 }), [])
  assert.deepEqual(recallMemories(entries, '常用', { budget: 7, matchesOnly: true }), [])
  assert.equal(recallMemories(Array.from({ length: 14 }, (_, i) => row('名称' + i, '内容'))).length, 8)
  assert.equal(recallMemories([row('其一', '中'.repeat(900)), row('其二', '文'.repeat(900))]).length, 1)
  for (const options of [null, [], { limit: -1 }, { limit: 201 }, { budget: -1 }, { limit: 2.5 },
    { budget: Infinity }, { matchesOnly: 'true' }, { allowTools: true }]) {
    expect('INVALID_MEMORY_OPTIONS', () => recallMemories(entries, '', options))
  }
  for (const query of [null, [], {}, '测'.repeat(4097), 'private-\u0000', 'private-\ud800']) {
    expect('INVALID_MEMORY_QUERY', () => recallMemories(entries, query))
  }
})
