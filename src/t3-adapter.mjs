import { normalizeRequest } from './request.mjs'

function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new TypeError('T3 快照或策略字段需要 JSON 对象')
  }
  return value
}

/** Convert already-supplied T3 data to a preview request. No host calls. */
export function fromT3(snapshot) {
  const { capabilities, environmentId, thread, project, selected } = object(snapshot)
  if (thread != null) object(thread)
  if (project != null) object(project)
  // Apply the same strict schema as preview(). Unknown host fields are
  // irrelevant, but misspelled policies must never turn into defaults.
  const input = {
    v: 1, op: 'policy.resolve', environmentId, capabilities, selected,
    currentThread: thread?.modelSelection, projectDefault: project?.defaultModelSelection,
  }
  for (const key of ['aliases', 'policies', 'allowedInstances', 'access', 'prompt']) {
    if (Object.hasOwn(snapshot, key)) input[key] = snapshot[key]
  }
  const { catalog, currentThread, projectDefault, aliases, selected: selection } = normalizeRequest(input)
  const runtimeMode = thread?.runtimeMode ?? catalog.runtimeMode
  if (runtimeMode !== null && typeof runtimeMode !== 'string') throw new TypeError('线程权限模式需要文本')

  // One source of truth after selection. Never re-attach the inherited
  // selection to capabilities when the thread explicitly cleared it.
  const request = {
    v: 1, op: 'policy.resolve', environmentId: catalog.environmentId,
    capabilities: { providers: catalog.providers, runtimeMode },
    currentThread, projectDefault, selected: selection,
  }
  if (Object.hasOwn(input, 'aliases')) request.aliases = aliases
  for (const key of ['policies', 'allowedInstances', 'access', 'prompt']) {
    if (Object.hasOwn(input, key)) request[key] = structuredClone(input[key])
  }
  return request
}
