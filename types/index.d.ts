export type Turn = { who: 'you' | 'claude' | 'summary'; text: string }
export type ThreadState = 'open' | 'collapsed' | 'forked'
export type Thread = {
  id: number
  file: string // name inside ~/.claude/threads/<session>/
  name?: string // set by `/ask <name>`; shown in place of `about`
  about: string // the selected text
  anchor?: string // transcript row the selection came from
  state: ThreadState
  stage: 0 | 1 | 2 | 3 // 1 once main was told; 2 and 3 only in state an older version saved
  anchorAt: number // main-chat prompt count when made
  openedAt: number // main-chat prompt count when last opened or asked in
  asked: number
  turns: Turn[]
  isBusy: boolean
  isTold: boolean // the one summary went to the main chat
}

declare module 'claude-code' {
  interface PluginState {
    'thread-convos': { threads: Thread[]; openId: number | null; mainCount: number }
  }
}
