// Portable summaries must still be curated at the source. Drop the entire
// entry on familiar path / credential patterns rather than sharing fragments.
// Detect roots at token boundaries, not every slash in a relative file name.
const absolutePath = /(?:^|[^\p{L}\p{N}_.+~\\/-]|查看|读取|打开|路径|位于|保存到|写入)~?[\\/](?=\S|$)|\b[a-z]:[\\/]|\\\\[^\\\s]+\\/iu
const assignedSecret = /(?:token|pass(?:word|phrase|wd)|pwd|secret|credentials?|authorization|cookie|session[_-]?id|\bkey|(?:api|private|secret|auth|access|client|signing|ssh)[_ -]*key|密码|令牌|密钥|私钥|口令|凭据|凭证)[\s"”'’`]*(?:[:=]|为|是(?!否))\s*\S/iu
const keyMaterial = /(?:\bbearer\s+[\w.~+/-]|-----BEGIN [^\n-]{0,40}KEY-----|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w.-]{5,}|\b(?:ssh-rsa|ssh-ed25519)\s+\S+)/iu
const commandSecret = /(?:^|\s)--(?:api[-_]?key|(?:access[-_]?)?token|password|client[-_]?secret)\s+\S/iu

const hostMark = /(?:thread|task|run|node|mcp):[^\s]+|(?:thread|task|worker|user|project|environment|clientRequest|run)[_-]?id["']?\s*[=:]\s*\S/iu
const adjacent = /~[\\/]\S|(?:导出到|保存至|输出到|写到|存到|打开|读取|复制到|来自|位于|查看|路径|访问|进入|目录|文件)[\\/]\S|[\p{Script=Han}][\\/](?=[a-z0-9_.-]+[\\/][^\s])/iu

export function hasPrivateText(value) {
  if (typeof value !== 'string') return false
  return hasPrivateNormalized(value.normalize('NFKC'))
}

export function hasPrivateNormalized(value) {
  // A literal closing tag is text in our views, not an absolute path.
  // Escaping for the HTML context still happens separately in snapshot().
  const normalized = value.includes('</') ? value.replace(/<\/[a-z][\w:-]*\s*>/giu, '<tag>') : value
  // Only skip an expression if a character required by every branch is
  // absent. Apply these guards after normalization, including fullwidth input.
  return /[\0\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u.test(normalized) ||
    (/[\\/]/u.test(normalized) && (absolutePath.test(normalized) || adjacent.test(normalized))) ||
    (/[:=为是]/u.test(normalized) && (assignedSecret.test(normalized) || hostMark.test(normalized))) ||
    keyMaterial.test(normalized) || (normalized.includes('--') && commandSecret.test(normalized))
}
