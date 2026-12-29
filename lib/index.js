/**
 * dsh-project-milestones — host half (tools + HTTP routes).
 *
 * One project = one requirement. The agent creates a project, writes a
 * two-level milestone plan (stages -> steps), signs steps off one by one and
 * reports progress. Each project has its own file record; a conversation is
 * bound to its project so two sessions never write the same stages.
 *
 * The state lives in a plugin-owned JSON document under
 * `<DSH_HOME>/project-milestones/projects.json` (written atomically).
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { homedir } from 'node:os'
import {
  ProjectStore,
  advanceAfterComplete,
  findBySessionOrName,
  getSessionTask,
  sessionTaskView,
  defaultDataDir,
  normalizeName,
  renderReport,
  summarize,
  validateStages,
  newId,
  isProjectClosed,
  applyProjectContext,
  projectContext,
  renderBrief,
  renderProjectIndex,
  stagesWithResults,
  normalizeEstimate,
  formatEstimate,
  stageEstimate,
  estimateOf,
  estimateLine,
  unestimatedUnits,
} from './model.js'
import { readSessionEvents, summarizeSession, callAdoptModel } from './adopt.js'
import {
  DEFAULT_STALE_STEPS,
  STALE_KIND,
  LOCK_KIND,
  HOLD_KIND,
  readCell,
  sessionEvents,
  stepIndex,
  staleDue,
  staleReminder,
  lockNotice,
  blocksTool,
  openUnits,
  planStagesChanged,
  cleanNeed,
  cleanReason,
} from './enforcement.js'

export const name = 'project-milestones'
export const inject = ['tools']

// Settings schema. The plugin source is junction-linked into a profile, so a
// static `import '@deepseek-ai/schemastery'` from the output directory cannot
// resolve the profile's copy. Resolve it through the profile anchor instead.
function loadSchema() {
  const profileDir = String(process.env.DSH_PROFILE_DIR ?? '').trim() || join(homedir(), '.dsh', 'profiles', 'desktop')
  try {
    const req = createRequire(join(profileDir, 'noop.js'))
    const mod = req('@deepseek-ai/schemastery')
    return mod?.default ?? mod
  } catch { return null }
}
const Schema = loadSchema()
export const Config = Schema?.object({
  // Empty means the default location under $DSH_HOME/project-milestones.
  dataDir: Schema.string().default(''),
  // Backwards-compatible alias of holdOpenList (kept for old profile rows).
  holdOpenProject: Schema.boolean().default(true),
  // `.volatile()` is what makes a field editable from the plugin page without
  // a remount; an ordinary field is validated but never rendered.
  guardUnsignedCompletions: Schema.boolean().default(true).volatile(),
  holdOpenList: Schema.boolean().default(true).volatile(),
  remindStalePlan: Schema.boolean().default(true).volatile(),
  stalePlanSteps: Schema.number().default(DEFAULT_STALE_STEPS).volatile(),
  // Off by default: this stops every tool but the plan's own, so it is a
  // deliberate choice rather than something a user discovers mid-task.
  lockStalePlan: Schema.boolean().default(false).volatile(),
}) ?? undefined

export const PROGRESS_ROUTE = '/project-milestones/progress'
export const ADOPT_ROUTE = '/project-milestones/adopt'
export const SESSIONS_ROUTE = '/project-milestones/sessions'
export const LIFECYCLE_ROUTE = '/project-milestones/lifecycle'
export const NOTES_ROUTE = '/project-milestones/notes'
export const ESTIMATE_ROUTE = '/project-milestones/estimate'
const STORE_FILE_VERSION = 1

function now() { return new Date().toISOString() }

function sessionIdOf(exec) {
  const id = exec?.agent?.session?.id
  return typeof id === 'string' ? id : ''
}

function projectView(project) {
  const sum = summarize(project)
  return {
    id: project.id,
    name: project.name,
    goal: project.goal ?? '',
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    closedAt: project.closedAt ?? null,
    closedBy: project.closedBy ?? null,
    stages: stagesWithResults(project),
    context: projectContext(project),
    brief: renderBrief(project).brief,
    ...sum,
  }
}

/** Refuse to change a project the user has closed until they reopen it. */
function requireOpenProject(project, action) {
  if (isProjectClosed(project)) {
    throw new Error(`${action}: project ${JSON.stringify(project.name)} is closed since ${project.closedAt}; ask the user whether to reopen it with project_reopen (only when the user asks to continue)`);
  }
}

/**
 * Read the archive set the host persists under $DSH_HOME/storages/workspace.json.
 * This is the same durable record `workspaceRegistry.archiveSession` writes, so
 * it is a safe startup backstop for archives that happened while this plugin
 * was disabled or crashed. It is NEVER used to decide that a missing session
 * was deleted: only the explicit archive set counts as archived.
 */
export function readArchivedSessionIds(file) {
  const ids = new Set()
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    const list = raw?.global?.archivedSessionIds
    if (Array.isArray(list)) for (const id of list) if (typeof id === 'string' && id !== '') ids.add(id)
  } catch { /* no registry yet: nothing to reconcile */ }
  return ids
}

/** Decode one `~XXXX` escaped session-directory segment written by the recycle bin. */
function decodeTrashSegment(encoded) {
  return String(encoded).replace(/~([0-9A-F]{4})/g, (_whole, hex) => String.fromCharCode(parseInt(hex, 16)))
}

/**
 * Session ids currently sitting in the recycle bin at `$DSH_HOME/session-trash/`.
 * The bin belongs to the session delete plugin: one directory per trashed
 * session, named `<UTC timestamp>-<encoded session directory segment>`. The
 * directories themselves are the durable truth (the plugin's own manifest lives
 * elsewhere and reconciles against them), so they are read directly; both the
 * raw segment (older entries) and its `~XXXX`-decoded form are candidates for
 * the original session id. Never throws: no recycle bin means an empty set.
 */
export function readTrashedSessionIds(trashRoot) {
  const ids = new Set()
  try {
    for (const ent of readdirSync(trashRoot, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      const m = /^\d{8}T\d{6}Z-(.+)$/.exec(ent.name)
      if (!m) continue
      const rawSegment = m[1]
      const decoded = decodeTrashSegment(rawSegment)
      if (rawSegment !== '') ids.add(rawSegment)
      if (decoded !== '') ids.add(decoded)
    }
  } catch { /* no recycle bin yet: nothing trashed */ }
  return ids
}

/**
 * Housekeeping: drop session tasks whose conversation is in the durable
 * archive set or is sitting in the recycle bin. Archived conversations are
 * treated as closed, and a trashed one was deleted by the user (the session
 * delete plugin moves its directory to $DSH_HOME/session-trash without writing
 * the archive set), so their per-session cards disappear. Projects and project
 * bindings are never touched here: archiving or trashing a conversation must
 * not close a project.
 */
export async function purgeArchivedRecords(store, archiveFile, trashRoot) {
  const archived = readArchivedSessionIds(archiveFile)
  const trashed = trashRoot ? readTrashedSessionIds(trashRoot) : new Set()
  return store.mutateWhenChanged((data) => {
    const removed = []
    let changed = false
    for (const sid of Object.keys(data.sessionTasks ?? {})) {
      if (archived.has(sid) || trashed.has(sid)) { delete data.sessionTasks[sid]; removed.push(sid); changed = true }
    }
    return { changed, value: removed }
  })
}

/** Close one project record after a user confirmation has been obtained. */
export function closeProjectRecord(project, confirmation, { by = 'user', via = 'tool' } = {}) {
  if (isProjectClosed(project)) throw new Error(`project ${JSON.stringify(project.name)} is already closed (${project.closedAt})`)
  const before = summarize(project)
  project.closedAt = now()
  project.closedBy = by
  project.closeConfirmed = confirmation
  project.updatedAt = now()
  project.history.push({ at: now(), type: 'close', by, via, confirmed: confirmation, incomplete: !before.done, progress: before.progress })
  return {
    message: `Project ${JSON.stringify(project.name)} closed after user confirmation (${project.closedAt}); recorded in history. The plan is preserved and read-only until the user asks to reopen. ` +
      (before.done ? 'All items were complete.' : `Note: it was closed before all items were done (${before.stageDone}/${before.stageTotal} stages, ${before.stepDone}/${before.stepTotal} steps).`),
  }
}

/** Reopen one closed project record at the user's explicit request. */
export function reopenProjectRecord(project, confirmation, { by = 'user' } = {}) {
  if (!isProjectClosed(project)) throw new Error(`project ${JSON.stringify(project.name)} is not closed`)
  project.history.push({ at: now(), type: 'reopen', by, confirmed: confirmation, closedAt: project.closedAt })
  project.closedAt = null
  project.closedBy = null
  project.closeConfirmed = null
  project.updatedAt = now()
  const { report } = renderReport(project)
  return { message: `Project ${JSON.stringify(project.name)} reopened at the user's request; its plan, progress and binding are unchanged.\n\n${report}` }
}

function reportView(project) {
  const { report, summary } = renderReport(project)
  const { brief } = renderBrief(project)
  return { project: projectView(project), report, brief, summary }
}

/** Persist a sign-off result on the signed item itself (and its history). */
function setUnitResult(stages, id, result) {
  for (const st of stages) {
    if (st.id === id) st.result = result
    for (const s of st.steps ?? []) if (s.id === id) s.result = result
  }
}

/** Register one tool whose result is always a JSON-ish object rendered as text. */
function registerTool(ctx, def) {
  ctx.tools.register({
    name: def.name,
    description: def.description,
    parameters: def.parameters,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        if (typeof value?.message === 'string' && value.message !== '') return [{ type: 'text', text: value.message }]
        if (typeof value?.report === 'string') return [{ type: 'text', text: value.report }]
        return [{ type: 'text', text: JSON.stringify(value) }]
      },
    },
    execute: def.execute,
    ...(def.presentCall ? { presentCall: def.presentCall } : {}),
  })
}

export function apply(ctx, config = {}) {
  const dataDir = String(config.dataDir ?? '').trim() || defaultDataDir()
  const store = new ProjectStore(dataDir)
  // Settings come from the plugin row. reading each cell at call time keeps
  // `.volatile()` edits from the settings page live without a remount.
  const guardEnabled = () => readCell(config.guardUnsignedCompletions, true) !== false
  const holdEnabled = () => config.holdOpenProject === false ? false : readCell(config.holdOpenList, true) !== false
  const remindEnabled = () => readCell(config.remindStalePlan, true) !== false
  const lockEnabled = () => readCell(config.lockStalePlan, false) === true
  const staleSteps = () => {
    const value = Number(readCell(config.stalePlanSteps, DEFAULT_STALE_STEPS))
    return Number.isFinite(value) ? Math.max(2, Math.floor(value)) : DEFAULT_STALE_STEPS
  }

  // Per-session plan state, kept in this plugin instance only.
  const planClock = new WeakMap()      // session -> { touch, remind }
  const waitingSessions = new WeakSet() // declared wait_for_user this turn
  const lockedSessions = new WeakSet()  // tools frozen until the plan is answered
  const lockAnnounced = new WeakMap()   // session -> turn the lock was announced
  const heldTurn = new WeakMap()        // session -> turn already pulled back
  const releaseLock = (session) => { lockedSessions.delete(session) }
  const touchPlan = (session, step) => {
    if (step === null || step === undefined) return
    const clock = planClock.get(session)
    if (clock === undefined) planClock.set(session, { touch: step, remind: -Infinity })
    else clock.touch = Math.max(clock.touch, step)
  }
  const makeMessage = (text, kind) => ({
    id: newId('msg'), role: 'user',
    content: [{ type: 'text', text }],
    source: { kind },
  })

  /** Add the lock state to a failure inside an allowed tool. */
  const withLockNote = (execute) => async (args, exec) => {
    try {
      return await execute(args, exec)
    } catch (error) {
      const session = exec?.agent?.session
      const message = error instanceof Error ? error.message : String(error)
      if (session === undefined || !lockedSessions.has(session) || /plan lock/i.test(message)) throw error
      throw new Error(`${message} (the plan lock is still in place: a failed call does not release it)`)
    }
  }

  /** Announce a refusal without mutating anything. */
  const lockReasonFor = (session) => {
    const task = getSessionTask(store.snapshot(), String(session?.id ?? ''))
    const open = task ? openUnits(task.stages) : []
    const current = open.find((u) => u.status === 'in_progress') ?? open[0]
    return { reason: lockNotice(open.length, current?.content, staleSteps()) }
  }
  if (ctx.tools && typeof ctx.tools.guard === 'function') {
    ctx.tools.guard((exec) => {
      const session = exec?.agent?.session
      if (session === undefined || !lockedSessions.has(session)) return undefined
      // Turning the lock switch off must unfreeze a session that is already
      // locked, otherwise it stays stuck with no way back.
      if (!lockEnabled()) { releaseLock(session); return undefined }
      if (!blocksTool(exec.name, true, true)) return undefined
      return lockReasonFor(session)
    })
  } else {
    ctx.logger?.warn?.('project-milestones: ctx.tools.guard is unavailable; the stale-plan lock cannot block tools on this host')
  }

  const dshHome = String(process.env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh')
  const archiveFile = join(dshHome, 'storages', 'workspace.json')
  const trashRoot = join(dshHome, 'session-trash')
  const inTrash = (id) => readTrashedSessionIds(trashRoot).has(String(id ?? ''))
  const archivedIds = {
    has(id) { return readArchivedSessionIds(archiveFile).has(String(id ?? '')) },
  }

  const resolve = (data, exec, project) => {
    const found = findBySessionOrName(data, sessionIdOf(exec), project)
    if (found === undefined || found === null) throw new Error('project not found: pass project=<name or id>, or bind this session to one with project_open')
    return found
  }

  // ---- project_create -----------------------------------------------------
  registerTool(ctx, {
    name: 'project_create',
    description:
      'Create a milestone project for one requirement and bind the current conversation to it. Each project is independent: ' +
      'name it after the requirement, then write its stage plan with project_plan. The name must be unique.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', description: 'Short unique project name, one user requirement.' },
        goal: { type: 'string', description: 'Optional one-line goal of the requirement.' },
        estimateMinutes: { type: 'integer', minimum: 1, description: 'Only for an estimate the user explicitly gave for the whole project. Normally omit it: the project total is rolled up from the stage estimates in project_plan.' },
      },
      required: ['name'],
    },
    execute: (args, exec) => store.mutate((data) => {
      const nm = normalizeName(args?.name)
      if (nm === '') throw new Error('project_create: name is required')
      if (data.projects.some((p) => normalizeName(p.name) === nm)) {
        throw new Error(`project_create: a project named ${JSON.stringify(nm)} already exists; use project_open to bind it instead`)
      }
      const project = {
        id: newId('proj'), name: nm, goal: normalizeName(args?.goal), createdAt: now(), updatedAt: now(),
        stages: [], history: [],
      }
      const estimate = normalizeEstimate(args?.estimateMinutes)
      if (estimate !== null) project.estimateMinutes = estimate
      data.projects.push(project)
      const sid = sessionIdOf(exec)
      if (sid !== '') data.bindings[sid] = project.id
      const effort = estimate === null ? '' : ` Estimated effort: ${formatEstimate(estimate)}.`
      return { message: `Project ${JSON.stringify(nm)} created (id ${project.id}) and bound to this conversation.${effort} Next: call project_plan with the full stage plan.` }
    }),
    presentCall: (args) => ({ card: 'generic', title: 'Create project', kind: 'other', content: [{ type: 'text', text: String(args?.name ?? 'project') }] }),
  })

  // ---- project_open -------------------------------------------------------
  registerTool(ctx, {
    name: 'project_open',
    description:
      'Bind the current conversation to an existing milestone project (by name or id) and return its complete SHARED BRIEF: ' +
      'goal, status, current item, next work, summary, decisions, blockers, files and the plan with recorded results. ' +
      'At the start of a new conversation, if the user\'s request continues or touches an existing project from the injected project index, ' +
      'call project_open BEFORE planning or answering about it. This is the cross-conversation handoff: no separate handoff document is needed.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { project: { type: 'string', description: 'Project name or id.' } },
      required: ['project'],
    },
    execute: (args, exec) => store.mutate((data) => {
      const found = findBySessionOrName(data, '', String(args?.project ?? ''))
      if (!found) throw new Error(`project_open: no project named ${JSON.stringify(args?.project)}`)
      const sid = sessionIdOf(exec)
      if (sid !== '') data.bindings[sid] = found.id
      const { brief } = renderBrief(found)
      return { message: `Bound to project ${JSON.stringify(found.name)}. This is its shared brief — read it before continuing; it is shared across conversations.\n\n${brief}` }
    }),
  })

  // ---- project_plan -------------------------------------------------------
  registerTool(ctx, {
    name: 'project_plan',
    description:
      'Record or replace the complete milestone plan of the current project. ALWAYS send the whole plan. Two levels: ' +
      'each stage is a milestone; its `steps` are ordered sub-steps. A stage with no steps is a single milestone signed off directly. ' +
      'Keep exactly one unit in_progress: a step inside the first unfinished stage, or that stage itself once its steps are all done. ' +
      'COPY existing stage_id / step_id verbatim on every rewrite. Never mark finished work completed here - use project_complete_step. ' +
      'EFFORT ESTIMATES ARE PART OF THE PLAN: every stage and every step should carry estimateMinutes (a realistic positive integer, in minutes); ' +
      'the host rolls stage estimates up into the project total automatically, so do not send a project-level estimateMinutes unless the user explicitly gave one. ' +
      'When you rewrite the plan, resend the estimates too — an omitted estimateMinutes on an existing item is kept, null clears it.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        project: { type: 'string', description: 'Optional project name or id; defaults to the project bound to this conversation.' },
        estimateMinutes: { type: ['integer', 'null'], minimum: 1, description: 'Optional explicit project-level total; normally omit it so the total is rolled up from stage estimates. Pass null to remove an explicit total and return to roll-up.' },
        stages: {
          type: 'array',
          description: 'The complete ordered list of stages. Replaces the previous plan.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              stage_id: { type: 'string', description: 'Stable id copied verbatim on rewrite.' },
              content: { type: 'string', description: 'Milestone name.' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
              estimateMinutes: { type: ['integer', 'null'], minimum: 1, description: 'Estimated effort of this stage in minutes (positive integer). null clears it; omitted keeps the previous value.' },
              steps: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    step_id: { type: 'string', description: 'Stable id copied verbatim on rewrite.' },
                    content: { type: 'string' },
                    status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
                    estimateMinutes: { type: ['integer', 'null'], minimum: 1, description: 'Estimated effort of this step in minutes (positive integer). null clears it; omitted keeps the previous value.' },
                  },
                  required: ['content'],
                },
              },
            },
            required: ['content'],
          },
        },
      },
      required: ['stages'],
    },
    execute: (args, exec) => store.mutate((data) => {
      const project = resolve(data, exec, args?.project)
      requireOpenProject(project, 'project_plan')
      const previous = project.stages ?? []
      // The guard: a rewrite must not newly complete a unit without sign-off.
      const problems = guardEnabled() ? unsignedCompletions(previous, args?.stages) : []
      if (problems.length > 0) {
        throw new Error(
          `project_plan refused: ${problems.join('; ')}. Sign finished items off with project_complete_step first; ` +
          'project_plan only rewrites the plan.',
        )
      }
      const stages = validateStages(args?.stages, { previous })
      // A brand-new plan must start cleanly: exactly the current unit active.
      project.stages = stages
      if (Object.prototype.hasOwnProperty.call(args ?? {}, 'estimateMinutes')) {
        const estimate = normalizeEstimate(args?.estimateMinutes)
        if (estimate === null) delete project.estimateMinutes
        else project.estimateMinutes = estimate
      }
      project.updatedAt = now()
      project.history.push({ at: now(), type: 'plan', stages: stages.length })
      const { report } = renderReport(project)
      return { message: `Plan saved for ${JSON.stringify(project.name)}.\n\n${report}` }
    }),
    presentCall: (args) => ({ card: 'generic', title: 'Update project plan', kind: 'other', content: [{ type: 'text', text: Array.isArray(args?.stages) ? `${args.stages.length} stages` : 'plan' }] }),
  })

  // ---- project_complete_step ----------------------------------------------
  registerTool(ctx, {
    name: 'project_complete_step',
    description:
      'Sign off ONE finished unit of the current project: pass the stage_id or step_id (preferred) and a short result. ' +
      'The host marks it completed and promotes the next serial unit to in_progress. A stage can only be signed off ' +
      'after all its steps are done. Call this the moment a step or stage is finished, then relay the new status to the user. ' +
      'The result is PERSISTED on the item and shown to every later conversation that opens this project: record what was actually ' +
      'done or verified (evidence, changed file, outcome), not just "done".',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        project: { type: 'string', description: 'Optional project name or id; defaults to the bound project.' },
        id: { type: 'string', description: 'stage_id or step_id of the item to sign off.' },
        result: { type: 'string', description: 'What is now true or changed as a result of finishing this unit.' },
      },
      required: ['id', 'result'],
    },
    execute: (args, exec) => store.mutate((data) => {
      const project = resolve(data, exec, args?.project)
      requireOpenProject(project, 'project_complete_step')
      const id = String(args?.id ?? '').trim()
      if (id === '') throw new Error('project_complete_step: id is required')
      const before = project.stages
      const beforeSum = summarize(project)
      const stages = advanceAfterComplete(before, id)
      // Find the signed-off unit for the report.
      let signed = null
      for (const st of before) {
        if (st.id === id) signed = { kind: 'stage', content: st.content }
        for (const s of st.steps) if (s.id === id) signed = { kind: 'step', content: s.content, stage: st.content }
      }
      project.stages = stages
      const signedResult = String(args?.result ?? '').trim()
      if (signedResult !== '') setUnitResult(project.stages, id, signedResult)
      project.updatedAt = now()
      project.history.push({ at: now(), type: 'complete', id, result: signedResult })
      const after = summarize(project)
      const nextText = after.current
        ? `Next: ${after.current.kind} ${JSON.stringify(after.current.content)}${after.current.stage ? ` (in stage ${JSON.stringify(after.current.stage)})` : ''}`
        : 'All stages are complete.'
      const message = `Signed off ${signed?.kind ?? 'unit'} ${JSON.stringify(signed?.content ?? id)}: ${String(args?.result ?? '').trim() || 'done'}. ` +
        `Progress ${after.progress}% (stages ${after.stageDone}/${after.stageTotal}, steps ${after.stepDone}/${after.stepTotal}). ${nextText}`
      return { message }
    }),
  })

  // ---- project_status -----------------------------------------------------
  registerTool(ctx, {
    name: 'project_status',
    description:
      'Read the complete SHARED BRIEF of the current project: goal, status, current item, next work, summary, decisions, ' +
      'blockers, files and the plan with recorded results. Use it when returning to a project or before reporting where it stands.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { project: { type: 'string', description: 'Optional project name or id; defaults to the bound project.' } },
    },
    execute: (args, exec) => {
      const data = store.snapshot()
      const project = resolve(data, exec, args?.project)
      const { brief } = renderBrief(project)
      return { report: brief, brief }
    },
  })

  // ---- project_list -------------------------------------------------------
  registerTool(ctx, {
    name: 'project_list',
    description: 'List every cross-session project with its id, progress, open/closed state, current work and a short shared-context preview. ' +
      'Use this to find the project a new conversation should project_open.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    execute: () => {
      const data = store.snapshot()
      const rows = data.projects.map((p) => {
        const s = summarize(p)
        const ctx = projectContext(p)
        const preview = ctx.summary ? ` · ${normalizeName(ctx.summary).slice(0, 180)}` : ''
        const effort = s.estimateMinutes !== null ? ` · estimate ${formatEstimate(s.estimateMinutes)}` : ''
        return `- ${p.name} (id ${p.id}) — ${s.progress}%${effort} · stages ${s.stageDone}/${s.stageTotal} · steps ${s.stepDone}/${s.stepTotal}${s.closed ? ` · closed (${p.closedAt})` : s.done ? ' · all items complete (open)' : s.current ? ` · current: ${s.current.content}` : ''}${preview}`
      })
      return { report: rows.length > 0 ? rows.join('\n') + '\n\nCall project_open with a project name or id to load its full shared brief.' : 'No projects yet. Use project_create to start one.' }
    },
  })

  // ---- project_close / project_reopen -------------------------------------
  // User-confirmed lifecycle for projects. `confirmed: true` means the USER has
  // just told you (in this conversation) to close that project — either asked
  // you to close it, or answered yes to your question. Never call these on your
  // own because the plan is complete, and never infer consent from silence.
  registerTool(ctx, {
    name: 'project_close',
    description:
      'Close a project after the USER explicitly confirms. Use ONLY when the user tells you to close it (or says yes after you asked). ' +
      'NEVER close automatically just because all stages are done. Pass the project name/id and confirmed=true; include the user\'s confirmation in `confirmation`. ' +
      'Closing keeps the plan readable but freezes it until the user asks to reopen. It does not delete or archive any conversation.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        project: { type: 'string', description: 'Project name or id; defaults to the project bound to this conversation.' },
        confirmation: { type: 'string', description: 'Short quote/summary of the user\'s explicit instruction to close this project.' },
        confirmed: { type: 'boolean', description: 'Must be true and must reflect the current user\'s explicit confirmation (not your own inference).' },
      },
      required: ['confirmed', 'confirmation'],
    },
    execute: (args, exec) => store.mutate((data) => {
      const project = resolve(data, exec, args?.project)
      if (args?.confirmed !== true) {
        throw new Error(`project_close refused: closing a project needs the user's explicit confirmation. Ask the user first; only after they say yes, call project_close again with confirmed=true.`)
      }
      const confirmation = normalizeName(args?.confirmation)
      if (confirmation === '') throw new Error('project_close refused: pass the user\'s confirmation text in `confirmation` so it is recorded in the project history.')
      return closeProjectRecord(project, confirmation, { by: 'user', via: 'tool' })
    }),
  })

  registerTool(ctx, {
    name: 'project_reopen',
    description:
      'Reopen a closed project after the USER asks to continue it. Use only on the user\'s explicit request; then project_plan / project_complete_step work again. The binding and plan stay as they were.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        project: { type: 'string', description: 'Project name or id; defaults to the project bound to this conversation.' },
        confirmation: { type: 'string', description: 'Short quote/summary of the user\'s request to reopen it.' },
        confirmed: { type: 'boolean', description: 'Must be true and must reflect the user\'s explicit request.' },
      },
      required: ['confirmed', 'confirmation'],
    },
    execute: (args, exec) => store.mutate((data) => {
      const project = resolve(data, exec, args?.project)
      if (args?.confirmed !== true || normalizeName(args?.confirmation) === '') {
        throw new Error('project_reopen refused: reopening needs the user\'s explicit request. Ask the user first, then retry with confirmed=true and confirmation text.')
      }
      if (!isProjectClosed(project)) throw new Error(`project ${JSON.stringify(project.name)} is not closed`)
      return reopenProjectRecord(project, normalizeName(args.confirmation), { by: 'user' })
    }),
  })

  // ---- project_notes ------------------------------------------------------
  // Durable shared context, not a per-conversation scratchpad: every later
  // conversation sees these fields when it project_opens the project. Only the
  // fields supplied are replaced; omitted fields stay as they were.
  registerTool(ctx, {
    name: 'project_notes',
    description:
      'Update the SHARED CONTEXT of the current project so a brand-new conversation knows the situation without a handoff document. ' +
      'Only supplied fields are replaced; omitted fields stay. Keep it concise, factual and current: summary = what is done and what state the work is in; ' +
      'next = concrete next actions; decisions = settled choices and why; blockers = unresolved issues or what you need from the user; ' +
      'files = important paths/commands/results. Call it whenever a meaningful conclusion, decision, blocker, next-step change or completed ' +
      'stage would matter to a future conversation — not on every trivial action. Do not paste secrets or credentials. ' +
      'The context is read back by project_open and project_status in any conversation. Closed projects are read-only until reopened.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        project: { type: 'string', description: 'Optional project name or id; defaults to the project bound to this conversation.' },
        summary: { type: 'string', description: 'Current state of the work in a few sentences (what is done, what matters now). Empty string clears it.' },
        next: { type: 'array', items: { type: 'string' }, description: 'Concrete next actions in order. Pass [] to clear.' },
        decisions: { type: 'array', items: { type: 'string' }, description: 'Settled decisions/constraints and their reasons. Pass [] to clear.' },
        blockers: { type: 'array', items: { type: 'string' }, description: 'Open issues, risks, or questions waiting on the user. Pass [] to clear.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Important file paths, artifacts, commands or verified results. Pass [] to clear.' },
      },
    },
    execute: (args, exec) => store.mutate((data) => {
      const project = resolve(data, exec, args?.project)
      requireOpenProject(project, 'project_notes')
      const sid = sessionIdOf(exec)
      const patch = {}
      for (const key of ['summary', 'next', 'decisions', 'blockers', 'files']) {
        if (Object.prototype.hasOwnProperty.call(args ?? {}, key)) patch[key] = args[key]
      }
      const ctx = applyProjectContext(project, patch, { by: sid || 'agent' })
      const fields = Object.keys(patch).join(', ')
      project.history.push({ at: now(), type: 'notes', by: sid || 'agent', fields })
      const { brief } = renderBrief(project)
      return { message: `Shared context updated (${fields}) and saved for every conversation that opens this project.\n\n${brief}` }
    }),
  })

  // ---- project_remove -----------------------------------------------------
  registerTool(ctx, {
    name: 'project_remove',
    description:
      'Delete a milestone project (its plan, progress and history); conversations stay. Use only when the user asks to drop it.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { project: { type: 'string', description: 'Project name or id to delete.' } },
      required: ['project'],
    },
    execute: (args) => store.mutate((data) => {
      const found = findBySessionOrName(data, '', String(args?.project ?? ''))
      if (!found) throw new Error(`project_remove: no project named ${JSON.stringify(args?.project)}`)
      data.projects = data.projects.filter((p) => p.id !== found.id)
      for (const [sid, pid] of Object.entries(data.bindings)) if (pid === found.id) delete data.bindings[sid]
      return { message: `Project ${JSON.stringify(found.name)} deleted (its conversations stay).` }
    }),
  })

  // ---- project_report -----------------------------------------------------
  registerTool(ctx, {
    name: 'project_report',
    description:
      'Produce the user-facing progress report of the current project (the same Markdown you should relay after a stage completes).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { project: { type: 'string', description: 'Optional project name or id; defaults to the bound project.' } },
    },
    execute: (args, exec) => {
      const data = store.snapshot()
      const project = resolve(data, exec, args?.project)
      return reportView(project)
    },
  })

  // ===== Session tasks: a lighter, per-conversation milestone list ==========
  // A session task belongs to exactly one session and stands alone: it does not
  // touch any project's stages, and two sessions never share one task.
  const sessionTask = (data, exec) => {
    const sid = sessionIdOf(exec)
    if (sid === '') throw new Error('a session task needs an owning conversation')
    return { sid, task: data.sessionTasks?.[sid] ?? null }
  }
  const ensureTask = (data, exec) => {
    const { sid, task } = sessionTask(data, exec)
    if (!task) throw new Error('this session has no task yet; call task_create first')
    return { sid, task }
  }

  registerTool(ctx, {
    name: 'task_create',
    description:
      'Create (or replace) the task list of THIS conversation only — a lighter session-level milestone list, independent from any project. ' +
      'Use it when a small job does not warrant a project, or to track the current conversation\'s own steps. ' +
      'Then write its plan with task_plan and sign units off with task_complete_step.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', description: 'Optional short title for this conversation\'s task (defaults to "会话任务").' },
        estimateMinutes: { type: ['integer', 'null'], minimum: 1, description: 'Only for an estimate the user explicitly gave for the whole task. Normally omit it: the task total is rolled up from stage estimates in task_plan.' },
        stages: {
          type: 'array',
          description: 'Optional initial stages; same shape as task_plan (stages -> steps).',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              stage_id: { type: 'string' },
              content: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
              steps: { type: 'array', items: { type: 'object' } },
            },
            required: ['content'],
          },
        },
      },
    },
    execute: withLockNote((args, exec) => store.mutate((data) => {
      const sid = sessionIdOf(exec)
      if (sid === '') throw new Error('task_create: no owning conversation')
      if (archivedIds.has(sid)) throw new Error('task_create: this conversation is archived (closed); its session task cannot be created or recreated after archival')
      const nowIso = now()
      const existing = data.sessionTasks[sid]
      const title = normalizeName(args?.title) || existing?.title || '会话任务'
      let stages = existing?.stages ?? []
      const hadEstimate = Object.prototype.hasOwnProperty.call(existing ?? {}, 'estimateMinutes')
      const nextEstimate = Object.prototype.hasOwnProperty.call(args ?? {}, 'estimateMinutes')
        ? normalizeEstimate(args?.estimateMinutes)
        : (hadEstimate ? existing.estimateMinutes : null)
      const previousStages = existing?.stages ?? []
      if (Array.isArray(args?.stages) && args.stages.length > 0) {
        // A rewrite through task_create still obeys the unsigned-completion guard.
        const problems = guardEnabled() ? unsignedCompletions(stages, args.stages) : []
        if (problems.length > 0) throw new Error(`task_create refused: ${problems.join('; ')}. Use task_complete_step to sign finished work off.`)
        stages = validateStages(args.stages, { previous: stages })
      }
      const nextTask = {
        sessionId: sid, title, createdAt: existing?.createdAt ?? nowIso, updatedAt: nowIso,
        stages, history: existing?.history ?? [],
      }
      if (nextEstimate !== null) nextTask.estimateMinutes = nextEstimate
      data.sessionTasks[sid] = nextTask
      // A successful plan write is an answer to the plan: it releases a lock
      // and resets the staleness clock. An identical rewrite does not.
      if (!existing || planStagesChanged(previousStages, stages)) releaseLock(exec?.agent?.session)
      touchPlan(exec?.agent?.session, stepIndex(sessionEvents(exec?.agent?.session)))
      const { report } = renderReport({ title, stages, estimateMinutes: nextEstimate })
      return { message: `Session task created for this conversation (${JSON.stringify(title)}), independent of projects.${nextEstimate !== null ? ` Estimated effort: ${formatEstimate(nextEstimate)}.` : ''}\n\n${report}` }
    })),
  })

  registerTool(ctx, {
    name: 'task_plan',
    description:
      'Record or replace the COMPLETE milestone plan of THIS conversation\'s session task. Two levels: stages (milestones) with ordered steps. ' +
      'Same rules as project_plan: copy stage_id / step_id verbatim on rewrites, keep exactly one unit in_progress, never mark a finished unit completed here — use task_complete_step. ' +
      'Give every stage and every step a realistic estimateMinutes (positive integer minutes); the task total is rolled up from stage estimates, so do not send a top-level estimateMinutes unless the user gave one explicitly.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        estimateMinutes: { type: ['integer', 'null'], minimum: 1, description: 'Optional explicit task-level total; normally omit it so the total is rolled up from stage estimates. Pass null to remove an explicit total and return to roll-up.' },
        stages: {
          type: 'array', description: 'The complete ordered list of stages. Replaces the previous plan.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              stage_id: { type: 'string' }, content: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
              estimateMinutes: { type: ['integer', 'null'], minimum: 1, description: 'Estimated effort of this stage in minutes (positive integer). null clears it; omitted keeps the previous value.' },
              steps: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    step_id: { type: 'string' }, content: { type: 'string' },
                    status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
                    estimateMinutes: { type: ['integer', 'null'], minimum: 1, description: 'Estimated effort of this step in minutes (positive integer). null clears it; omitted keeps the previous value.' },
                  },
                  required: ['content'],
                },
              },
            },
            required: ['content'],
          },
        },
      },
      required: ['stages'],
    },
    execute: withLockNote((args, exec) => store.mutate((data) => {
      const sid = sessionIdOf(exec)
      if (sid === '') throw new Error('task_plan: no owning conversation')
      if (archivedIds.has(sid)) throw new Error('task_plan: this conversation is archived (closed); its session task was removed')
      if (!data.sessionTasks[sid]) throw new Error('this session has no task yet; call task_create first')
      const task = data.sessionTasks[sid]
      const previous = task.stages ?? []
      const problems = guardEnabled() ? unsignedCompletions(previous, args?.stages) : []
      if (problems.length > 0) {
        throw new Error(`task_plan refused: ${problems.join('; ')}. Sign finished items off with task_complete_step first; task_plan only rewrites the plan.`)
      }
      task.stages = validateStages(args?.stages, { previous })
      if (Object.prototype.hasOwnProperty.call(args ?? {}, 'estimateMinutes')) {
        const estimate = normalizeEstimate(args?.estimateMinutes)
        if (estimate === null) delete task.estimateMinutes
        else task.estimateMinutes = estimate
      }
      task.updatedAt = now()
      task.history.push({ at: now(), type: 'plan', stages: task.stages.length })
      // A successful rewrite is an answer to the plan lock; an identical one is not.
      if (planStagesChanged(previous, task.stages)) releaseLock(exec?.agent?.session)
      touchPlan(exec?.agent?.session, stepIndex(sessionEvents(exec?.agent?.session)))
      const { report } = renderReport({ title: task.title, stages: task.stages, estimateMinutes: task.estimateMinutes })
      return { message: `Session task plan saved.\n\n${report}` }
    })),
  })

  registerTool(ctx, {
    name: 'task_complete_step',
    description:
      'Sign off ONE finished unit (stage_id or step_id) of THIS conversation\'s session task and promote the next serial unit. ' +
      'A stage can only be signed off after all its steps are done. Call it the moment a step or stage is finished, then relay the new progress.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'stage_id or step_id of the unit to sign off.' },
        result: { type: 'string', description: 'What is now true or changed as a result of finishing this unit.' },
      },
      required: ['id', 'result'],
    },
    execute: withLockNote((args, exec) => store.mutate((data) => {
      const { sid, task } = ensureTask(data, exec)
      const id = String(args?.id ?? '').trim()
      if (id === '') throw new Error('task_complete_step: id is required')
      const before = task.stages
      const stages = advanceAfterComplete(before, id)
      let signed = null
      for (const st of before) {
        if (st.id === id) signed = { kind: 'stage', content: st.content }
        for (const s of st.steps) if (s.id === id) signed = { kind: 'step', content: s.content, stage: st.content }
      }
      task.stages = stages
      task.updatedAt = now()
      task.history.push({ at: now(), type: 'complete', id, result: String(args?.result ?? '') })
      // A successful sign-off is the honest answer to a stale plan: reset the
      // clock and release any lock.
      releaseLock(exec?.agent?.session)
      touchPlan(exec?.agent?.session, stepIndex(sessionEvents(exec?.agent?.session)))
      const after = summarize(task)
      const nextText = after.current
        ? `Next: ${after.current.kind} ${JSON.stringify(after.current.content)}${after.current.stage ? ` (in stage ${JSON.stringify(after.current.stage)})` : ''}`
        : 'Everything in this task is complete.'
      return { message: `Signed off ${signed?.kind ?? 'unit'} ${JSON.stringify(signed?.content ?? id)}: ${String(args?.result ?? '').trim() || 'done'}. Progress ${after.progress}% (stages ${after.stageDone}/${after.stageTotal}, steps ${after.stepDone}/${after.stepTotal}). ${nextText}` }
    })),
  })

  registerTool(ctx, {
    name: 'task_status',
    description: 'Show the milestone plan of THIS conversation\'s session task (title, stages, steps, statuses, current item).',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    execute: (_args, exec) => {
      const data = store.snapshot()
      const task = data.sessionTasks?.[sessionIdOf(exec)]
      if (!task) return { report: 'This conversation has no session task. Use task_create to start one.' }
      return { report: renderReport({ title: task.title, stages: task.stages, estimateMinutes: task.estimateMinutes }).report }
    },
  })

  registerTool(ctx, {
    name: 'task_clear',
    description: 'Remove THIS conversation\'s session task (its milestones only; the conversation and any projects stay).',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    execute: withLockNote((_args, exec) => store.mutate((data) => {
      const sid = sessionIdOf(exec)
      if (!data.sessionTasks?.[sid]) return { message: 'This conversation has no session task.' }
      delete data.sessionTasks[sid]
      // A dropped list cannot be waiting on the user, and the turn that ended a
      // plan should not be pulled back for items that no longer exist.
      const session = exec?.agent?.session
      if (session !== undefined) {
        waitingSessions.delete(session)
        heldTurn.delete(session)
        planClock.delete(session)
        releaseLock(session)
      }
      return { message: 'Session task removed; the conversation and its projects are unchanged.' }
    })),
  })

  // ---- wait_for_user: hand the turn to the user without being pulled back --
  registerTool(ctx, {
    name: 'wait_for_user',
    description:
      'Declare that the current task-list item cannot go on without the user: their decision, material only they have, ' +
      'or their view on what you just showed them. The turn may then end with that item still in progress and the host ' +
      'will not pull the turn back for it. Name what you need in one line; the substance belongs in your reply. ' +
      'Use ask_user_question instead when you can offer the choices yourself and want the answer in this turn.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        need: { type: 'string', description: 'One short line saying what you are waiting for, addressed to the user.' },
      },
      required: ['need'],
    },
    execute: withLockNote(async (args, exec) => {
      const session = exec?.agent?.session
      if (session === undefined) throw new Error('wait_for_user requires an owning agent session')
      const need = cleanNeed(args?.need)
      waitingSessions.add(session)
      releaseLock(session)
      return {
        message: `Recorded: waiting on the user for ${JSON.stringify(need)}. The task list is kept as it stands, ` +
          'and the host will not pull this turn back for it.',
      }
    }),
    presentCall: (args) => ({ card: 'generic', title: 'Waiting on you', kind: 'other', content: [{ type: 'text', text: String(args?.need ?? 'Waiting for your input.') }] }),
  })

  // ---- unlock_plan: leave the lock without pretending the plan was answered -
  registerTool(ctx, {
    name: 'unlock_plan',
    description:
      'Release a plan lock without accounting for the list. The lock exists so that work which is finished gets ' +
      'signed off: if the current unit is done, task_complete_step is the honest answer, and this tool is not. Call it ' +
      'only when you cannot answer the list right now, and say why in one line — the reason is what the user reads ' +
      'to judge whether the lock was earned. It changes nothing else: no item is completed, the list is untouched, ' +
      'and every tool runs again.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { reason: { type: 'string', description: 'One line saying why the plan cannot be answered now; the user reads it in the transcript.' } },
      required: ['reason'],
    },
    execute: withLockNote(async (args, exec) => {
      const session = exec?.agent?.session
      if (session === undefined) throw new Error('unlock_plan requires an owning agent session')
      const reason = cleanReason(args?.reason)
      const locked = lockedSessions.has(session)
      releaseLock(session)
      return {
        message: locked
          ? `Unlocked: ${JSON.stringify(reason)}. Every tool runs again; the task list is unchanged and still has ` +
            'open items, so task_complete_step is still owed when the work is actually finished.'
          : `Recorded: ${JSON.stringify(reason)}. The plan was not locked, so nothing changed.`,
      }
    }),
    presentCall: (args) => ({ card: 'generic', title: 'Unlock plan', kind: 'other', content: [{ type: 'text', text: String(args?.reason ?? 'Unlocking the plan.') }] }),
  })

  // ---- task_adopt (B): on-demand reconstruction of a session task from its log
  // One model call at most, and only when task_adopt is actually invoked (by the
  // agent or from the panel). It never runs on its own.
  registerTool(ctx, {
    name: 'task_adopt',
    description:
      'Reconstruct / fill a session task from a conversation log (one model call by default). Use it when the ' +
      'agent forgot to create a plan while work was already underway, or to adopt a finished conversation after the fact. ' +
      'Never overwrites a non-empty plan unless replace=true. Optional session=<id> rebuilds that OTHER conversation\'s ' +
      'own task (its slot, not this caller\'s). Optional stages=<...> skips the model call and writes the given plan instead.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        session: { type: 'string', description: 'Optional source session id (defaults to the current conversation).' },
        title: { type: 'string', description: 'Optional title override for the task.' },
        replace: { type: 'boolean', description: 'Replace an existing non-empty plan (default false).' },
        stages: { type: 'array', description: 'Optional explicit plan; when given, no model call is made.', items: { type: 'object' } },
      },
    },
    execute: async (args, exec) => {
      const sid = sessionIdOf(exec)
      if (sid === '') throw new Error('task_adopt: no owning conversation')
      const sourceId = typeof args?.session === 'string' && args.session.trim() !== '' ? args.session.trim() : sid
      if (archivedIds.has(sourceId)) throw new Error(`task_adopt: session ${JSON.stringify(sourceId)} is archived (closed); archived conversations cannot receive a session task`)
      if (inTrash(sourceId)) throw new Error(`task_adopt: session ${JSON.stringify(sourceId)} is in the recycle bin; restore it before giving it a session task`)
      // An adopted plan belongs to the conversation it was reconstructed from:
      // adopting another session fills THAT session's own task slot, never this
      // caller's, so two conversations never see each other's plan as their own.
      const targetId = sourceId
      const data = store.snapshot()
      const existing = data.sessionTasks?.[targetId]
      if (existing && Array.isArray(existing.stages) && existing.stages.length > 0 && args?.replace !== true) {
        throw new Error(`task_adopt: session ${JSON.stringify(sourceId)} already has a plan; pass replace=true to overwrite it, or task_clear it first`)
      }
      let rawStages = Array.isArray(args?.stages) ? args.stages : null
      let title = typeof args?.title === 'string' ? normalizeName(args.title) : ''
      let state = 'live'
      if (rawStages === null) {
        const events = await readSessionEvents(ctx.get('sessionQuery'), sourceId)
        if (!events || events.length === 0) throw new Error(`task_adopt: could not read session ${JSON.stringify(sourceId)}`)
        const summary = summarizeSession(events)
        if (summary.calls.length === 0 && summary.prompts.length === 0) throw new Error('task_adopt: the session has no user prompts or tool calls to reconstruct from')
        const active = ctx.get('sessions')?.get?.(sourceId)
        state = active ? 'live' : 'finished'
        let sessionTitle = ''
        try { sessionTitle = (await ctx.get('sessionQuery')?.readTitle?.(sourceId))?.title ?? '' } catch { /* optional */ }
        const llm = ctx.get('llm')
        const selection = (() => { try { return ctx.get('agentDefaultModel')?.currentSelection?.() } catch { return undefined } })()
        const result = await callAdoptModel({ llm, selection, summary, sessionTitle })
        rawStages = result.stages
        if (title === '') title = normalizeName(result.title)
      }
      let stages
      try { stages = validateStages(rawStages, { previous: existing?.stages ?? [] }) }
      catch (error) { throw new Error(`task_adopt: the plan is invalid: ${error?.message ?? error}`) }
      // The adoption is a reconstruction: earlier work already done. Keep the
      // canonical serial state: only one current unit (validation guarantees it).
      await store.mutate((d) => {
        const prev = d.sessionTasks?.[targetId]
        d.sessionTasks[targetId] = {
          sessionId: targetId, title: title || prev?.title || '会话任务',
          createdAt: prev?.createdAt ?? now(), updatedAt: now(), stages,
          history: [...(prev?.history ?? []), { at: now(), type: 'adopt', source: sourceId, state, by: sid }],
        }
      })
      const adopted = store.snapshot().sessionTasks[targetId]
      const { report } = renderReport({ title: adopted.title, stages: adopted.stages, estimateMinutes: adopted.estimateMinutes })
      return { message: `Adopted ${state} session ${JSON.stringify(sourceId)} into that conversation's task.\n\n${report}` }
    },
  })

  // ---- HTTP: the panel reads a compact snapshot of every project ----------
  ctx.inject(['webServer'], (serverCtx) => {    try {
      const register = () => serverCtx.webServer.register({
        kind: 'exact',
        path: PROGRESS_ROUTE,
        handler: (req, res) => {
          try {
            maybeArchiveSweep()
            const origin = req.headers?.origin
            if (origin && (() => { try { return new URL(origin).host !== req.headers.host } catch { return true } })()) {
              res.writeHead(403, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'cross-origin' })); return
            }
            const data = store.snapshot()
            const projects = data.projects.map((p) => ({ ...projectView(p), current: summarize(p).current }))
            const bindings = data.bindings
            const sessionTasks = Object.fromEntries(
              Object.entries(data.sessionTasks ?? {}).map(([sid, t]) => [sid, sessionTaskView({ ...t, sessionId: sid })]),
            )
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify({ ok: true, version: STORE_FILE_VERSION, projects, bindings, sessionTasks }))
          } catch (error) {
            try { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) })) } catch { /* ignore */ }
          }
        },
      })
      // On-demand adoption from the panel: one POST, one model call at most.
      // It is the only HTTP mutation here and still requires same-origin proof.
      const registerAdopt = () => serverCtx.webServer.register({
        kind: 'exact',
        path: ADOPT_ROUTE,
        handler: async (req, res) => {
          const json = (status, body) => { try { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)) } catch { /* ignore */ } }
          try {
            if (req.method !== 'POST') { json(405, { ok: false, error: 'method not allowed' }); return }
            const origin = req.headers?.origin
            if (origin && (() => { try { return new URL(origin).host !== req.headers.host } catch { return true } })()) { json(403, { ok: false, error: 'cross-origin' }); return }
            let raw = ''
            for await (const chunk of req) { raw += chunk; if (raw.length > 64 * 1024) { json(413, { ok: false, error: 'body too large' }); return } }
            let body = {}
            try { body = raw ? JSON.parse(raw) : {} } catch { json(400, { ok: false, error: 'invalid JSON' }); return }
            const target = typeof body.targetSession === 'string' ? body.targetSession.trim() : ''
            const sourceId = typeof body.session === 'string' && body.session.trim() !== '' ? body.session.trim() : target
            if (sourceId === '') { json(400, { ok: false, error: 'session is required' }); return }
            if (readArchivedSessionIds(archiveFile).has(sourceId)) {
              json(409, { ok: false, error: 'that conversation is archived (closed); archived conversations cannot receive a session task' }); return
            }
            if (inTrash(sourceId)) {
              json(409, { ok: false, error: 'that conversation is in the recycle bin; restore it before giving it a session task' }); return
            }
            if (typeof body.stages !== 'undefined' && !Array.isArray(body.stages)) { json(400, { ok: false, error: 'stages must be an array' }); return }
            const data = store.snapshot()
            if (body.replace !== true) {
              // Default target for the panel button is the session whose card the
              // user is looking at; when a different source is adopted, the plan
              // lands in that source's own session-task slot.
              const existing = data.sessionTasks?.[sourceId]
              if (existing && Array.isArray(existing.stages) && existing.stages.length > 0) {
                json(409, { ok: false, error: 'that conversation already has a plan', existing: sessionTaskView({ ...existing, sessionId: sourceId }) }); return
              }
            }
            let rawStages = Array.isArray(body.stages) ? body.stages : null
            let title = typeof body.title === 'string' ? normalizeName(body.title) : ''
            let state = 'live'
            if (rawStages === null) {
              const events = await readSessionEvents(serverCtx.get?.('sessionQuery') ?? ctx.get('sessionQuery'), sourceId)
              if (!events || events.length === 0) { json(404, { ok: false, error: 'could not read that session' }); return }
              const summary = summarizeSession(events)
              if (summary.calls.length === 0 && summary.prompts.length === 0) { json(422, { ok: false, error: 'the session has no prompts or tool calls to reconstruct from' }); return }
              state = (ctx.get('sessions')?.get?.(sourceId)) ? 'live' : 'finished'
              let sessionTitle = ''
              try { sessionTitle = (await ctx.get('sessionQuery')?.readTitle?.(sourceId))?.title ?? '' } catch { /* optional */ }
              const llm = ctx.get('llm')
              const selection = (() => { try { return ctx.get('agentDefaultModel')?.currentSelection?.() } catch { return undefined } })()
              const result = await callAdoptModel({ llm, selection, summary, sessionTitle })
              rawStages = result.stages
              if (title === '') title = normalizeName(result.title)
            }
            let stages
            try { stages = validateStages(rawStages, { previous: data.sessionTasks?.[sourceId]?.stages ?? [] }) }
            catch (error) { json(422, { ok: false, error: String(error?.message ?? error) }); return }
            await store.mutate((d) => {
              const prev = d.sessionTasks?.[sourceId]
              d.sessionTasks[sourceId] = {
                sessionId: sourceId, title: title || prev?.title || '会话任务',
                createdAt: prev?.createdAt ?? now(), updatedAt: now(), stages,
                history: [...(prev?.history ?? []), { at: now(), type: 'adopt', source: sourceId, state }],
              }
            })
            const adopted = store.snapshot().sessionTasks[sourceId]
            const { report } = renderReport({ title: adopted.title, stages: adopted.stages, estimateMinutes: adopted.estimateMinutes })
            json(200, { ok: true, adopted: sessionTaskView({ ...adopted, sessionId: sourceId }), report })
          } catch (error) {
            json(500, { ok: false, error: String(error?.message ?? error) })
          }
        },
      })
      // Recent conversations the panel can offer for on-demand adoption (GET only).
      const registerSessions = () => serverCtx.webServer.register({
        kind: 'exact',
        path: SESSIONS_ROUTE,
        handler: async (req, res) => {
          const json = (status, body) => { try { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)) } catch { /* ignore */ } }
          try {
            if (req.method !== 'GET' && req.method !== 'HEAD') { json(405, { ok: false, error: 'method not allowed' }); return }
            const sq = ctx.get('sessionQuery')
            if (!sq || typeof sq.listSessions !== 'function') { json(200, { ok: true, sessions: [] }); return }
            const records = await sq.listSessions()
            const recent = (Array.isArray(records) ? records : []).slice(0, 120)
            const rows = []
            for (const record of recent) {
              const header = record?.header ?? {}
              const id = String(header.id ?? '')
              if (id === '') continue
              let title = ''
              try { title = (await sq.readTitle?.(id))?.title ?? '' } catch { /* optional */ }
              rows.push({ id, title, cwd: header.cwd ?? '', createdAt: header.createdAt ?? 0, live: record?.live === true })
            }
            // Archived conversations are closed: they cannot receive an adopted task.
            const archivedIds = readArchivedSessionIds(archiveFile)
            const visible = rows.filter((r) => !archivedIds.has(r.id))
            visible.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
            json(200, { ok: true, sessions: visible })
          } catch (error) {
            json(500, { ok: false, error: String(error?.message ?? error) })
          }
        },
      })
      // User-confirmed project lifecycle from the panel. A close only happens
      // when the user clicked the confirmation button (or told the agent, which
      // goes through project_close): the UI sends confirmed=true, the header
      // marks the origin as the confirmation UI, and an audit entry is written.
      const registerLifecycle = () => serverCtx.webServer.register({
        kind: 'exact',
        path: LIFECYCLE_ROUTE,
        handler: async (req, res) => {
          const json = (status, body) => { try { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)) } catch { /* ignore */ } }
          try {
            if (req.method !== 'POST') { json(405, { ok: false, error: 'method not allowed' }); return }
            const origin = req.headers?.origin
            if (origin && (() => { try { return new URL(origin).host !== req.headers.host } catch { return true } })()) { json(403, { ok: false, error: 'cross-origin' }); return }
            if (req.headers?.['x-project-milestones-ui'] !== 'confirm') { json(403, { ok: false, error: 'lifecycle changes from the panel need the confirmation UI' }); return }
            let raw = ''
            for await (const chunk of req) { raw += chunk; if (raw.length > 16 * 1024) { json(413, { ok: false, error: 'body too large' }); return } }
            let body = {}
            try { body = raw ? JSON.parse(raw) : {} } catch { json(400, { ok: false, error: 'invalid JSON' }); return }
            const action = String(body.action ?? '')
            if (action !== 'close' && action !== 'reopen') { json(400, { ok: false, error: 'action must be close or reopen' }); return }
            if (body.confirmed !== true) { json(400, { ok: false, error: 'user confirmation is required' }); return }
            const projectId = typeof body.project === 'string' ? body.project.trim() : ''
            if (projectId === '') { json(400, { ok: false, error: 'project is required' }); return }
            const confirmation = normalizeName(body.confirmation)
            if (confirmation === '') { json(400, { ok: false, error: 'confirmation text is required' }); return }
            const out = await store.mutate((data) => {
              const project = data.projects.find((p) => p.id === projectId || normalizeName(p.name) === normalizeName(projectId))
              if (!project) throw new Error('project not found')
              if (action === 'close') return closeProjectRecord(project, confirmation, { by: 'user', via: 'panel' })
              return reopenProjectRecord(project, confirmation, { by: 'user' })
            })
            json(200, { ok: true, message: out.message })
          } catch (error) {
            json(409, { ok: false, error: String(error?.message ?? error) })
          }
        },
      })
      // Panel edits of the shared context. The same validation and atomic store
      // as project_notes; the user is the author and the history records that.
      const registerNotes = () => serverCtx.webServer.register({
        kind: 'exact',
        path: NOTES_ROUTE,
        handler: async (req, res) => {
          const json = (status, body) => { try { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)) } catch { /* ignore */ } }
          try {
            if (req.method !== 'POST') { json(405, { ok: false, error: 'method not allowed' }); return }
            const origin = req.headers?.origin
            if (origin && (() => { try { return new URL(origin).host !== req.headers.host } catch { return true } })()) { json(403, { ok: false, error: 'cross-origin' }); return }
            if (req.headers?.['x-project-milestones-ui'] !== 'confirm') { json(403, { ok: false, error: 'panel edits need the project milestone UI' }); return }
            let raw = ''
            for await (const chunk of req) { raw += chunk; if (raw.length > 64 * 1024) { json(413, { ok: false, error: 'body too large' }); return } }
            let body = {}
            try { body = raw ? JSON.parse(raw) : {} } catch { json(400, { ok: false, error: 'invalid JSON' }); return }
            const projectId = typeof body.project === 'string' ? body.project.trim() : ''
            if (projectId === '') { json(400, { ok: false, error: 'project is required' }); return }
            const patch = {}
            if (Object.prototype.hasOwnProperty.call(body, 'summary')) {
              if (typeof body.summary !== 'string') { json(400, { ok: false, error: 'summary must be text' }); return }
              patch.summary = body.summary
            }
            for (const field of ['next', 'decisions', 'blockers', 'files']) {
              if (Object.prototype.hasOwnProperty.call(body, field)) patch[field] = body[field]
            }
            const out = await store.mutate((data) => {
              const project = data.projects.find((p) => p.id === projectId || normalizeName(p.name) === normalizeName(projectId))
              if (!project) throw new Error('project not found')
              requireOpenProject(project, 'project_notes')
              const ctx = applyProjectContext(project, patch, { by: 'user', via: 'panel' })
              project.history.push({ at: now(), type: 'notes', by: 'user', via: 'panel', fields: Object.keys(patch).join(', ') })
              return { ctx }
            })
            json(200, { ok: true, context: out.ctx, message: 'Shared context saved; every conversation that opens this project will read it.' })
          } catch (error) {
            json(409, { ok: false, error: String(error?.message ?? error) })
          }
        },
      })
      // Panel edits of the optional effort estimate. Same-origin + UI header
      // like the other panel writes; projects closed by the user stay read-only.
      const registerEstimate = () => serverCtx.webServer.register({
        kind: 'exact',
        path: ESTIMATE_ROUTE,
        handler: async (req, res) => {
          const json = (status, body) => { try { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)) } catch { /* ignore */ } }
          try {
            if (req.method !== 'POST') { json(405, { ok: false, error: 'method not allowed' }); return }
            const origin = req.headers?.origin
            if (origin && (() => { try { return new URL(origin).host !== req.headers.host } catch { return true } })()) { json(403, { ok: false, error: 'cross-origin' }); return }
            if (req.headers?.['x-project-milestones-ui'] !== 'confirm') { json(403, { ok: false, error: 'panel edits need the project milestone UI' }); return }
            let raw = ''
            for await (const chunk of req) { raw += chunk; if (raw.length > 16 * 1024) { json(413, { ok: false, error: 'body too large' }); return } }
            let body = {}
            try { body = raw ? JSON.parse(raw) : {} } catch { json(400, { ok: false, error: 'invalid JSON' }); return }
            let estimate
            try { estimate = normalizeEstimate(body.estimateMinutes) } catch (error) { json(400, { ok: false, error: String(error?.message ?? error) }); return }
            const taskId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
            const projectId = typeof body.project === 'string' ? body.project.trim() : ''
            const stageId = typeof body.stageId === 'string' ? body.stageId.trim() : ''
            const stepId = typeof body.stepId === 'string' ? body.stepId.trim() : ''
            if (taskId === '' && projectId === '' && stageId === '' && stepId === '') { json(400, { ok: false, error: 'project, sessionId, stageId or stepId is required' }); return }
            const out = await store.mutate((data) => {
              // Stage / step edits need a project or task container as well.
              if (stageId !== '' || stepId !== '') {
                let target
                if (taskId !== '') target = data.sessionTasks?.[taskId]
                else {
                  target = data.projects.find((p) => p.id === projectId || normalizeName(p.name) === normalizeName(projectId))
                  if (target) requireOpenProject(target, 'project_estimate')
                }
                if (!target) throw new Error('project or session task not found')
                const stages = Array.isArray(target.stages) ? target.stages : []
                let unit
                if (stepId !== '') {
                  for (const st of stages) for (const s of st.steps ?? []) if (s.id === stepId) unit = s
                } else {
                  unit = stages.find((st) => st.id === stageId)
                }
                if (!unit) throw new Error(stepId !== '' ? 'step not found' : 'stage not found')
                if (estimate === null) delete unit.estimateMinutes
                else unit.estimateMinutes = estimate
                target.updatedAt = now()
                target.history = Array.isArray(target.history) ? target.history : []
                target.history.push({ at: now(), type: 'estimate', by: 'user', via: 'panel', ...(stepId !== '' ? { stepId } : { stageId }), estimateMinutes: estimate })
                return { kind: stepId !== '' ? 'step' : 'stage', estimateMinutes: estimate }
              }
              if (taskId !== '') {
                const task = data.sessionTasks?.[taskId]
                if (!task) throw new Error('session task not found')
                if (estimate === null) delete task.estimateMinutes
                else task.estimateMinutes = estimate
                task.updatedAt = now()
                task.history = Array.isArray(task.history) ? task.history : []
                task.history.push({ at: now(), type: 'estimate', by: 'user', via: 'panel', estimateMinutes: estimate })
                return { kind: 'task', estimateMinutes: estimate }
              }
              const project = data.projects.find((p) => p.id === projectId || normalizeName(p.name) === normalizeName(projectId))
              if (!project) throw new Error('project not found')
              requireOpenProject(project, 'project_estimate')
              if (estimate === null) delete project.estimateMinutes
              else project.estimateMinutes = estimate
              project.updatedAt = now()
              project.history.push({ at: now(), type: 'estimate', by: 'user', via: 'panel', estimateMinutes: estimate })
              return { kind: 'project', estimateMinutes: estimate }
            })
            json(200, { ok: true, ...out, message: estimate === null ? 'Estimated effort cleared.' : 'Estimated effort saved.' })
          } catch (error) {
            json(409, { ok: false, error: String(error?.message ?? error) })
          }
        },
      })
      if (typeof serverCtx.effect === 'function') {
        serverCtx.effect(register, 'project-milestones: progress route')
        serverCtx.effect(registerAdopt, 'project-milestones: adopt route')
        serverCtx.effect(registerSessions, 'project-milestones: sessions route')
        serverCtx.effect(registerLifecycle, 'project-milestones: lifecycle route')
        serverCtx.effect(registerNotes, 'project-milestones: notes route')
        serverCtx.effect(registerEstimate, 'project-milestones: estimate route')
      } else { register(); registerAdopt(); registerSessions(); registerLifecycle(); registerNotes(); registerEstimate() }
    } catch { /* host without webServer: tools still work */ }
  })

  // ---- prompt guidance: the agent knows to keep the milestone board fresh --
  try {
    const section = ctx.get('systemPrompt')?.section?.({
      name: 'project-milestones:guidance',
      order: 140,
      text:
        'Milestone board (dsh-project-milestones). MANDATORY rule: before doing any work that is expected to take 3 or more tool calls — ' +
        'including investigation, troubleshooting, compatibility checks, installs, refactors and multi-file edits — you MUST first record a milestone plan. ' +
        'Use a project when the requirement spans conversations: call project_create (one project per requirement), then project_plan with a two-level ' +
        'stage plan (stages = milestones, each with ordered steps). Use a session task when the work belongs to THIS conversation only: ' +
        'task_create, then task_plan. A diagnostic or "排查" request is still work: track it as a session task. ' +
        'After finishing each sub-step or stage call the matching *_complete_step (project_complete_step / task_complete_step) with its id and a short result, ' +
        'and relay the new progress to the user. Use project_report / task_status to show where work stands. ' +
        'A project is CROSS-CONVERSATION shared memory: its state lives in the plugin, not in this chat. project_open returns its complete shared ' +
        'brief (goal, status, current work, summary, next actions, decisions, blockers, files, plan with recorded results). At the start of a new ' +
        'conversation, if the user\'s request continues, references or touches an existing project, call project_open BEFORE planning; never ' +
        'create a duplicate project for work that already exists. Keep the shared context current with project_notes after meaningful progress, ' +
        'decisions, blockers or results (summary, next, decisions, blockers, files) so the next conversation only needs project_open — no handoff ' +
        'document has to be written for the user to paste. project_complete_step results are persisted and shown to later conversations, so write ' +
        'what is actually done/verified, not just "done". ' +
        'A session task is not a project and never mixes with one. If you forgot to create the plan and the work is already underway, call task_adopt ' +
        '(optionally with session=<id>) to have the board reconstructed from the session log. ' +
        'There is exactly one plan toolset: use task_* for session work and project_* for projects; no other plan-plugin tools exist (plan_write, complete_step, abandon_plan are gone). ' +
        'Estimating effort (REQUIRED as part of any plan): every stage and every step you write with project_plan / task_plan (and their task_create initial stages) MUST carry estimateMinutes — a realistic positive integer in minutes, sized from the actual work (use your judgment; round to 5–15 min for short tasks, 1–3 h for substantial ones). On a rewrite, resend estimateMinutes for each stage/step as well (omitted keeps the old value; null clears it). The project/task total is computed automatically by rolling up the stages: NEVER send a top-level estimateMinutes unless the user explicitly gave a total — an explicit value overrides the roll-up. project_open / project_status / task_status show each stage and step estimate plus the rolled-up total, so you can spot a plan with missing estimates and fix it during the next rewrite. ' +
        'Waiting on the user: if the current item cannot go on without the user (a decision, material only they have, or their view on what you showed), call wait_for_user with one line naming what you need instead of ending the turn silently; that lets the turn end with the item still open and without the end-of-turn pull-back. It does not complete anything; it lasts only for that turn. ' +
        'Staying honest: if the session task goes many steps without an update while items remain open, the host injects a reminder (call task_complete_step when something is done, task_plan if the list is out of date, wait_for_user if blocked). When the lock is enabled and the threshold is reached, only the task plan tools, wait_for_user, unlock_plan and run_code run until one of them answers the plan; an identical rewrite or a failed call does not release it, and unlock_plan needs a real one-line reason. ' +
        'Lifecycle: a session task belongs to its conversation and is deleted automatically when that conversation is archived, moved to the recycle bin, or permanently deleted; ' +
        'never recreate a task for an archived conversation. A project is NEVER closed automatically: even when every stage is complete it stays open until ' +
        'the USER confirms. When the user says to close a project, or answers yes after you ask, call project_close with confirmed=true and quote their ' +
        'confirmation in `confirmation`. Do not close just because progress is 100%. To resume a closed project the user must ask; call project_reopen with ' +
        'their confirmation, then continue planning. Closing a project keeps its plan readable but read-only and does not archive any conversation.',
    })
    if (typeof section === 'function' && typeof ctx.effect === 'function') ctx.effect(() => section, 'project-milestones: guidance')
  } catch { /* optional prompt service */ }

  // ---- A: deterministic nudge before the first step that would run without a plan
  // No extra model call: count tool calls already made in this session from its own
  // event log, and if the work is already well underway with no project or session
  // task, inject one reminder into the next step (once per session).
  const nudgedSessions = new WeakSet()
  const indexedSessions = new WeakSet()
  if (config.nudgeUnplanned !== false) {
    try {
      ctx.on('agent/pre-step', async (payload, next) => {
        const decision = await next()
        try {
          const agent = payload?.agent
          const session = agent?.session
          maybeArchiveSweep()
          if (session === undefined) return decision
          if (decision?.kind !== 'enter') return decision
          const sid = String(session.id ?? '')
          if (archivedIds.has(sid)) return decision
          const data = store.snapshot()
          const bound = findBySessionOrName(data, sid, '')
          const extra = []
          // New conversation, no bound project: point once at the active
          // cross-session projects so the model can project_open the right
          // one instead of asking the user to paste a handoff document.
          if (!indexedSessions.has(session) && !bound) {
            indexedSessions.add(session)
            const index = renderProjectIndex(data.projects)
            if (index !== '') {
              extra.push({
                id: newId('msg'), role: 'user',
                content: [{ type: 'text', text: `Sharing scope (dsh-project-milestones): this is a NEW conversation with no bound project. Do not ask the user for a handoff document — the projects below persist their own shared context.\n\n${index}` }],
                source: { kind: 'project-milestones:index' },
              })
            }
          }
          if (!nudgedSessions.has(session) && !bound && !getSessionTask(data, sid)) {
            const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : Array.isArray(session.events) ? session.events : []
            let toolCalls = 0
            for (const ev of events) if (ev?.type === 'tool/call') toolCalls += 1
            if (toolCalls >= 3) {
              nudgedSessions.add(session)
              extra.push({
                id: newId('msg'), role: 'user',
                content: [{ type: 'text', text:
                  `Milestone board reminder: this conversation has already made ${toolCalls} tool calls but has no milestone plan (no project bound and no session task). ` +
                  'Before continuing, create one now: call task_create then task_plan with stages and steps for the remaining work — or, if this belongs to a cross-conversation requirement, project_create then project_plan. ' +
                  'If the work is already finished, task_adopt can rebuild the board from this session\'s log instead.' }],
                source: { kind: 'project-milestones:nudge' },
              })
            }
          }
          if (extra.length === 0) return decision
          try { return { ...decision, messages: [...(decision.messages ?? []), ...extra] } } catch { return decision }
        } catch { return decision }
      })
    } catch { /* event unavailable */ }
  }

  // ---- stale-plan reminder and optional tool lock -------------------------
  // Independent of the unplanned-work nudge above: this runs for any session
  // that has a session task with open items, even when nudgeUnplanned is off.
  // The clock counts the host's own `step/start` events; task_plan,
  // task_create and task_complete_step reset it when they succeed.
  try {
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      try {
        const session = payload?.agent?.session
        if (session === undefined || decision?.kind !== 'enter') return decision
        const sid = String(session.id ?? '')
        if (archivedIds.has(sid)) return decision
        const task = getSessionTask(store.snapshot(), sid)
        const stages = Array.isArray(task?.stages) ? task.stages : []
        const open = openUnits(stages)
        const extra = []
        const current = stepIndex(sessionEvents(session))
        // The clock starts when this plugin first sees the open task, so a task
        // that already existed counts its staleness from now.
        if (open.length > 0 && current !== null && planClock.get(session) === undefined) {
          planClock.set(session, { touch: current, remind: -Infinity })
        }
        const options = {
          enabled: open.length > 0 && (remindEnabled() || lockEnabled()),
          waiting: waitingSessions.has(session),
          open: open.length,
          threshold: staleSteps(),
        }
        const currentOpen = open.find((u) => u.status === 'in_progress') ?? open[0]
        if (lockedSessions.has(session)) {
          if (!lockEnabled()) releaseLock(session)
          else if (open.length === 0) releaseLock(session) // the list is answered: no lock left behind
          else if (lockAnnounced.get(session) !== payload.turn) {
            lockAnnounced.set(session, payload.turn)
            extra.push(makeMessage(lockNotice(open.length, currentOpen?.content, staleSteps()), LOCK_KIND))
          }
        } else if (staleDue(planClock.get(session), current, options)) {
          if (lockEnabled() && open.length > 0) {
            lockedSessions.add(session)
            lockAnnounced.set(session, payload.turn)
            extra.push(makeMessage(lockNotice(open.length, currentOpen?.content, staleSteps()), LOCK_KIND))
          } else {
            const text = staleReminder(planClock.get(session), current, options)
            if (text !== undefined) extra.push(makeMessage(text, STALE_KIND))
          }
          const clock = planClock.get(session)
          if (clock !== undefined) clock.remind = current
        }
        if (extra.length === 0) return decision
        return { ...decision, messages: [...(decision.messages ?? []), ...extra] }
      } catch { return decision }
    })
  } catch { /* event unavailable */ }

  // A declaration lasts one turn: the next turn's work has to earn its own.
  try {
    ctx.on('session/event', (session, event) => {
      if (event?.type !== 'turn/start') return
      waitingSessions.delete(session)
    })
  } catch { /* event unavailable */ }

  // ---- lifecycle: session-scoped cleanup + user-confirmed project closure --
  // 1. Archive of a conversation removes its own session task (and nothing
  //    else). Its project binding stays: an archived conversation is not a
  //    closed/deleted project, and unarchiving brings the same board back.
  // 2. Permanent deletion removes the session task and any binding to it.
  // 3. On startup and periodically on activity, sweep the durable archive set so
  //    an archive that happened while the plugin was off is still cleared.
  const dropSessions = (ids, alsoBindings) => store.mutateWhenChanged((data) => {
    const removed = []
    let changed = false
    for (const sid of ids) {
      if (typeof sid === 'string' && sid !== '' && data.sessionTasks?.[sid]) { delete data.sessionTasks[sid]; removed.push(sid); changed = true }
      if (alsoBindings && typeof sid === 'string' && sid !== '' && data.bindings?.[sid]) { delete data.bindings[sid]; changed = true }
    }
    return { changed, value: removed }
  })
  const archiveSweep = () => purgeArchivedRecords(store, archiveFile, trashRoot).catch(() => [])
  try {
    ctx.on('workspace/session-archived', async ({ sessionId }) => {
      await dropSessions([String(sessionId ?? '')], false).catch(() => {})
      await archiveSweep()
    })
    ctx.on('workspace/session-deleted', ({ sessionIds }) => { dropSessions(Array.isArray(sessionIds) ? sessionIds.map(String) : [], true).catch(() => {}) })
    // The session delete plugin moves a conversation's directory into
    // $DSH_HOME/session-trash and announces it with the host's generic
    // api-session/removed event (it does not write the archive set nor emit
    // workspace/session-deleted). That event alone only means the session left
    // the live registry, so never drop on it directly: re-run the verified
    // sweep, which only removes tasks whose session is archived or in the bin.
    ctx.on('api-session/removed', () => { void archiveSweep() })
  } catch { /* older host without archive events */ }
  try {
    // Deferred: never block plugin activation on disk I/O; one-shot at startup.
    const timer = setTimeout(() => { void archiveSweep() }, 0)
    if (typeof timer.unref === 'function') timer.unref()
    if (typeof ctx.effect === 'function') ctx.effect(() => () => { clearTimeout(timer) }, 'project-milestones: archive sweep')
  } catch { /* optional */ }
  // Any live agent step or panel poll re-checks the archive set occasionally,
  // so an archive that happened in another window/plugin instance still clears
  // the card. Throttled to at most one disk read per few seconds.
  let lastSweepAt = 0
  let sweeping = null
  const maybeArchiveSweep = () => {
    const nowMs = Date.now()
    if (nowMs - lastSweepAt < 4000) return
    lastSweepAt = nowMs
    if (sweeping === null) sweeping = archiveSweep().finally(() => { sweeping = null })
  }

  // ---- keep the agent honest: one gentle hold while work is open ----------
  // The hold switch is read at every turn end so the settings page can flip it
  // live; wait_for_user suppresses the hold for this turn.
  try {
    ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
      if (!agent || signal?.aborted === true) return
      if (!holdEnabled()) return
      const session = agent.session
      if (waitingSessions.has(session)) return
      const sid = String(session?.id ?? '')
      if (archivedIds.has(sid)) return
      const data = store.snapshot()
      const project = findBySessionOrName(data, sid, '')
      // A project the user confirmed closed is parked and no longer holds.
      const task = getSessionTask(data, sid)
      const sum = project ? summarize(project) : task ? summarize(task) : null
      const label = project ? project.name : task ? (task.title ?? '会话任务') : null
      if (!sum || !label || sum.done || sum.closed || (project ? project.stages.length : task.stages.length) === 0) return
      const seen = heldTurn.get(session)
      if (seen === turn) return
      heldTurn.set(session, turn)
      try {
        agent.steer(makeMessage(
          `${project ? `Your milestone project ${JSON.stringify(label)}` : `Your session task ${JSON.stringify(label)}`} still has an open stage/step (${sum.current ? sum.current.content : 'in progress'}). ` +
          (project
            ? 'If you finished it, call project_complete_step now and report the new progress; if you are waiting on the user, say what you need.'
            : 'If a unit is finished, call task_complete_step now and report the new progress. If you are waiting on the user, call wait_for_user with one line naming what you need — that is what lets the turn end with the item still open. Do not end a turn that still has work you can do.'),
          HOLD_KIND,
        ))
      } catch { /* steering unavailable */ }
    })
  } catch { /* event unavailable */ }
}

/**
 * A rewrite is refused when it marks a unit completed that was not completed
 * before and no sign-off is recorded for it. Returns human-readable problems.
 */
function unsignedCompletions(previous, submitted) {
  if (!Array.isArray(submitted)) return []
  const prevStages = Array.isArray(previous) ? previous : []
  const prevStep = new Map()
  const prevStage = new Map()
  for (const st of prevStages) {
    prevStage.set(st.id, st.status)
    for (const s of st.steps ?? []) prevStep.set(s.id, s.status)
  }
  const prevNames = new Map()
  for (const st of prevStages) {
    prevNames.set(`stage:${st.content}`, st.status)
    for (const s of st.steps ?? []) prevNames.set(`step:${st.content}`, s.status)
  }
  const problems = []
  for (const st of submitted) {
    const status = st?.status ?? 'pending'
    const prev = prevStage.get(st?.stage_id ?? st?.id) ?? prevNames.get(`stage:${st?.content}`) ?? 'pending'
    if (status === 'completed' && prev !== 'completed') {
      problems.push(`stage ${JSON.stringify(st?.content)} is newly completed`)
    }
    for (const s of Array.isArray(st?.steps) ? st.steps : []) {
      const sStatus = s?.status ?? 'pending'
      const sPrev = prevStep.get(s?.step_id ?? s?.id) ?? prevNames.get(`step:${s?.content}`) ?? 'pending'
      if (sStatus === 'completed' && sPrev !== 'completed') problems.push(`step ${JSON.stringify(s?.content)} is newly completed`)
    }
  }
  return problems
}
