export type Turn = { who: 'you' | 'claude' | 'summary'; text: string }
export type ThreadState = 'open' | 'collapsed' | 'forked'
export type Thread = {
  id: number
  file: string // name inside ~/.claude/threads/<session>/
  about: string // the selected text
  anchor?: string // transcript row the selection came from
  state: ThreadState
  stage: 0 | 1 | 2 | 3 // 0 full, 1 paragraph, 2 sentences, 3 one line
  anchorAt: number // main-chat prompt count when made
  openedAt: number // main-chat prompt count when last opened or asked in
  asked: number
  turns: Turn[]
  isBusy: boolean
  isTold: boolean // the stage-1 summary went to the main chat
}

declare module 'claude-code' {
  interface PluginState {
    'thread-convos': { threads: Thread[]; openId: number | null; mainCount: number }
  }
}
