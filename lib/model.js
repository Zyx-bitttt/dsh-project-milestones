/**
 * dsh-project-milestones — model + filesystem store.
 *
 * A project is one user requirement. Its data is a single JSON document under
 * the plugin's own data directory, keyed by project id; every request resolves
 * the project from the calling session's binding, so two conversations can
 * never fight over one project's stages.
 *
 * All mutations are serialized through one promise chain. The file is written
 * to a sibling temp file and renamed into place, so a crash never leaves a
 * half-written project behind.
 *
 * Zero external dependencies: Node built-ins only.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const STORE_VERSION = 1

export function defaultDataDir() {
  const home = String(process.env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh')
  return join(home, 'project-milestones')
}

export function normalizeName(text) {
  return String(text ?? '').trim().replace(/\s+/g, ' ')
}

/** Upper bound for optional effort estimates: 1,000,000 minutes (~694 days). */
export const MAX_ESTIMATE_MINUTES = 1_000_000

/**
 * Validate an effort estimate: a positive integer number of minutes, or null
 * to clear it. Old records without the field read as null.
 */
export function normalizeEstimate(value) {
  if (value === null || value === undefined) return null
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error('estimateMinutes must be a positive integer number of minutes, or null to clear')
  }
  if (value < 1 || value > MAX_ESTIMATE_MINUTES) {
    throw new Error(`estimateMinutes must be between 1 and ${MAX_ESTIMATE_MINUTES} minutes, or null to clear`)
  }
  return value
}

/** The stored estimate of a project/task record, or null when unset/invalid. */
export function estimateOf(record) {
  const value = record?.estimateMinutes
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_ESTIMATE_MINUTES ? value : null
}

/**
 * Effective estimate of one stage. An explicit stage estimate wins; otherwise
 * it is the sum of its steps' estimates, but only when every step carries one —
 * a partial sum would undercount silently. Returns null when the stage is not
 * fully estimated.
 */
export function stageEstimate(stage) {
  const own = estimateOf(stage)
  if (own !== null) return own
  const steps = Array.isArray(stage?.steps) ? stage.steps : []
  if (steps.length === 0) return null
  let sum = 0
  for (const s of steps) {
    const value = estimateOf(s)
    if (value === null) return null
    sum += value
  }
  return sum
}

/** Missing-estimate audit: stages without an effective estimate, steps without their own. */
export function unestimatedUnits(stages) {
  let missingStages = 0
  let missingSteps = 0
  for (const st of Array.isArray(stages) ? stages : []) {
    if (stageEstimate(st) === null) missingStages += 1
    for (const s of Array.isArray(st.steps) ? st.steps : []) if (estimateOf(s) === null) missingSteps += 1
  }
  return { missingStages, missingSteps }
}

/** English report label for an estimate; the panel localizes its own display. */
export function formatEstimate(minutes) {
  const value = estimateOf({ estimateMinutes: minutes })
  if (value === null) return ''
  const hours = Math.floor(value / 60)
  const rest = value % 60
  if (hours > 0 && rest > 0) return `${hours} h ${rest} min`
  if (hours > 0) return `${hours} h`
  return `${rest} min`
}

/** Inline effort tag for one stage/step line in reports, or empty. */
function effortTag(minutes) {
  const value = estimateOf({ estimateMinutes: minutes })
  return value === null ? '' : ` (est. ${formatEstimate(value)})`
}

/** Header line for the total estimate; says whether it was explicit or rolled up. */
export function estimateLine(summary) {
  if (summary.estimateMinutes === null || summary.estimateMinutes === undefined) {
    const missing = unestimatedUnitsFromSummary(summary)
    return missing > 0 ? 'Estimated effort: not fully estimated yet — give every stage and step an estimateMinutes' : 'Estimated effort: not set'
  }
  if (summary.estimateSource === 'rollup') {
    return `Estimated effort: ${formatEstimate(summary.estimateMinutes)} (rolled up from stage estimates)`
  }
  return `Estimated effort: ${formatEstimate(summary.estimateMinutes)}`
}

function unestimatedUnitsFromSummary(summary) {
  const total = (summary.stageTotal ?? 0) + (summary.stepTotal ?? 0)
  const estimated = (summary.stagesEstimated ?? 0) + (summary.stepsEstimated ?? 0)
  return Math.max(0, total - estimated)
}

const CONTEXT_LIMITS = { next: 20, decisions: 40, blockers: 20, files: 40 }
const MAX_CONTEXT_CHARS = 20000
const MAX_SUMMARY_CHARS = 6000
const MAX_LIST_ITEM_CHARS = 800

/** The shared handoff context of a project, with defaults for old records. */
export function projectContext(project) {
  const c = project?.context && typeof project.context === 'object' && !Array.isArray(project.context) ? project.context : {}
  return {
    summary: typeof c.summary === 'string' ? c.summary : '',
    next: Array.isArray(c.next) ? c.next.filter((x) => typeof x === 'string') : [],
    decisions: Array.isArray(c.decisions) ? c.decisions.filter((x) => typeof x === 'string') : [],
    blockers: Array.isArray(c.blockers) ? c.blockers.filter((x) => typeof x === 'string') : [],
    files: Array.isArray(c.files) ? c.files.filter((x) => typeof x === 'string') : [],
    updatedAt: typeof c.updatedAt === 'string' ? c.updatedAt : null,
    updatedBy: typeof c.updatedBy === 'string' ? c.updatedBy : null,
  }
}

function normalizeSummary(value) {
  if (typeof value !== 'string') throw new Error('summary must be a string')
  const text = value.replace(/\r\n?/g, '\n').trim()
  if (text.length > MAX_SUMMARY_CHARS) throw new Error(`summary is too long (${text.length} chars, max ${MAX_SUMMARY_CHARS})`)
  return text
}

function normalizeContextList(value, field) {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array of strings`)
  const limit = CONTEXT_LIMITS[field]
  if (value.length > limit) throw new Error(`${field} has too many entries (${value.length}, max ${limit})`)
  const out = []
  for (const raw of value) {
    if (typeof raw !== 'string') throw new Error(`${field} must contain only strings`)
    const text = normalizeName(raw)
    if (text === '') continue
    if (text.length > MAX_LIST_ITEM_CHARS) throw new Error(`${field} entry is too long (${text.length} chars, max ${MAX_LIST_ITEM_CHARS})`)
    out.push(text)
  }
  return out
}

/**
 * Update the durable shared context that every conversation reads through
 * project_open / project_status. Only the supplied fields are replaced; an
 * omitted field keeps its previous value, and an empty array clears a list.
 */
export function applyProjectContext(project, patch, { by = '' } = {}) {
  const current = projectContext(project)
  const next = { ...current }
  let touched = false
  if (Object.prototype.hasOwnProperty.call(patch, 'summary')) {
    next.summary = normalizeSummary(patch.summary)
    touched = true
  }
  for (const field of ['next', 'decisions', 'blockers', 'files']) {
    if (!Object.prototype.hasOwnProperty.call(patch, field)) continue
    next[field] = normalizeContextList(patch[field], field)
    touched = true
  }
  if (!touched) throw new Error('project_notes: supply at least one of summary, next, decisions, blockers, files')
  const stamp = new Date().toISOString()
  next.updatedAt = stamp
  next.updatedBy = by
  if (JSON.stringify(next).length > MAX_CONTEXT_CHARS) {
    throw new Error(`project_notes: the shared context is too large (max ${MAX_CONTEXT_CHARS} chars); shorten it`)
  }
  project.context = next
  project.updatedAt = stamp
  return next
}

/**
 * A closed project is parked, not deleted: it stays readable in the panel and
 * in reports, but can no longer receive plans or sign-offs until reopened.
 * Closing is always user-confirmed; nothing in this module closes a project.
 */
export function isProjectClosed(project) {
  return Boolean(project && typeof project.closedAt === 'string' && project.closedAt !== '')
}

/** Stable ids: short, readable, collision-resistant enough per project. */
export function newId(prefix) {
  const stamp = Date.now().toString(36).slice(-6)
  const rand = Math.random().toString(36).slice(2, 6)
  return `${prefix}_${stamp}${rand}`
}

/**
 * Validate and normalize a project's stage list submitted by the agent.
 * A stage is a milestone; its steps are ordered and each carries a stable id.
 * The caller may pass the previous list so existing ids survive rewrites.
 *
 * Rules enforced here (the tools add the "no unsigned completions" guard):
 *  - stages: non-empty content, unique content, at least one stage
 *  - steps: non-empty content, unique per stage
 *  - exactly one current item: either a step (pending stage) or a stage whose
 *    steps are all done. The canonical order is depth-first.
 *  - steps of a completed stage must be completed; a stage cannot be completed
 *    while any of its steps is not completed.
 */
export function validateStages(rawStages, { previous = null } = {}) {
  if (!Array.isArray(rawStages) || rawStages.length === 0) throw new Error('stages must be a non-empty array')
  const prevById = new Map()
  if (previous) {
    for (const st of previous) {
      for (const s of st.steps ?? []) prevById.set(s.id, s)
      if (st.id) prevById.set(st.id, st)
    }
  }
  const seenStageContent = new Set()
  const usedIds = new Set()
  const stages = []
  for (let si = 0; si < rawStages.length; si += 1) {
    const raw = rawStages[si] ?? {}
    const content = normalizeName(raw.content ?? raw.title)
    if (content === '') throw new Error(`stage ${si + 1}: content is required`)
    if (seenStageContent.has(content)) throw new Error(`stage ${si + 1} ${JSON.stringify(content)} repeats an earlier stage`)
    seenStageContent.add(content)
    const status = raw.status ?? 'pending'
    if (!['pending', 'in_progress', 'completed'].includes(status)) throw new Error(`stage ${si + 1}: invalid status ${JSON.stringify(status)}`)
    let stageId = String(raw.stage_id ?? raw.id ?? '').trim()
    if (stageId === '') stageId = prevMatchId(prevById, stages, content, 0) ?? newId('stage')
    if (usedIds.has(stageId)) throw new Error(`stage ${si + 1} reuses id ${JSON.stringify(stageId)}`)
    usedIds.add(stageId)
    const rawSteps = Array.isArray(raw.steps) ? raw.steps : []
    const seenStepContent = new Set()
    const steps = []
    const prevStageMatch = prevById.get(stageId)
    // Estimate on a stage/step: supplied value wins (number sets, null clears);
    // omitted keeps the previous value when the item is matched by id or name,
    // so a rewrite that forgets the field never silently drops estimates.
    let stageEstimateValue = estimateOf(raw)
    if (!Object.prototype.hasOwnProperty.call(raw, 'estimateMinutes')) {
      stageEstimateValue = prevStageMatch ? estimateOf(prevStageMatch) : null
    } else if (raw.estimateMinutes !== null) {
      stageEstimateValue = normalizeEstimate(raw.estimateMinutes)
    }
    for (let ki = 0; ki < rawSteps.length; ki += 1) {
      const rs = rawSteps[ki] ?? {}
      const sContent = normalizeName(rs.content ?? rs.title)
      if (sContent === '') throw new Error(`stage ${si + 1} step ${ki + 1}: content is required`)
      if (seenStepContent.has(sContent)) throw new Error(`stage ${si + 1}: step ${JSON.stringify(sContent)} repeats`)
      seenStepContent.add(sContent)
      const sStatus = rs.status ?? 'pending'
      if (!['pending', 'in_progress', 'completed'].includes(sStatus)) {
        throw new Error(`stage ${si + 1} step ${ki + 1}: invalid status ${JSON.stringify(sStatus)}`)
      }
      let stepId = String(rs.step_id ?? rs.id ?? '').trim()
      if (stepId === '') stepId = prevMatchId(prevById, steps, sContent, 1) ?? newId('step')
      if (usedIds.has(stepId)) throw new Error(`stage ${si + 1} step ${ki + 1} reuses id ${JSON.stringify(stepId)}`)
      usedIds.add(stepId)
      const prevStepMatch = prevById.get(stepId)
      let stepEstimateValue = estimateOf(rs)
      if (!Object.prototype.hasOwnProperty.call(rs, 'estimateMinutes')) {
        stepEstimateValue = prevStepMatch ? estimateOf(prevStepMatch) : null
      } else if (rs.estimateMinutes !== null) {
        stepEstimateValue = normalizeEstimate(rs.estimateMinutes)
      }
      const stepItem = { id: stepId, content: sContent, status: sStatus }
      if (stepEstimateValue !== null) stepItem.estimateMinutes = stepEstimateValue
      steps.push(stepItem)
    }
    // A completed stage must have all steps completed (it has none: it is a
    // single milestone with no sub-step).
    if (status === 'completed' && steps.some((s) => s.status !== 'completed')) {
      throw new Error(`stage ${si + 1} ${JSON.stringify(content)} is completed but has unfinished steps`)
    }
    const stageItem = { id: stageId, content, status, steps }
    if (stageEstimateValue !== null) stageItem.estimateMinutes = stageEstimateValue
    stages.push(stageItem)
  }

  // Exactly one in_progress item, in depth-first order:
  //   a step inside the first stage that is not completed, else the stage.
  // The agent must not invent a finished list; it must be a legal serial state.
  const idx = firstUnfinished(stages)
  if (idx === null) {
    // Everything is complete: no current item.
    return stages
  }
  const { stageIndex, stepIndex } = idx
  // Enforce: stages before the current one are completed; later ones pending.
  for (let i = 0; i < stages.length; i += 1) {
    if (i < stageIndex) {
      if (stages[i].status !== 'completed') {
        // The agent may have left an earlier stage open while starting later
        // work: refuse so the visual order matches the serial one.
        if (stages[i].steps.length === 0 || stages[i].status !== 'pending') throw new Error(`stage ${i + 1} is earlier than the active stage but not completed`)
      }
    } else if (i === stageIndex) {
      const st = stages[i]
      if (stepIndex === null) {
        // The stage itself is current: either it has no steps, or all its steps are done.
        if (st.status !== 'in_progress') st.status = 'in_progress'
        for (let j = i + 1; j < stages.length; j += 1) for (const s of stages[j].steps) if (s.status !== 'pending') throw new Error(`stage ${j + 1} step ${JSON.stringify(s.content)} must stay pending until the active stage is done`)
      } else {
        if (st.status !== 'pending') throw new Error(`stage ${i + 1} must stay pending while its step ${JSON.stringify(st.steps[stepIndex].content)} is active`)
        for (let k = 0; k < st.steps.length; k += 1) {
          const s = st.steps[k]
          if (k < stepIndex && s.status !== 'completed') throw new Error(`stage ${i + 1} step ${JSON.stringify(s.content)} is before the active step but not completed`)
          if (k === stepIndex) { if (s.status !== 'in_progress') s.status = 'in_progress' }
          if (k > stepIndex && s.status !== 'pending') throw new Error(`stage ${i + 1} step ${JSON.stringify(s.content)} must stay pending until the active step is done`)
        }
        for (let j = i + 1; j < stages.length; j += 1) {
          if (stages[j].status !== 'pending') throw new Error(`stage ${j + 1} must stay pending until the active stage is done`)
          for (const s of stages[j].steps) if (s.status !== 'pending') throw new Error(`stage ${j + 1} step ${JSON.stringify(s.content)} must stay pending`)
        }
      }
    } else {
      if (stages[i].status !== 'pending') throw new Error(`stage ${i + 1} must stay pending until the active stage is done`)
      for (const s of stages[i].steps) if (s.status !== 'pending') throw new Error(`stage ${i + 1} step ${JSON.stringify(s.content)} must stay pending`)
    }
  }
  return stages
}

/** The first unfinished unit in depth-first order, or null when all done. */
function firstUnfinished(stages) {
  for (let i = 0; i < stages.length; i += 1) {
    const st = stages[i]
    if (st.status === 'completed') continue
    if (st.steps.length === 0) return { stageIndex: i, stepIndex: null }
    const openStep = st.steps.findIndex((s) => s.status !== 'completed')
    if (openStep >= 0) return { stageIndex: i, stepIndex: openStep }
    return { stageIndex: i, stepIndex: null }
  }
  return null
}

function prevMatchId(prevById, siblings, content, level) {
  // When the agent rewrites without ids, keep the id of an item in the same
  // position with the same content (in this or any previous stage for stages).
  for (const [id, item] of prevById) {
    if (level === 0 && item.content === content && Array.isArray(item.steps)) return id
    if (level === 1 && item.content === content && item.status !== undefined && !Array.isArray(item.steps)) return id
  }
  for (const s of siblings) if (s.content === content) return s.id
  return null
}

/**
 * The canonical next step after a stage or step is signed off: mark it done
 * and promote the next serial unit to in_progress. Deep-first:
 *   step done -> next step in the stage -> (step in_progress)
 *   last step done -> its stage becomes in_progress (awaiting sign-off)
 *   stage done -> the first step of the next stage, or the next stage itself.
 * Returns the new stages; does not mutate the input.
 */
export function advanceAfterComplete(stages, targetId) {
  const next = stages.map((st) => ({ ...st, steps: st.steps.map((s) => ({ ...s })) }))
  // Only the current unit may be signed off: the first unfinished step, or the
  // first unfinished stage once its steps are done. This keeps the serial order
  // honest even when the caller passes an id from a later stage.
  const cur = firstUnfinished(next)
  if (cur === null) throw new Error('every stage and step is already complete; nothing to sign off')
  const curStage = next[cur.stageIndex]
  const curId = cur.stepIndex === null ? curStage.id : curStage.steps[cur.stepIndex].id
  if (targetId !== curId) {
    const foundStage = next.find((st) => st.id === targetId)
    const foundStep = next.flatMap((st) => st.steps).find((s) => s.id === targetId)
    const label = foundStage ? `stage ${JSON.stringify(foundStage.content)}` : foundStep ? `step ${JSON.stringify(foundStep.content)}` : `id ${JSON.stringify(targetId)}`
    const name = cur.stepIndex === null ? `stage ${JSON.stringify(curStage.content)}` : `step ${JSON.stringify(curStage.steps[cur.stepIndex].content)}`
    throw new Error(`${label} is not the current item; sign off the current item (${name}) first`)
  }
  let targetStage = -1
  let targetStep = -1
  for (let i = 0; i < next.length; i += 1) {
    for (let k = 0; k < next[i].steps.length; k += 1) {
      if (next[i].steps[k].id === targetId) { targetStage = i; targetStep = k; break }
    }
    if (targetStage >= 0) break
  }
  if (targetStage < 0) {
    const at = next.findIndex((st) => st.id === targetId)
    if (at < 0) throw new Error(`no stage or step with id ${JSON.stringify(targetId)}`)
    targetStage = at
    targetStep = -1
  }
  const st = next[targetStage]
  if (targetStep >= 0) {
    // Steps must be completed in order.
    const earlier = st.steps.slice(0, targetStep).some((s) => s.status !== 'completed')
    if (earlier) throw new Error(`step ${JSON.stringify(st.steps[targetStep].content)} cannot be signed off before earlier steps in stage ${JSON.stringify(st.content)}`)
    st.steps[targetStep].status = 'completed'
    // Promote the next step, else the stage itself.
    const nextStep = st.steps.find((s) => s.status !== 'completed')
    if (nextStep) {
      nextStep.status = 'in_progress'
    } else {
      st.status = 'in_progress'
    }
  } else {
    // A stage can only be signed off after all its steps (if any) are done.
    if (st.steps.some((s) => s.status !== 'completed')) {
      throw new Error(`stage ${JSON.stringify(st.content)} still has unfinished steps; sign them off first`)
    }
    st.status = 'completed'
    // Promote the next stage's first step, or the next stage itself.
    const nextStage = next.slice(targetStage + 1).find((x) => x.status !== 'completed')
    if (nextStage) {
      if (nextStage.steps.length > 0) nextStage.steps[0].status = 'in_progress'
      else nextStage.status = 'in_progress'
    }
  }
  return next
}

/** Summary of a project's progress for tool output and the panel. */
export function summarize(project) {
  const stages = project.stages ?? []
  const closed = isProjectClosed(project)
  let stageTotal = 0
  let stageDone = 0
  let stepTotal = 0
  let stepDone = 0
  const current = []
  let stagesEstimated = 0
  let stepsEstimated = 0
  let rolledUpMinutes = 0
  let rollupComplete = true
  for (const st of stages) {
    stageTotal += 1
    if (st.status === 'completed') stageDone += 1
    else if (st.status === 'in_progress') current.push({ kind: 'stage', id: st.id, content: st.content })
    const stOwn = estimateOf(st)
    if (stOwn !== null) stagesEstimated += 1
    for (const s of st.steps) {
      stepTotal += 1
      if (s.status === 'completed') stepDone += 1
      else if (s.status === 'in_progress') current.push({ kind: 'step', id: s.id, content: s.content, stage: st.content })
      if (estimateOf(s) !== null) stepsEstimated += 1
    }
    // Roll-up: a stage's effective estimate is its own value, else the sum of
    // its steps' estimates. A stage with neither makes the roll-up incomplete.
    const effective = stageEstimate(st)
    if (effective === null) rollupComplete = false
    else rolledUpMinutes += effective
  }
  // The project-level estimate: an explicit project/task value wins; otherwise
  // it is the roll-up of all stages when every stage has an effective estimate.
  const explicit = estimateOf(project)
  const estimateMinutes = explicit !== null ? explicit : (rollupComplete && rolledUpMinutes > 0 ? rolledUpMinutes : null)
  const estimateSource = explicit !== null ? 'explicit' : (estimateMinutes !== null ? 'rollup' : 'none')
  return {
    stageTotal, stageDone, stepTotal, stepDone,
    progress: stepTotal > 0 ? Math.round((stepDone / stepTotal) * 100) : (stageTotal > 0 ? Math.round((stageDone / stageTotal) * 100) : 0),
    current: current[0] ?? null,
    done: stageDone === stageTotal && stepDone === stepTotal,
    closed,
    estimateMinutes,
    explicitEstimateMinutes: explicit,
    estimateSource,
    stagesEstimated,
    stepsEstimated,
    rollupMinutes: rollupComplete && rolledUpMinutes > 0 ? rolledUpMinutes : null,
    rollupComplete,
  }
}

/** Completion results recorded by the sign-off tool, keyed by stage/step id. */
export function completionResultMap(project) {
  const map = new Map()
  for (const h of Array.isArray(project?.history) ? project.history : []) {
    if (h && h.type === 'complete' && typeof h.id === 'string' && typeof h.result === 'string' && h.result.trim() !== '') {
      map.set(h.id, h.result.trim())
    }
  }
  return map
}

/**
 * Stage/step copies with their completion result filled in. New sign-offs
 * store the result on the item itself; old records are read from history so
 * existing projects need no migration.
 */
export function stagesWithResults(project) {
  const fromHistory = completionResultMap(project)
  return (Array.isArray(project?.stages) ? project.stages : []).map((st) => ({
    ...st,
    result: (typeof st.result === 'string' && st.result.trim() !== '') ? st.result.trim() : (fromHistory.get(st.id) ?? ''),
    steps: (Array.isArray(st.steps) ? st.steps : []).map((s) => ({
      ...s,
      result: (typeof s.result === 'string' && s.result.trim() !== '') ? s.result.trim() : (fromHistory.get(s.id) ?? ''),
    })),
    estimateMinutes: estimateOf(st),
    effectiveEstimateMinutes: stageEstimate(st),
  }))
}

/** A compact Markdown status report the agent can relay to the user. */
export function renderReport(project) {
  const sum = summarize(project)
  const stages = stagesWithResults(project)
  const lines = []
  lines.push(`# ${project.name ?? project.title ?? 'Task'}`)
  if (project.goal) lines.push(`Goal: ${project.goal}`)
  lines.push(estimateLine(sum))
  if (isProjectClosed(project)) {
    lines.push(`Status: closed (${project.closedAt})${project.closedBy ? ` by ${project.closedBy}` : ''} — read-only; reopen with project_reopen before changing it.`)
  }
  lines.push(`Progress: ${sum.progress}% — stages ${sum.stageDone}/${sum.stageTotal}, steps ${sum.stepDone}/${sum.stepTotal}${sum.done ? ' (all done)' : ''}`)
  for (const st of stages) {
    const mark = st.status === 'completed' ? '[x]' : st.status === 'in_progress' ? '[~]' : '[ ]'
    lines.push(`${mark} ${st.content}${effortTag(st.effectiveEstimateMinutes)}${st.result ? ` — ${st.result}` : ''}`)
    for (const s of st.steps) {
      const sm = s.status === 'completed' ? '  [x]' : s.status === 'in_progress' ? '  [~]' : '  [ ]'
      lines.push(`${sm} ${s.content}${effortTag(estimateOf(s))}${s.result ? ` — ${s.result}` : ''}`)
    }
  }
  return { report: lines.join('\n'), summary: sum }
}

/**
 * The complete shared brief a conversation gets when it opens a project:
 * goal, status, current work, durable context (summary/next/decisions/
 * blockers/files) and the plan with each completed item's recorded result.
 * This is what replaces a manually written handoff document.
 */
export function renderBrief(project) {
  const sum = summarize(project)
  const ctx = projectContext(project)
  const stages = stagesWithResults(project)
  const lines = []
  lines.push(`# ${project.name ?? project.title ?? 'Project'}`)
  if (project.goal) lines.push(`Goal: ${project.goal}`)
  const status = isProjectClosed(project)
    ? `closed since ${project.closedAt}${project.closedBy ? ` by ${project.closedBy}` : ''} — read-only; reopen only at the user's request`
    : sum.done
      ? 'active — all items complete, but NOT closed; closure needs the user\'s explicit confirmation'
      : 'active'
  lines.push(`Status: ${status}`)
  lines.push(estimateLine(sum))
  lines.push(`Progress: ${sum.progress}% — stages ${sum.stageDone}/${sum.stageTotal}, steps ${sum.stepDone}/${sum.stepTotal}`)
  lines.push(`Current: ${sum.current ? `${sum.current.kind} ${JSON.stringify(sum.current.content)}${sum.current.stage ? ` (stage ${JSON.stringify(sum.current.stage)})` : ''}` : sum.done ? 'none (all items complete)' : 'no plan yet'}`)
  const next = ctx.next.length > 0 ? ctx.next : (sum.current ? [sum.current.content] : [])
  lines.push(`Next: ${next.length > 0 ? next.join('; ') : 'none recorded'}`)
  if (ctx.summary) {
    lines.push('', '## Shared context', ctx.summary)
  }
  if (ctx.decisions.length > 0) {
    lines.push('', '## Decisions')
    for (const d of ctx.decisions) lines.push(`- ${d}`)
  }
  if (ctx.blockers.length > 0) {
    lines.push('', '## Open issues / blockers')
    for (const b of ctx.blockers) lines.push(`- ${b}`)
  }
  if (ctx.files.length > 0) {
    lines.push('', '## Files and references')
    for (const f of ctx.files) lines.push(`- ${f}`)
  }
  lines.push('', '## Plan and completed results')
  if (stages.length === 0) {
    lines.push('(no plan yet — call project_plan with stages and steps)')
  } else {
    for (const st of stages) {
      const mark = st.status === 'completed' ? '[x]' : st.status === 'in_progress' ? '[~]' : '[ ]'
      lines.push(`${mark} ${st.content}${effortTag(st.effectiveEstimateMinutes)}${st.result ? ` — ${st.result}` : ''}`)
      for (const s of st.steps) {
        const sm = s.status === 'completed' ? '  [x]' : s.status === 'in_progress' ? '  [~]' : '  [ ]'
        lines.push(`${sm} ${s.content}${effortTag(estimateOf(s))}${s.result ? ` — ${s.result}` : ''}`)
      }
    }
  }
  if (ctx.updatedAt) lines.push('', `Shared context last updated: ${ctx.updatedAt}${ctx.updatedBy ? ` by ${ctx.updatedBy}` : ''}`)
  return { brief: lines.join('\n'), summary: sum, context: ctx }
}

/**
 * A compact index of active cross-session projects, injected once at the
 * start of a conversation with no bound project. It only points at projects;
 * project_open returns the full brief.
 */
export function renderProjectIndex(projects, limit = 6) {
  const active = (Array.isArray(projects) ? projects : []).filter((p) => !isProjectClosed(p))
  if (active.length === 0) return ''
  const sorted = [...active].sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
  const top = sorted.slice(0, limit)
  const lines = [`Existing cross-session milestone projects (${active.length} active, newest first):`]
  for (const p of top) {
    const s = summarize(p)
    const ctx = projectContext(p)
    const state = s.done ? 'all items complete (still open)' : s.current ? `${s.current.kind}: ${s.current.content}` : 'no plan yet'
    const summary = ctx.summary ? ` — ${normalizeName(ctx.summary).slice(0, 160)}` : ''
    const effort = s.estimateMinutes !== null ? ` · estimate ${formatEstimate(s.estimateMinutes)}` : ''
    lines.push(`- ${p.name} (id ${p.id}) — ${s.progress}%${effort} · ${state}${summary}`)
  }
  if (active.length > top.length) lines.push(`- … and ${active.length - top.length} more; call project_list to see all.`)
  lines.push('If the user\'s request concerns one of these projects or continues earlier work, call project_open with its name or id BEFORE planning; it returns the complete shared brief (goal, current work, decisions, blockers, files, completed results). Do not create a duplicate project for the same requirement. If unrelated, ignore this list.')
  return lines.join('\n')
}

/**
 * The file-backed store. One JSON document holds every project plus a map from
 * session id to project id. Loaded on first use; every mutation reloads from
 * disk so a second host instance never clobbers changes.
 */
export class ProjectStore {
  constructor(dir) {
    this.dir = dir
    this.file = join(dir, 'projects.json')
    this.chain = Promise.resolve()
  }

  _read() {
    let data = null
    try {
      if (existsSync(this.file)) data = JSON.parse(readFileSync(this.file, 'utf8'))
    } catch {
      data = null
    }
    if (!data || typeof data !== 'object') data = {}
    if (!Array.isArray(data.projects)) data.projects = []
    if (!data.bindings || typeof data.bindings !== 'object') data.bindings = {}
    if (!data.sessionTasks || typeof data.sessionTasks !== 'object' || Array.isArray(data.sessionTasks)) data.sessionTasks = {}
    return data
  }

  _write(data) {
    mkdirSync(this.dir, { recursive: true })
    const tmp = `${this.file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
    renameSync(tmp, this.file)
  }

  /** Run a mutation under the store lock and return its result. */
  mutate(fn) {
    const run = this.chain.then(() => {
      const data = this._read()
      const result = fn(data)
      this._write(data)
      return result
    })
    // A failed mutation must not poison later ones.
    this.chain = run.catch(() => {})
    return run
  }

  /**
   * Run a conditional mutation: the callback changes `data` and returns
   * `{ changed: boolean, value }`. Only a changed document is written, so
   * housekeeping for unrelated sessions never rewrites the store.
   */
  mutateWhenChanged(fn) {
    const run = this.chain.then(() => {
      const data = this._read()
      const outcome = fn(data)
      if (outcome && outcome.changed === true) this._write(data)
      return outcome ? outcome.value : undefined
    })
    this.chain = run.catch(() => {})
    return run
  }

  /** Read-only snapshot. */
  snapshot() {
    return this._read()
  }

  clearAll() {
    return this.mutate((data) => { data.projects = []; data.bindings = {}; data.sessionTasks = {}; return { cleared: true } })
  }
}

/** The session-level task list of one conversation, or null. */
export function getSessionTask(data, sessionId) {
  if (!sessionId) return null
  const task = data.sessionTasks?.[sessionId]
  return task && typeof task === 'object' ? task : null
}

/** One session task as the panel sees it. */
export function sessionTaskView(task) {
  return {
    sessionId: task.sessionId,
    title: task.title ?? '会话任务',
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    stages: stagesWithResults(task),
    estimateMinutes: estimateOf(task),
    ...summarize(task),
  }
}

export function projectIdForSession(data, sessionId) {
  if (!sessionId) return null
  const id = data.bindings[sessionId]
  return id ?? null
}

export function findBySessionOrName(data, sessionId, nameOrId) {
  if (nameOrId) {
    const byId = data.projects.find((p) => p.id === nameOrId)
    if (byId) return byId
    const norm = normalizeName(nameOrId)
    const byName = data.projects.find((p) => normalizeName(p.name) === norm)
    if (byName) return byName
  }
  const bound = projectIdForSession(data, sessionId)
  if (bound) {
    const p = data.projects.find((x) => x.id === bound)
    if (p) return p
  }
  return null
}

export function deleteProjectFiles(dir, projectId) {
  // Only the single project document used for exports/backups if present.
  try { rmSync(join(dir, `${projectId}.json`), { force: true }) } catch { /* ignore */ }
}
