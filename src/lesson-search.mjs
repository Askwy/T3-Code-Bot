// Local query expansion only. Each concept contributes at most one hit even
// if several synonyms, fields or repeated log lines mention it.
const concepts = [
  ['topic', '存档 读档 存盘 旧档 游戏进度 存檔 讀檔'],
  ['topic', '界面 ui 页面 菜单 窗口'],
  ['topic', '登录 登陆 登入 login'],
  ['topic', '接口 api'],
  ['topic', '数据库 database db'],
  ['topic', '网络 联网 network'],
  ['topic', '打包 构建 build'],
  ['topic', '内存 memory'],
  ['symptom', '打不开 打开失败 读取失败 读不了 读不出来 读取不了 无法读取 无法打开 加载失败 无法加载 加载不了 打不開'],
  ['symptom', '卡顿 掉帧 帧率低 一卡一卡 不流畅 lag stutter'],
  ['symptom', '卡死 卡住 无响应 未响应 死锁 freeze hang'],
  ['symptom', '崩溃 闪退 崩掉 crash crashed'],
  ['symptom', '超时 逾时 timeout'],
  ['symptom', '丢失 不见了 找不到 没了 missing'],
  ['symptom', '乱码 乱碼 mojibake'],
  ['symptom', '断网 掉线 断线 断开连接 连接失败 连不上 连接不上 离线 offline'],
  ['symptom', '重复提交 重复执行 重复派工 重复登记 去重 防重 幂等'],
  ['term', '重试 重发 retry'],
  ['term', '并发 并行 同时写入'],
  ['context', '旧版 兼容 旧版本 老版 老版本 历史版本 以前 之前 早先 旧格式 老格式 原有 舊版'],
].map(([kind, words]) => ({ kind, variants: words.split(' ') }))

const dictionary = new Map(concepts.flatMap(group => group.variants.map(word => [word, group])))
// Take the longest explicit Chinese phrase before ICU can split words like
// 读档 into two individual characters. Latin abbreviations need token boundaries.
const han = /\p{Script=Han}/u
const phrases = new RegExp([...dictionary.keys()].filter(word => han.test(word))
  .sort((a, b) => b.length - a.length).join('|'), 'gu')
const segmenter = new Intl.Segmenter('zh-Hans', { granularity: 'word' })
const noise = new Set(('这个 那个 什么 怎么 为什么 怎么办 有点 有些 经常 一直 一下 一个 现在 ' +
  '最近 发现 出现 提示 遇到 以后 之后 还有 如何 时候 发生 可以 能否 请问 帮我 看看 ' +
  '问题 解决 方法 办法 升级 更新 版本 新版 错误 异常 失败 不了 不能 无法 出错 好像 严重 ' +
  '非常 突然 总是 特别 超级 你好 怎么样 能不能 我的 一些 是不是 想问 ' +
  '的 了 吗 呢 是 在 有 我 要 很 又 后 前 和 该 这 那 个 不 啥 把 也 请 都 ' +
  'the a an and or is it to for my how do after new error problem issue failed update').split(/\s+/))
// Treat 卡 as stuttering only in clear symptom phrases. In particular, an
// isolated 卡 must not match 关卡, 银行卡 or 卡牌.
const normalize = value => value.normalize('NFKC').toLowerCase().trim()
  .replace(/(界面|画面|页面|滑动|滚动|明显|突然|有点|非常|太|很|特别|超级|\bui)\s*卡(?=$|[了啊,。.!?\s])/gu, '$1卡顿')
const latin = /[a-z0-9]+(?:[-_.][a-z0-9]+)*(?:\+\+|#)?/g
const flat = word => word.replace(/[-_.]/g, '')

export function queryTerms(input) {
  const groups = new Map()
  const add = word => {
    if (!word || noise.has(word) || (/^\d+$/.test(word) && word.length < 3)) return
    const group = dictionary.get(word)
    const key = group?.variants[0] ?? word
    if (groups.has(key)) return
    const variants = [word, ...(group?.variants ?? []).filter(other => word !== other)]
    groups.set(key, { key, word, variants, kind: group?.kind ?? 'term' })
  }
  const segment = str => {
    let singles = ''
    function flush() {
      if (singles.length >= 2) add(singles)
      singles = ''
    }
    for (const { segment: word } of segmenter.segment(str)) {
      if (noise.has(word)) flush()
      else if (word.length === 1) singles += word
      else { flush(); add(word) }
    }
    flush()
  }
  const text = normalize(input)
  if (/(?:旧|老)的?(?=存[档檔]|读档|游戏进度)|旧档/u.test(text)) add('旧版')
  for (const word of text.match(latin) ?? []) add(word)
  for (const part of text.match(/\p{Script=Han}+/gu) ?? []) {
    let last = 0
    for (const match of part.matchAll(phrases)) {
      segment(part.slice(last, match.index))
      add(match[0])
      last = match.index + match[0].length
    }
    segment(part.slice(last))
  }
  if (groups.has('存档') && groups.has('打不开') && /更新|升级/.test(text)) add('旧版')
  const tokens = [...groups.values()]
  const terms = [...new Set([...tokens.map(t => t.word), ...tokens.flatMap(t => t.variants.slice(1, 3))])]
  const needLatin = tokens.some(t => t.variants.some(v => !han.test(v)))
  const topic = tokens.some(t => t.kind === 'topic')
  const symptom = tokens.some(t => t.kind === 'symptom')
  return { tokens, terms, text, topic, symptom, needLatin }
}

function searchable(name, raw, weight, needLatin) {
  const value = normalize(raw)
  const ids = new Set()
  if (needLatin) {
    for (const word of value.match(latin) ?? []) {
      ids.add(flat(word))
      for (const component of word.split(/[-_.]/)) ids.add(component)
    }
  }
  return { name, weight, value, ids }
}

export function rankLesson(item, query, cross) {
  const fields = cross
    ? [['通用条件', item.conditions, 9], ['通用做法', item.practice, 6]]
    : [['标题', item.title, 12], ['标签', item.tags.join('\n'), 11], ['适用条件', item.conditions, 9],
       ['做法', item.practice, 6], ['证据', item.evidence, 3]]
  const index = fields.map(([name, value, weight]) => searchable(name, value, weight, query.needLatin))
  const reasons = []
  const matched = new Set()
  const kinds = new Set()
  let score = 0
  for (const t of query.tokens) {
    for (const field of index) {
      const hit = t.variants.find(v => han.test(v) ? field.value.includes(v) : field.ids.has(flat(v)))
      if (!hit) continue
      matched.add(t.key)
      kinds.add(t.kind)
      score += field.weight + (hit === t.word ? 3 : 1)
      const relation = hit === t.word ? '' : '（与“' + t.word + '”相关）'
      reasons.push(field.name + '命中“' + hit + '”' + relation)
      break
    }
  }

  if (!matched.size) return null
  if (query.topic && !kinds.has('topic')) return null
  // Old save formats may be documented as a compatibility case rather than
  // the end user's “can't open” symptom. Both concepts still have to match.
  const compatibility = matched.has('存档') && matched.has('旧版') && query.tokens.some(t => t.key === '打不开')
  if (query.symptom && !kinds.has('symptom') && !compatibility) return null
  if (query.topic && !query.symptom && query.tokens.some(t => t.kind === 'context') && !kinds.has('context')) return null
  if (kinds.size === 1 && kinds.has('context') &&
      (query.tokens.length > 1 || !['旧版', '旧版本', '兼容'].includes(query.tokens[0].word))) return null
  if (index[0].value === query.text) score += 5
  if (!cross && item.state === 'preferred') reasons.push('已在本项目验证')
  return { score, item, reasons }
}
