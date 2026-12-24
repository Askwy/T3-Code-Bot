#!/usr/bin/env node
// Route read-only requests before loading SQLite, the panel or the workspace.
if (process.argv[2] === 'bot' || process.argv[2] === 'preview') {
  const { runBot } = await import('./bot.mjs')
  await runBot(process.argv.slice(process.argv[2] === 'bot' ? 3 : 2))
} else {
  await import('./dynamic-dev.mjs')
}
