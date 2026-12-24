// Only known host fields enter the preview. The input may include thread IDs
// and provider-specific metadata unrelated to model selection.
function fail(path, message) {
  throw new TypeError(path + ' ' + message)
}

function record(input, path) {
  if (input === null || typeof input !== 'object' || Array.isArray(input) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(input))) {
    fail(path, '应为对象')
  }
  return input
}

function field(object, key) {
  const entry = Object.getOwnPropertyDescriptor(object, key)
  if (!entry) return undefined
  if (!Object.hasOwn(entry, 'value')) fail('输入字段', '需要普通 JSON 数据')
  return entry.value
}

function text(input, path) {
  if (typeof input !== 'string' || !input.trim() || /[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u.test(input)) {
    fail(path, '应为非空单行文本')
  }
  return input
}

function identifier(input, path) {
  const id = text(input, path)
  if (id.trim() !== id || ['__proto__', 'prototype', 'constructor'].includes(id)) {
    fail(path, '标识不合法')
  }
  return id
}

function flag(value, path) {
  if (typeof value !== 'boolean') fail(path, '应为布尔值')
  return value
}

function optionValue(value, path) {
  return typeof value === 'boolean' ? value : text(value, path)
}

function list(input, path, parse, key) {
  if (!Array.isArray(input)) fail(path, '应为数组')
  const result = []
  const seen = new Set()
  for (let i = 0; i < input.length; i++) {
    const row = parse(field(input, i), path + '[' + i + ']')
    if (key) {
      if (seen.has(row[key])) fail(path, key + ' 重复')
      seen.add(row[key])
    }
    result.push(row)
  }
  return result
}

function options(input) {
  if (input == null) return {}
  if (Array.isArray(input)) {
    const entries = list(input, 'options', (raw, at) => {
      record(raw, at)
      return {
        id: identifier(field(raw, 'id'), at + '.id'),
        value: optionValue(field(raw, 'value'), at + '.value'),
      }
    }, 'id')
    return Object.fromEntries(entries.map(({ id, value }) => [id, value]))
  }
  record(input, 'options')
  return Object.fromEntries(Object.keys(input).map(key => [
    identifier(key, 'options 参数名'), optionValue(field(input, key), 'options 参数值'),
  ]))
}

/** Accept a T3 model selection, a thread record or an inherited selection. */
export function normalizeSelection(value) {
  if (value == null) return null
  record(value, '模型选择')
  const inherited = Object.hasOwn(value, 'inheritedProviderInstanceId') || Object.hasOwn(value, 'inheritedModel')
  if (inherited) {
    if (['instanceId', 'providerInstanceId', 'model'].some(key => Object.hasOwn(value, key))) {
      fail('模型选择', '不能混用继承和显式选型字段')
    }
    const instanceId = field(value, 'inheritedProviderInstanceId')
    const model = field(value, 'inheritedModel')
    if (instanceId == null && model == null) return null
    return {
      instanceId: identifier(instanceId, 'inheritedProviderInstanceId'),
      model: identifier(model, 'inheritedModel'),
      options: options(field(value, 'inheritedOptions')),
    }
  }
  const instanceId = field(value, 'instanceId')
  const providerId = field(value, 'providerInstanceId')
  if (instanceId != null && providerId != null && instanceId !== providerId) {
    fail('模型选择', '实例标识冲突')
  }
  return {
    instanceId: identifier(instanceId ?? providerId, 'instanceId'),
    model: identifier(field(value, 'model'), 'model'),
    options: options(field(value, 'options')),
  }
}

function option(input, at) {
  record(input, at)
  const id = identifier(field(input, 'id'), at + '.id')
  const values = list(field(input, 'values'), at + '.values', optionValue)
  const fallback = field(input, 'default')
  if (fallback == null) return { id, values }
  return { id, values, default: optionValue(fallback, at + '.default') }
}

function model(input, at) {
  record(input, at)
  const id = identifier(field(input, 'id'), at + '.id')
  return {
    id,
    label: text(field(input, 'label') ?? id, at + '.label'),
    options: list(field(input, 'options') ?? [], at + '.options', option, 'id'),
  }
}

function provider(input, at) {
  record(input, at)
  const providerInstanceId = identifier(field(input, 'providerInstanceId'), at + '.providerInstanceId')
  const modes = field(input, 'runtimeModes')
  const constraints = field(input, 'constraints')
  const omittedModels = field(input, 'omittedModels') ?? 0
  if (!Number.isSafeInteger(omittedModels) || omittedModels < 0) {
    fail(at + '.omittedModels', '应为非负安全整数')
  }
  return {
    providerInstanceId,
    driverKind: identifier(field(input, 'driverKind'), at + '.driverKind'),
    displayName: text(field(input, 'displayName') ?? providerInstanceId, at + '.displayName'),
    canRunChildTask: flag(field(input, 'canRunChildTask'), at + '.canRunChildTask'),
    canRunCrossProviderChildTask: flag(field(input, 'canRunCrossProviderChildTask'), at + '.canRunCrossProviderChildTask'),
    constraints: list(constraints === undefined ? [] : constraints, at + '.constraints', text),
    runtimeModes: modes == null ? null : list(modes, at + '.runtimeModes', identifier),
    omittedModels,
    models: list(field(input, 'models'), at + '.models', model, 'id'),
  }
}

/** Parse the structuredContent of orchestrator_capabilities without probing the host. */
export function normalizeCatalog(capabilities, environmentId = 'local') {
  record(capabilities, '能力目录')
  const mode = field(capabilities, 'runtimeMode')
  return {
    environmentId: identifier(environmentId, 'environmentId'),
    providers: list(field(capabilities, 'providers'), 'providers', provider, 'providerInstanceId'),
    inherited: normalizeSelection({
      inheritedProviderInstanceId: field(capabilities, 'inheritedProviderInstanceId'),
      inheritedModel: field(capabilities, 'inheritedModel'),
      inheritedOptions: field(capabilities, 'inheritedOptions'),
    }),
    runtimeMode: mode == null ? null : identifier(mode, 'runtimeMode'),
  }
}
