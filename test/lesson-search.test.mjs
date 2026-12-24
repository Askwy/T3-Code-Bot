import assert from 'node:assert/strict'
import test from 'node:test'
import path from 'node:path'
import { openStore } from '../src/store.mjs'
import { identify } from '../src/projects.mjs'
import { find, learn, searchLessons, updateLesson } from '../src/memory.mjs'

function setup(t) {
  const db = openStore(':memory:')
  t.after(() => db.close())
  const project = name => identify(db, { root: path.resolve(name), identity: name, repository: null }).tag
  const a = project('fixture-A')
  const b = project('fixture-B')
  let sequence = 0
  const add = (title, data = {}, tag = a) => learn(db, tag, {
    title, tags: ['测试'], conditions: '条件占位', practice: '检查实现', evidence: '已核对',
    source: 'case-' + ++sequence, ...data,
  })
  const search = (query, cross = false) => searchLessons(db, a, query, cross)
  return { db, a, b, add, search }
}

const promoted = {
  source: 'subsequent-run', revision: 1, useful: true, qualityHeld: true,
  rework: '没有返工', missed: '未漏检', outcome: '重复验证通过',
}

test('B09 · 口语询问旧存档能命中条件与标签，保留其他字段及旧版 find 形状', t => {
  const { a, b, db, add, search } = setup(t)
  const match = add('旧版本存档缺字段', { tags: ['读档', '兼容'], conditions: '历史存档缺省属性' })
  add('客户端升级', { tags: ['版本'], conditions: '更新后界面显示问题' })
  add('插件版本兼容修复')
  add('文件打不开', { tags: ['图片'], conditions: '磁盘读取失败' })
  add('更新后以前的存档打不开了', {}, b)
  const query = '更新后以前的存档打不开了'
  for (const phrase of [query, '之前的游戏进度读不了了，怎么办？', '老版本的读档要兼容', '存档　兼容',
    '升级后旧档读不出来了', '更新后存档打不开了', '舊版存檔打不開了']) {
    const result = search(phrase)
    assert.equal(result.matches[0]?.item.id, match.id, phrase)
    assert.ok(result.matches[0].reasons.some(r => /标签|标题|适用条件/.test(r)))
    assert.deepEqual(find(db, a, phrase), result.matches.map(row => row.item))
  }
  const { terms, matches } = search(query)
  for (const term of ['存档', '读档', '兼容']) assert.ok(terms.includes(term))
  assert.equal(new Set(terms).size, terms.length)
  assert.equal(matches.length, 1)
  assert.equal(matches[0].item.evidence, match.evidence)
})

test('只按更新、错误或不相关症状不会召回，卡顿须与所问模块相关', t => {
  const { add, search } = setup(t)
  add('升级后的网络连接卡顿')
  add('修改界面配色')
  add('关卡加载进度', { tags: ['卡牌', '更新'] })
  add('应用升级失败问题', { conditions: '用 build 工具更新资源' })
  assert.deepEqual(search('更新后界面很卡，怎么解决这个问题？').matches, [])
  const ui = add('优化 UI 刷新掉帧', { conditions: '列表滚动帧率低' })
  for (const phrase of ['界面很卡', 'UI 卡顿', '更新后界面很卡，怎么解决这个问题？', 'UI突然卡了', '界面非常卡', '界面卡']) {
    const result = search(phrase)
    assert.deepEqual(result.matches.map(x => x.item.id), [ui.id], phrase)
    assert.ok(result.matches[0].reasons.join('').includes('掉帧'))
  }
})

test('通用词、空白和无依据的提问给空结果，输入长度及类型受控', t => {
  const { add, search } = setup(t)
  add('更新后有问题', { practice: '解决升级错误' })
  for (const phrase of ['', '\n ', '，。！？、', '有点问题', '有啥办法解决？', '更新后有问题', '升级', '银行卡']) {
    assert.deepEqual(search(phrase).matches, [], phrase)
  }
  assert.throws(() => search({}), /检索词/)
  assert.throws(() => search('测'.repeat(201)), /检索词/)
  assert.throws(() => search('升级\u0000后'), /检索词/)
})

test('兼顾英文标识、全角字符、大小写及符号，短缩写不误命中较长单词', t => {
  const { add, search } = setup(t)
  const alpha = add('校验 save_slot_id', { tags: ['API', 'C++'] })
  const other = add('build rapid 服务', { tags: ['C#'] })
  for (const phrase of ['ＳＡＶＥ＿ＳＬＯＴ＿ＩＤ', 'saveSlotId', 'api', 'Ｃ＋＋']) {
    assert.deepEqual(search(phrase).matches.map(x => x.item.id), [alpha.id], phrase)
  }
  assert.deepEqual(search('C#').matches.map(x => x.item.id), [other.id])
  assert.deepEqual(search('ui').matches, [])
})

test('命中多个概念优先，词汇重复不增加权重，标题、标签、条件优先于证据', t => {
  const { add, search } = setup(t)
  const primary = add('数据库超时', { tags: ['数据库', '超时'] })
  add('一份记录', { evidence: '数据库超时'.repeat(20) })
  const second = add('另一份记录', { conditions: '数据库超时' })
  add('低相关度', { practice: '数据库超时' })
  const matches = search('数据库超时').matches
  assert.deepEqual(matches.slice(0, 2).map(m => m.item.id), [primary.id, second.id])
  assert.equal(matches.length, 4)
  assert.deepEqual(search('数据库超时 数据库超时').matches.map(m => m.item.id), matches.map(m => m.item.id))
})

test('同等命中时优先已采纳经验，修订和退役实时生效，等时排序有界稳定', t => {
  const { db, a, add, search } = setup(t)
  const first = add('渲染管线')
  updateLesson(db, a, first.id, 'assess', promoted)
  for (let i = 0; i < 26; i++) add('渲染管线')
  db.exec("UPDATE lessons SET updated='2026-12-23'")
  const batch = search('渲染管线')
  assert.equal(batch.matches.length, 12)
  assert.equal(batch.matches[0].item.id, first.id)
  assert.deepEqual(search('渲染管线'), batch)
  updateLesson(db, a, first.id, 'retire', { revision: 2, reason: '已替换' })
  assert.equal(search('渲染管线').matches.some(m => m.item.id === first.id), false)
})

test('B09 · 跨项目只搜索并返回公开的条件和做法，不使用内部来源或标签解释命中', t => {
  const { a, b, db, add, search } = setup(t)
  const portable = { conditions: '旧版读档失败', practice: '兼容旧字段，缺省字段补默认值' }
  const shared = add('PRIVATE-title', {
    tags: ['PRIVATE-key'], evidence: 'PRIVATE-evidence', conditions: 'PRIVATE-conditions',
    practice: 'PRIVATE-practice', source: 'D:\\PRIVATE-source\\build.log', portable,
  }, b)
  add('PRIVATE-title', { portable: null, tags: ['存档', '兼容'] }, b)
  add('PRIVATE-local', { portable })
  // A legacy record may contain extra fields. SQL must not project them.
  db.prepare('UPDATE lessons SET portable=? WHERE id=?').run(JSON.stringify({
    ...portable, id: shared.id, project: b, source: 'PRIVATE-path', evidence: 'PRIVATE-trace',
  }), shared.id)
  const result = search('更新后以前的存档打不开了', true)
  assert.deepEqual(result.matches.map(m => m.item), [portable])
  assert.deepEqual(find(db, a, '读档', true), [portable])
  const serialized = JSON.stringify(result)
  for (const secret of ['PRIVATE', shared.id, b, 'title', 'evidence', 'source', 'tags', 'state']) {
    assert.ok(!serialized.includes(secret), secret)
  }
  assert.equal(search('PRIVATE-key', true).matches.length, 0)
  assert.equal(search('读档').matches.length, 0)
  updateLesson(db, b, shared.id, 'retire', { revision: 1, reason: '退役' })
  assert.deepEqual(search('读档', true).matches, [])
})

test('多种模块和症状组合只在有证据时命中，触发词不依赖指定样例句', t => {
  const { add, search } = setup(t)
  const pairs = [
    ['API 请求超时', '为什么接口总是 timeout'],
    ['数据库连接失败', '数据库突然连不上了'],
    ['登录时崩溃', '我的应用一登陆就闪退，怎么解决'],
    ['界面丢失按钮', 'UI 的按钮不见了'],
    ['打包 CSV 乱码', 'Build 之后乱码'],
  ]
  for (const [title] of pairs) add(title)
  for (const [target, query] of pairs) {
    assert.deepEqual(search(query).matches.map(m => m.item.title), [target], query)
  }
  assert.deepEqual(search('数据库超时').matches, [])
  assert.deepEqual(search('界面崩溃').matches, [])
})

test('跨项目不接受缺损、嵌套或带明显私有路径的旧摘要，未知项目不能请求借鉴', t => {
  const { db, a, b, add, search } = setup(t)
  const portable = { conditions: '测试导出', practice: '重试导出' }
  const { id } = add('导出', { portable }, b)
  assert.throws(() => searchLessons(db, a, '导出', 'false'), /开关/)
  assert.deepEqual(searchLessons(db, 'not-registered', '导出', true).matches, [])
  for (const value of ['{', 'null', '{}', '[]', ...[
    { conditions: { private: '导出' } }, { practice: false },
    { practice: '   ' }, { practice: 'D:\\project\\PRIVATE-logs' },
    { practice: '请检查 /Users/operator/source.txt' }, { conditions: 'file:///home/dev/log' },
  ].map(patch => JSON.stringify({ ...portable, ...patch }))]) {
    db.prepare('UPDATE lessons SET portable=? WHERE id=?').run(value, id)
    assert.deepEqual(search('导出', true).matches, [], value)
  }
})

test('兼容性推断只用于读档，旧版界面配色不能回答界面打不开', t => {
  const { add, search } = setup(t)
  add('旧版界面配色调整')
  add('旧版登录窗口样式兼容')
  add('读档格式向后兼容')
  assert.deepEqual(search('以前的界面打不开了').matches, [])
  assert.deepEqual(search('老版本的登录窗口无法打开').matches, [])
  assert.equal(search('更新后以前的存档打不开了').matches.length, 1)
  const answer = add('登录窗口打开失败', { tags: ['界面'] })
  assert.deepEqual(search('以前的界面打不开了').matches.map(m => m.item.id), [answer.id])
})

test('公开摘要任一字段含本地绝对路径或常见凭据时整条隐藏，普通相对路径和概念仍可读', t => {
  const { a, b, db, add, search } = setup(t)
  const portable = { conditions: '导出资源', practice: '重新导出' }
  const { id } = add('导出', { portable }, b)
  const save = db.prepare('UPDATE lessons SET portable=? WHERE id=?')
  const hazards = [
    'thread:private-agent', 'taskId=private-id', '导出到/srv/private-dir/file.txt',
    '输出到~/logs/data.log', '令牌：演练记录', '请查看/srv/private-dir/file.txt',
    '查看 /srv/private-project/logs/archive.log 或 token=fixture-only',
    '/srv/private-project/logs/archive.log', '日志:/tmp/fixture.log', '日志：/opt/foo bar/记录',
    '导出后，/自建目录/应用/日志', '提示“/first-level”', '路径（/etc/special）', '导出=/a',
    '日志→/safe-folder/private.log', '查看／srv／log', '【/opt/one】', '日志：/archive.',
    '位置：Z:/项目/结果', '失败，Q:\\private\\build.log', '\\\\srv\\share\\file', '//host/share',
    '\\private\\system32', '路径:~/Documents/export.txt', '日志：file:///test/fixture',
    'token=fixture-only', '调试结果: AUTH_TOKEN = fixture', '日志，accessToken：fixture',
    'Authorization: Basic fixture', 'Bearer fixture-only', 'bEaReR\tfixture', 'api-key:fixture',
    '导出 "client_secret": "fixture"', "字段 'password' = 'fixture'", 'X-Api-Key=fixture',
    '密码：fixture', '私钥=fixture', '令牌: fixture', '密钥为 fixture', '凭据＝fixture',
    '导出工具 --api-key fixture', '--access_token fixture', 'to\u200bken=fixture',
    '-----BEGIN PRIVATE KEY-----', '-----BEGIN OPENSSH PRIVATE KEY-----', 'sk-fixture-only',
  ]
  for (const key of ['conditions', 'practice']) {
    for (const sample of hazards) {
      save.run(JSON.stringify({ ...portable, [key]: sample }), id)
      assert.deepEqual(search('导出', true).matches, [], sample)
      assert.deepEqual(find(db, a, '导出', true), [], sample)
    }
  }
  for (const practice of [
    '日志:logs/build.txt', '查看 ./src/components/Index.ts 和 ../fixtures/test.json',
    '路径：examples\\main.js', '用文档/说明.md 记录', '标记 UI/UX 的差异',
    '检查密钥是否设置，不要输出 token 值', '控制 tokenCount=100 的示例长度',
    '建议按环境配置 API_KEY，把凭据留在本机',
  ]) {
    const item = { ...portable, practice }
    save.run(JSON.stringify(item), id)
    assert.deepEqual(find(db, a, '导出', true), [item], practice)
  }
})
