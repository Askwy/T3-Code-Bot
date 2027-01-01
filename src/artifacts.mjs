import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isProxy } from 'node:util/types'

const maxFiles = 256
const maxFileBytes = 16n * 1024n * 1024n
const maxTotalBytes = 64n * 1024n * 1024n
const statOptions = { bigint: true }
const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants
const forbidden = /[<>:"|?*\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u
const device = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9¹²³])$/i

class ArtifactError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function invalidPath(message = '请明确列出项目内的普通文件，使用安全的相对路径。') {
  throw new ArtifactError('INVALID_ARTIFACT_PATH', message)
}

export function normalizePaths(paths) {
  if (isProxy(paths) || !Array.isArray(paths) || !paths.length || paths.length > maxFiles) {
    throw new ArtifactError('INVALID_ARTIFACT_PATHS', '成果文件清单须包含 1 到 256 项。')
  }
  const names = new Set()
  for (let i = 0; i < paths.length; i++) {
    const raw = Object.getOwnPropertyDescriptor(paths, i)?.value
    if (typeof raw !== 'string' || !raw || raw.length > 1024 || !raw.isWellFormed() ||
        forbidden.test(raw) || /^[\\/]|[\\/]$/.test(raw)) invalidPath()
    const parts = raw.split(/[\\/]+/)
    if (parts.includes('..') || parts.at(-1) === '.') invalidPath()
    const clean = parts.filter(part => part !== '.')
    if (clean.length > 32) invalidPath()
    for (const part of clean) {
      // Windows resolves device names even with an extension or padding before the dot.
      if (!part.trim() || /[. ]$/.test(part) || Buffer.byteLength(part) > 255 ||
          device.test(part.split('.', 1)[0].trim())) invalidPath()
    }
    names.add(clean.join('/'))
  }
  // Preserve spelling and Unicode. Locale collation and case folding could merge distinct files.
  return [...names].sort()
}

function checkTime(deadline) {
  if (performance.now() > deadline) {
    throw new ArtifactError('ARTIFACT_TIMEOUT', '核对成果用时过长，请检查存储状态或缩小文件清单。')
  }
}

function projectRoot(root) {
  const message = '请提供本机项目目录的真实绝对路径，不能使用盘符根目录或链接。'
  if (typeof root !== 'string' || !root.isWellFormed() || !path.isAbsolute(root) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(root))) invalidPath(message)
  const base = path.resolve(root)
  if (base === path.parse(base).root) invalidPath(message)
  const stat = fs.lstatSync(base, statOptions)
  if (!stat.isDirectory() || stat.isSymbolicLink()) invalidPath(message)
  const canonical = fs.realpathSync.native(base)
  if (canonical !== base && (process.platform !== 'win32' ||
      canonical.toLowerCase() !== base.toLowerCase())) invalidPath(message)
  return { base: canonical, stat }
}

// Stop at the first genuinely absent component. A dangling link, a non-directory
// parent or a permission failure must never count as a deleted file.
function inspect(base, name, deadline) {
  let target = base
  const parts = name.split('/')
  for (let i = 0; i < parts.length; i++) {
    checkTime(deadline)
    target = path.join(target, parts[i])
    let stat
    try {
      stat = fs.lstatSync(target, statOptions)
    } catch (error) {
      if (error.code === 'ENOENT') return undefined
      throw error
    }
    // Require the on-disk spelling of every component, including on Windows:
    // a short name or a case-only rename must not silently point at a different path.
    if (stat.isSymbolicLink() || target !== fs.realpathSync.native(target)) {
      invalidPath('成果路径不能含链接或别名，请核对文件名和目录的大小写。')
    }
    if (i === parts.length - 1) {
      if (!stat.isFile() || stat.nlink > 1n) invalidPath('成果必须是普通文件，不能使用目录、设备或硬链接。')
      return stat
    }
    if (!stat.isDirectory()) invalidPath()
  }
}

function changed() {
  throw new ArtifactError('ARTIFACT_CHANGED', '核对期间成果发生变化，请等写入停止后重新核对。')
}

function verify(expected, actual) {
  if (!expected && !actual) return
  if (!expected || !actual || !actual.isFile() || actual.nlink > 1n ||
      expected.dev !== actual.dev || expected.ino !== actual.ino || expected.size !== actual.size ||
      expected.mtimeNs !== actual.mtimeNs || expected.ctimeNs !== actual.ctimeNs) changed()
}

function hashFile(base, name, stat, buffer, deadline) {
  const fd = fs.openSync(path.join(base, name), O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  try {
    verify(stat, fs.fstatSync(fd, statOptions))
    verify(stat, inspect(base, name, deadline))
    const digest = createHash('sha256')
    const size = Number(stat.size)
    let remaining = size
    while (remaining) {
      checkTime(deadline)
      const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null)
      if (!n) changed()
      digest.update(buffer.subarray(0, n))
      remaining -= n
    }
    if (fs.readSync(fd, buffer, 0, 1, null)) changed()
    verify(stat, fs.fstatSync(fd, statOptions))
    return { path: name, state: 'file', size, sha256: digest.digest('hex') }
  } finally {
    fs.closeSync(fd)
  }
}

export function checkArtifactBytes(size, total) {
  if (BigInt(size) > maxFileBytes || BigInt(total) > maxTotalBytes) {
    throw new ArtifactError('ARTIFACT_TOO_LARGE', '单个成果文件最多 16 MiB，清单合计最多 64 MiB。')
  }
}

export function snapshotArtifact(root, paths) {
  const names = normalizePaths(paths)
  const deadline = performance.now() + 5000
  try {
    const { base, stat: initial } = projectRoot(root)
    let total = 0n
    const stats = names.map(name => {
      const stat = inspect(base, name, deadline)
      if (stat) {
        total += stat.size
        checkArtifactBytes(stat.size, total)
      }
      return stat
    })
    const buffer = Buffer.alloc(64 * 1024)
    const files = names.map((name, i) => stats[i]
      ? hashFile(base, name, stats[i], buffer, deadline)
      : { path: name, state: 'missing' })

    // Recheck the whole list, including initially absent files, after the last read.
    names.forEach((name, i) => verify(stats[i], inspect(base, name, deadline)))
    const { stat: final } = projectRoot(base)
    if (initial.dev !== final.dev || initial.ino !== final.ino) changed()
    checkTime(deadline)
    // Version the encoding. Only canonical names, states, sizes and byte hashes enter the ID.
    const digest = createHash('sha256').update('dynamic-dev/artifact/v1\0').update(JSON.stringify(files))
    return { artifact: 'sha256:' + digest.digest('hex'), files }
  } catch (error) {
    if (error instanceof ArtifactError) throw error
    throw new ArtifactError('ARTIFACT_IO', '无法读取成果，请检查项目目录、文件权限和写入状态。')
  }
}
