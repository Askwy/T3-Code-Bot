import { hasPrivateText } from './public-text.mjs'

// These names describe credentials or host authority, never tuning parameters.
// Normalizing punctuation/case catches client_secret and vendorApiKeyValue.
// Keep legitimate generation parameters such as max_tokens available.
const secret = /(?:apikey|privatekey|authkey|accesskey|clientkey|secret|password|passwd|passphrase|authorization|credentials?|cookie|token|sessionid|pwd|密钥|令牌|密码)(?:value|header)?$/u
const authority = /(?:runtimemode|permission(?:s|mode)?|approval(?:mode|policy)?|sandbox(?:mode)?|allowhistory|allowswitch|allowedinstances|approvedmodels|budget|limits|max(?:calls|cost|concurrentchildren|reviewrounds)|snapshot|权限|预算)$/u

export function modelText(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 300 &&
    value.trim() === value && value.isWellFormed() && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value) &&
    !hasPrivateText(value) && !['__proto__', 'constructor', 'prototype'].includes(value)
}

export function optionName(key) {
  if (!modelText(key)) return false
  const name = key.normalize('NFKC').toLowerCase().replace(/[-._\s]/gu, '')
  return !['proto', 'prototype', 'constructor', 'tojson', 'key', 'access', 'runtime'].includes(name) &&
    !secret.test(name) && !authority.test(name)
}

export function safeSelection(ref) {
  return modelText(ref.instanceId) && modelText(ref.model) &&
    Object.entries(ref.options ?? {}).every(([key, value]) =>
      optionName(key) && (typeof value === 'boolean' || modelText(value)))
}

// Called after normalization but before rendering any current/proposed models.
// Do not require SQLite, a writable directory, or a T3 process for preview.
export function checkPreviewFields(input, visible, listing) {
  const reject = () => {
    throw Object.assign(new TypeError('选型中含敏感内容、权限或非法标识，请传入脱敏后的目录与模型参数。'),
      { code: 'INVALID_SELECTION' })
  }
  if (hasPrivateText(input.catalog.environmentId)) reject()
  const references = [input.currentThread, input.projectDefault, input.selected, input.pick,
    ...Object.values(input.aliases), ...Object.values(input.policies).flatMap(p => Object.values(p.roles))]
  for (const ref of references) if (ref?.instanceId && !safeSelection(ref)) reject()
  for (const provider of visible) {
    if (!modelText(provider.providerInstanceId) || (listing && hasPrivateText(provider.displayName))) reject()
    for (const model of provider.models) {
      if (!modelText(model.id) || (listing && (hasPrivateText(model.label) ||
        model.options.some(o => !optionName(o.id))))) reject()
    }
  }
}
