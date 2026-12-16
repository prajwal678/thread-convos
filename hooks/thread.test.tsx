import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const PANE = {
  plugin: 'thread-convos',
  surface: 'terminal',
  component: 'Pane',
  requestId: 'thread',
  props: {
    title: 'Thread',
    isFocused: true,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const
const MSG1 = {
  plugin: 'thread-convos',
  surface: 'terminal',
  component: 'AssistantMessage',
  requestId: 'msg-1',
  props: { text: 'The quick brown fox jumps over the lazy dog.', isFirstOfReply: true },
} as const
const TYPED = { wait: false, origin: { kind: 'composer' } } as const
const ASK = {
  command: 'ask',
  args: '',
  origin: { kind: 'composer' },
  presentation: { isFullscreen: true, columns: 160 },
} as const
const usage = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }

// Stands in for the engine: files, selection, panes, models, commands, processes.
function engine(on: On, builtin = false) {
  const rows = mock.session(on)
  const clock = mock.clock(on)
  mock.env(on, { HOME: '/h' })
  const s = {
    rows,
    clock,
    files: {} as Record<string, string>,
    sel: { text: 'quick brown fox', requestId: 'msg-1' } as { text: string; requestId?: string },
    opened: [] as string[],
    ran: [] as string[],
    argvs: [] as string[][],
  }
  on('session.id', () => ({ value: 's1' }))
  on('fs.write', (_, e) => ((s.files[e.path] = e.text), { value: undefined }))
  on('command.register', () => ({ value: { command: 'ask' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.selection', () => ({ value: s.sel }))
  on('ui.open', (_, e) => (s.opened.push(e.id), { value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('model.fork', () => ({ value: { isAnswered: true, text: 'It is a pangram.', usage } }))
  on('model.complete', () => ({ value: { isAnswered: true, text: 'SUMMARY', usage } }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('command.list', () => ({
    value: builtin ? [{ name: 'branch', description: 'Branch', source: 'builtin' as const }] : [],
  }))
  on('command.run', (_, e) => (s.ran.push(e.command), { text: '' }))
  on('process.run', (_, e) => (
    s.argvs.push([...e.argv]),
    { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  ))
  return s
}

const FILE1 = '/h/.claude/threads/s1/t1-quick-brown-fox.md'
const FILE2 = '/h/.claude/threads/s1/t2-a-lazy-dog.md'

test('ask in the pane, collapse to a line, reopen, compaction after 10 main prompts', async ($, on) => {
  const s = engine(on)
  const told = () => s.rows.appended().filter(r => JSON.stringify(r).includes('(summary)'))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  // /ask opens the pane; its reply field asks and the answer lands there.
  await $.command.run(ASK)
  expect(s.opened).toEqual(['thread'])
  const pane = await $.ui.mount(PANE)
  await pane.input({ key: 'reply', text: 'why that phrase?' })
  expect(await pane.find({ type: 'Text', text: /claude: It is a pangram/ })).toBeDefined()
  expect(s.files[FILE1]).toContain('why that phrase?')
  // Main-chat prompts are never taken.
  expect((await $.prompt.submit({ text: 'hello', ...TYPED })).text).toBe('hello')

  // Collapse: stage 1 written, old version archived, main told once, line drawn.
  await pane.press({ key: 'collapse' })
  await s.clock.settle()
  expect(s.files[FILE1]).toContain('stage: 1')
  expect(s.files['/h/.claude/threads/s1/archive/t1-quick-brown-fox.md.0.md']).toContain('why that phrase?')
  expect(told()).toHaveLength(1)
  expect(JSON.stringify(told()[0])).toContain('Side thread on \\"quick brown fox\\" (summary): SUMMARY')
  const line = await $.ui.mount(MSG1)
  expect((await line.find({ type: 'Button' }))?.text).toContain('╰──▸ quick brown fox · 1 question')

  // Pressing the line opens the thread in the pane again.
  await line.press({ key: 't1' })
  expect(s.opened).toEqual(['thread', 'thread'])
  expect(await pane.find({ type: 'Text', text: /summary: SUMMARY/ })).toBeDefined()
  await line.unmount()

  // A second thread stays open; 10 main prompts later it compacts.
  s.sel = { text: 'a lazy dog', requestId: 'msg-2' }
  await $.command.run(ASK)
  await pane.input({ key: 'reply', text: 'why lazy?' })
  for (let i = 0; i < 10; i++) await $.prompt.submit({ text: `main ${i}`, ...TYPED })
  await s.clock.settle()
  expect(s.files[FILE2]).toContain('stage: 1')
  expect(s.files[FILE2]).toContain('state: open')
  expect(told()).toHaveLength(2)
  await pane.unmount()
})

// The person's close (its close mark) can't be raised from the kit, which
// stamps every close `plugin`; it runs the same shelve as ▁, tested here.
test('collapsing an empty thread tells main nothing', async ($, on) => {
  const s = engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run(ASK)
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'collapse' })
  await s.clock.settle()
  expect(s.files[FILE1]).toContain('state: collapsed')
  expect(s.files[FILE1]).toContain('stage: 0')
  expect(s.rows.appended()).toHaveLength(0)
  await pane.unmount()
})

for (const builtin of [true, false]) {
  test(`fork ${builtin ? 'by /branch' : 'by iTerm'}`, async ($, on) => {
    const s = engine(on, builtin)
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await $.command.run(ASK)
    const pane = await $.ui.mount(PANE)
    await pane.input({ key: 'reply', text: 'why that phrase?' })
    await pane.press({ key: 'fork' })
    if (builtin) {
      expect(s.ran).toContain('branch')
      expect(s.argvs).toHaveLength(0)
    } else {
      expect(s.argvs[0]?.[0]).toBe('osascript')
      expect(s.argvs[0]?.join(' ')).toContain("claude --resume 's1' --fork-session")
    }
    expect(s.files[FILE1]).toContain('state: forked')
    await pane.unmount()
  })
}

// Every thread keeps its line, open ones too, so a thread whose pane went away
// (an unload, a v2 leftover) can always be reached again.
test('an open thread keeps its line, and pressing it re-opens the pane', async ($, on) => {
  const s = engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run(ASK)
  const line = await $.ui.mount(MSG1)
  expect((await line.find({ type: 'Button' }))?.text).toContain('╰──▸ quick brown fox · 0 questions')
  await line.press({ key: 't1' })
  expect(s.opened).toEqual(['thread', 'thread'])
  await line.unmount()
})
