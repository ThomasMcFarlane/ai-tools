export type JevCompactionStats = {
  // compactions applied by the mod's pruning
  applied: number
  // soft compactions deferred (kept the conversation, scores remembered)
  deferred: number
  // compactions handed to the built-in summary
  fallbacks: number
  // estimated tokens freed by applied compactions
  freedTokens: number
  // Jev requests made
  requests: number
  // sentences dropped and characters saved by word compression during compactions
  sentencesDropped: number
  wordCharsSaved: number
  // short narration rows folded into a drop note
  narrationsMerged: number
  // characters saved by compressing rows as they entered the transcript
  entryCharsSaved: number
}

// One prompt the person sent (composer or Remote Control), verbatim.
export type JevCompactionLedgerEntry = { at: number; text: string }
export type JevCompactionHandover = {
  goal: string
  openTasks: { title: string; state: string; next: string; row: string }[]
  prs: { url: string; state: string }[]
  agents: { id: string; purpose: string; onResult: string }[]
  pendingQuestions: string[]
  decisions: string[]
  paths: string[]
  handoverDir: string
}
export type JevCompactionRotation = {
  // main turns that ended in an answer, and those at rotateHighTokens or more since the last rotation
  turns: number
  highTurns: number
  // when the session was last rotated
  rotatedAt?: number
  // what the due timer counts from while there was no rotation in this process: a resumed session's last rotation, else the start
  timerFrom?: number
  // no automatic rotation before `turns` reaches this (after a skipped one)
  retryAt?: number
  // the ledger holds the prompts from before install, read from the transcript
  backfilled?: boolean
  // a rotation waiting for the model's handover: dry run or not, main turns since the request, whether it was asked yet
  phase?: { dry: boolean; turns: number; asked: boolean }
  handover?: JevCompactionHandover & { handoffPath: string; promptsPath: string }
}

declare module 'claude-code' {
  interface PluginState {
    'jev-compaction': {
      // Jev keep probabilities by fingerprint of tool and input (or role and text hash)
      scores: Record<string, number>
      stats: JevCompactionStats
      // failed Jev requests by `<status>[:<error_type>]` (`400:max_tokens_exceeded`), `timeout` or `other`
      failures: Record<string, number>
      // the share (0.15 to 1) of maxStateTokens and maxRequestTokens in use, lowered after a 400 max_tokens_exceeded
      budget: number
      // context tokens of the last attempt that did not reach the target; 0 when none
      guard: number
      // the messages' real share kept over their share by characters, learnt from the host's count after each applied compaction
      scale: number
      // whether the session is interactive, kept so a hot reload knows
      interactive: boolean
      // a one-shot `-p` run (non-interactive, no `--input-format stream-json`): no periodic compaction there
      oneShot: boolean
      // where the newest compaction left its output in the host's rows (count, a key of its first message, a hash of all of them), or
      // `{ known: false }` when the host answered no messages: the list the next `/compact` is given starts there
      boundary: { known: true; count: number; first: string; hash: string } | { known: false }
      // every prompt of the person this session (since install, or backfilled from the transcript)
      ledger: JevCompactionLedgerEntry[]
      rotation: JevCompactionRotation
    }
  }
}
