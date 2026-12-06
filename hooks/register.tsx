import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { HandoffSession } from '../types'

// The file both sessions share, relative to the project folder.
export const FILE = '.claude/handoff.md'
const TOOL = 'mcp__handoff__step'
const POLL_MS = 1500
const MAX_REPORTS = 10

const session = atom(
  { plugin: 'handoff', key: 'session' } as const,
  { role: 'none', seenRev: 0, seenReport: 0 },
  { shape: 'session-1' },
)

// ---------------------------------------------------------------- the file

export type StepStatus = 'todo' | 'doing' | 'done' | 'blocked'
export type Step = { n: number; text: string; status: StepStatus; note?: string }
export type Report = { id: number; at: string; rev: number; done: number; total: number; text: string }
export type HandoffData = {
  format: 1
  rev: number
  title: string
  handedOffAt: string
  steps: Step[]
  builder?: { at: string; current?: number }
  reports: Report[]
}

const EMPTY: HandoffData = { format: 1, rev: 0, title: '', handedOffAt: '', steps: [], reports: [] }
const DATA_RE = /<!-- handoff-data\n([\s\S]*?)\n-->/

export function parse(text: string): HandoffData {
  const m = DATA_RE.exec(text)
  if (!m || !m[1]) return EMPTY
  try {
    const d = JSON.parse(m[1]) as Partial<HandoffData>
    return { ...EMPTY, ...d, steps: d.steps ?? [], reports: d.reports ?? [] }
  } catch {
    return EMPTY
  }
}

const mark: Record<StepStatus, string> = { todo: '[ ]', doing: '[~]', done: '[x]', blocked: '[!]' }
const time = (iso: string) => (iso ? iso.replace('T', ' ').slice(0, 16) : '')

export function render(d: HandoffData): string {
  const lines: string[] = ['# Handoff', '']
  lines.push(
    '_Planner → Builder. Written by the handoff mod: use `/handoff` and `/report` rather than editing by hand._',
    '',
  )
  if (d.steps.length === 0) {
    lines.push('No plan yet. In the Planner session, write a numbered plan and run `/handoff`.')
  } else {
    lines.push(`**Status:** ${statusText(d)}`, '')
    lines.push(`## Plan: ${d.title || 'Untitled'} (rev ${d.rev}, handed off ${time(d.handedOffAt)})`, '')
    for (const s of d.steps) {
      const tail =
        s.status === 'doing' ? ' ← in progress' : s.note ? ` — _${s.status === 'blocked' ? 'blocked' : 'done'}: ${s.note}_` : ''
      lines.push(`- ${mark[s.status]} **${s.n}.** ${s.text}${tail}`)
    }
  }
  if (d.reports.length) {
    lines.push('', '## Reports from the Builder', '')
    for (const r of [...d.reports].reverse()) {
      lines.push(`### Report ${r.id} · ${time(r.at)} · ${r.done}/${r.total} done (rev ${r.rev})`, '', r.text, '')
    }
  }
  lines.push('', '<!-- handoff-data', JSON.stringify(d, null, 2), '-->', '')
  return lines.join('\n')
}

async function load($: EngineInterface): Promise<{ data: HandoffData; version: number }> {
  try {
    const st = await $.fs.stat(FILE)
    const text = await $.fs.read(FILE)
    return { data: parse(text), version: st.version ?? 0 }
  } catch {
    return { data: EMPTY, version: 0 }
  }
}

/** Read, change and write the file, retrying when the other session wrote in between. */
async function mutate($: EngineInterface, fn: (d: HandoffData) => HandoffData): Promise<HandoffData> {
  for (let i = 0; i < 6; i++) {
    const { data, version } = await load($)
    const next = fn(data)
    const out = await $.fs.write(FILE, render(next), { ifVersion: version })
    if (out.isSet) return next
    await $.clock.sleep(60 + i * 80)
  }
  throw new Error(`${FILE} kept changing under us; try again`)
}

// ---------------------------------------------------------------- reading a plan

const clean = (s: string) => s.replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim()

/** Numbered or checklist lines of a text, as steps. */
export function stepsFrom(text: string): string[] {
  const out: string[] = []
  for (const line of text.split('\n')) {
    const m = /^\s*(?:(?:step\s+)?\d+[.):]|[-*]\s+\[[ xX~!]\])\s+(.+)$/i.exec(line)
    if (m && m[1]) out.push(clean(m[1]))
  }
  if (out.length) return out
  // One line: "1. a 2. b", or "a; b; c", or a single step.
  const inline = text.split(/(?:^|\s)\d+[.)]\s+/).map(clean).filter(Boolean)
  if (inline.length > 1) return inline
  const parts = text.split(';').map(clean).filter(Boolean)
  return parts
}

const titleFrom = (text: string) => clean(/^\s*#{1,3}\s+(.+)$/m.exec(text)?.[1] ?? '')

async function latestPlan($: EngineInterface): Promise<{ title: string; steps: string[] } | undefined> {
  const found = await $.session.messages({ last: 40 })
  if ('deny' in found) return undefined
  for (const m of [...found].reverse()) {
    if (m.role !== 'assistant' || !m.text) continue
    const steps = stepsFrom(m.text)
    if (steps.length >= 2 || /^\s*1[.)]/m.test(m.text)) return { title: titleFrom(m.text), steps }
  }
  return undefined
}

// ---------------------------------------------------------------- status

export function statusText(d: HandoffData): string {
  const total = d.steps.length
  if (!total) return 'no plan yet'
  const done = d.steps.filter(s => s.status === 'done').length
  const doing = d.steps.find(s => s.status === 'doing')
  const blocked = d.steps.find(s => s.status === 'blocked')
  if (blocked) return `Builder blocked on step ${blocked.n}/${total}: ${blocked.text}`
  if (doing) return `Builder on step ${doing.n}/${total}: ${doing.text}`
  if (done === total) return `Builder finished all ${total} steps ✓`
  if (!d.builder) return `plan rev ${d.rev} (${total} steps) waiting for a Builder`
  const nextStep = d.steps.find(s => s.status === 'todo')
  return `Builder ${done}/${total} done, next step ${nextStep?.n ?? '?'}`
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

// ---------------------------------------------------------------- prompts

function builderPrompt(d: HandoffData): string {
  const todo = d.steps.filter(s => s.status !== 'done')
  return [
    `[Handoff] You are the Builder. The Planner handed off plan rev ${d.rev}${d.title ? ` "${d.title}"` : ''} (kept in ${FILE}):`,
    '',
    ...d.steps.map(s => `${s.n}. ${s.text}${s.status === 'done' ? '  (already done)' : ''}`),
    '',
    `Work through steps ${todo.map(s => s.n).join(', ')} in order, one at a time:`,
    `- before starting a step, call the \`${TOOL}\` tool with { step, status: "doing" };`,
    '- when it is finished, call it with { step, status: "done", note: "<one line on what you did>" };',
    '- if a step cannot be done, call it with status "blocked" and a note saying why, then stop.',
    `Do not edit ${FILE} yourself. When every step is done, say so briefly: the person sends your progress to the Planner with /report.`,
  ].join('\n')
}

function plannerPrompt(d: HandoffData, r: Report): string {
  return [
    `[Handoff] Report ${r.id} from the Builder on plan rev ${r.rev}: ${r.done}/${r.total} steps done.`,
    '',
    r.text,
    '',
    'Review this progress against your plan. If the plan needs to change, write the revised plan as a numbered list ' +
      'and the person will send it with /handoff. Otherwise reply briefly.',
  ].join('\n')
}

function reportText(d: HandoffData, note: string): string {
  const lines = d.steps.map(s => {
    const what = s.status === 'done' ? 'done' : s.status === 'doing' ? 'in progress' : s.status === 'blocked' ? 'BLOCKED' : 'not started'
    return `- ${s.n}. ${s.text}: ${what}${s.note ? ` (${s.note})` : ''}`
  })
  return [...lines, ...(note ? ['', `Builder's note: ${note}`] : [])].join('\n')
}

// ---------------------------------------------------------------- the watcher

let lastStatus: string | undefined
let ticking = false

/**
 * Submits a prompt from a timer, never from inside a hook: a command's own hook
 * may not start a turn while it holds the one it runs in.
 */
function submitSoon($: EngineInterface, text: string) {
  $.clock.after(50, () => void $.prompt.submit({ text }))
}

async function tick($: EngineInterface) {
  if (ticking) return
  ticking = true
  try {
    const me = await read($, session)
    const { data } = await load($)

    const status =
      me.role === 'none' && data.steps.length === 0
        ? undefined
        : `⇄ ${me.role === 'builder' ? 'Builder' : me.role === 'planner' ? 'Planner' : 'Handoff'} · ${clip(statusText(data), 80)}`
    if (status !== lastStatus) {
      lastStatus = status
      $.ui.status(status)
    }

    if (me.role === 'builder' && data.rev > me.seenRev && data.steps.length) {
      await update($, session, s => ({ ...s, seenRev: data.rev }))
      await mutate($, d => (d.rev === data.rev ? { ...d, builder: { at: new Date().toISOString(), current: d.builder?.current } } : d))
      $.ui.toast(`Handoff: picked up plan rev ${data.rev} (${data.steps.length} steps)`)
      submitSoon($, builderPrompt(data))
    }

    if (me.role === 'planner') {
      const fresh = data.reports.filter(r => r.id > me.seenReport)
      const last = fresh.at(-1)
      if (last) {
        await update($, session, s => ({ ...s, seenReport: last.id }))
        $.ui.toast(`Handoff: Builder report ${last.id}: ${last.done}/${last.total} done`)
        submitSoon($, plannerPrompt(data, last))
      }
    }
  } finally {
    ticking = false
  }
}

// ---------------------------------------------------------------- register

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: 'handoff',
      description: 'Planner: send the current plan to the Builder session (via .claude/handoff.md)',
      argumentHint: '[plan text, or leave empty to send the latest numbered plan]',
    })
    await $.command.register({
      name: 'report',
      description: "Builder: send this session's progress back to the Planner",
      argumentHint: '[optional note]',
    })
    await $.command.register({
      name: 'builder',
      description: 'Make this session the Builder: it picks up plans sent with /handoff (/builder stop to leave)',
      argumentHint: '[stop]',
    })
    await $.tool.register({
      name: 'step',
      title: 'Handoff step',
      description:
        `Records the Builder's progress on a handed-off plan step in ${FILE}, so the Planner session and the status line see it. ` +
        'Call with status "doing" before starting a step and "done" (with a one-line note) after finishing it; "blocked" with a note if it cannot be done.',
      inputSchema: {
        type: 'object',
        properties: {
          step: { type: 'integer', minimum: 1, description: 'The step number from the plan' },
          status: { type: 'string', enum: ['doing', 'done', 'blocked'] },
          note: { type: 'string', description: 'One line on what was done, or why it is blocked' },
        },
        required: ['step', 'status'],
      },
      isDeferred: false,
    })
    await tick($)
    $.clock.every(POLL_MS, () => void tick($))
    return started
  })

  on('command.run', { command: 'handoff' }, async ($, e) => {
    const arg = e.args.trim()
    const plan = arg ? { title: titleFrom(arg), steps: stepsFrom(arg) } : await latestPlan($)
    if (!plan || plan.steps.length === 0) {
      return {
        text:
          'No plan found. Ask Claude for a numbered plan first (e.g. "Write a step-by-step plan for …"), ' +
          'then run /handoff, or pass the steps directly: /handoff 1. first 2. second',
      }
    }
    const d = await mutate($, d => ({
      ...d,
      rev: d.rev + 1,
      title: plan.title,
      handedOffAt: new Date().toISOString(),
      steps: plan.steps.map((text, i) => ({ n: i + 1, text, status: 'todo' as const })),
      builder: undefined,
    }))
    await update($, session, s => ({ ...s, role: 'planner' as const, seenReport: d.reports.at(-1)?.id ?? 0 }))
    await tick($)
    return {
      text:
        `Handed off plan rev ${d.rev} with ${d.steps.length} steps to ${FILE}. ` +
        'The Builder session (run /builder there once) picks it up within a couple of seconds.',
    }
  })

  on('command.run', { command: 'builder' }, async ($, e) => {
    if (e.args.trim().toLowerCase() === 'stop') {
      await update($, session, s => ({ ...s, role: 'none' as const }))
      await tick($)
      return { text: 'This session is no longer the Builder.' }
    }
    const { data } = await load($)
    const allDone = data.steps.length > 0 && data.steps.every(s => s.status === 'done')
    // Pick up a plan already waiting, unless this session already worked it or it is finished.
    await update($, session, s => ({
      role: 'builder' as const,
      seenRev: allDone ? data.rev : Math.min(s.seenRev, data.rev - 1),
      seenReport: s.seenReport,
    }))
    await tick($)
    return {
      text: data.steps.length && !allDone
        ? `This session is the Builder. Picking up plan rev ${data.rev} now.`
        : 'This session is the Builder. It will pick up the next plan sent with /handoff.',
    }
  })

  on('command.run', { command: 'report' }, async ($, e) => {
    const { data } = await load($)
    if (!data.steps.length) return { text: `Nothing to report: ${FILE} has no plan yet.` }
    const note = e.args.trim()
    let sent: Report | undefined
    await mutate($, d => {
      const r: Report = {
        id: (d.reports.at(-1)?.id ?? 0) + 1,
        at: new Date().toISOString(),
        rev: d.rev,
        done: d.steps.filter(s => s.status === 'done').length,
        total: d.steps.length,
        text: reportText(d, note),
      }
      sent = r
      return { ...d, reports: [...d.reports, r].slice(-MAX_REPORTS) }
    })
    await tick($)
    return {
      text: sent
        ? `Report ${sent.id} sent to the Planner: ${sent.done}/${sent.total} steps done.`
        : 'Report not sent.',
    }
  })

  on('tool.run', { tool: TOOL }, async ($, e) => {
    const a = e as unknown as { step?: unknown; status?: unknown; note?: unknown }
    const n = typeof a.step === 'number' ? a.step : Number(a.step)
    const status = a.status === 'doing' || a.status === 'done' || a.status === 'blocked' ? a.status : undefined
    const note = typeof a.note === 'string' && a.note.trim() ? clip(a.note.trim(), 200) : undefined
    if (!status) return { deny: 'status must be "doing", "done" or "blocked"' }

    const { data } = await load($)
    if (!data.steps.some(s => s.n === n)) {
      return { deny: `There is no step ${String(a.step)} in the handed-off plan (it has ${data.steps.length} steps).` }
    }
    const d = await mutate($, d => ({
      ...d,
      steps: d.steps.map(s =>
        s.n === n
          ? { ...s, status, note: note ?? (status === 'doing' ? undefined : s.note) }
          : status === 'doing' && s.status === 'doing'
            ? { ...s, status: 'todo' as const }
            : s,
      ),
      builder: { at: new Date().toISOString(), current: status === 'doing' ? n : d.builder?.current },
    }))
    await tick($)

    const nextStep = d.steps.find(s => s.status === 'todo')
    const allDone = d.steps.every(s => s.status === 'done')
    const said =
      status === 'doing'
        ? `Step ${n} marked in progress.`
        : status === 'blocked'
          ? `Step ${n} marked blocked. Stop here and tell the person; they can /report it to the Planner.`
          : allDone
            ? `Step ${n} done. All ${d.steps.length} steps are done: tell the person, who sends it back with /report.`
            : `Step ${n} done. Next: step ${nextStep?.n}: ${nextStep?.text}`
    return { result: { ok: true, status: statusText(d) }, content: [{ type: 'text', text: said }] }
  })
}
