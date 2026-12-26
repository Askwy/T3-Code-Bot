// node scripts/evaluate-recall.mjs > recall.json
// Synthetic questions only. Each method sees the same ordered, authorized
// records. No pins, so intentional always-on context isn't counted as an error.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { rankMemories, recallMemories } from '../src/role-memory.mjs'

const notes = [
  ['字幕顺序', '第一行跟随观众选择的主语言。'],
  ['字幕颜色', '辅助行用浅灰色。'],
  ['导出顺序', '先音频，后视频。'],
  ['预览组件', '编辑与播放复用同一个渲染器。'],
  ['滑块回归', '快速拖动字号滑块时核对丢帧。'],
  ['窄屏导航', '折叠侧栏，保留返回入口。'],
  ['窄屏按钮', '长按显示文字。'],
  ['播放失败', '提供重试入口并保留进度。'],
  ['阅读偏好', '默认使用紧凑布局。'],
  ['回答风格', '先说结论，再给出处。'],
  ['术语偏好', '保留原文，首次出现时加中文解释。'],
  ['测试环境', '断网时使用本机演练数据。'],
  ['测试报告', '按设备分组列出耗时。'],
  ['会议摘要', '分别列出共识与反对意见。'],
  ['会议预算', '议程开始前核对发言上限。'],
  ['提交流程', '先检查暂存区，再运行单测。'],
  ['数据库迁移', '升级前保留只读副本。'],
  ['迁移日志', '省略个人信息。'],
  ['build_cache', 'Reuse artifacts for matching dependencies.'],
  ['build target', 'Choose the ARM64 runner.'],
  ['input validation', 'Reject unknown fields before writing.'],
  ['input delay', 'Keep keyboard latency below fifty milliseconds.'],
  ['allocation', 'Use a bounded pool for rendering buffers.'],
  ['C++', 'Compile with warnings enabled.'],
  ['C#', 'Enable nullable annotations.'],
  ['CI 重试', '网络不稳时最多再执行两次。'],
  ['CI 通知', '仅最终失败时提醒。'],
  ['故事主角', '白桦在山下经营书店。'],
  ['配角', '小满在城里修表。'],
  ['章节标题', '用四个字概括本章情节。'],
].map(([key, text]) => ({ key, text, pinned: false }))

// Human labels are note keys, including questions requiring several answers,
// paraphrases without lexical overlap, and questions with no known answer.
const cases = [
  ['字幕顺序如何决定？', '字幕顺序'],
  ['请问字幕颜色和导出顺序？', '字幕颜色', '导出顺序'],
  ['字幕有哪些约定？', '字幕顺序', '字幕颜色'],
  ['画面中两行译文的上下位置由什么决定？', '字幕顺序'],
  ['渲染器是否复用？', '预览组件'],
  ['拖动滑块', '滑块回归'],
  ['怎么做丢帧检查？', '滑块回归'],
  ['窄屏按钮怎么用？', '窄屏按钮'],
  ['窄屏导航', '窄屏导航'],
  ['播放失败时还记得进度吗？', '播放失败'],
  ['布局要紧凑吗？', '阅读偏好'],
  ['结论应该放在前面吗？', '回答风格'],
  ['术语偏好是什么？', '术语偏好'],
  ['断网时怎么办？', '测试环境'],
  ['测试报告按什么分组？', '测试报告'],
  ['哪里能找到不同意的理由？', '会议摘要'],
  ['会议预算和会议摘要', '会议预算', '会议摘要'],
  ['提交前需要检查暂存区吗？', '提交流程'],
  ['数据库迁移有哪些准备？', '数据库迁移'],
  ['迁移日志需要省略什么？', '迁移日志'],
  ['Build cache', 'build_cache'],
  ['Which build target should I choose?', 'build target'],
  ['Input-validation', 'input validation'],
  ['What is the keyboard latency?', 'input delay'],
  ['rendering buffers', 'allocation'],
  ['Ｃ＋＋', 'C++'],
  ['C# nullable annotations', 'C#'],
  ['ＣＩ 重试', 'CI 重试'],
  ['CI 通知的条件？', 'CI 通知'],
  ['还记得白桦吗？', '故事主角'],
  ['小满在哪里工作？', '配角'],
  ['章节标题多长？', '章节标题'],
  ['UI'],
  ['雪山天气'],
  ['database replication'],
  ['请问'],
  ['theater lighting'],
  ['航班什么时候起飞？'],
]

const methods = {
  legacyChat: (data, query) => recallMemories(data, query),
  legacyMatches: (data, query) => recallMemories(data, query, { matchesOnly: true }),
  rankedChat: (data, query) => rankMemories(data, query).hits.map(hit => hit.entry),
}
const rounds = 10
const warmup = 3
const decimal = value => Number(value.toFixed(3))

function quality(search) {
  let correct = 0, missed = 0, wrong = 0, emptyWithHits = 0
  const errors = []
  for (const [query, ...expected] of cases) {
    assert.ok(expected.every(key => notes.some(note => note.key === key)))
    const found = search(notes, query).map(n => n.key)
    const absent = expected.filter(key => !found.includes(key))
    const extra = found.filter(key => !expected.includes(key))
    if (absent.length || extra.length) errors.push({ query, absent, extra })
    if (!expected.length && found.length) emptyWithHits++
    correct += found.length - extra.length
    missed += absent.length
    wrong += extra.length
  }
  return {
    correct, missed, wrong, exactQueries: cases.length - errors.length, emptyWithHits,
    precision: decimal(correct / (correct + wrong || 1)), recall: decimal(correct / (correct + missed)),
    errors,
  }
}

function measure(search, data) {
  for (let i = 0; i < warmup; i++) for (const [query] of cases) search(data, query)
  globalThis.gc()
  const times = []
  const cpu = process.cpuUsage()
  for (let i = 0; i < rounds; i++) {
    for (const [query] of cases) {
      const start = performance.now()
      search(data, query)
      times.push(performance.now() - start)
    }
  }
  const elapsed = process.cpuUsage(cpu)
  times.sort((a, b) => a - b)
  const percentile = p => decimal(times[Math.ceil(times.length * p) - 1])
  globalThis.gc()
  return {
    entries: data.length, calls: times.length,
    latencyMs: { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99) },
    totalCpuMs: decimal((elapsed.system + elapsed.user) / 1000),
    heapAfterGcMiB: decimal(process.memoryUsage().heapUsed / 1024 ** 2),
  }
}

function evaluate(search) {
  // 400 is the largest input accepted by both implementations. Padding only
  // affects the load test, never the hand-labelled quality measurements.
  const full = [...notes]
  while (full.length < 400) full.push({ key: '批次 ' + full.length, text: '材料先分拣，再装箱。', pinned: false })
  return {
    quality: quality(search),
    performance: [measure(search, notes), measure(search, full)],
    processPeakRssMiB: decimal(process.resourceUsage().maxRSS / 1024),
  }
}

// Use a fresh Node process per method for comparable heap and peak RSS.
const worker = process.argv[2]
if (worker !== undefined) {
  assert.ok(Object.hasOwn(methods, worker))
  console.log(JSON.stringify(evaluate(methods[worker])))
} else {
  const output = {
    fixture: 'synthetic-recall-v1', entries: notes.length, questions: cases.length,
    expected: cases.reduce((sum, row) => sum + row.length - 1, 0),
    unanswered: cases.filter(row => row.length === 1).length,
    limit: 8, budget: 1800, rounds, warmup,
    runtime: { node: process.version, icu: process.versions.icu, platform: process.platform, arch: process.arch },
    results: {},
  }
  for (const name of Object.keys(methods)) {
    const child = spawnSync(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url), name],
      { windowsHide: true, encoding: 'utf8', timeout: 60000 })
    assert.ifError(child.error)
    assert.equal(child.status, 0, child.stderr)
    output.results[name] = JSON.parse(child.stdout)
  }
  console.log(JSON.stringify(output, null, 2))
}
