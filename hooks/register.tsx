import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Thread } from '../types'

// Main-chat prompts after which an untouched thread's summary goes to main.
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

// What the thread is called on screen: the `/ask <name>` name, else the selection.
const label = (t: Thread) => t.name ?? t.about

// `#<id>` is the number alt+<id> opens and closes it by.
const marker = (t: Thread) =>
  `╰──▸ #${t.id} ${clip(label(t), 48)} · ${t.asked} question${t.asked === 1 ? '' : 's'}`

const title = (t: Thread) => `Thread #${t.id}: ${clip(label(t), 40)}`

const markdown = (t: Thread) =>
  [
    '---',
    ...(t.name ? [`name: ${JSON.stringify(t.name)}`] : []),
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

// Brings the newest turn into view, after the redraw the caller's change
// brings; a pane not placed answers { deny }, ignored.
const toEnd = ($: $) => later($, () => $.ui.scroll({ in: PANE, to: 'end' }))

async function ask($: $, id: number, q: string) {
  const n = await read($, mainCount)
  const t = await patch($, id, t => ({
    ...t,
    openedAt: n, // asking counts as opening: the count toward telling main restarts
    turns: [...t.turns, { who: 'you' as const, text: q }],
    asked: t.asked + 1,
    isBusy: true,
  }))
  if (!t) return
  toEnd($)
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
  toEnd($)
}

// Tell the main chat a one-paragraph summary of the thread, once. The thread
// keeps every turn: a summary shows in it only when the person asks there.
async function tellMain($: $, id: number) {
  const t = await find($, id)
  if (!t || t.isTold || t.isBusy || t.asked === 0) return
  const r = await $.model.complete({
    model: SUMMARY_MODEL,
    prompt:
      'Summarise this side conversation about a passage in one short paragraph. ' +
      'Keep what the reader asked and the key answers. Plain text, no preamble.\n\n' +
      `Passage:\n"""${t.about}"""\n\nConversation:\n${transcript(t)}`,
  })
  if (!r.isAnswered) return // ponytail: a failed summary is retried at the next trigger
  const done = await patch($, id, cur => ({ ...cur, stage: 1, isTold: true }))
  if (done) {
    await $.session.append({
      message: {
        type: 'user',
        content: [{ type: 'text', text: `Side thread on "${clip(t.about, 120)}" (summary): ${r.text.trim()}` }],
      },
    })
  }
}

// Tell the main chat about every thread it has moved X prompts past.
async function tellDue($: $) {
  const n = await read($, mainCount)
  for (const t of await read($, threads)) {
    if (t.state === 'forked') continue
    if (n - Math.max(t.anchorAt, t.openedAt) >= X) await tellMain($, t.id)
  }
}

// Mark collapsed (the line marker shows) and tell main; the pane is handled by the caller.
async function shelve($: $, id: number) {
  await patch($, id, cur => ({ ...cur, state: 'collapsed' }))
  later($, () => tellMain($, id))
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
  if (t) void $.ui.open({ id: PANE, title: title(t), focus: true }).then(() => toEnd($))
}

// Hand the keys from the pane back to the main prompt. The API has no call for
// that (Esc is the person's), so the pane is closed and opened again without
// `focus`; the `ui.close` hook takes a close of ours for no collapse.
async function toPrompt($: $, id: number) {
  const t = await find($, id)
  if (!t) return
  await $.ui.close({ id: PANE })
  await $.ui.open({ id: PANE, title: title(t) })
  toEnd($)
}

// alt+←/→: show the thread before or after the shown one, by number, wrapping;
// with none shown, the first or the last.
async function cycle($: $, step: 1 | -1) {
  const ids = (await read($, threads)).filter(t => t.state !== 'forked').map(t => t.id)
  if (!ids.length) return false
  const cur = await read($, openId)
  const i = cur === null ? (step === 1 ? -1 : 0) : ids.indexOf(cur)
  const id = ids[(i + step + ids.length) % ids.length]!
  if (id !== cur) await open($, id)
  return true
}

// The reply box's text, for alt+←/→, which move by word while there is any.
let draft = ''

// alt+<id>: show thread <id> in the pane, or collapse it if it is the one shown.
async function toggle($: $, id: number) {
  const t = await find($, id)
  if (!t || t.state === 'forked') return false
  if ((await read($, openId)) === id) await collapse($, id)
  else await open($, id)
  return true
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
      argumentHint: '[name]',
    })
    return next(e)
  })

  on('command.run', { command: 'ask' }, async ($, e) => {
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
    // `/ask <name>` or `/ask "<name>"`; no name keeps the selection as the label.
    const name = e.args.trim().replace(/^(["'])(.*)\1$/, '$2').trim()
    const slug = (name || about).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30)
    const t: Thread = {
      id,
      file: `t${id}-${slug || 'thread'}.md`,
      ...(name ? { name } : {}),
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

  // Every prompt typed in the main chat counts toward telling main.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'composer' && !e.command && !e.isMeta && e.text.trim()) {
      await update($, mainCount, n => n + 1)
      later($, () => tellDue($))
    }
    return next(e)
  })

  // While a thread is open, Tab at an empty main prompt moves the keys to its
  // reply box, and Tab in the pane moves them back (Shift+Tab still walks the
  // pane's buttons). alt+1 to alt+9 show or collapse thread #1 to #9. alt+←/→,
  // in an empty main prompt or reply box, show the thread before or after.
  on('ui.key', async ($, e, next) => {
    if (e.meta && !e.ctrl && !e.shift && /^[1-9]$/.test(e.key)) {
      return (await toggle($, Number(e.key))) ? {} : next(e)
    }
    if (e.meta && !e.ctrl && !e.shift && (e.key === 'left' || e.key === 'right')) {
      const isEmpty =
        e.component === 'Prompt'
          ? !(await $.prompt.read()).text
          : e.component === 'Pane' && e.requestId === PANE && !draft
      return isEmpty && (await cycle($, e.key === 'right' ? 1 : -1)) ? {} : next(e)
    }
    if (e.key !== 'tab' || e.ctrl || e.shift || e.meta) return next(e)
    const id = await read($, openId)
    if (id === null) return next(e)
    if (e.component === 'Prompt' && !(await $.prompt.read()).text) {
      await open($, id)
      return {}
    }
    if (e.component === 'Pane' && e.requestId === PANE) {
      await toPrompt($, id)
      return {}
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
    const { Box, Button, Input, Markdown, Text } = $.ui.resolve(e)
    const t = await find($, await read($, openId))
    if (!t) return <Text dimColor>No thread open. Select text and /ask.</Text>
    return (
      <Box flexDirection="column">
        <Box flexDirection="row" gap={1}>
          <Text bold color="claude" wrap="truncate-end">
            #{t.id} about: "{clip(t.about, 40)}"
          </Text>
          <Button key="collapse" label="▁" dimColor onPress={() => collapse($, t.id)} />
          <Button key="fork" label="⑂ fork" dimColor onPress={() => fork($, t.id)} />
        </Box>
        <Box overflowY="scroll" flexDirection="column" paddingRight={3}>
          {t.turns.length === 0 && <Text dimColor>Ask about the selection below.</Text>}
          {/* As the main chat draws them: a question on a bar, an answer as Markdown
              (code fences with syntax colours, inline code). The bar is `subtle`, not
              the main chat's userMessageBackground, which is one step off the pane's
              own background and does not show. `summary` turns come from state an
              older version saved. */}
          {t.turns.map(x =>
            x.who === 'you' ? (
              <Box marginTop={1} paddingX={1} backgroundColor="subtle">
                <Text>❯ {x.text}</Text>
              </Box>
            ) : (
              <Box marginTop={1} flexDirection="row">
                <Text dimColor={x.who === 'summary'}>⏺ </Text>
                <Markdown text={x.text} dimColor={x.who === 'summary'} />
              </Box>
            ),
          )}
          {t.isBusy && (
            <Box marginTop={1}>
              <Text dimColor>⏺ thinking…</Text>
            </Box>
          )}
        </Box>
        {/* Framed as the main prompt is. No placeholder: the engine draws it in a
            dim a plugin cannot change, which reads as typed text. */}
        <Box flexDirection="column" borderStyle="round" borderColor="promptBorder" paddingX={1}>
          <Input
            key="reply"
            autoFocus
            onInput={v => {
              draft = v
            }}
            onSubmit={v => {
              draft = ''
              if (v.trim() && !t.isBusy) void ask($, t.id, v.trim())
            }}
          />
          {/* The keys of the `ui.key` hook, in the frame's colour: a step fainter
              than the engine's `⏎ submit`. */}
          <Text color="promptBorder">
            {t.isBusy ? 'answering… · ' : ''}tab: chat ⇄ thread · alt+←/→: other threads
            {t.id <= 9 ? ` · alt+${t.id}: open/close` : ''}
          </Text>
        </Box>
      </Box>
    )
  })
}
