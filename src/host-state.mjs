// The v4 operation log is the source of truth. No long transaction crosses
// an external configuration call. A readback of the old value is not proof
// that a previously issued change will never arrive.
export function pendingSwitch(db, requestId, scope = {}) {
  // Either missing component makes the cross-request SQL equality NULL.
  // Keep the common request-only lookup on bot_operations' primary key.
  const { environmentId, threadId } = scope
  const byThread = environmentId != null && threadId != null
  const match = byThread ? `(p.request=? OR (json_extract(p.receipt,'$.binding.environmentId')=?
    AND json_extract(p.receipt,'$.binding.threadId')=?))` : 'p.request=?'
  const row = db.prepare(`SELECT p.request,p.operation_id FROM bot_operations p
    WHERE p.operation='host.switch' AND json_extract(p.receipt,'$.plan.state')='ready'
      AND ${match}
      AND NOT EXISTS (
        SELECT 1 FROM bot_operations v WHERE v.request=p.request
          AND v.operation IN ('host.verify','host.settle')
          AND json_extract(v.receipt,'$.planId')=p.operation_id
          AND json_extract(v.receipt,'$.check.state') IN ('confirmed','resolved')
      )
    ORDER BY p.rowid DESC LIMIT 1`)
    .get(...(byThread ? [requestId, environmentId, threadId] : [requestId]))
  return row ? { requestId: row.request, planId: row.operation_id } : null
}

// A committed intent survives a process or Git failure. It never gives a
// subsequent caller permission to repeat the write.
export function pendingMerge(db, requestId) {
  const row = db.prepare(`SELECT m.operation_id,m.receipt,m.revision FROM bot_operations m
    WHERE m.request=? AND m.operation='host.merge' AND NOT EXISTS (
      SELECT 1 FROM bot_operations a WHERE a.request=m.request
      AND a.operation IN ('host.accept','host.abortMerge')
      AND json_extract(a.receipt,'$.mergeId')=m.operation_id)
    ORDER BY m.rowid DESC LIMIT 1`).get(requestId)
  return row ? { mergeId: row.operation_id, revision: row.revision, ...JSON.parse(row.receipt).merge } : null
}
