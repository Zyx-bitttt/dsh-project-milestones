/**
 * dsh-project-milestones — on-demand session adoption (B).
 *
 * `task_adopt` reconstructs a session task's stage plan from an existing
 * conversation log. It makes exactly one model call (when no stages are
 * supplied) and never runs on its own: it is only reached from the tool or the
 * panel's "adopt" button.
 *
 * Reading a past session: `sessionQuery.readSession(id)` is the host's
 * live-preferred exact read and returns the raw event log; a host without that
 * service falls back to the persisted zstd session files.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { homedir } from 'node:os'

const MAX_SESSIONS_SCAN = 4000

/** Decode a possibly multi-frame zstd session file. */
export function decodeZstdFrames(buf) {
  const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const starts = []
  let from = 0
  while (true) {
    const i = buf.indexOf(MAGIC, from)
    if (i < 0) break
    starts.push(i)
    from = i + 4
  }
  if (starts.length === 0) return ''
  starts.push(buf.length)
  let text = ''
  for (let i = 0; i < starts.length - 1; i += 1) {
    try { text += zlib.zstdDecompressSync(buf.subarray(starts[i], starts[i + 1])).toString('utf8') } catch { /* skip one bad frame */ }
  }
  return text
}

/** Find the persisted session file of one session id under $DSH_HOME/sessions. */
export function findSessionFile(sessionId, sessionsRoot) {
  const root = sessionsRoot || join(String(process.env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh'), 'sessions')
  let workspaces = []
  try { workspaces = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(root, e.name)) } catch { return null }
  for (const ws of workspaces) {
    const dir = join(ws, sessionId)
    for (const name of ['session.v4.jsonl.zstd', 'session.jsonl.zstd']) {
      const file = join(dir, name)
      try { if (statSync(file).isFile()) return file } catch { /* keep looking */ }
    }
  }
  return null
}

/** Read one session's raw events: live host service first, persisted file second. */
export async function readSessionEvents(sessionQuery, sessionId, sessionsRoot) {
  if (sessionQuery && typeof sessionQuery.readSession === 'function') {
    try {
      const snap = await sessionQuery.readSession(sessionId)
      if (snap && Array.isArray(snap.events)) return snap.events
    } catch { /* fall through to files */ }
  }
  const file = findSessionFile(sessionId, sessionsRoot)
  if (!file) return null
  let buf
  try { buf = readFileSync(file) } catch { return null }
  const text = buf.length > 0 && buf[0] === 0x28 ? decodeZstdFrames(buf) : buf.toString('utf8')
  const events = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try { events.push(JSON.parse(line)) } catch { /* skip */ }
  }
  return events
}

/** The user prompts of a session, oldest first. */
export function extractUserPrompts(events) {
  const out = []
  for (const ev of events ?? []) {
    if (ev?.type !== 'user/message') continue
    const data = ev.data ?? {}
    const content = Array.isArray(data.content) ? data.content : []
    const text = content.filter((c) => c && c.type === 'text').map((c) => String(c.text ?? '')).join('\n').trim()
    if (!text) continue
    if (data.source?.kind !== 'user') continue
    if (text.startsWith('<system-reminder>')) continue
    out.push(text)
  }
  return out
}

/** A bounded summary of what the session did, for the model prompt. */
export function summarizeSession(events, { maxCalls = 120 } = {}) {
  const prompts = extractUserPrompts(events)
  const calls = []
  let turns = 0
  let steps = 0
  let lastAssistant = ''
  for (const ev of events ?? []) {
    if (ev?.type === 'turn/end') turns += 1
    else if (ev?.type === 'step/start') steps += 1
    else if (ev?.type === 'tool/call') {
      if (calls.length < maxCalls) calls.push({ name: ev.data?.name ?? '?', args: String(ev.data?.arguments ?? '').slice(0, 160) })
    } else if (ev?.type === 'assistant/message') {
      const content = Array.isArray(ev.data?.message?.content) ? ev.data.message.content : []
      const text = content.filter((c) => c && c.type === 'text').map((c) => String(c.text ?? '')).join('').trim()
      if (text) lastAssistant = text.slice(0, 400)
    }
  }
  const nameCount = {}
  for (const c of calls) nameCount[c.name] = (nameCount[c.name] ?? 0) + 1
  return { prompts, calls, toolCounts: nameCount, turns, steps, lastAssistant }
}

export const ADOPT_SYSTEM = [
  'You reconstruct a project milestone plan from a finished (or in-progress) DeepSeek Harness conversation.',
  'Read the session summary and produce STRICT JSON only (no markdown fence, no prose):',
  '{"title":"short task title","stages":[{"content":"stage/milestone name","status":"completed|in_progress|pending","steps":[{"content":"step name","status":"completed|in_progress|pending"}]}]}',
  'Rules:',
  '- 1 to 6 stages; each stage has 0 to 5 ordered steps; at most one item overall is in_progress.',
  '- Use status "completed" only for work the conversation actually shows was done (tool calls, outputs or the final answer);',
  '  anything not evidenced must be "pending" or the current in_progress item.',
  '- Status must be a legal serial state: stages before the active one are completed; steps before the active one are completed.',
  '- Write the stage/step names in the same language as the user prompt, short and imperative.',
  '- The title is the task name (<= 30 characters).',
].join('\n')

/** Build the single user message for the adoption call. */
export function buildAdoptPrompt(summary, sessionTitle) {
  const lines = []
  if (sessionTitle) lines.push(`Session title: ${sessionTitle}`)
  lines.push('', 'User prompts (oldest first):')
  for (const p of summary.prompts.slice(-6)) lines.push('- ' + p.replace(/\s+/g, ' ').slice(0, 500))
  lines.push('', `Tool calls: ${summary.calls.length} shown; totals: ${JSON.stringify(summary.toolCounts)}`)
  for (const c of summary.calls.slice(-80)) lines.push(`  ${c.name} ${c.args}`)
  lines.push('', `Turns: ${summary.turns}, steps: ${summary.steps}`)
  if (summary.lastAssistant) lines.push('', 'Last assistant message (truncated):', summary.lastAssistant)
  lines.push('', 'Reply with the JSON object only.')
  return lines.join('\n')
}

/** Extract the first JSON object from a model reply (tolerates fences/prose). */
export function parseAdoptReply(text) {
  let t = String(text ?? '').trim()
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) t = fence[1].trim()
  const start = t.indexOf('{')
  const end = t.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('adopt: the model reply contained no JSON object')
  const obj = JSON.parse(t.slice(start, end + 1))
  if (!obj || !Array.isArray(obj.stages)) throw new Error('adopt: the model reply has no stages array')
  return obj
}

/** Make exactly one model call and return { title, stages } (raw, unvalidated). */
export async function callAdoptModel({ llm, selection, summary, sessionTitle, signal }) {
  if (!llm || typeof llm.stream !== 'function') throw new Error('adopt: the host llm service is not available')
  if (!selection || !selection.provider || !selection.model) throw new Error('adopt: no default model is configured')
  const userText = buildAdoptPrompt(summary, sessionTitle)
  let text = ''
  let reasoning = ''
  for await (const chunk of llm.stream({
    provider: selection.provider,
    model: selection.model,
    sessionId: 'project-milestones-adopt',
    system: ADOPT_SYSTEM,
    messages: [{ id: 'adopt-' + Date.now().toString(36), role: 'user', content: [{ type: 'text', text: userText }], source: { kind: 'plugin:project-milestones' } }],
    maxTokens: 1500,
    ...(signal === undefined ? {} : { signal }),
  })) {
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    else if (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string') reasoning += chunk.text
    else if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') throw new Error('adopt: model call failed: ' + (chunk.reason.failure?.message ?? 'unknown'))
    else if (chunk?.type === 'error') throw new Error('adopt: model call failed: ' + String(chunk.error?.message ?? chunk.error ?? chunk.message ?? 'unknown'))
  }
  const parsed = parseAdoptReply(text || reasoning)
  return { title: typeof parsed.title === 'string' ? parsed.title : '', stages: parsed.stages }
}
