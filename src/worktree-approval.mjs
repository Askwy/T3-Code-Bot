import { isDeepStrictEqual } from 'node:util'
import { checkWorkspace } from './host-scope.mjs'
import { mergeTarget } from './merge-git.mjs'
import { normalizePaths } from './artifacts.mjs'
import { fingerprint } from './task-store.mjs'

// The trusted host bridge issues a short-lived, in-process capability. It is
// intentionally lost on JSON round trips, so stdin cannot impersonate a host
// that implements write confinement. The only durable permission is the
// resulting v4 reservation for the exact request and selected step.
const approvals = new WeakMap()
const binding = (ctx, policy, message) =>
  fingerprint([ctx.root, ctx.owner, ctx.project, ctx.userId, policy, message])

export function verifyCheckout(ctx, status, list) {
  if (list?.isRepo !== true || list.isAtRepositoryRoot !== true || !Array.isArray(list.refs) ||
      status?.attached !== false || status.worktreePath != null) return null
  checkWorkspace(ctx.root, { workspaceRoot: status.projectWorkspaceRoot }, null)
  const target = mergeTarget(ctx.root)
  if (!target || target.ref !== 'refs/heads/' + status.branch) return null
  const current = list.refs.filter(r => r.current === true)
  if (current.length !== 1 || current[0].isRemote || current[0].name !== status.branch) return null
  checkWorkspace(ctx.root, { workspaceRoot: current[0].worktreePath }, null)
  return target
}

// Only a trusted adapter may supply the scope enforcement result. All three
// observations are checked again before minting the dispatch capability.
export function attestWorkspace(ctx, policy, message, status, list, target, enforced) {
  const plan = policy.parallel
  const job = plan.jobs.find(j => j.step === message.input.step)
  if (!job || !target || !isDeepStrictEqual(verifyCheckout(ctx, status, list), target)) return null
  const proof = { isolated: true, enforced: true, read: 'project', base: plan.base, writes: normalizePaths(job.writes) }
  if (!isDeepStrictEqual(proof, enforced)) return null
  const grant = structuredClone(proof)
  approvals.set(grant, { target, bound: binding(ctx, policy, message) })
  return grant
}

export function consumeWorkspace(proof, ctx, policy, message) {
  const approval = approvals.get(proof)
  if (!approval) return false
  approvals.delete(proof)
  return approval.bound === binding(ctx, policy, message) && isDeepStrictEqual(approval.target, mergeTarget(ctx.root))
}
