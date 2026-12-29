/**
 * Session-task enforcement helpers ported from dsh-plan-steps.
 *
 * Pure functions only: per-session clocks, waiting flags and locks stay in the
 * plugin instance (lib/index.js) so two plugin instances never share state.
 */

export const DEFAULT_STALE_STEPS = 8
export const STALE_KIND = 'project-milestones:stale'
export const LOCK_KIND = 'project-milestones:lock'
export const HOLD_KIND = 'project-milestones:open'

/**
 * Tools that stay callable while the session task is locked. `run_code` stays
 * callable because a PTC session reaches every tool through it, but nested
 * tool calls still pass through the same guard.
 */
export const LOCK_TOOLS = new Set([
  'task_create',
  'task_plan',
  'task_complete_step',
  'task_status',
  'task_clear',
  'task_adopt',
  'wait_for_user',
  'unlock_plan',
  'run_code',
])

/** Declarations that say nothing: a test word or a placeholder is not a need. */
const PLACEHOLDER_NEED = /^(?:test|testing|todo|tbd|n\/a|none|foo|bar|baz|asdf|xxx)[.!]?$/i

/** A runtime config cell (`.volatile()` fields) or a plain value. */
export function readCell(cell, fallback) {
  if (cell === undefined || cell === null) return fallback
  if (typeof cell === 'object' && typeof cell.get === 'function') {
    try { return cell.get() } catch { return fallback }
  }
  return cell
}

/** The step-start events of a session, tolerating both host accessors. */
export function sessionEvents(session) {
  if (session === undefined || session === null) return undefined
  if (typeof session.snapshotEvents === 'function') {
    try {
      const snapshot = session.snapshotEvents()
      if (Array.isArray(snapshot)) return snapshot
    } catch { return undefined }
  }
  return Array.isArray(session.events) ? session.events : undefined
}

/** Count `step/start` events (the host's step index for a session). */
export function stepIndex(events) {
  if (!Array.isArray(events)) return null
  let count = 0
  for (const event of events) if (event?.type === 'step/start') count += 1
  return count
}

/**
 * Whether the plan has gone untouched long enough to say something. The
 * reminder step doubles as the cooldown, so one ignored reminder is not
 * repeated on every following step.
 */
export function staleDue(clock, current, options) {
  if (!options.enabled || options.waiting || options.open === 0) return false
  if (clock === undefined || current === null) return false
  return current - clock.touch >= options.threshold && current - clock.remind >= options.threshold
}

/** The reminder text, or undefined when none is due. */
export function staleReminder(clock, current, options) {
  if (!staleDue(clock, current, options)) return undefined
  const threshold = options.threshold
  const noun = options.open === 1 ? 'item is' : 'items are'
  return (
    `Plan check: the session task has not changed for about ${threshold} steps and ${options.open} ${noun} still open. ` +
    'If a step is finished, call task_complete_step now; if the list is out of date, rewrite it with task_plan. ' +
    'If you are waiting on the user, call wait_for_user instead of ending the turn silently.'
  )
}

/** The refusal text: what is frozen, and every sanctioned way out. */
export function lockNotice(open, current, threshold) {
  const noun = open === 1 ? 'item is' : 'items are'
  const named = current === undefined || current === '' ? '' : ` The current one is ${JSON.stringify(current)}.`
  return (
    `Plan lock: the session task has not changed for about ${threshold} steps and ${open} ${noun} still open.` +
    named +
    ' Only the task plan tools and run_code run until one of them answers it: task_complete_step signs a finished ' +
    'unit off, wait_for_user hands the turn to the user, task_plan rewrites a list that is wrong, task_clear drops it, ' +
    'or unlock_plan records why you cannot account for the list. Every other tool is refused until then.'
  )
}

/** Whether a tool call is refused by the lock. */
export function blocksTool(name, locked, enabled) {
  if (!locked || !enabled) return false
  return !LOCK_TOOLS.has(name)
}

/** Unfinished sign-off units of a session task: open steps, then their stage. */
export function openUnits(stages) {
  const out = []
  for (const st of Array.isArray(stages) ? stages : []) {
    const steps = Array.isArray(st.steps) ? st.steps : []
    for (const s of steps) {
      if (s.status !== 'completed') out.push({ kind: 'step', id: s.id ?? s.step_id, content: s.content, status: s.status, stage: st.content })
    }
    if (st.status !== 'completed' && steps.every((s) => s.status === 'completed')) {
      out.push({ kind: 'stage', id: st.id ?? st.stage_id, content: st.content, status: st.status })
    }
  }
  return out
}

/** Whether a rewrite actually says something new (an identical rewrite does not release a lock). */
export function planStagesChanged(previous, next) {
  const shape = (stages) => (Array.isArray(stages) ? stages : []).map((st) => ({
    id: st.id, content: st.content, status: st.status,
    steps: (Array.isArray(st.steps) ? st.steps : []).map((s) => ({ id: s.id, content: s.content, status: s.status })),
  }))
  return JSON.stringify(shape(previous)) !== JSON.stringify(shape(next))
}

/** Validate the `need` of wait_for_user; returns the trimmed line. */
export function cleanNeed(raw) {
  const need = String(raw ?? '').trim()
  if (need === '') throw new Error('`need` is required — say in one line what you are waiting for')
  if (need.length < 2 || PLACEHOLDER_NEED.test(need)) {
    throw new Error(
      '`need` must name the actual thing you are waiting for — a bare test word or a placeholder leaves the user ' +
      'nothing to answer; write the decision, the material, or the confirmation you need',
    )
  }
  return need
}

/** Validate the `reason` of unlock_plan; returns the trimmed line. */
export function cleanReason(raw) {
  const reason = String(raw ?? '').trim()
  if (reason === '') throw new Error('`reason` is required — say in one line why the plan cannot be answered')
  if (reason.length < 4) throw new Error('`reason` is too short to be useful; name what you are doing instead of signing off')
  return reason
}
