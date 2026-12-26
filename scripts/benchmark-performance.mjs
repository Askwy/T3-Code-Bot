// Run each build in its own process. Fixtures are synthetic and never open a
// user profile. Pass a checkout root to benchmark an older build with this runner.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, lstatSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'

const root = path.resolve(process.argv[2] ?? fileURLToPath(new URL('../', import.meta.url)))
const load = name => import(pathToFileURL(path.join(root, 'src', name + '.mjs')))
const { recallPlan, prepareRecall } = await load('knowledge')
const { encodeMemories, rankMemories } = await load('role-memory')
const { openArchive } = await load('archive')
const hash = createHash('sha256')
const note = i => ({
  key: ['字幕顺序', '语音识别', '播放器颜色', '界面布局', '模型来源', '发布清单', '档案同步', '交付验收'][i % 8] + ' ' + i,
  text: '第 ' + i + ' 组采用 ' + ['英语', '日语', '双语', '法语'][i % 4] +
    '。先核对来源与项目范围，再检查默认顺序和字号。测试阶段记录 release-' + i + ' 的运行结果。',
  pinned: i % 29 === 0,
})
const queries = ['字幕顺序 16', '语音识别和默认顺序', '发布清单及 release-61', '播放器颜色',
  '第 5 组英语交付验收', '未设置的选项', '界面布局与来源', '模型来源', '档案同步', '']
const result = { node: process.version, unit: 'ms', cases: {} }
function measure(name, count, operation, check = value => value, warmup = 8) {
  for (let i = 0; i < warmup; i++) operation(i)
  const times = []
  for (let i = 0; i < count; i++) {
    const start = performance.now()
    const value = operation(i + warmup)
    times.push(performance.now() - start)
    hash.update(JSON.stringify(check(value)) + '\n')
  }
  times.sort((a, b) => a - b)
  const quantile = p => Number(times[Math.ceil(p * count) - 1].toFixed(4))
  result.cases[name] = { count, median: quantile(0.5), p95: quantile(0.95) }
}

for (const n of [30, 400, 1000]) {
  const raw = Array.from({ length: n }, (_, i) => note(i))
  // One active conversation. Each edit has a different query. Include both
  // first-use setup and repeated editing; sending always checks fresh data.
  const notes = raw.map((r, i) => ({ ...r, scope: i < 200 || i >= 400 ? 'project' : 'shared',
    ...(i >= 400 && { receivedFrom: 'speaker' + Math.floor(i / 200) }) }))
  const preview = () => prepareRecall ? prepareRecall(notes) : query => recallPlan(notes, query)
  const q = i => queries[i % queries.length] + (i % 10 === 9 ? '' : '，问题编号 ' + i)
  const run = preview()
  measure('preview-' + n, 250, i => run(q(i)))
  const ambiguous = [...notes.slice(2), { ...notes[1], scope:'project' },
    { ...notes[1], scope:'project', text: '同名不同正文。', receivedFrom:'other' }]
  const conflict = prepareRecall ? prepareRecall(ambiguous) : query => recallPlan(ambiguous, query)
  measure('conflict-' + n, 70, i => conflict(q(i)))
  measure('first-' + n, 25, i => preview()(q(i)))
  measure('send-' + n, 45, i => recallPlan(notes, q(i)))
  measure('rank-' + n, 45, i => rankMemories(raw, q(i)))
  measure('compose-' + n, 12, i => {
    const query = '请核对字幕顺序和默认字号，看看模型来源和交付验收要求，编号' + i
    const search = preview()
    let last
    for (let j = 1; j <= query.length; j++) last = search(query.slice(0, j))
    return [last, recallPlan(notes, query)]
  }, undefined, 2)
}

const parent = realpathSync.native(tmpdir())
const base = mkdtempSync(path.join(parent, 'bot-perf-'))
const initial = lstatSync(base, { bigint: true })
const storeRoot = path.join(base,'project')
mkdirSync(storeRoot)
const role = { id:'lan', name:'示例', avatar:'lan', job:'开发', soul:'验证样本。' }
const open = home => openArchive({ environmentId:'test', projectId:'player', root: storeRoot, home:path.join(base, home) })
const data = notes => ({ roles:[role], notes:{lan:notes.map(r => ({...r,scope:'project'}))} })
const seed = (a, list) => a.run({ op:'merge', operationId:'seed', expectedRevision:a.run({ op:'check' }).revision, data:data(list) })
try {
  const list = Array.from({ length: 200 }, (_, i) => note(i))
  const a = await open('populated')
  try {
    seed(a,list)
    const input = data(list)
    measure('check-200', 50, () => a.run({ op:'check' }), x => typeof x.revision)
    measure('merge-preview-200', 15, () => a.run({ op:'preview', data:input }),
      ({ revision, ...plan }) => plan, 2)
  } finally { a.close() }
  const markdown = encodeMemories(list)
  const stores = []
  try {
    for (let i=0; i<14; i++) {
      const a = await open('import-' + i)
      const expectedRevision = seed(a,[]).revision
      stores.push({a,expectedRevision})
    }
    measure('import-200', 12, i => {
      const { a, expectedRevision } = stores[i]
      return a.run({op:'apply',operationId:'import',expectedRevision,
        edit:{kind:'import',scope:'project',id:'lan',markdown}})
    }, x => { assert.equal(x.notes.lan.length, 200); return x.notes }, 2)
  } finally { for (const {a} of stores) a.close() }
} finally {
  const current = lstatSync(base,{bigint:true})
  assert.equal(realpathSync.native(base),base)
  assert.ok(path.dirname(base)===parent && initial.dev===current.dev && initial.ino===current.ino)
  rmSync(base, { recursive:true, maxRetries:3 })
}
console.log(JSON.stringify({ ...result, outputDigest: hash.digest('hex') }, null, 2))
