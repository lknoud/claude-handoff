import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { parse } from '../hooks/register'

// One file both "sessions" share, as the project folder is shared.
const disk: { text?: string; version: number } = { version: 0 }
const TOOL = 'mcp__handoff__step'

/** Lets a timer's callback (a deferred prompt) run. */
declare const setTimeout: (fn: () => void, ms: number) => unknown
const settle = () => new Promise<void>(done => setTimeout(done, 50))

const cmd = (command: string, args = '') =>
  ({ command, args, origin: { kind: 'user' }, presentation: { isFullscreen: false, columns: 100 } }) as never


/** The engine beneath one session: a shared file, timers that do nothing, and what it submits. */
function engine(on: On, said: { prompts: string[]; status: (string | undefined)[] }) {
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', () => ({ value: { name: TOOL } }) as never)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('clock.every', () => ({ value: undefined }))
  on('clock.sleep', () => ({ value: undefined }))
  on('clock.after', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.status', (_, e) => (said.status.push(e.text), { value: undefined }))
  on('prompt.submit', (_, e) => (said.prompts.push(e.text), { text: e.text }))
  on('fs.stat', () => {
    if (disk.text === undefined) throw new Error('ENOENT')
    return { value: { kind: 'file', size: disk.text.length, mtimeMs: 0, isLink: false, version: disk.version } }
  })
  on('fs.read', () => {
    if (disk.text === undefined) throw new Error('ENOENT')
    return { value: disk.text }
  })
  on('fs.write', (_, e) => {
    if (e.ifVersion !== undefined && e.ifVersion !== disk.version) return { value: { isSet: false, version: disk.version } }
    disk.text = e.text
    disk.version += 1
    return { value: { isSet: true, version: disk.version } }
  })
}

test('Planner: /handoff sends the latest numbered plan to the shared file', async ($, on) => {
  const said = { prompts: [] as string[], status: [] as (string | undefined)[] }
  engine(on, said)
  on('session.messages', () => ({
    value: [
      { role: 'user', text: 'Plan a hello script', toolUses: [] },
      {
        role: 'assistant',
        text: '## Hello script\n\n1. Create **hello.sh**\n2. Make it print the date\n3. Run it once',
        toolUses: [],
      },
    ],
  }))

  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const out = await $.command.run(cmd('handoff'))

  expect(out.text).toContain('rev 1 with 3 steps')
  const d = parse(disk.text ?? '')
  expect(d.title).toBe('Hello script')
  expect(d.steps.map(s => s.text)).toEqual(['Create hello.sh', 'Make it print the date', 'Run it once'])
  expect(disk.text).toContain('- [ ] **1.** Create hello.sh')
  expect(said.status.at(-1)).toBe('⇄ Planner · plan rev 1 (3 steps) waiting for a Builder')
})

test('Builder: /builder picks the plan up, the step tool moves the status line, /report sends it back', async ($, on) => {
  const said = { prompts: [] as string[], status: [] as (string | undefined)[] }
  engine(on, said)

  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  await $.command.run(cmd('builder'))
  await settle()

  expect(said.prompts).toHaveLength(1)
  expect(said.prompts[0]).toContain('You are the Builder')
  expect(said.prompts[0]).toContain('1. Create hello.sh')

  await $.tool.run({ tool: TOOL, tool_use_id: 'u1', step: 1, status: 'doing' } as never)
  expect(said.status.at(-1)).toBe('⇄ Builder · Builder on step 1/3: Create hello.sh')

  await $.tool.run({ tool: TOOL, tool_use_id: 'u2', step: 1, status: 'done', note: 'wrote hello.sh' } as never)
  await $.tool.run({ tool: TOOL, tool_use_id: 'u3', step: 2, status: 'doing' } as never)
  expect(said.status.at(-1)).toBe('⇄ Builder · Builder on step 2/3: Make it print the date')
  expect(disk.text).toContain('- [x] **1.** Create hello.sh — _done: wrote hello.sh_')

  const out = await $.command.run(cmd('report', 'date format is ISO'))
  expect(out.text).toBe('Report 1 sent to the Planner: 1/3 steps done.')
})

test('Planner: a new report reaches the Planner session as a prompt', async ($, on) => {
  const said = { prompts: [] as string[], status: [] as (string | undefined)[] }
  engine(on, said)
  // This session handed off earlier, before the report existed.
  let saved: unknown = { shape: 'session-1', value: { role: 'planner', seenReport: 0, seenRev: 0 } }
  let version = 1
  on('state.get', () => ({ value: { value: saved, version } }) as never)
  on('state.set', (_, e) => {
    saved = (e as { value: unknown }).value
    version += 1
    return { value: { isSet: true, version } } as never
  })

  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  await settle()

  expect(said.prompts).toHaveLength(1)
  expect(said.prompts[0]).toContain('Report 1 from the Builder on plan rev 1: 1/3 steps done.')
  expect(said.prompts[0]).toContain('2. Make it print the date: in progress')
  expect(said.prompts[0]).toContain("Builder's note: date format is ISO")
})
