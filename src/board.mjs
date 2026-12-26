import path from 'node:path'
import { projectStatusReader } from './queue.mjs'
import { boardQueries, checkedText } from './board-read.mjs'
import { createPanelLive } from './panel-live.mjs'
import { detect } from './trees.mjs'
import { contains, pathKey } from './workspace.mjs'
import { hostProject, panelAgentIds, panelProgress, panelText, taskProjection } from './panel-task.mjs'

const closed = new Set(['completed', 'cancelled'])
const stages = {
  queued: '等待写入权', waiting: '等待你确认', completed: '已交付', cancelled: '已取消',
}

function nextStep(job, report) {
  if (closed.has(job.state)) return null
  if (job.state === 'queued') return {
    to: ['main'], task: '取得写入权后核对项目现场',
    when: null,
  }
  if (job.needsNewDecision) return { to: ['main'], task: '核对现场并重新提问', when: null }
  if (job.state === 'waiting') return { to: ['user'], task: job.waitingFor, when: '等待答复' }
  if (report?.handoff) return report.handoff
  return { to: [], task: job.progress?.next || '等待主控安排下一步', when: null }
}

function team(job, report) {
  const agents = report?.agents.map(agent => ({ ...agent })) ?? []
  const lead = agents.find(agent => agent.id === 'main')
  if (!lead) {
    const delegated = agents.some(agent => agent.state === 'active')
    agents.unshift({
      id: 'main', role: '主控', name: '主控智能体',
      state: delegated ? 'coordinating' : 'active',
      work: delegated ? '协调分工与验收' : report?.stage || '已取得写入权，待更新具体进展',
    })
  }
  const review = job.outcome?.review
  if (review && !agents.some(agent => [agent.name, agent.id, agent.threadId].includes(review.by) || /审查|复核|review/i.test(agent.role))) {
    agents.push({ id: 'review-' + job.id, name: '审查智能体', role: '审查', work: review.conclusion, state: 'done' })
  }
  for (const agent of agents) {
    if (job.state === 'queued') {
      agent.state = 'planned'
      if (agent.id === 'main') agent.work = '排队中，等待取得写入权'
    }
    if (job.state === 'waiting' && !['done', 'stopped', 'planned'].includes(agent.state)) agent.state = 'waiting'
    if (closed.has(job.state) && !['done', 'stopped'].includes(agent.state)) {
      agent.state = job.state === 'completed' && agent.state !== 'planned' ? 'done' : 'stopped'
      if (job.state === 'completed' && review && /审查|复核|review/i.test(agent.role)) {
        agent.state = 'done'
        agent.work = review.conclusion
      }
    }
    if (agent.id === 'main') {
      if (job.state === 'waiting') agent.work = job.needsNewDecision ? '旧问题已失效，请重新提问' : '等待你的决定'
      if (job.state === 'completed') agent.work = job.outcome?.result || '已交付'
      if (job.state === 'cancelled') agent.work = job.outcome?.reason || '已取消'
    }
  }
  return agents.sort((a, b) => Number(b.id === 'main') - Number(a.id === 'main'))
}

function item(db, row, links, { identity, readStatus, projectTask, check }, visibleIndex) {
  // A queued bot request has no work or handoff yet. The queue's status()
  // counts all conflicting writers, including other users and workspaces.
  const job = visibleIndex !== undefined && row.state === 'queued'
    ? { ...row, ahead: visibleIndex, progress: null }
    : readStatus(row.id)
  const bot = projectTask(job, identity, links)
  const events = db.prepare(`SELECT revision, action, label, detail, created FROM activity
    WHERE request=? ORDER BY revision DESC LIMIT 60`).all(row.id)
  const report = job.report
  const agents = team(job, report)
  const stage = job.needsNewDecision ? '等待新主控重新提问' :
    stages[job.state] || report?.stage || (job.progress ? '进度已更新' : '主控已接单')
  const next = nextStep(job, report)
  const display = bot ? check : value => value
  if (bot) panelAgentIds(agents, next)
  if (bot && next) {
    next.task = display(next.task)
    next.when = display(next.when)
  }
  const active = agents.filter(a => a.state === 'active')
  const owners = active.length ? active.map(a => a.name) : []
  if (job.state === 'waiting') owners.push(job.needsNewDecision ? '原问题已失效' : '主控等待答复')
  if (job.state === 'queued') owners.push(job.ahead ? `前方 ${job.ahead} 项需求` : '等待取得写入权')
  for (const agent of agents) {
    if (job.state === 'active' || job.state === 'waiting') {
      const main = agent.id === 'main'
      const threadId = main ? job.owner : agent.threadId
      // A typed report by itself does not authenticate a bot worker. Only
      // emit its link when the P3 record also identifies that same worker.
      const linked = bot ? identity && (main || links.some(link => link.request === job.id &&
        link.attemptId && link.threadId === threadId && link.parent === job.owner))
        : identity || !main || /^[a-f\d-]{32,36}$/i.test(threadId)
      if (threadId && linked) {
        links.push({
          request: row.id, agent: agent.id, threadId,
          projectId: identity?.projectId ?? null,
          parent: main ? null : job.owner,
        })
      }
    }
    delete agent.threadId
    if (bot) {
      agent.role = display(agent.role)
      agent.name = display(agent.name)
      agent.work = display(agent.work)
    }
  }
  const timeline = events.map(event => ({
    time: event.created, label: display(event.label), detail: display(event.detail), action: event.action,
  }))
  if (!timeline.length) timeline.push({ time: row.updated, label: display(stage), detail: display(job.progress?.next || ''), action: 'legacy' })
  return {
    id: job.id, goal: display(job.goal), state: job.state, stage: display(stage), owners: owners.map(display), agents, next,
    ...(job.needsNewDecision ? { needsNewDecision: true } : {}),
    risk: job.risk, created: row.created, updated: job.updated, timeline,
    progress: bot ? panelProgress(job.progress) : job.progress,
    result: display(job.outcome?.result || job.outcome?.reason),
    verified: (job.outcome?.verified ?? []).map(display), gaps: (job.outcome?.gaps ?? []).map(display),
    ...(bot ? { bot } : {}),
  }
}

// The panel feed is read-only. An unused managed directory needs a selectable
// row without creating a project or putting an absolute path in a saved ID.
const currentFolder = '@current'

function selection(db, catalog, { selected, root = process.cwd(), projectId, exportOnly }) {
  const current = detect(db, path.resolve(root))
  const scoped = Boolean(current.treeRoot) || selected === currentFolder
  const exact = scoped || current.enabled
  const key = pathKey(current.projectRoot)
  const locations = exact
    ? db.prepare('SELECT project,folder FROM locations WHERE folder=?').all(key)
    : db.prepare('SELECT project,folder FROM locations').all()
      .filter(loc => contains(loc.folder, root))
      .sort((a, b) => b.folder.length - a.folder.length)
  const nearest = locations[0]?.folder
  const nearby = new Set(locations.filter(loc => loc.folder === nearest).map(loc => loc.project))
  const local = catalog.filter(p => (exact && pathKey(p.root) === key) || nearby.has(p.tag))

  // A shared T3 ID can disambiguate records at this path, but must never
  // select a parent or sibling in place of a managed child.
  const explicit = catalog.find(p => p.tag === selected)
  const candidates = scoped ? local : catalog
  const byId = projectId ? candidates.filter(p => hostProject(p.identity)?.projectId === projectId) : []
  const matches = byId.length ? byId : local
  const preview = exact && !matches.length ? { tag: currentFolder, root: current.projectRoot, unfinished: 0 } : null
  if (exportOnly && catalog.length && !explicit && !preview &&
      (matches.length !== 1 || (projectId && !current.treeRoot && !byId.length))) {
    throw new Error('无法确定要导出的项目，请在项目目录运行，或用 --root 或 --project-id 选定项目')
  }
  const project = explicit ?? matches[0] ?? preview ?? catalog[0]
  const here = project && locations.find(loc => loc.project === project.tag)
  const entryRoot = here && here.folder !== pathKey(project.root) ? here.folder : project?.root
  const access = !project || project === preview || here?.folder === key ? current : detect(db, entryRoot)
  return { project, preview, access }
}

function catalogView(db, options) {
  const catalog = db.prepare(`SELECT p.tag,p.root,p.identity,
    COUNT(CASE WHEN r.state IN ('active','queued','waiting') THEN 1 END) AS unfinished,
    MAX(COALESCE(r.updated,p.created)) AS recent
    FROM projects p LEFT JOIN requests r ON p.tag=r.project
    GROUP BY p.tag ORDER BY unfinished DESC, recent DESC, p.tag`).all()
  const { project, preview, access } = selection(db, catalog, options)
  const choices = preview ? [preview, ...catalog] : catalog
  const names = new Map()
  for (const choice of choices) {
    const name = path.basename(choice.root)
    if (!names.has(name)) names.set(name, choice.tag)
    else if (names.get(name) !== choice.tag) names.set(name, null)
  }
  const projects = choices.map(project => {
    const name = path.basename(project.root) || project.root
    const duplicate = names.has(name) && names.get(name) !== project.tag
    const suffix = project === preview ? '当前目录' : project.tag.slice(0, 6)
    return { id: project.tag, name: duplicate ? `${name} · ${suffix}` : name,
      path: project.root, open: project.unfinished }
  })
  return { project, preview, access, projects }
}

const keyedConnections = new WeakSet()

function scopedView(db, { root, selected, viewerId }) {
  const unavailable = () => {
    throw Object.assign(new Error('无法确定当前用户和已登记的项目目录。'), { code: 'PROJECT_UNAVAILABLE' })
  }
  if (typeof viewerId !== 'string' || !viewerId || viewerId.trim() !== viewerId ||
      typeof selected !== 'string' || !selected.trim() || selected === currentFolder ||
      typeof root !== 'string' || !root.trim() || db.prepare('PRAGMA user_version').get().user_version !== 4) {
    unavailable()
  }
  const project = db.prepare('SELECT tag,root,identity FROM projects WHERE tag=?').get(selected)
  const key = pathKey(root)
  if (!project || (pathKey(project.root) !== key &&
      !db.prepare('SELECT 1 FROM locations WHERE project=? AND folder=?').get(selected, key))) unavailable()

  // Match task-cli's path normalization before LIMIT, including Windows
  // Unicode case folding that SQLite's built-in NOCASE does not cover.
  if (!keyedConnections.has(db)) {
    db.function('panel_path_key', { deterministic: true, directOnly: true }, pathKey)
    keyedConnections.add(db)
  }
  const projects = [{ id: selected, name: path.basename(path.resolve(root)) || '当前项目', open: 0 }]
  return { project, access: detect(db, root), projects }
}

function projectTasks(db, project, root, viewerId) {
  const scoped = viewerId !== undefined
  const source = scoped ? `FROM requests r JOIN bot_requests b ON b.request=r.id
    WHERE r.project=? AND b.user_id=? AND panel_path_key(b.root)=?` : 'FROM requests r WHERE r.project=?'
  const args = scoped ? [project.tag, viewerId, pathKey(root)] : [project.tag]
  const live = db.prepare(`SELECT r.id,r.created,r.updated,r.state,r.goal,r.risk ${source}
    AND r.state IN ('active','waiting','queued') ORDER BY r.state='queued',r.position`).all(...args)
  const history = db.prepare(`SELECT r.id,r.created,r.updated ${source}
    AND r.state IN ('completed','cancelled') ORDER BY r.updated DESC,r.position DESC LIMIT 20`).all(...args)
  const queries = boardQueries(db)
  const context = {
    readStatus: projectStatusReader(queries, project.tag, null), projectTask: taskProjection(queries),
    identity: hostProject(project.identity), check: checkedText(panelText),
  }
  const links = []
  const tasks = []
  for (const row of [...live, ...history]) {
    tasks.push(item(queries, row, links, context, scoped ? tasks.length : undefined))
  }
  return { links, tasks, open: live.length }
}

// One read transaction gives the roster, handoff and timeline a consistent revision.
// Only the selected project's work is sent to the window.
function readBoard(db, { selected, root, projectId, exportOnly = false, viewerId } = {}, readTasks) {
  db.exec('BEGIN')
  try {
    const scoped = viewerId !== undefined
    const { project, preview, access, projects } = scoped
      ? scopedView(db, { selected, root, viewerId })
      : catalogView(db, { selected, root, projectId, exportOnly })
    const { links, tasks, open } = project && project !== preview
      ? readTasks(db, project, root, viewerId, access) : { links: [], tasks: [], open: 0 }
    if (scoped) projects[0].open = open
    const entry = access.enabled ? 'enabled' : access.source === 'unknown' ? 'unknown' : 'missing'
    const data = { projects, selected: project?.tag ?? null, entry, entrySource: access.source, tasks }
    return { data, links }
  } finally {
    db.exec('COMMIT')
  }
}

export function board(db, options) {
  return readBoard(db, options, projectTasks)
}

// Only the feed's read-only connection retains a single SQL projection.
// Check the binding and the filesystem on every poll, even without commits.
// projectLive clears/replaces observations on each frame. Only the final
// serialized line leaves this reader; callers cannot mutate retained tasks.
export function createPanelReader(db, liveOptions) {
  const projectLive = createPanelLive(liveOptions)
  const version = db.prepare('PRAGMA main.data_version')
  const writes = db.prepare('SELECT total_changes() AS count')
  let last
  function render(options, sequence, canReadHost) {
    const previous = last
    last = undefined
    const { data, links } = readBoard(db, options, (connection, project, root, viewerId, access) => {
      const revision = version.get().data_version
      const count = writes.get().count
      const binding = JSON.stringify([project.tag, project.identity, pathKey(root ?? process.cwd()),
        viewerId, access.projectRoot, access.source])
      if (previous?.binding === binding && previous.revision === revision && previous.count === count) {
        last = previous
        return last.value
      }
      const value = projectTasks(connection, project, root, viewerId)
      last = { revision, count, binding, value }
      return value
    })
    if (previous?.binding !== last?.binding) projectLive({ tasks: [] }, [])
    projectLive(data, canReadHost ? links : [])
    return JSON.stringify({ data, sequence, time: new Date().toISOString() })
  }
  function close() {
    last = undefined
    projectLive({ tasks: [] }, [])
  }
  return { render, close }
}
