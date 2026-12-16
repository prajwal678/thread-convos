import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Thread } from '../types'

// Main-chat prompts after which an untouched thread compacts a stage
// (1 at X, 2 at 2X, 3 at 4X).
const X = 10
const SUMMARY_MODEL = 'haiku'
// ponytail: one pane, one open thread; opening another swaps its content.
const PANE = 'thread'

const threads = atom({ plugin: 'thread-convos', key: 'threads' } as const, [])
const openId = atom({ plugin: 'thread-convos', key: 'openId' } as const, null)
const mainCount = atom({ plugin: 'thread-convos', key: 'mainCount' } as const, 0)

type $ = EngineInterface

const clip = (s: string, n: number) => {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > n ? one.slice(0, n - 1) + '…' : one
}

const transcript = (t: Thread) => t.turns.map(x => `${x.who}: ${x.text}`).join('\n')

const marker = (t: Thread) =>
  `╰──▸ ${clip(t.about, 48)} · ${t.asked} question${t.asked === 1 ? '' : 's'}`

const markdown = (t: Thread) =>
  [
    '---',
    `selection: ${JSON.stringify(t.about)}`,
    `anchor: ${t.anchor ?? 'none'}`,
    `state: ${t.state}`,
    `stage: ${t.stage}`,
    `anchor_prompt: ${t.anchorAt}`,
    `last_opened_prompt: ${t.openedAt}`,
    `questions: ${t.asked}`,
    '---',
    '',
    t.about.split('\n').map(l => `> ${l}`).join('\n'),
    '',
    ...t.turns.map(x => `**${x.who}:** ${x.text}\n`),
  ].join('\n')

async function dir($: $) {
  return `${(await $.env.get('HOME')) ?? '~'}/.claude/threads/${await $.session.id()}`
}

async function save($: $, t: Thread) {
  try {
    await $.fs.write(`${await dir($)}/${t.file}`, markdown(t))
  } catch (err) {
    $.ui.toast(`thread-convos: could not save ${t.file}: ${String(err)}`)
  }
}

// Change one thread, then write its file (every change is written).
async function patch($: $, id: number, fn: (t: Thread) => Thread) {
  let out: Thread | undefined
  await update($, threads, list => list.map(t => (t.id === id ? (out = fn(t)) : t)))
  if (out) await save($, out)
  return out
}

async function find($: $, id: number | null) {
  return (await read($, threads)).find(t => t.id === id)
}

// Work that must not hold up the press or prompt that caused it.
function later($: $, fn: () => Promise<unknown>) {
  $.clock.after(0, () => void fn().catch(err => $.ui.toast(`thread-convos: ${String(err)}`)))
}

async function ask($: $, id: number, q: string) {
  const n = await read($, mainCount)
  const t = await patch($, id, t => ({
    ...t,
    openedAt: n, // asking counts as opening: the compaction count restarts
    turns: [...t.turns, { who: 'you' as const, text: q }],
    asked: t.asked + 1,
    isBusy: true,
  }))
  if (!t) return
  // No `effort`: a level other than the session's can cost a cache write of
  // the whole conversation; asking for haste in the prompt costs nothing.
  const r = await $.model.fork({
    prompt:
      'Side question about a passage from this conversation. You have no tools: ' +
      'answer straight away, plainly and briefly (under 150 words), about the passage.\n\n' +
      `Passage:\n"""${t.about}"""\n\n` +
      `Side thread so far:\n${transcript(t)}`,
  })
  const text = r.isAnswered ? r.text : `(no answer: ${r.reason})`
  await patch($, id, t => ({ ...t, turns: [...t.turns, { who: 'claude' as const, text }], isBusy: false }))
}

// Summarise a thread down to `target` (or re-summarise new turns at its stage).
async function compact($: $, id: number, target: 1 | 2 | 3) {
  const t = await find($, id)
  if (!t || t.isBusy || t.asked === 0) return
  const stage = Math.max(target, t.stage) as 1 | 2 | 3
  if (stage === t.stage && t.turns.every(x => x.who === 'summary')) return
  const length = { 1: 'one short paragraph', 2: 'two sentences', 3: 'one line of at most 15 words' }[stage]
  const r = await $.model.complete({
    model: SUMMARY_MODEL,
    prompt:
      `Summarise this side conversation about a passage in ${length}. ` +
      'Keep what the reader asked and the key answers. Plain text, no preamble.\n\n' +
      `Passage:\n"""${t.about}"""\n\nConversation:\n${transcript(t)}`,
  })
  if (!r.isAnswered) return // ponytail: a failed summary leaves the thread as is; retried next trigger
  await $.fs.write(`${await dir($)}/archive/${t.file}.${t.stage}.md`, markdown(t))
  const done = await patch($, id, cur => ({
    ...cur,
    stage,
    // Keep turns that arrived while the summary was being written.
    turns: [{ who: 'summary' as const, text: r.text.trim() }, ...cur.turns.slice(t.turns.length)],
    isTold: true,
  }))
  if (done && !t.isTold) {
    await $.session.append({
      message: {
        type: 'user',
        content: [{ type: 'text', text: `Side thread on "${clip(t.about, 120)}" (summary): ${r.text.trim()}` }],
      },
    })
  }
}

// Compact every thread main has moved X, 2X, 4X prompts past.
async function compactDue($: $) {
  const n = await read($, mainCount)
  for (const t of await read($, threads)) {
    if (t.state === 'forked') continue
    const past = n - Math.max(t.anchorAt, t.openedAt)
    const target = past >= 4 * X ? 3 : past >= 2 * X ? 2 : past >= X ? 1 : 0
    if (target > t.stage) await compact($, t.id, target as 1 | 2 | 3)
  }
}

// Mark collapsed (the line marker shows) and compact; the pane is handled by the caller.
async function shelve($: $, id: number) {
  await patch($, id, cur => ({ ...cur, state: 'collapsed' }))
  later($, () => compact($, id, 1))
}

async function collapse($: $, id: number) {
  if ((await read($, openId)) === id) {
    await update($, openId, () => null) // first, so our own close is not taken for the person's
    await $.ui.close({ id: PANE })
  }
  await shelve($, id)
}

// Show a thread in the pane, shelving whichever one it held.
async function open($: $, id: number) {
  const cur = await read($, openId)
  if (cur !== null && cur !== id) await shelve($, cur)
  const n = await read($, mainCount)
  const t = await patch($, id, t => ({ ...t, state: 'open', openedAt: n }))
  await update($, openId, () => id)
  // `focus`: the reply field gets the keys, so the next words go to the thread.
  if (t) void $.ui.open({ id: PANE, title: `Thread: ${clip(t.about, 40)}`, focus: true })
}

let cwd = '.'

async function fork($: $, id: number) {
  const t = await find($, id)
  if (!t) return
  const text =
    `Continuing a side thread. Passage: """${t.about}"""\n` + (transcript(t) || '(no questions yet)')
  const builtin = (await $.command.list()).find(
    c => (c.name === 'fork' || c.name === 'branch') && !c.plugin,
  )
  if (builtin) {
    await $.command.run({ command: builtin.name, args: text })
  } else {
    // ponytail: iTerm only, and the prompt is flattened to one line.
    const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
    const as = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    const cmd = `cd ${sh(cwd)} && claude --resume ${sh(await $.session.id())} --fork-session ${sh(text.replace(/\s+/g, ' '))}`
    const r = await $.process.run([
      'osascript',
      '-e', 'tell application "iTerm"',
      '-e', 'tell current window',
      '-e', 'create tab with default profile',
      '-e', `tell current session to write text ${as(cmd)}`,
      '-e', 'end tell',
      '-e', 'end tell',
    ])
    if (r.exitCode !== 0) {
      $.ui.toast(`thread-convos: fork failed: ${clip(r.stderr, 200)}`)
      return
    }
  }
  if ((await read($, openId)) === id) {
    await update($, openId, () => null)
    await $.ui.close({ id: PANE })
  }
  await patch($, id, cur => ({ ...cur, state: 'forked' }))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    cwd = e.cwd
    // An answer cut off by a reload never lands: free those threads.
    await update($, threads, l => l.map(t => (t.isBusy ? { ...t, isBusy: false } : t)))
    await $.command.register({
      name: 'ask',
      description: 'Ask about the text you selected, in a side thread in the right pane',
    })
    return next(e)
  })

  on('command.run', { command: 'ask' }, async $ => {
    const sel = await $.ui.selection()
    if (!sel?.text.trim()) {
      return {
        text: 'Select text in the chat first (fullscreen layout only), then /ask.',
        isTextDisplayOnly: true,
      }
    }
    const list = await read($, threads)
    const id = list.reduce((m, t) => Math.max(m, t.id), 0) + 1
    const n = await read($, mainCount)
    const about = sel.text.trim()
    const slug = about.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30)
    const t: Thread = {
      id,
      file: `t${id}-${slug || 'thread'}.md`,
      about,
      anchor: sel.requestId,
      state: 'collapsed',
      stage: 0,
      anchorAt: n,
      openedAt: n,
      asked: 0,
      turns: [],
      isBusy: false,
      isTold: false,
    }
    await update($, threads, l => [...l, t])
    await open($, id)
    return {}
  })

  // Every prompt typed in the main chat counts toward compaction.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'composer' && !e.command && !e.isMeta && e.text.trim()) {
      await update($, mainCount, n => n + 1)
      later($, () => compactDue($))
    }
    return next(e)
  })

  // The person closing the pane by its close mark collapses the thread.
  on('ui.close', { id: PANE }, async ($, e, next) => {
    const id = await read($, openId)
    if (e.origin.kind === 'person' && id !== null) {
      await update($, openId, () => null)
      await shelve($, id)
    }
    return next(e)
  })

  // The line under the message a thread came from (every thread keeps one, so
  // none is lost if its pane goes away); pressing it opens the thread in the pane.
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    const mine = (await read($, threads)).filter(t => t.anchor === e.requestId && t.state !== 'forked')
    if (!mine.length) return next(e)
    const { Box, Button } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {await next(e)}
        {mine.map(t => (
          <Button key={`t${t.id}`} plain label={marker(t)} onPress={() => open($, t.id)} />
        ))}
      </Box>
    )
  })

  // Fallback: a selection with no row (it spanned several) gets its line in the band.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const loose = (await read($, threads)).filter(t => !t.anchor && t.state !== 'forked')
    if (!loose.length) return next(e)
    const { Box, Button } = $.ui.resolve(e)
    return (
      <Box flexDirection="row" gap={2}>
        {loose.map(t => (
          <Button key={`t${t.id}`} plain label={marker(t)} onPress={() => open($, t.id)} />
        ))}
      </Box>
    )
  })

  // The thread: a wheel-scrolling body and its own reply field.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Input, Text } = $.ui.resolve(e)
    const t = await find($, await read($, openId))
    if (!t) return <Text dimColor>No thread open. Select text and /ask.</Text>
    return (
      <Box flexDirection="column">
        <Box flexDirection="row" gap={1}>
          <Text bold wrap="truncate-end">
            about: "{clip(t.about, 40)}"
          </Text>
          <Button key="collapse" label="▁" onPress={() => collapse($, t.id)} />
          <Button key="fork" label="⑂ fork" onPress={() => fork($, t.id)} />
        </Box>
        <Box overflowY="scroll" flexDirection="column" paddingRight={3}>
          {t.turns.length === 0 && <Text dimColor>Ask about the selection below.</Text>}
          {t.turns.map(x => (
            <Text bold={x.who === 'you'}>
              {x.who}: {x.text}
            </Text>
          ))}
          {t.isBusy && <Text dimColor>claude: thinking…</Text>}
        </Box>
        <Input
          key="reply"
          autoFocus
          placeholder={t.isBusy ? 'Answering…' : 'Ask about the selection…'}
          onSubmit={v => {
            if (v.trim() && !t.isBusy) void ask($, t.id, v.trim())
          }}
        />
      </Box>
    )
  })
}
