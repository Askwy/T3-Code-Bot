import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { normalizePaths, snapshotArtifact } from '../src/artifacts.mjs'

function fixture(t) {
  const base = fs.realpathSync.native(tmpdir())
  const temp = fs.mkdtempSync(path.join(base, 'dynamic-dev-artifacts-'))
  const initial = fs.lstatSync(temp, { bigint: true })
  t.after(() => {
    const actual = fs.lstatSync(temp, { bigint: true })
    assert.ok(actual.isDirectory() && !actual.isSymbolicLink())
    assert.equal(actual.dev, initial.dev)
    assert.equal(actual.ino, initial.ino)
    assert.equal(fs.realpathSync.native(temp), temp)
    assert.equal(path.dirname(temp), base)
    assert.match(path.basename(temp), /^dynamic-dev-artifacts-[\w-]+$/)
    fs.rmSync(temp, { recursive: true, maxRetries: 3 })
  })
  const root = path.join(temp, '样例 工程')
  const other = path.join(temp, '样例 工程2')
  fs.mkdirSync(root)
  fs.mkdirSync(other)
  return { root, other, file: name => path.join(root, name) }
}

function rejects(action, code) {
  assert.throws(action, error => {
    assert.match(error.code, /^[A-Z_]+$/)
    if (code) assert.equal(error.code, code)
    assert.match(error.message, /[\u4e00-\u9fff]/u)
    return true
  })
}

test('相对路径在各平台按同一规则排序、去重，保留大小写、中文和空格', () => {
  const input = Object.freeze(['文 档\\说明.txt', 'b', './a', '文 档/./说明.txt', 'A', '.env', 'a', 'x//y'])
  assert.deepEqual(normalizePaths(input), ['.env', 'A', 'a', 'b', 'x/y', '文 档/说明.txt'])
  assert.deepEqual(normalizePaths(['通信/COM10.txt', 'auxiliary', 'é', 'e\u0301']), ['auxiliary', 'e\u0301', 'é', '通信/COM10.txt'])
})

test('清单必须显式列出普通字符串文件，拒绝过深、过长、过多及含控制字符的路径', () => {
  const getter = Object.defineProperty([], 0, { get() { throw new Error('不应调用取值器') } })
  for (const list of [
    undefined, null, 'a', {}, [], Array(2), getter, new Proxy([], {}), [null], [1], [{}], ['x', []], [true],
    Array(257).fill('a'), ['x'.repeat(256)], ['文'.repeat(86)], ['a/'.repeat(32) + 'b'],
    ['x'.repeat(128).concat('/').repeat(8) + 'a'],
    [''], ['  '], ['a\0b'], ['a\nb'], ['中\u202e文'], ['a\ud800b'], ['a\u0085b'],
  ]) rejects(() => normalizePaths(list))
})

test('跨平台拒绝越界、绝对路径、目录拼法、设备名、替代数据流与通配符', () => {
  for (const name of [
    '..', '../a', 'a/../../evil', '中\\..\\a', 'a/../b', 'a/.. /b', 'a/./../..', '/tmp/file',
    '\\foo', 'C:/foo', 'c:foo', '\\\\server\\share\\file', '\\\\?\\C:\\foo', '\\\\.\\pipe\\name',
    '.', './', 'a/.', 'dir/', 'dir\\', 'foo.', 'x /y', 'b.../x', 'f:extra', 'f::$DATA',
    'src/*.js', 'a?b', 'file|more', 'x<y', 'a"b', 'a/CON', 'prn.json', 'nul .txt',
    './aux/child', 'f/ConOut$.txt', 'CONIN$', 'clock$', 'com0', 'CoM1.ext', 'lpt9', 'LPT².txt', 'COM¹',
  ]) rejects(() => normalizePaths([name]), 'INVALID_ARTIFACT_PATH')
})

test('版本只绑定根目录下指定文件的名称、状态和原始字节，可跨目录复验且不返回正文', t => {
  const { root, other, file } = fixture(t)
  const bytes = Buffer.concat([Buffer.from('隐私内容\r\n'), Buffer.from([0, 0xff, 0xfe])])
  for (const dir of [root, other]) {
    fs.mkdirSync(path.join(dir, '源码'))
    fs.writeFileSync(path.join(dir, '源码', '测试 样本'), bytes)
  }
  const result = snapshotArtifact(root, ['源码\\测试 样本', '待建/新.txt', './源码/测试 样本'])
  assert.match(result.artifact, /^sha256:[0-9a-f]{64}$/)
  assert.deepEqual(result.files, [
    { path: '待建/新.txt', state: 'missing' },
    { path: '源码/测试 样本', state: 'file', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
  ])
  assert.doesNotMatch(JSON.stringify(result), /隐私内容|样例 工程/)
  const paths = ['待建/新.txt', '源码/测试 样本']
  fs.writeFileSync(file('无关文件'), '不参与验收')
  fs.utimesSync(file(paths[1]), 1, 1)
  assert.deepEqual(snapshotArtifact(root, paths), result)
  assert.deepEqual(snapshotArtifact(other, paths), result)
  assert.deepEqual(fs.readFileSync(file(paths[1])), bytes)
  assert.notEqual(snapshotArtifact(root, [paths[1]]).artifact, result.artifact)
  assert.notEqual(snapshotArtifact(root, ['ab', 'c']).artifact, snapshotArtifact(root, ['a', 'bc']).artifact)
})

test('v1 版本编码兼容固定样本，包含中文缺失路径和有内容的文件', t => {
  const { root, file } = fixture(t)
  fs.writeFileSync(file('a.txt'), 'abc')
  assert.equal(snapshotArtifact(root, ['空/未建', '.\\a.txt']).artifact,
    'sha256:5f8203c6ec9f2a5a0fedd49d25333601710b49d73f7794d85d09d4404ff437f2')
})

test('B07 新增、空文件、删除、同大小同时间改写及文件换名均可区分', t => {
  const { root, file } = fixture(t)
  const name = '模块/新增.txt'
  const version = () => snapshotArtifact(root, [name]).artifact
  const absent = version()
  fs.mkdirSync(file('模块'))
  fs.writeFileSync(file(name), '')
  const empty = version()
  fs.writeFileSync(file(name), 'abc')
  fs.utimesSync(file(name), 20, 20)
  const before = version()
  fs.writeFileSync(file(name), 'abd')
  fs.utimesSync(file(name), 20, 20)
  const after = version()
  fs.renameSync(file(name), file('更名'))
  assert.equal(version(), absent)
  assert.equal(new Set([absent, empty, before, after, snapshotArtifact(root, ['更名']).artifact]).size, 5)
})

test('仅改变文件名大小写也不能沿用旧清单的版本', t => {
  const { root, file } = fixture(t)
  fs.writeFileSync(file('Name.txt'), 'abc')
  const version = snapshotArtifact(root, ['Name.txt']).artifact
  fs.renameSync(file('Name.txt'), file('temporary'))
  fs.renameSync(file('temporary'), file('name.txt'))
  if (fs.existsSync(file('Name.txt'))) {
    rejects(() => snapshotArtifact(root, ['Name.txt']), 'INVALID_ARTIFACT_PATH')
  } else {
    assert.notEqual(snapshotArtifact(root, ['Name.txt']).artifact, version)
  }
  assert.notEqual(snapshotArtifact(root, ['name.txt']).artifact, version)
})

test('根必须是可信的绝对项目目录，目录、非目录祖先及硬链接均不可作成果文件', t => {
  const { root, other, file } = fixture(t)
  fs.writeFileSync(file('普通文件'), 'x')
  fs.mkdirSync(file('目录'))
  for (const base of [undefined, null, '', '.', '相对路径', file('不存在'), file('普通文件'), path.parse(root).root]) {
    rejects(() => snapshotArtifact(base, ['a']))
  }
  for (const name of ['目录', '普通文件/不存在']) rejects(() => snapshotArtifact(root, [name]))
  fs.linkSync(file('普通文件'), path.join(other, '别名'))
  rejects(() => snapshotArtifact(root, ['普通文件']), 'INVALID_ARTIFACT_PATH')
})

test('拒绝指向项目内外的目录链接、junction 和其下尚不存在的成果，根本身也不能是链接', t => {
  const { root, other, file } = fixture(t)
  fs.mkdirSync(file('内部'))
  for (const target of [other, file('内部')]) {
    fs.writeFileSync(path.join(target, '已有'), 'x')
    const link = file('入口')
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      for (const name of ['入口', '入口/已有', '入口/未建/文件']) {
        rejects(() => snapshotArtifact(root, [name]), 'INVALID_ARTIFACT_PATH')
      }
      rejects(() => snapshotArtifact(link, ['已有']), 'INVALID_ARTIFACT_PATH')
    } finally {
      fs.unlinkSync(link)
    }
  }
})

test('拒绝文件符号链接和悬空链接，不会将其误判为删除', t => {
  const { root, other, file } = fixture(t)
  const target = path.join(other, '目标')
  fs.writeFileSync(target, 'x')
  try {
    fs.symlinkSync(target, file('链接'), 'file')
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error
    return t.skip('当前 Windows 用户无创建文件符号链接的权限，目录 junction 另有实测')
  }
  rejects(() => snapshotArtifact(root, ['链接']), 'INVALID_ARTIFACT_PATH')
  fs.unlinkSync(target)
  rejects(() => snapshotArtifact(root, ['链接']), 'INVALID_ARTIFACT_PATH')
})

test('以只读方式分块处理短读，仅打开清单文件，不扫描目录', t => {
  const { root, file } = fixture(t)
  const bytes = Buffer.alloc(160 * 1024 + 17, 0xab)
  fs.writeFileSync(file('binary'), bytes)
  fs.writeFileSync(file('unrelated'), 'x')
  const { openSync, readSync } = fs
  const opens = t.mock.method(fs, 'openSync', (name, flags) => {
    assert.equal(name, file('binary'))
    assert.equal(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_TRUNC | fs.constants.O_CREAT), 0)
    return openSync(name, flags)
  })
  const reads = t.mock.method(fs, 'readSync', (fd, buffer, offset, size, pos) => {
    assert.ok(buffer.length <= 64 * 1024)
    return readSync(fd, buffer, offset, Math.min(size, 8191), pos)
  })
  const list = t.mock.method(fs, 'readdirSync')
  const snapshot = snapshotArtifact(root, ['binary', 'missing'])
  assert.equal(snapshot.files[0].sha256, createHash('sha256').update(bytes).digest('hex'))
  assert.ok(reads.mock.callCount() > 20)
  assert.equal(opens.mock.callCount(), 1)
  assert.equal(list.mock.callCount(), 0)
})

test('只根据元数据预检单文件和总量上限，超限清单不会打开文件', t => {
  const { root, file } = fixture(t)
  const names = ['a', 'b', 'c', 'd', 'e']
  for (const name of names) fs.writeFileSync(file(name), '')
  const original = fs.lstatSync
  let size = 16n * 1024n * 1024n + 1n
  t.mock.method(fs, 'lstatSync', (...args) => {
    const stat = original(...args)
    if (stat.isFile()) stat.size = size
    return stat
  })
  const open = t.mock.method(fs, 'openSync')
  rejects(() => snapshotArtifact(root, ['a']), 'ARTIFACT_TOO_LARGE')
  size -= 1n
  rejects(() => snapshotArtifact(root, names), 'ARTIFACT_TOO_LARGE')
  assert.equal(open.mock.callCount(), 0)
})

test('预检之后到打开之前发生替换时，在读取新文件的任何字节前失败', t => {
  const { root, file } = fixture(t)
  fs.writeFileSync(file('a'), 'old')
  fs.writeFileSync(file('b'), 'new')
  const original = fs.openSync
  t.mock.method(fs, 'openSync', (...args) => {
    fs.renameSync(file('a'), file('old'))
    fs.renameSync(file('b'), file('a'))
    return original(...args)
  })
  const read = t.mock.method(fs, 'readSync')
  rejects(() => snapshotArtifact(root, ['a']), 'ARTIFACT_CHANGED')
  assert.equal(read.mock.callCount(), 0)
})

for (const action of ['截断', '增长', '原位改写', '替换已读文件', '补建缺失文件']) {
  test('读取途中' + action + '会让整个快照失效', t => {
    const { root, file } = fixture(t)
    fs.writeFileSync(file('b'), '123')
    fs.writeFileSync(file('c'), Buffer.alloc(128 * 1024))
    const original = fs.readSync
    let injected = false
    t.mock.method(fs, 'readSync', (...args) => {
      const n = original(...args)
      if (injected || n < 1024) return n
      injected = true
      if (action === '截断') fs.truncateSync(file('c'), 0)
      if (action === '增长') fs.appendFileSync(file('c'), 'x')
      if (action === '原位改写') {
        fs.writeFileSync(file('c'), Buffer.alloc(128 * 1024, 1))
        fs.utimesSync(file('c'), 1, 1)
      }
      if (action === '替换已读文件') {
        fs.renameSync(file('b'), file('旧'))
        fs.writeFileSync(file('b'), '123')
      }
      if (action === '补建缺失文件') fs.writeFileSync(file('a'), '')
      return n
    })
    rejects(() => snapshotArtifact(root, ['a', 'b', 'c']), 'ARTIFACT_CHANGED')
    assert.ok(injected)
  })
}

test('耗时超限后停止继续读并释放文件句柄', t => {
  const { root, file } = fixture(t)
  fs.writeFileSync(file('a'), Buffer.alloc(128 * 1024))
  let elapsed = 0
  let opened
  t.mock.method(performance, 'now', () => elapsed)
  const original = fs.readSync
  const reads = t.mock.method(fs, 'readSync', (fd, ...args) => {
    opened = fd
    elapsed = 5001
    return original(fd, ...args)
  })
  rejects(() => snapshotArtifact(root, ['a']), 'ARTIFACT_TIMEOUT')
  assert.equal(reads.mock.callCount(), 1)
  assert.throws(() => fs.fstatSync(opened), { code: 'EBADF' })
})

test('权限错误不能当作缺失，读取报错会释放句柄且不泄漏本机错误详情', t => {
  const { root, file } = fixture(t)
  fs.writeFileSync(file('a'), 'x')
  const deny = () => { throw Object.assign(new Error('private details'), { code: 'EACCES' }) }
  const original = fs.lstatSync
  const mock = t.mock.method(fs, 'lstatSync', (name, options) =>
    name === file('受限') ? deny() : original(name, options))
  rejects(() => snapshotArtifact(root, ['受限/文件']), 'ARTIFACT_IO')
  mock.mock.restore()
  let opened
  t.mock.method(fs, 'readSync', fd => { opened = fd; deny() })
  assert.throws(() => snapshotArtifact(root, ['a']), error => {
    assert.equal(error.code, 'ARTIFACT_IO')
    assert.doesNotMatch(error.message, /private details/)
    return true
  })
  assert.throws(() => fs.fstatSync(opened), { code: 'EBADF' })
})
