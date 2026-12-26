// Use one set of prepared statements for the synchronous, sequential reads
// in a single projection. Results and bound values are never memoized.
export function boardQueries(db) {
  const statements = new Map()
  return {
    prepare(sql) {
      if (!statements.has(sql)) statements.set(sql, db.prepare(sql))
      return statements.get(sql)
    },
  }
}

// Repeated titles, event labels and criteria use the same pure text checks.
// Keep this map local to one view; row-specific ID checks still run first.
export function checkedText(check) {
  const values = new Map()
  return text => {
    if (!values.has(text)) values.set(text, check(text))
    return values.get(text)
  }
}
