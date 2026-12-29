window.__ModuleLoader__.load({
  id: 'dsh-project-milestones',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PANEL_ID = 'project-milestones'
    const ROUTE = '/project-milestones/progress'
    const ADOPT_ROUTE = '/project-milestones/adopt'
    const SESSIONS_ROUTE = '/project-milestones/sessions'
    const LIFECYCLE_ROUTE = '/project-milestones/lifecycle'
    const NOTES_ROUTE = '/project-milestones/notes'
    const ESTIMATE_ROUTE = '/project-milestones/estimate'
    const COLORS = {
      text: 'var(--dsw-alias-label-primary, currentColor)',
      secondary: 'var(--dsw-alias-label-tertiary, #8b8f96)',
      accent: 'var(--dsw-alias-state-business-primary, #4b6fff)',
      done: 'var(--dsw-alias-state-success-primary, #2ea043)',
      border: 'var(--dsw-alias-border-l2, rgba(127,127,127,0.3))',
      card: 'var(--dsw-specific-menu, transparent)',
      hover: 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.12))',
      warn: 'var(--dsw-alias-state-warn-primary, #d29922)',
    }

    function apiUrl(path) {
      try { return new URL(String(path).replace(/^\/+/, ''), document.baseURI).pathname } catch { return path }
    }

    async function loadProgress() {
      const resp = await fetch(apiUrl(ROUTE), { cache: 'no-store', headers: { accept: 'application/json' } })
      if (!resp.ok) throw new Error('HTTP ' + resp.status)
      return await resp.json()
    }

    async function adoptSession(session, replace) {
      const resp = await fetch(apiUrl(ADOPT_ROUTE), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ session, replace: replace === true }),
      })
      let body = null
      try { body = await resp.json() } catch { /* ignore */ }
      if (!resp.ok || body?.ok !== true) throw new Error(body?.error || ('HTTP ' + resp.status))
      return body
    }

    /** User-confirmed project close/reopen (panel buttons only). */
    async function lifecycle(project, action, confirmation) {
      const resp = await fetch(apiUrl(LIFECYCLE_ROUTE), {
        method: 'POST',
        headers: {
          'content-type': 'application/json', accept: 'application/json',
          'x-project-milestones-ui': 'confirm',
        },
        body: JSON.stringify({ project, action, confirmed: true, confirmation }),
      })
      let body = null
      try { body = await resp.json() } catch { /* ignore */ }
      if (!resp.ok || body?.ok !== true) throw new Error(body?.error || ('HTTP ' + resp.status))
      return body
    }

    /** Panel edits of a project's shared context (user-authored). */
    async function saveNotes(project, patch) {
      const resp = await fetch(apiUrl(NOTES_ROUTE), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', 'x-project-milestones-ui': 'confirm' },
        body: JSON.stringify({ project, ...patch }),
      })
      let body = null
      try { body = await resp.json() } catch { /* ignore */ }
      if (!resp.ok || body?.ok !== true) throw new Error(body?.error || ('HTTP ' + resp.status))
      return body
    }

    /** Panel edits of the optional effort estimate (project or session task). */
    async function saveEstimate(payload) {
      const resp = await fetch(apiUrl(ESTIMATE_ROUTE), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', 'x-project-milestones-ui': 'confirm' },
        body: JSON.stringify(payload),
      })
      let body = null
      try { body = await resp.json() } catch { /* ignore */ }
      if (!resp.ok || body?.ok !== true) throw new Error(body?.error || ('HTTP ' + resp.status))
      return body
    }

    /** Human-readable effort: stored as integer minutes, shown as h + min. */
    function formatEffort(minutes) {
      const n = Number(minutes)
      if (!Number.isFinite(n) || n < 1) return ''
      const h = Math.floor(n / 60)
      const m = Math.round(n % 60)
      if (h > 0 && m > 0) return h + ' 小时 ' + m + ' 分钟'
      if (h > 0) return h + ' 小时'
      return m + ' 分钟'
    }

    function parseEffort(hoursText, minutesText) {
      const hs = String(hoursText ?? '').trim()
      const ms = String(minutesText ?? '').trim()
      if (!/^\d{0,6}$/.test(hs) || !/^\d{0,3}$/.test(ms)) return { error: '请输入非负整数的小时和分钟' }
      const hours = hs === '' ? 0 : Number(hs)
      const mins = ms === '' ? 0 : Number(ms)
      if (mins > 59) return { error: '分钟请填 0–59（更多请换成小时）' }
      const total = hours * 60 + mins
      if (total < 1) return { error: '预计耗时至少 1 分钟；要清空请点「清除」' }
      if (total > 1000000) return { error: '预计耗时过大（最多 1000000 分钟）' }
      return { value: total }
    }

    function splitLines(text) {
      return String(text || '').split(/\r?\n/).map((s) => s.trim()).filter((s) => s !== '')
    }

    /**
     * Destructive-looking button with a two-step confirmation. The first click
     * only reveals the question; the second one (确认…) performs the action.
     * Used for closing/reopening a project so a stray click can never close it.
     */
    function ConfirmAction({ label, confirmLabel, question, tone, onConfirm }) {
      const [asking, setAsking] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [err, setErr] = React.useState(null)
      const run = async () => {
        if (busy) return
        setBusy(true); setErr(null)
        try { await onConfirm(); setAsking(false) } catch (e) { setErr(String(e && e.message || e)) } finally { setBusy(false) }
      }
      const color = tone === 'warn' ? COLORS.warn : COLORS.accent
      const pill = (text, onClick, disabled, primary) => h('button', {
        type: 'button', onClick, disabled,
        style: { fontSize: '11px', padding: '3px 8px', border: '1px solid ' + (primary ? color : COLORS.border), borderRadius: '999px', background: 'transparent', color: primary ? color : COLORS.text, cursor: disabled ? 'progress' : 'pointer', font: 'inherit' },
      }, text)
      if (!asking) return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
        pill(label, () => setAsking(true), false, false),
        err ? h('span', { style: { fontSize: '11px', color: COLORS.warn } }, err) : null)
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', fontSize: '11px' } },
        h('span', { style: { color: COLORS.secondary } }, question),
        pill(busy ? '处理中…' : confirmLabel, run, busy, true),
        pill('取消', () => { if (!busy) { setAsking(false); setErr(null) } }, busy, false),
        err ? h('span', { style: { fontSize: '11px', color: COLORS.warn } }, err) : null)
    }

    /** Small inline button with a busy/error state for an async action. */
    function AdoptButton({ label, title, onClick }) {
      const [busy, setBusy] = React.useState(false)
      const [err, setErr] = React.useState(null)
      const run = async () => {
        if (busy) return
        setBusy(true); setErr(null)
        try { await onClick() } catch (e) { setErr(String(e && e.message || e)) } finally { setBusy(false) }
      }
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
        h('button', { type: 'button', onClick: run, disabled: busy, title: title || label,
          style: { fontSize: '11px', padding: '3px 8px', border: '1px solid ' + COLORS.border, borderRadius: '999px', background: 'transparent', color: busy ? COLORS.secondary : COLORS.accent, cursor: busy ? 'progress' : 'pointer', font: 'inherit' } },
          busy ? '补录中…' : label),
        err ? h('span', { style: { fontSize: '11px', color: COLORS.warn } }, err) : null)
    }

    /** Poll the progress endpoint; the component re-renders when data changes. */
    function useProgress(intervalMs) {
      const [state, setState] = React.useState(null)
      const [err, setErr] = React.useState(null)
      const [nonce, setNonce] = React.useState(0)
      React.useEffect(() => {
        let stop = false
        let timer = null
        const tick = async () => {
          try {
            const data = await loadProgress()
            if (!stop) { setState(data); setErr(null) }
          } catch (e) {
            if (!stop) setErr(String(e && e.message || e))
          } finally {
            if (!stop) timer = setTimeout(tick, intervalMs || 3000)
          }
        }
        tick()
        return () => { stop = true; if (timer) clearTimeout(timer) }
      }, [intervalMs, nonce])
      return [state, err, () => setNonce((n) => n + 1)]
    }

    /** Recent conversations that can be adopted into a session task on demand. */
    function useSessions(intervalMs) {
      const [state, setState] = React.useState([])
      React.useEffect(() => {
        let stop = false
        let timer = null
        const tick = async () => {
          try {
            const resp = await fetch(apiUrl(SESSIONS_ROUTE), { cache: 'no-store', headers: { accept: 'application/json' } })
            if (resp.ok) { const data = await resp.json(); if (!stop && data?.ok && Array.isArray(data.sessions)) setState(data.sessions) }
          } catch { /* ignore */ } finally { if (!stop) timer = setTimeout(tick, intervalMs || 5000) }
        }
        tick()
        return () => { stop = true; if (timer) clearTimeout(timer) }
      }, [intervalMs])
      return state
    }

    function statusMark(status) {
      if (status === 'completed') return '✓'
      if (status === 'in_progress') return '●'
      return '○'
    }

    function colorFor(status) {
      if (status === 'completed') return COLORS.done
      if (status === 'in_progress') return COLORS.accent
      return COLORS.secondary
    }

    function Bar({ value }) {
      const pct = Math.max(0, Math.min(100, Number(value) || 0))
      return h('div', { style: { height: '6px', borderRadius: '999px', background: COLORS.border, overflow: 'hidden', flex: '1 1 auto', minWidth: '80px' } },
        h('div', { style: { width: pct + '%', height: '100%', background: COLORS.accent, transition: 'width .3s ease' } }))
    }

    /**
     * A vertically scrollable box. The DSH main area and the composer dock do
     * not scroll on their own, so long content (many stages / a long shared
     * context) is capped here and scrolled inside.
     */
    function ScrollArea({ maxHeight, style, children }) {
      return h('div', {
        style: {
          maxHeight, overflowY: 'auto', overflowX: 'hidden', minHeight: 0, flex: '0 1 auto',
          paddingRight: '4px', overscrollBehavior: 'contain',
          scrollbarWidth: 'thin', scrollbarColor: COLORS.border + ' transparent',
          ...style,
        },
      }, children)
    }

    /**
     * Stage/step rows with effort estimates. Each stage shows its effective
     * estimate (own value or the sum of its steps); each step shows its own.
     */
    function StageList({ project, container, readOnly, onSaved }) {
      if (!project || !Array.isArray(project.stages) || project.stages.length === 0) {
        return h('div', { style: { color: COLORS.secondary, fontSize: '13px', padding: '8px 0' } }, '还没有阶段计划 — 让 agent 调用 project_plan 写入。')
      }
      const stageTotal = (st) => {
        const own = Number(st.estimateMinutes) >= 1 ? Number(st.estimateMinutes) : null
        if (own !== null) return { value: own, derived: false }
        const steps = Array.isArray(st.steps) ? st.steps : []
        if (steps.length === 0) return null
        let sum = 0
        for (const s of steps) { const v = Number(s.estimateMinutes); if (!Number.isFinite(v) || v < 1) return null; sum += v }
        return { value: sum, derived: true }
      }
      const unitEdit = (st, s) => {
        if (!container || readOnly) return null
        return h(EstimateControl, {
          item: { estimateMinutes: s ? s.estimateMinutes : st.estimateMinutes, stageId: st.id, stepId: s ? s.id : undefined },
          kind: s ? 'step' : 'stage', container, onSaved, compact: true,
        })
      }
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        project.stages.map((st) => h('div', { key: st.id, style: { border: '1px solid ' + COLORS.border, borderRadius: '10px', padding: '8px 10px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            h('span', { style: { color: colorFor(st.status), fontSize: '15px', width: '16px', textAlign: 'center', flex: 'none' } }, statusMark(st.status)),
            h('span', { style: { flex: '1 1 auto', fontWeight: st.status === 'in_progress' ? 600 : 500, color: COLORS.text } }, st.content),
            (() => { const t = stageTotal(st); return t === null ? null : h('span', { title: t.derived ? '阶段预计耗时（由子步骤合计）' : '阶段预计耗时', style: { flex: 'none', fontSize: '11px', color: COLORS.secondary } }, '预计 ' + formatEffort(t.value) + (t.derived ? '（合计）' : '')) })(),
            h('span', { style: { fontSize: '12px', color: COLORS.secondary } }, st.status === 'completed' ? '已完成' : st.status === 'in_progress' ? '当前' : '待办')),
          unitEdit(st, null),
          st.result ? h('div', { style: { fontSize: '12px', color: COLORS.secondary, marginTop: '3px', marginLeft: '24px', whiteSpace: 'pre-wrap' } }, '结果: ' + st.result) : null,
          Array.isArray(st.steps) && st.steps.length > 0
            ? h('div', { style: { marginTop: '6px', marginLeft: '24px', display: 'flex', flexDirection: 'column', gap: '3px' } },
                st.steps.map((s) => h('div', { key: s.id, style: { fontSize: '13px' } },
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
                    h('span', { style: { color: colorFor(s.status), width: '14px', textAlign: 'center', flex: 'none' } }, statusMark(s.status)),
                    h('span', { style: { flex: '1 1 auto', color: s.status === 'completed' ? COLORS.secondary : COLORS.text, textDecoration: s.status === 'completed' ? 'line-through' : 'none' } }, s.content),
                    Number(s.estimateMinutes) >= 1 ? h('span', { title: '步骤预计耗时', style: { flex: 'none', fontSize: '11px', color: COLORS.secondary } }, '预计 ' + formatEffort(s.estimateMinutes)) : null),
                  unitEdit(st, s),
                  s.result ? h('div', { style: { fontSize: '11px', color: COLORS.secondary, marginLeft: '22px', whiteSpace: 'pre-wrap' } }, '结果: ' + s.result) : null)))
            : null)))
    }

    /** The shared, cross-conversation context stored on the project record. */
    function ContextList({ title, items }) {
      if (!Array.isArray(items) || items.length === 0) return null
      return h('div', { style: { marginTop: '8px' } },
        h('div', { style: { fontSize: '11px', letterSpacing: '0.4px', color: COLORS.secondary, marginBottom: '3px' } }, title),
        h('ul', { style: { margin: 0, paddingLeft: '18px', display: 'flex', flexDirection: 'column', gap: '2px', fontSize: '13px' } },
          items.map((text, i) => h('li', { key: i }, text))))
    }

    /**
     * Project shared brief for the selected project. The user can edit it here:
     * saving writes the same fields project_notes writes (the user is recorded
     * as the author). Lists are edited one entry per line.
     */
    function ProjectContext({ project, onSaved }) {
      const ctx = project && project.context
      if (!ctx) return null
      const [editing, setEditing] = React.useState(false)
      const [draft, setDraft] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [err, setErr] = React.useState(null)
      const hasAny = (ctx.summary && ctx.summary !== '') || ctx.next.length > 0 || ctx.decisions.length > 0 || ctx.blockers.length > 0 || ctx.files.length > 0
      const editable = project.closed !== true
      const begin = () => {
        setDraft({
          summary: ctx.summary || '',
          next: (ctx.next || []).join('\n'),
          decisions: (ctx.decisions || []).join('\n'),
          blockers: (ctx.blockers || []).join('\n'),
          files: (ctx.files || []).join('\n'),
        })
        setErr(null); setEditing(true)
      }
      const save = async () => {
        if (busy || !draft) return
        setBusy(true); setErr(null)
        try {
          await saveNotes(project.id, {
            summary: draft.summary,
            next: splitLines(draft.next),
            decisions: splitLines(draft.decisions),
            blockers: splitLines(draft.blockers),
            files: splitLines(draft.files),
          })
          setEditing(false); setDraft(null)
          if (typeof onSaved === 'function') await onSaved()
        } catch (e) { setErr(String(e && e.message || e)) } finally { setBusy(false) }
      }
      const field = (label, key, placeholder, multiline) => h('label', { style: { display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '12px', color: COLORS.secondary } },
        label,
        h(multiline ? 'textarea' : 'input', {
          value: draft[key], placeholder, onChange: (e) => setDraft({ ...draft, [key]: e.target.value }),
          rows: multiline ? 3 : undefined,
          style: { width: '100%', boxSizing: 'border-box', fontSize: '13px', padding: '5px 7px', borderRadius: '8px', border: '1px solid ' + COLORS.border, background: 'transparent', color: COLORS.text, font: 'inherit', resize: 'vertical' },
        }))
      const btn = (text, onClick, disabled, primary) => h('button', {
        type: 'button', onClick, disabled,
        style: { fontSize: '11px', padding: '3px 9px', border: '1px solid ' + (primary ? COLORS.accent : COLORS.border), borderRadius: '999px', background: 'transparent', color: primary ? COLORS.accent : COLORS.text, cursor: disabled ? 'progress' : 'pointer', font: 'inherit' },
      }, text)
      return h('div', { style: { border: '1px solid ' + COLORS.border, borderRadius: '10px', padding: '8px 10px', fontSize: '13px' } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('span', { style: { fontSize: '12px', fontWeight: 600 } }, '跨会话共享上下文'),
          h('span', { style: { fontSize: '11px', color: COLORS.secondary, flex: '1 1 auto' } }, ctx.updatedAt ? '更新于 ' + new Date(ctx.updatedAt).toLocaleString() + (ctx.updatedBy ? ' · ' + ctx.updatedBy : '') : '尚未写入'),
          !editing && editable ? btn('编辑', begin, false, false) : null,
          !editing && !editable ? h('span', { style: { fontSize: '11px', color: COLORS.secondary } }, '已关闭 · 只读（重新打开后可编辑）') : null),
        editing
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '8px' } },
              h('div', { style: { fontSize: '11px', color: COLORS.secondary } }, '保存后新会话 project_open 会读到这里的文字；列表每行一条。'),
              field('现状摘要', 'summary', '已做到哪、现在什么状态…', true),
              field('下一步（每行一条）', 'next', '下一步要做什么…', true),
              field('已定决策（每行一条）', 'decisions', '决定了什么、为什么…', true),
              field('阻塞 / 待确认（每行一条）', 'blockers', '卡在哪里、等用户确认什么…', true),
              field('文件与参考（每行一条）', 'files', '重要文件、命令、结果…', true),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                btn(busy ? '保存中…' : '保存', save, busy, true),
                btn('取消', () => { if (!busy) { setEditing(false); setDraft(null); setErr(null) } }, busy, false),
                err ? h('span', { style: { fontSize: '11px', color: COLORS.warn } }, err) : null))
          : hasAny
            ? h('div', null,
                ctx.summary ? h('div', { style: { marginTop: '6px', whiteSpace: 'pre-wrap' } }, ctx.summary) : null,
                h(ContextList, { title: '下一步', items: ctx.next }),
                h(ContextList, { title: '已定决策', items: ctx.decisions }),
                h(ContextList, { title: '阻塞 / 待确认', items: ctx.blockers }),
                h(ContextList, { title: '文件与参考', items: ctx.files }))
            : h('div', { style: { marginTop: '4px', fontSize: '12px', color: COLORS.secondary } }, editable ? '还没有共享上下文。可以点「编辑」自己写，或让 AI 调用 project_notes 写入。' : '还没有共享上下文。'))
    }

    function ProjectSummary({ project }) {
      const sum = project
      const estimateText = Number(sum.estimateMinutes) >= 1
        ? (sum.estimateSource === 'rollup' ? ' · 预计总耗时 ' + formatEffort(sum.estimateMinutes) + '（阶段合计）' : ' · 预计总耗时 ' + formatEffort(sum.estimateMinutes) + '（手动指定）')
        : ''
      const missing = Math.max(0, ((sum.stageTotal ?? 0) + (sum.stepTotal ?? 0)) - ((sum.stagesEstimated ?? 0) + (sum.stepsEstimated ?? 0)))
      const missingText = !estimateText && missing > 0 && (sum.stageTotal ?? 0) > 0 ? ' · 还有 ' + missing + ' 项未估时' : ''
      return h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', fontSize: '12px', color: COLORS.secondary } },
        h(Bar, { value: sum.progress }),
        h('span', { style: { flex: 'none' } }, (sum.progress ?? 0) + '% · 阶段 ' + (sum.stageDone ?? 0) + '/' + (sum.stageTotal ?? 0) + ' · 步骤 ' + (sum.stepDone ?? 0) + '/' + (sum.stepTotal ?? 0) + estimateText + missingText + (sum.closed ? ' · 已关闭（只读）' : sum.done ? ' · 全部完成' : '')))
    }

    /**
     * Optional effort estimate for one project or session task. Shown inline
     * when set; editing uses hours + minutes (total stored as integer minutes).
     */
    function EstimateControl({ item, kind, container, readOnly, onSaved, compact }) {
      const current = Number.isFinite(Number(item.estimateMinutes)) && Number(item.estimateMinutes) >= 1 ? Number(item.estimateMinutes) : null
      const [editing, setEditing] = React.useState(false)
      const [hours, setHours] = React.useState('')
      const [mins, setMins] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [err, setErr] = React.useState(null)
      const begin = () => {
        const total = current ?? 0
        setHours(total >= 60 ? String(Math.floor(total / 60)) : '')
        setMins(total % 60 > 0 ? String(total % 60) : (total > 0 && total < 60 ? String(total) : ''))
        setErr(null); setEditing(true)
      }
      const save = async (value) => {
        if (busy) return
        setBusy(true); setErr(null)
        try {
          const payload = kind === 'task' ? { sessionId: item.sessionId }
            : kind === 'project' ? { project: item.id }
            : { ...(container.kind === 'task' ? { sessionId: container.id } : { project: container.id }), ...(kind === 'step' ? { stepId: item.stepId } : { stageId: item.stageId }) }
          await saveEstimate({ ...payload, estimateMinutes: value })
          setEditing(false)
          if (typeof onSaved === 'function') await onSaved()
        } catch (e) { setErr(String(e && e.message || e)) } finally { setBusy(false) }
      }
      const submit = () => {
        const parsed = parseEffort(hours, mins)
        if (parsed.error) { setErr(parsed.error); return }
        save(parsed.value)
      }
      const inputStyle = { width: '56px', fontSize: '12px', padding: '2px 5px', borderRadius: '6px', border: '1px solid ' + COLORS.border, background: 'transparent', color: COLORS.text, font: 'inherit' }
      const btnStyle = (primary) => ({ fontSize: '11px', padding: '2px 8px', border: '1px solid ' + (primary ? COLORS.accent : COLORS.border), borderRadius: '999px', background: 'transparent', color: primary ? COLORS.accent : COLORS.text, cursor: busy ? 'progress' : 'pointer', font: 'inherit' })
      if (editing) {
        return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap', fontSize: '12px', color: COLORS.secondary, marginTop: compact ? '2px' : 0 } },
          compact ? '预计' : '预计耗时',
          h('input', { type: 'number', min: 0, step: 1, value: hours, 'aria-label': '预计小时', placeholder: '0', onChange: (e) => setHours(e.target.value), style: inputStyle }), '小时',
          h('input', { type: 'number', min: 0, max: 59, step: 1, value: mins, 'aria-label': '预计分钟', placeholder: '0', onChange: (e) => setMins(e.target.value), style: inputStyle }), '分钟',
          h('button', { type: 'button', onClick: submit, disabled: busy, style: btnStyle(true) }, busy ? '保存中…' : '保存'),
          h('button', { type: 'button', onClick: () => { setEditing(false); setErr(null) }, disabled: busy, style: btnStyle(false) }, '取消'),
          current !== null ? h('button', { type: 'button', onClick: () => save(null), disabled: busy, style: btnStyle(false), title: '清除预计耗时' }, '清除') : null,
          err ? h('span', { style: { fontSize: '11px', color: COLORS.warn } }, err) : null)
      }
      if (compact) {
        return readOnly ? null : h('button', { type: 'button', onClick: begin, title: current === null ? '设置预计耗时' : '修改预计耗时', style: { fontSize: '11px', padding: '0 7px', border: '1px solid ' + COLORS.border, borderRadius: '999px', background: 'transparent', color: COLORS.secondary, cursor: 'pointer', font: 'inherit', marginTop: '2px' } }, current === null ? '+ 预计耗时' : '改预计')
      }
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', fontSize: '12px', color: current === null ? COLORS.secondary : COLORS.accent } },
        current === null ? null : h('span', { title: '预计需要的时间（不是截止日期）' }, '预计 ' + formatEffort(current)),
        !readOnly
          ? h('button', { type: 'button', onClick: begin, style: { fontSize: '11px', padding: '1px 7px', border: '1px solid ' + COLORS.border, borderRadius: '999px', background: 'transparent', color: COLORS.secondary, cursor: 'pointer', font: 'inherit' } }, current === null ? '添加预计耗时' : '修改')
          : null)
    }

    /** One compact card row in the left list (project or session task). */
    function PickerRow({ item, active, onPick, badge }) {
      const closed = item.closed === true
      return h('button', {
        type: 'button', onClick: onPick,
        style: { textAlign: 'left', border: '1px solid ' + (active ? COLORS.accent : COLORS.border), background: active ? COLORS.hover : 'transparent', borderRadius: '10px', padding: '8px 10px', cursor: 'pointer', color: COLORS.text, font: 'inherit' },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '3px' } },
          badge ? h('span', { style: { fontSize: '10px', color: COLORS.accent, border: '1px solid ' + COLORS.accent, borderRadius: '999px', padding: '0 6px', lineHeight: '16px', flex: 'none' } }, badge) : null,
          closed ? h('span', { style: { fontSize: '10px', color: COLORS.secondary, border: '1px solid ' + COLORS.secondary, borderRadius: '999px', padding: '0 6px', lineHeight: '16px', flex: 'none' } }, '已关闭') : null,
          h('span', { style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.name)),
        h('div', { style: { fontSize: '12px', color: COLORS.secondary } }, (item.progress ?? 0) + '%' + (Number(item.estimateMinutes) >= 1 ? ' · 预计 ' + formatEffort(item.estimateMinutes) : '') + ' · ' + (closed ? '已关闭' : item.done ? '全部完成' : item.current ? (item.current.kind === 'step' ? '步骤: ' : '阶段: ') + item.current.content : '未开始')))
    }

    // ------------------------------------------------------------------
    // Main panel: projects and session tasks, pick one to inspect.
    // ------------------------------------------------------------------
    function ProjectPanel() {
      const [data, err, reloadProgress] = useProgress(3000)
      const sessions = useSessions(5000)
      const [pickedKind, setPickedKind] = React.useState(null)
      const [pickedId, setPickedId] = React.useState(null)
      const [adoptPick, setAdoptPick] = React.useState('')
      const [query, setQuery] = React.useState('')
      const [showStale, setShowStale] = React.useState(false)
      const projects = data && Array.isArray(data.projects) ? data.projects : []
      const activeProjects = projects.filter((p) => p.closed !== true)
      const closedProjects = projects.filter((p) => p.closed === true)
      const q = query.trim().toLowerCase()
      const matchesQuery = (p) => q === '' || String(p.name ?? '').toLowerCase().includes(q) || String(p.goal ?? '').toLowerCase().includes(q)
      // "Stale" is a display-only grouping: an active project whose record has
      // not changed for STALE_DAYS days is folded away until asked for. It is
      // still open, still listed by project_list, and still in the new-
      // conversation index. Searching ignores the fold.
      const STALE_DAYS = 30
      const isStale = (p) => { const t = Date.parse(p.updatedAt ?? ''); return Number.isFinite(t) && Date.now() - t > STALE_DAYS * 24 * 3600 * 1000 }
      const activeMatched = activeProjects.filter(matchesQuery)
      const activeFresh = activeMatched.filter((p) => !isStale(p))
      const activeStale = activeMatched.filter(isStale)
      const searching = q !== ''
      const activeShown = searching || showStale ? activeMatched : activeFresh
      const closedShown = closedProjects.filter(matchesQuery)
      const sessionTasks = data && data.sessionTasks && typeof data.sessionTasks === 'object'
        ? Object.values(data.sessionTasks).map((t) => ({ ...t, name: t.title ?? '会话任务' }))
        : []
      const pick = (kind, id) => { setPickedKind(kind); setPickedId(id) }
      const currentProject = (pickedKind === 'project' ? projects.find((p) => p.id === pickedId) : null) || (pickedKind === 'project' ? (activeProjects[0] || projects[0]) : null)
      const currentTask = (pickedKind === 'task' ? sessionTasks.find((t) => t.sessionId === pickedId) : null) || (pickedKind === 'task' ? sessionTasks[0] : null)
      const hasAny = projects.length > 0 || sessionTasks.length > 0
      const taskIds = new Set(sessionTasks.map((t) => t.sessionId))
      const adoptable = sessions.filter((s) => !taskIds.has(s.id))
      // Refetch in place: preserve the selected project, search text and fold state.
      const refresh = () => reloadProgress()
      const closeProject = async () => {
        const name = currentProject.name
        await lifecycle(currentProject.id, 'close', `面板确认关闭：${name}`)
        refresh()
      }

      const searchRow = projects.length > 0
        ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('input', {
              type: 'search', value: query, placeholder: '搜索项目名或目标…', 'aria-label': '搜索项目',
              onChange: (e) => setQuery(e.target.value),
              style: { flex: '1 1 220px', maxWidth: '360px', fontSize: '13px', padding: '5px 10px', borderRadius: '999px', border: '1px solid ' + COLORS.border, background: 'transparent', color: COLORS.text, font: 'inherit' },
            }),
            searching ? h('span', { style: { fontSize: '11px', color: COLORS.secondary } }, '匹配 ' + (activeMatched.length + closedShown.length) + ' 个项目') : null,
            q !== '' ? h('button', { type: 'button', onClick: () => setQuery(''), style: { fontSize: '11px', padding: '3px 8px', border: '1px solid ' + COLORS.border, borderRadius: '999px', background: 'transparent', color: COLORS.text, cursor: 'pointer', font: 'inherit' } }, '清除') : null)
        : null

      const activeBlock = projects.length > 0
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
            h('div', { style: { fontSize: '11px', letterSpacing: '0.5px', color: COLORS.secondary } }, '进行中的项目（需求级）'),
            activeShown.length > 0
              ? activeShown.map((p) => h(PickerRow, { key: p.id, item: p, active: pickedKind === 'project' && currentProject && currentProject.id === p.id, onPick: () => pick('project', p.id) }))
              : h('div', { style: { fontSize: '11px', color: COLORS.secondary } }, searching ? '没有匹配的进行中项目。' : '没有进行中的项目。'),
            activeStale.length > 0 && !searching
              ? h('button', { type: 'button', onClick: () => setShowStale(!showStale), title: '超过 ' + STALE_DAYS + ' 天没有更新的活跃项目只是被折叠，并未关闭',
                  style: { fontSize: '11px', padding: '3px 8px', border: '1px dashed ' + COLORS.border, borderRadius: '999px', background: 'transparent', color: COLORS.secondary, cursor: 'pointer', font: 'inherit', textAlign: 'left' } },
                  (showStale ? '▾ 收起 ' : '▸ 展开 ') + activeStale.length + ' 个 ' + STALE_DAYS + ' 天以上未更新的项目')
              : null)
        : null

      const closedBlock = closedProjects.length > 0
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
            h('div', { style: { fontSize: '11px', letterSpacing: '0.5px', color: COLORS.secondary } }, '已关闭的项目（用户确认）'),
            closedShown.length > 0
              ? closedShown.map((p) => h(PickerRow, { key: p.id, item: p, active: pickedKind === 'project' && currentProject && currentProject.id === p.id, onPick: () => pick('project', p.id) }))
              : h('div', { style: { fontSize: '11px', color: COLORS.secondary } }, '没有匹配的已关闭项目。'))
        : null

      const taskBlock = sessionTasks.length > 0
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
            h('div', { style: { fontSize: '11px', letterSpacing: '0.5px', color: COLORS.secondary } }, '会话任务（当前对话）'),
            h('div', { style: { fontSize: '11px', color: COLORS.secondary } }, '会话归档、移入回收站或永久删除后自动移除。'),
            sessionTasks.map((t) => h(PickerRow, { key: t.sessionId, item: t, badge: '会话', active: pickedKind === 'task' && currentTask && currentTask.sessionId === t.sessionId, onPick: () => pick('task', t.sessionId) })))
        : null

      const adoptBlock = h('div', { style: { borderTop: '1px solid ' + COLORS.border, paddingTop: '10px', display: 'flex', flexDirection: 'column', gap: '6px' } },
        h('div', { style: { fontSize: '11px', letterSpacing: '0.5px', color: COLORS.secondary } }, '未记录计划的会话 · 按需补录'),
        adoptable.length === 0
          ? h('div', { style: { fontSize: '11px', color: COLORS.secondary } }, '没有待补录的会话。')
          : h('div', { style: { display: 'flex', gap: '6px' } },
              h('select', { value: adoptPick, onChange: (e) => setAdoptPick(e.target.value), style: { flex: '1 1 auto', minWidth: 0, fontSize: '12px', padding: '4px 6px', borderRadius: '8px', border: '1px solid ' + COLORS.border, background: 'transparent', color: COLORS.text } },
                h('option', { value: '' }, '选择会话…'),
                adoptable.map((s) => h('option', { key: s.id, value: s.id }, s.title || s.id))),
              h(AdoptButton, { label: 'AI 补录', title: '读取该会话日志，用一次模型调用重建阶段计划（只生成计划，不重跑任务）；计划写入该会话自己的任务', onClick: async () => {
                if (!adoptPick) throw new Error('先选一个会话')
                const r = await adoptSession(adoptPick, false)
                setAdoptPick('')
                pick('task', adoptPick)
                refresh()
                return r
              } })))

      const leftColumn = h('div', { style: { flex: '0 0 260px', display: 'flex', flexDirection: 'column', gap: '14px' } },
        activeBlock, closedBlock, taskBlock, adoptBlock)

      const detail = (currentProject || currentTask)
        ? h('div', { style: { flex: '1 1 420px', minWidth: '320px', display: 'flex', flexDirection: 'column', gap: '10px' } },
            currentProject && currentProject.done === true && currentProject.closed !== true
              ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', border: '1px dashed ' + COLORS.done, borderRadius: '10px', padding: '7px 10px', fontSize: '12px' } },
                  h('span', { style: { flex: '1 1 auto' } }, '这个项目的全部阶段和步骤都已完成。要把它关闭吗？（关闭后保留只读，可重新打开）'),
                  h(ConfirmAction, { label: '关闭项目', confirmLabel: '确认关闭', tone: 'warn', question: '确认关闭？', onConfirm: closeProject }))
              : null,
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
              h('div', { style: { flex: '1 1 auto' } },
                h('div', { style: { fontSize: '16px', fontWeight: 600 } }, currentProject ? currentProject.name : currentTask.name),
                (currentProject && currentProject.goal) ? h('div', { style: { fontSize: '12px', color: COLORS.secondary, marginTop: '2px' } }, currentProject.goal) : null),
              currentTask && !currentProject ? h(AdoptButton, { label: '重新补录', title: '用一次模型调用重新从该会话日志生成阶段计划并覆盖当前计划', onClick: async () => {
                const r = await adoptSession(currentTask.sessionId, true)
                refresh()
                return r
              } }) : null,
              currentProject && currentProject.closed !== true && currentProject.done !== true ? h(ConfirmAction, {
                label: '关闭项目', confirmLabel: '确认关闭', tone: 'warn',
                question: '确认关闭此项目？关闭后计划保留但只读，可随时由你重新打开。',
                onConfirm: closeProject,
              }) : null,
              currentProject && currentProject.closed === true ? h(ConfirmAction, {
                label: '重新打开', confirmLabel: '确认打开',
                question: '重新打开此项目并允许继续更新计划？',
                onConfirm: async () => {
                  const name = currentProject.name
                  await lifecycle(currentProject.id, 'reopen', `面板确认重新打开：${name}`)
                  refresh()
                },
              }) : null),
            h(ProjectSummary, { project: currentProject || currentTask }),
            h(EstimateControl, {
              item: {
                estimateMinutes: (currentProject || currentTask).explicitEstimateMinutes,
                sessionId: currentTask && currentTask.sessionId, id: currentProject && currentProject.id,
              },
              kind: currentProject ? 'project' : 'task',
              readOnly: currentProject ? currentProject.closed === true : false,
              onSaved: refresh,
            }),
            // The context and the plan scroll together below the title, so a
            // long plan stays reachable even when the shared context is tall.
            h(ScrollArea, { maxHeight: '66vh', style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
              currentProject ? h(ProjectContext, { project: currentProject, onSaved: refresh }) : null,
              h(StageList, {
                project: currentProject || currentTask,
                container: currentProject ? { kind: 'project', id: currentProject.id } : { kind: 'task', id: currentTask.sessionId },
                readOnly: currentProject ? currentProject.closed === true : false,
                onSaved: refresh,
              })))
        : null

      return h('div', { style: { maxWidth: '960px', margin: '0 auto', padding: '24px 20px', color: COLORS.text, fontSize: '14px', display: 'flex', flexDirection: 'column', gap: '14px', maxHeight: '100vh', boxSizing: 'border-box', overflowY: 'auto', overscrollBehavior: 'contain' } },
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: '10px' } },
          h('h1', { style: { fontSize: '20px', margin: 0 } }, '项目里程碑'),
          h('span', { style: { color: COLORS.secondary, fontSize: '12px' } }, '项目 = 跨会话共享；会话任务 = 当前对话自己的清单')),
        searchRow,
        err ? h('div', { style: { color: COLORS.warn, fontSize: '12px' } }, '读取失败: ' + err) : null,
        !hasAny
          ? h('div', { style: { color: COLORS.secondary, padding: '24px 0' } }, '还没有项目或会话任务。在对话里让 agent 调用 project_create 建项目，或 task_create 为当前会话建一个任务。')
          : h('div', { style: { display: 'flex', gap: '16px', alignItems: 'flex-start', flexWrap: 'wrap' } }, leftColumn, detail))
    }

    // ------------------------------------------------------------------
    // Dock strip: the project and/or session task attached to this session.
    // ------------------------------------------------------------------
    function DockStrip({ item, label, badge, accent, kind, onSaved }) {
      const [open, setOpen] = React.useState(false)
      return h('section', { 'aria-label': label, style: { width: '100%', maxWidth: 'var(--dsh-composer-card-max-width)', margin: '0 auto', border: '1px solid ' + COLORS.border, borderRadius: '12px', background: COLORS.card, color: COLORS.text, fontSize: '13px', overflow: 'hidden' } },
        h('button', { type: 'button', 'aria-expanded': open, onClick: () => setOpen(!open), style: { width: '100%', display: 'flex', alignItems: 'center', gap: '10px', padding: '6px 12px', background: 'transparent', border: 'none', color: 'inherit', font: 'inherit', textAlign: 'left', cursor: 'pointer' } },
          h('span', { style: { flex: 'none', color: accent } }, '◆'),
          h('span', { style: { flex: 'none', color: COLORS.secondary, fontSize: '12px' } }, badge),
          h('span', { style: { flex: '0 1 auto', minWidth: 0, maxWidth: '46%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 } }, item.name),
          h(Bar, { value: item.progress }),
          h('span', { style: { flex: 'none', color: COLORS.secondary, fontSize: '12px' } }, (item.progress ?? 0) + '%'),
          Number(item.estimateMinutes) >= 1
            ? h('span', { title: item.estimateSource === 'rollup' ? '预计总耗时（阶段合计）' : '预计总耗时', style: { flex: 'none', color: COLORS.secondary, fontSize: '12px' } }, '· 预计 ' + formatEffort(item.estimateMinutes) + (item.estimateSource === 'rollup' ? '（合计）' : ''))
            : null,
          h('span', { style: { flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '12px', color: accent } },
            item.done ? '全部完成' : item.current ? item.current.content : '')),
        // The dock sits inside the composer and the host does not scroll it:
        // cap the expanded body and scroll here so a long plan never pushes
        // the card off screen.
        open
          ? h(ScrollArea, { maxHeight: '46vh', style: { padding: '4px 12px 10px', boxSizing: 'border-box' } },
              h('div', { style: { padding: '2px 0 6px' } },
                h(EstimateControl, {
                  item: { estimateMinutes: item.explicitEstimateMinutes, sessionId: item.sessionId, id: item.id },
                  kind, readOnly: kind === 'project' && item.closed === true, onSaved,
                })),
              h(StageList, {
                project: item,
                container: kind === 'task' ? { kind: 'task', id: item.sessionId } : { kind: 'project', id: item.id },
                readOnly: kind === 'project' && item.closed === true,
                onSaved,
              }))
          : null)
    }

    function DockPanel(props) {
      const sessionId = props && typeof props.sessionId === 'string' ? props.sessionId : ''
      const [data, , reloadProgress] = useProgress(2500)
      if (!data || !Array.isArray(data.projects)) return null
      const boundId = data.bindings && sessionId ? data.bindings[sessionId] : null
      const bound = boundId ? data.projects.find((p) => p.id === boundId) : null
      const project = bound && bound.closed !== true ? bound : null
      const task = data.sessionTasks && sessionId ? data.sessionTasks[sessionId] : null
      if (!project && !task) return null
      // One conversation can show its bound project and its own session task
      // at once. Each card may expand into its own scrollable plan, and this
      // outer box caps their combined height, scrolling the cards together so
      // they never cover the composer (independent of the chat transcript).
      return h(ScrollArea, { maxHeight: '52vh', style: { width: '100%', display: 'flex', flexDirection: 'column', gap: '6px', boxSizing: 'border-box' } },
        project ? h(DockStrip, { item: project, label: '项目里程碑', badge: '项目', accent: COLORS.accent, kind: 'project', onSaved: reloadProgress }) : null,
        task ? h(DockStrip, { item: { ...task, name: task.title ?? '会话任务' }, label: '会话任务', badge: '会话', accent: COLORS.done, kind: 'task', onSaved: reloadProgress }) : null)
    }

    function PanelIcon({ size }) {
      const s = size || 16
      return h('svg', { viewBox: '0 0 24 24', width: s, height: s, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, 'aria-hidden': true },
        h('circle', { cx: 6, cy: 6, r: 2, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 6, cy: 12, r: 2, fill: 'currentColor', stroke: 'none', opacity: 0.8 }),
        h('circle', { cx: 6, cy: 18, r: 2, fill: 'currentColor', stroke: 'none', opacity: 0.6 }),
        h('path', { d: 'M11 6h8M11 12h8M11 18h8', strokeLinecap: 'round' }))
    }

    // ------------------------------------------------------------------
    // Plugin settings page (plugin manager → this plugin's configuration).
    // Mirrors the merged rules: unsigned-completion guard, hold, stale
    // reminder, threshold, stale lock. The host's configForms service owns
    // the values; edits apply live through the volatile schema cells.
    // ------------------------------------------------------------------
    const SETTINGS_ROWS = [
      ['guardUnsignedCompletions', '完成必须签核', '不允许直接改列表把任务标成完成，必须逐项签核', 'switch'],
      ['holdOpenList', '未完成时继续工作', '一轮要结束时若还有未完成任务，自动拉回来继续（每轮一次）', 'switch'],
      ['remindStalePlan', '计划久未更新时提醒', '连续若干步没碰计划、且还有未完成项时，往请求里塞一句提醒', 'switch'],
      ['stalePlanSteps', '提醒阈值（步）', '多少步算久未更新，也是两次提醒之间的最小间隔（最少 2）', 'number'],
      ['lockStalePlan', '超时锁定工具', '到达阈值时冻结除任务计划工具外的全部工具，只留签核、等待、重写、清除和解锁；解锁必须写明理由（默认关闭）', 'switch'],
    ]

    let configFormsService

    /** The config form for our plugin row, by bundle/row namespace. */
    function milestoneForm() {
      if (configFormsService === undefined) return undefined
      for (const ns of ['project-milestones', 'include:project-milestones', 'dsh-project-milestones']) {
        try {
          const form = configFormsService.get(ns)
          if (form !== undefined && form !== null) return form
        } catch { /* namespace not served by this host */ }
      }
      return undefined
    }

    const NO_SOURCE = { subscribe: () => () => {}, getSnapshot: () => undefined }
    function useSnapshot(controller) {
      const source = controller === undefined ? NO_SOURCE : controller
      return React.useSyncExternalStore((listener) => source.subscribe(listener), () => source.getSnapshot())
    }

    function SettingsRows({ value, writable, onChange }) {
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
        SETTINGS_ROWS.map(([key, label, hint, kind]) => {
          const on = value[key] !== false
          const disabled = writable === false
          return h('div', { key, style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' } },
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
              h('span', { style: { fontSize: '13px' } }, label),
              h('span', { style: { fontSize: '12px', lineHeight: '16px', color: COLORS.secondary } }, hint)),
            kind === 'number'
              ? h('input', {
                  type: 'number', min: 2, step: 1, value: String(Number(value[key]) || 8), disabled,
                  'aria-label': label,
                  onChange: (event) => { const next = Number(event.target.value); if (Number.isFinite(next) && next >= 2) onChange(key, Math.floor(next)) },
                  style: { width: '72px', flex: 'none', padding: '3px 6px', borderRadius: '6px', border: '1px solid ' + COLORS.border, background: 'transparent', color: COLORS.text, fontSize: '13px', font: 'inherit' },
                })
              : h('button', {
                  type: 'button', role: 'switch', 'aria-checked': on, 'aria-label': label, disabled,
                  onClick: () => onChange(key, !on),
                  style: { width: '36px', height: '20px', flex: 'none', borderRadius: '999px', border: 'none', cursor: disabled ? 'default' : 'pointer', background: on ? COLORS.accent : COLORS.border, position: 'relative', transition: 'background 120ms ease' },
                }, h('span', { style: { position: 'absolute', top: '2px', left: on ? '18px' : '2px', width: '16px', height: '16px', borderRadius: '50%', background: '#fff', transition: 'left 120ms ease' } })),
          )
        }))
    }

    function MilestoneConfig({ view, form }) {
      if (view !== 'page') return null
      // The owner hands a form when it resolves one for this bundle; otherwise
      // fall back to the settings service so the page still works.
      const controller = form === undefined ? milestoneForm() : undefined
      const live = useSnapshot(controller)
      const state = form === undefined ? live : form.state
      if (state === undefined) return null
      const value = state.value ?? {}
      const writable = state.writable !== false
      const write = (key, next) => controller !== undefined
        ? void controller.set(key, next)
        : void form.mutate([{ op: 'set', path: [key], value: next }], state.revision)
      return h(SettingsRows, { value, writable, onChange: write })
    }

    return {
      inject: ['slots', 'configForms'],
      apply(ctx) {
        configFormsService = ctx.configForms
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, ProjectPanel))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 55, label: () => '项目里程碑' }, PanelIcon))
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({ name: 'conversation.input.dock', id: 'project-milestones-dock', order: 20, inject: (sessionId) => ({ sessionId }) }, DockPanel))
        // Two cells, one component: the bundle page and the plugin row page.
        // Registration is unconditional; the page only draws a config cell
        // that a plugin registered.
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({ name: 'plugins.bundle.config', key: 'dsh-project-milestones' }, MilestoneConfig))
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({ name: 'plugins.row.config', key: 'dsh-project-milestones#project-milestones', label: () => '项目里程碑' }, MilestoneConfig))
      },
    }
  },
})
