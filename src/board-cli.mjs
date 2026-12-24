import { parseArgs } from 'node:util'
import { serveArchive } from './archive-cli.mjs'
import { openBoard } from './board-store.mjs'

const help = `bot board · 本机任务看板

  bot board serve --binding 面板绑定值 --root 实际工程目录 --home 版本4任务库目录

三个参数均须明确指定，数据目录须位于工程外。
只读查看本机用户、T3 绑定和实际目录均匹配的任务。未绑定的终端记录不会自动关联。
仅在用户确认后由已配对的面板提交登记，待办单独保存在任务库目录的 board.sqlite。
登记不会启动执行、派工或申请写入权。按 Ctrl+C 断开，连接码随即失效。`

function options(args) {
  const { tokens, positionals, values } = parseArgs({ args, allowPositionals: true, tokens: true,
    options: { binding: { type: 'string' }, root: { type: 'string' }, home: { type: 'string' } } })
  const { binding, root, home } = values
  if (positionals.length !== 1 || positionals[0] !== 'serve' || tokens.length !== 4 ||
      !root?.trim() || !home?.trim() || !binding || !/^[\w-]{1,4096}$/.test(binding)) throw Error()
  const bytes = Buffer.from(binding, 'base64url')
  if (bytes.toString('base64url') !== binding) throw Error()
  const ids = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (!Array.isArray(ids) || ids.length !== 2) throw Error()
  return { environmentId: ids[0], projectId: ids[1], root, home }
}

export async function runBoardCommand(args) {
  if (!args.length || (args.length === 1 && ['--help', '-h'].includes(args[0]))) return console.log(help)
  let store
  try {
    store = await openBoard(options(args))
    const { server, code } = await serveArchive(store)
    console.log('任务看板仅本机有效。只向可信面板提供连接码，按 Ctrl+C 断开。\n' + code)
    await new Promise(resolve => server.once('close', resolve))
  } catch {
    console.error('无法启动本机任务看板，请核对面板绑定值、实际工程目录和版本 4 任务库。用 bot board --help 查看用法。')
    process.exitCode = 2
  } finally { store?.close() }
}
