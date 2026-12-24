import assert from 'node:assert/strict'
import test from 'node:test'
import { rankMemories, recallMemories } from '../src/role-memory.mjs'

const row = (key, text, pinned = false) => ({ key, text, pinned })
const keys = result => result.hits.map(hit => hit.entry.key)
const strict = { matchesOnly: true }

test('解释只用匹配依据，不泄露查询，不附带无关的最近记忆', () => {
  const records = [
    row('字幕顺序', '跟随首选语言。'), row('名称', '播放器。', true), row('音轨', '双声道。'),
  ]
  const ranked = rankMemories(records, '请问字幕顺序？ PRIVATE-query')
  assert.deepEqual(keys(ranked), ['字幕顺序', '名称'])
  assert.match(ranked.hits[0].reason, /键名/)
  assert.match(ranked.hits[1].reason, /置顶/)
  assert.equal(ranked.hits[1].score, 0)
  assert.equal(ranked.omitted, 0)
  assert.doesNotMatch(JSON.stringify(ranked), /PRIVATE|音轨/)
  assert.deepEqual(keys(rankMemories(records, '语言', strict)), ['字幕顺序'])
  assert.match(rankMemories(records, '语言').hits[0].reason, /正文/)
  assert.deepEqual(rankMemories(records, '雪山', strict), { hits: [], omitted: 0 })
  assert.deepEqual(keys(rankMemories(records, '雪山')), ['名称'])
  ranked.hits[0].entry.text = '改动返回值'
  assert.equal(records[0].text, '跟随首选语言。')
})

test('新对话保留置顶和最近顺序，非空查询先比相关度，再比置顶与更新时间', () => {
  const entries = [
    row('编译命令', '运行打包。'), row('旧文档', '更新编译说明。', true),
    row('新文档', '核对编译输出。'), row('新样例', '检查编译结果。'),
  ]
  assert.deepEqual(keys(rankMemories(entries, '  ', strict)), ['旧文档', '新样例', '新文档', '编译命令'])
  assert.match(rankMemories(entries).hits[1].reason, /最近/)
  assert.deepEqual(keys(rankMemories(entries, '编译')), ['编译命令', '旧文档', '新样例', '新文档'])
  const exact = rankMemories(entries, '编译命令').hits[0]
  assert.equal(exact.entry.key, '编译命令')
  assert.match(exact.reason, /完全/)
  assert.ok(exact.score > rankMemories(entries, '编译').hits[0].score)
})

test('完整主题消除单词歧义，独立主题仍保留，重复关键词不增加权重', () => {
  const entries = [
    row('字幕顺序', '首行跟随主语言。'), row('字幕颜色', '白色。'),
    row('导出顺序', '音频在前。'), row('配音', '轻声。'),
  ]
  const focused = rankMemories(entries, '请说明字幕顺序，也检查配音。')
  assert.deepEqual(keys(focused), ['字幕顺序', '配音'])
  assert.equal(focused.omitted, 0)
  assert.deepEqual(keys(rankMemories(entries, '字幕顺序和字幕颜色')), ['字幕颜色', '字幕顺序'])
  assert.deepEqual(rankMemories(entries, '字幕 字幕 字幕'), rankMemories(entries, '字幕'))
  // The v1.3 API is the baseline and keeps its original recent-item fallback.
  assert.equal(recallMemories(entries, '无匹配').length, 4)
})

test('分别提到两个完整名称时，不跨短语拼成第三个主题', () => {
  const notes = [row('release notes', '更新说明。'), row('build steps', '构建步骤。'), row('release steps', '发布流程。')]
  const ranked = rankMemories(notes, 'Compare release notes and build steps.')
  assert.deepEqual(keys(ranked), ['build steps', 'release notes'])
  assert.equal(ranked.omitted, 0)
  const pinned = notes.map(n => ({ ...n, pinned: n.key === 'release steps' }))
  const last = rankMemories(pinned, 'Compare release notes and build steps.').hits.at(-1)
  assert.deepEqual(last, { entry: pinned[2], score: 0, reason: '置顶' })
  assert.deepEqual(keys(rankMemories(pinned, 'Compare release notes and build steps.', strict)), keys(ranked))
})

test('标识符分隔符只用于检索，不混同不同键名或报告为完全匹配', () => {
  const notes = [row('runtime-pool', '旧名称。'), row('runtime_pool', '新名称。')]
  const ranked = rankMemories(notes, 'runtime-pool')
  assert.equal(ranked.hits[0].entry.key, 'runtime-pool')
  assert.match(ranked.hits[0].reason, /完全/)
  for (const hit of rankMemories(notes, 'runtime pool').hits) assert.doesNotMatch(hit.reason, /完全/)
  const versions = [row('v1.4', '宽泛。'), row('v1.4.3', '指定版本。'), row('4.3', '另一系列。')]
  assert.deepEqual(keys(rankMemories(versions, '采用 v1.4.3.')), ['v1.4.3'])
  assert.deepEqual(keys(rankMemories(versions, '采用 v1.4。')), ['v1.4'])
})

test('中英文及标识符支持大小写、全半角与分隔符，短词不做任意子串匹配', () => {
  const entries = [
    row('build_cache', '复用本地归档。'), row('build flags', '先检查。'), row('编程语言', '使用 C++。'),
    row('交互性能', '快速拖动字号滑块时记录掉帧。'), row('主角', '白桦。'),
  ]
  for (const q of ['ＢＵＩＬＤ Cache', 'build-cache', 'BUILD.cache']) {
    assert.deepEqual(keys(rankMemories(entries, q)), ['build_cache'])
  }
  assert.deepEqual(keys(rankMemories(entries, 'C++ 怎么编译？')), ['编程语言'])
  assert.deepEqual(keys(rankMemories(entries, '拖动滑块')), ['交互性能'])
  assert.deepEqual(keys(rankMemories(entries, '你还记得白桦吗')), ['主角'])
  for (const q of ['UI', 'builder', 'C#', '白', '？', '我的', 'please tell me']) {
    assert.deepEqual(keys(rankMemories(entries, q)), [], q)
  }
})

test('截断只统计符合条件但超预算的整条记录，不截正文，按 Unicode 码点计算', () => {
  const entries = [
    row('甲甲', '星空😀'), row('乙乙', '星空'), row('星空', '过长'.repeat(20)), row('无关', '未命中'),
  ]
  const ranked = rankMemories(entries, '星空', { limit: 1, budget: 5 })
  assert.deepEqual(keys(ranked), ['乙乙'])
  assert.equal(ranked.omitted, 2)
  assert.deepEqual(keys(rankMemories(entries, '星空', { budget: 9 })), ['乙乙', '甲甲'])
  assert.deepEqual(rankMemories(entries, '星空', { budget: 0 }), { hits: [], omitted: 3 })
  assert.deepEqual(rankMemories(entries, '', { limit: 0 }), { hits: [], omitted: 4 })
})

test('同一查询在更正和遗忘后按当前输入重建，不复用旧正文', () => {
  const notes = [row('进度', '仍待测试。')]
  assert.equal(rankMemories(notes, '测试').hits.length, 1)
  notes[0].text = '已经交付。'
  assert.deepEqual(rankMemories(notes, '测试'), { hits: [], omitted: 0 })
  assert.equal(rankMemories(notes, '进度').hits[0].entry.text, '已经交付。')
  notes.length = 0
  assert.deepEqual(rankMemories(notes, '进度'), { hits: [], omitted: 0 })
})

test('合并后最多处理 1000 条纯数据，拒绝未解决的同名冲突、未筛选的元数据和异常入参', () => {
  const entries = Array.from({ length: 1000 }, (_, i) => row('条目 ' + i, '文字'))
  const ranked = rankMemories(entries)
  assert.equal(ranked.hits.length, 8)
  assert.equal(ranked.omitted, 992)
  assert.throws(() => rankMemories([...entries, row('extra', '文字')]), { code: 'MEMORY_LIMIT' })
  assert.throws(() => rankMemories([row('Task', '甲'), row('ＴＡＳＫ', '乙')]), { code: 'MEMORY_EXISTS' })
  assert.throws(() => rankMemories([{ ...entries[0], scope: 'project' }]), { code: 'INVALID_MEMORY_FORMAT' })
  assert.throws(() => rankMemories([row('规则', '密码=private-example')]), { code: 'INVALID_MEMORY_TEXT' })
  for (const bad of ['\u0001', '\ud800', null, '长'.repeat(4097)]) {
    assert.throws(() => rankMemories([], bad), { code: 'INVALID_MEMORY_QUERY' })
  }
  for (const opts of [null, { limit: 201 }, { budget: -1 }, { matchesOnly: 1 }, { persist: true }]) {
    assert.throws(() => rankMemories([], '', opts), { code: 'INVALID_MEMORY_OPTIONS' })
  }
})
