// Ported from fast-jev-compaction (MIT): batching, decisions and rebuilding, extended to message text.
import { head as cutHead, tail as cutTail } from './unicode'
import { activeUserPromptIndexes, collectToolCalls, estimateTokens, fitState, goalFromMessages, hasNote, hasSkillMarker, hash, isPinned } from './state'
import { SIGNAL_LINES, SIGNAL_MAX_CHARS, SENTENCE_MIN_CHARS, compressWords, dropSegments, pickDrops, planSentences, sentenceQuestion, sentencesNote, signalLines } from './squeeze'
import type { SentencePlan } from './squeeze'
import type {
  CompactResult,
  CompactStats,
  JevAsker,
  Message,
  Options,
  ApplyCounts,
  Protect,
  Question,
  RunOptions,
  Scores,
  TextAction,
  TextCandidate,
  ToolAction,
  ToolCall,
} from './types'

export const DEFAULT_OPTIONS: Options = {
  goal: '',
  keepThreshold: 0.5,
  abridgeThreshold: 0.2,
  preserveRecentMessages: 6,
  maxStateTokens: 20_000,
  maxRequestTokens: 24_000,
  truncateHeadChars: 300,
  textCompression: true,
  sentenceKeepThreshold: 0.35,
  maxSentenceDropRatio: 0.7,
  mergeShortNarration: true,
  narrationMaxChars: 400,
}

/** A score this close to a threshold is asked again instead of reused. */
export const REASK_MARGIN = 0.15
export const ASSISTANT_TEXT_MIN = 400
export const ASSISTANT_HEAD = 600
export const ASSISTANT_TAIL = 300
export const USER_HEAD = 1200
export const USER_TAIL = 600
/** An abridge must save at least this much more than its note costs, so it never grows the text. */
const ABRIDGE_SLACK = 200
export const ASSISTANT_ABRIDGE_MIN = ASSISTANT_HEAD + ASSISTANT_TAIL + ABRIDGE_SLACK
export const USER_TEXT_MIN = USER_HEAD + USER_TAIL + ABRIDGE_SLACK
const REQUEST_OVERHEAD_TOKENS = 20
const MAX_PARALLEL_REQUESTS = 4

/** Upper limit of `narrationMaxChars`: a longer row is never short narration. */
export const NARRATION_MAX_CHARS_LIMIT = 2000

export function resolveOptions(options: Partial<Options> = {}): Options {
  const out = { ...DEFAULT_OPTIONS }
  for (const key of Object.keys(DEFAULT_OPTIONS) as (keyof Options)[]) {
    const value = options[key]
    if (key === 'goal') {
      if (typeof value === 'string') out.goal = value
    } else if (key === 'textCompression' || key === 'mergeShortNarration') {
      if (typeof value === 'boolean') out[key] = value
    } else if (typeof value === 'number' && Number.isFinite(value)) out[key as Exclude<keyof Options, 'goal' | 'textCompression' | 'mergeShortNarration'>] = Math.max(0, value)
  }
  out.maxSentenceDropRatio = Math.min(1, out.maxSentenceDropRatio)
  out.narrationMaxChars = Math.min(NARRATION_MAX_CHARS_LIMIT, out.narrationMaxChars)
  out.preserveRecentMessages = Math.floor(out.preserveRecentMessages)
  out.truncateHeadChars = Math.floor(out.truncateHeadChars)
  return out
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

export { hash }

export const callKey = (call: Pick<ToolCall, 'tool' | 'input'>, goalHash?: string) =>
  `c:${call.tool}:${hash(stable(call.input))}${goalHash ? `:g:${goalHash}` : ''}`
export const resultKey = (
  call: Pick<ToolCall, 'tool' | 'input' | 'resultChars'> & { resultHash?: string; isError?: boolean },
  goalHash?: string,
) => {
  const contentId = call.resultHash ?? String(call.resultChars)
  const err = call.isError ? 'err' : 'ok'
  return `r:${call.tool}:${hash(stable(call.input))}:${contentId}:${err}${goalHash ? `:g:${goalHash}` : ''}`
}
export const textKey = (role: string, text: string, goalHash?: string) =>
  `t:${role}:${hash(text)}${goalHash ? `:g:${goalHash}` : ''}`
export const sentenceKey = (text: string, goalHash?: string) =>
  `s:${hash(text)}${goalHash ? `:g:${goalHash}` : ''}`
/** The text as the compaction will leave it before Jev's cuts: word compression is idempotent, so scores stay valid. */
const prepared = (text: string, options: Pick<Options, 'textCompression'>, role: 'user' | 'assistant' = 'assistant') =>
  options.textCompression && role === 'assistant' ? compressWords(text) : text

/** Unpinned, unprotected, not-yet-compacted messages whose text is long enough to be judged. */
export function collectTexts(messages: readonly Message[], preserve: number, protect?: Protect): TextCandidate[] {
  const activePrompts = activeUserPromptIndexes(messages)
  const out: TextCandidate[] = []
  messages.forEach((m, index) => {
    if (
      isPinned(index, messages.length, preserve) ||
      activePrompts.has(index) ||
      protect?.indexes.has(index) ||
      (m.role === 'user' && protect?.noUserText) ||
      hasNote(m.text) ||
      hasSkillMarker(m.text)
    )
      return
    if (m.text.length > (m.role === 'assistant' ? ASSISTANT_TEXT_MIN : USER_TEXT_MIN)) out.push({ index, role: m.role, chars: m.text.length })
  })
  return out
}

export function questionsFor(calls: readonly ToolCall[], texts: readonly TextCandidate[], messages: readonly Message[], options: Options, goalHash?: string): Question[] {
  const out: Question[] = []
  for (const call of calls) {
    if (call.pinned) continue
    const at = [options.keepThreshold]
    out.push({
      name: `call_${call.id}`,
      callId: call.id,
      key: callKey(call, goalHash),
      thresholds: at,
      instructions: `Tool call ${call.id} (${call.tool}) should stay in the history: knowing this call was made, with its input, still matters for what the assistant does next`,
    })
    out.push({
      name: `result_${call.id}`,
      callId: call.id,
      key: resultKey(call, goalHash),
      thresholds: at,
      instructions: `The full output of tool call ${call.id} (${call.tool}, ${call.resultChars} chars) should stay in the history verbatim: the assistant still needs its contents and re-running the tool would not do`,
    })
  }
  for (const t of texts) {
    const text = prepared(messages[t.index]?.text ?? '', options, t.role)
    out.push({
      name: `text_m${t.index}`,
      key: textKey(t.role, text, goalHash),
      textIndex: t.index,
      thresholds: t.role === 'assistant' ? [options.keepThreshold, options.abridgeThreshold] : [options.keepThreshold],
      instructions:
        t.role === 'assistant'
          ? `The text of the assistant message at history index i=${t.index} (${t.chars} chars) should stay in the history verbatim: the assistant still needs its exact wording, and a shortened version or a one-line stub would not do`
          : `The text of the user message at history index i=${t.index} (${t.chars} chars) should stay in the history verbatim: a shortened version would lose instructions or details the assistant still needs`,
    })
  }
  return out
}

/** Sentence questions of one old assistant message that Jev did not stub: grouped per message, bounded by `planSentences`. */
export function sentenceQuestions(index: number, text: string, threshold: number, goalHash?: string): { plan: SentencePlan; questions: Question[] } {
  const plan = planSentences(text)
  const questions = plan.ask.map((a) => ({
    name: `sent_m${index}_s${a.segment}`,
    key: sentenceKey(a.text, goalHash),
    thresholds: [threshold],
    textIndex: index,
    instructions: sentenceQuestion(`the assistant message at history index i=${index}`, a.text),
  }))
  return { plan, questions }
}

/** A remembered score is reused unless it lies within the margin of a threshold. */
export function reusable(score: number | undefined, thresholds: readonly number[], margin = REASK_MARGIN): score is number {
  return typeof score === 'number' && thresholds.every((t) => Math.abs(score - t) >= margin)
}

/** Splits the questions into batches that, with the (always complete) state, fit one request. */
export function batchQuestions(questions: readonly Question[], stateTokens: number, options: Pick<Options, 'maxRequestTokens'>): Question[][] {
  const budget = options.maxRequestTokens - stateTokens - REQUEST_OVERHEAD_TOKENS
  const batches: Question[][] = []
  let current: Question[] = []
  let used = 0
  for (const q of questions) {
    const tokens = estimateTokens(JSON.stringify({ [q.name]: { type: 'noul', instructions: q.instructions } }))
    if (current.length > 0 && used + tokens > budget) {
      batches.push(current)
      current = []
      used = 0
    }
    if (current.length === 0 && tokens > budget) throw new Error(`state leaves no room for questions (~${stateTokens} of ${options.maxRequestTokens} tokens)`)
    current.push(q)
    used += tokens
  }
  if (current.length > 0) batches.push(current)
  return batches
}

export function decideTool(call: Pick<ToolCall, 'pinned'>, keepCall: number, keepResult: number, keep: number): ToolAction {
  if (call.pinned || keepResult >= keep) return 'keep'
  return keepCall >= keep ? 'drop_result' : 'drop_call'
}

/** Assistant text may be abridged or stubbed; user text is never stubbed, only abridged. */
export function decideText(role: 'user' | 'assistant', p: number, options: Pick<Options, 'keepThreshold' | 'abridgeThreshold'>, chars: number): TextAction {
  if (p >= options.keepThreshold) return 'keep'
  const canAbridge = chars > (role === 'user' ? USER_TEXT_MIN : ASSISTANT_ABRIDGE_MIN)
  if (role === 'user') return canAbridge ? 'abridge' : 'keep'
  if (p >= options.abridgeThreshold) return canAbridge ? 'abridge' : 'keep'
  return 'stub'
}

const MUTATING = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit'])

/** Tools that change state: their calls are never dropped, only their results truncated. */
export const isMutating = (tool: string) => MUTATING.has(tool) || (tool.startsWith('mcp__') && /write|edit|create|delete|update/i.test(tool))

export function abridgeText(text: string, head: number, tail: number): string {
  if (hasNote(text)) return text
  const omitted = text.length - head - tail
  if (omitted <= ABRIDGE_SLACK) return text
  const signals = signalLines(text.slice(cutHead(text, head).length, text.length - cutTail(text, tail).length))
  const out = `${cutHead(text, head)}\n${signals ? `${signals}\n` : ''}[… ${omitted} chars omitted by jev-compaction …]\n${cutTail(text, tail)}`
  return out.length < text.length ? out : text
}

export { SIGNAL_LINES, SIGNAL_MAX_CHARS, signalLines }

export const stubText = (chars: number) => `[earlier assistant message omitted by jev-compaction: ${chars} chars]`

function truncatedResultText(text: string, isError: boolean, headChars: number): string {
  if (text.length <= headChars + 120 || hasNote(text)) return text
  const head = headChars > 0 ? `${cutHead(text, headChars)}\n` : ''
  const signals = signalLines(text.slice(headChars > 0 ? cutHead(text, headChars).length : 0))
  const out = `${head}${signals ? `${signals}\n` : ''}[jev-compaction truncated ${text.length - headChars} chars of this tool result${isError ? ' (error)' : ''}; re-run the tool if needed]`
  return out.length < text.length ? out : text
}

/** What a compaction may do to text beyond Jev's keep, abridge and stub: word compression and sentence drops. */
export type Shrink = {
  words: boolean
  /** Messages that are pinned or protected. */
  skip: (index: number, role: 'user' | 'assistant') => boolean
  /** Sentence segments to drop per message index, with the segment count they were planned on. */
  drops: ReadonlyMap<number, { count: number; drop: ReadonlySet<number> }>
  /** Set to merge drop notes across short narration rows (see `foldNarration`). */
  narration?: { maxChars: number }
}

type Rewritten = { text: string; abridged: boolean; stubbed: boolean; sentences: number; wordChars: number }

function rewriteText(message: Message, action: TextAction | undefined, index: number, shrink?: Shrink): Rewritten {
  const noted = hasNote(message.text)
  const out: Rewritten = { text: message.text, abridged: false, stubbed: false, sentences: 0, wordChars: 0 }
  if (action === 'stub' && !noted) return { ...out, text: stubText(message.text.length), stubbed: true }
  let text = message.text
  // User text keeps its words: a rewritten user message loses its row metadata (timestamp, promptId, origin) in the rebuilt transcript.
  if (shrink?.words && message.role === 'assistant' && !shrink.skip(index, message.role)) {
    text = compressWords(text)
    out.wordChars = message.text.length - text.length
  }
  const plan = shrink?.drops.get(index)
  if (plan && !noted) {
    const segments = planSentences(text).segments
    if (segments.length === plan.count) {
      const dropped = dropSegments(segments, plan.drop, sentencesNote)
      text = dropped.text
      out.sentences = dropped.dropped
    }
  }
  if (action === 'abridge' && !noted) {
    const cut = message.role === 'user' ? abridgeText(text, USER_HEAD, USER_TAIL) : abridgeText(text, ASSISTANT_HEAD, ASSISTANT_TAIL)
    out.abridged = cut !== text
    text = cut
  }
  // Never leave an empty message behind: the original stays.
  if (text.trim() === '' && message.text.trim() !== '') return { ...out, text: message.text, abridged: false, sentences: 0, wordChars: 0 }
  return { ...out, text }
}

const HEAD_KEYS = ['file_path', 'pattern', 'path', 'url', 'query', 'prompt', 'description']
const HEAD_CHARS = 80

/** The human-readable start of a call's input: the command of Bash, else the most telling string field, else compact JSON. */
export function noteHead(tool: string, input: Record<string, unknown>): string {
  const field = (key: string) => (typeof input[key] === 'string' && input[key] !== '' ? (input[key] as string) : undefined)
  let raw = field(tool === 'Bash' ? 'command' : '') ?? HEAD_KEYS.map(field).find((x) => x !== undefined)
  if (raw === undefined) {
    try {
      raw = JSON.stringify(input) ?? ''
    } catch {
      raw = '[unserializable input]'
    }
  }
  const flat = raw.replace(/\s+/g, ' ').trim()
  return flat.length > HEAD_CHARS ? `${cutHead(flat, HEAD_CHARS)}…` : flat
}

/** Dropped calls behind one note: the count per tool, and the note of a lone call. */
type Tally = { n: number; tools: Map<string, number>; single: string }

function tallyOf(calls: readonly { tool: string; input: Record<string, unknown> }[]): Tally {
  const tools = new Map<string, number>()
  for (const c of calls) tools.set(c.tool, (tools.get(c.tool) ?? 0) + 1)
  const first = calls[0]
  return { n: calls.length, tools, single: first ? `[jev dropped ${first.tool}: ${noteHead(first.tool, first.input)}]` : '' }
}

const tallyNote = (t: Tally, omitted = 0) => {
  const base = t.n === 1 ? t.single : `[jev dropped ${t.n} calls: ${[...t.tools].map(([tool, k]) => `${tool} ×${k}`).join(', ')}]`
  return omitted > 0 ? `${base.slice(0, -1)}; ${omitted} short ${omitted === 1 ? 'note' : 'notes'} omitted]` : base
}

/** Short assistant rows are never merged inside the newest messages (the verification gate looks at the newest 50). */
export const NARRATION_RECENT = 50
const INSTRUCTION = /\b(must|should|never|always|required|do not|don't|don’t)\b/i
const PULL_URL = /\/pull\/\d+/

/** Paths that mutating tool calls touched anywhere in the history. */
function editedPaths(messages: readonly Message[]): string[] {
  const paths = new Set<string>()
  for (const m of messages)
    for (const t of m.toolUses) {
      if (!isMutating(t.tool)) continue
      for (const key of ['file_path', 'path', 'notebook_path']) {
        const v = t.input[key]
        if (typeof v === 'string' && v !== '') paths.add(v)
      }
    }
  return [...paths]
}

/** A short narration row may be folded into a run of drop notes: no failure, link, edited path, question or instruction. */
export function isShortNarration(text: string, maxChars: number, edited: readonly string[]): boolean {
  const t = text.trim()
  if (t === '' || t.length > maxChars || hasNote(t)) return false
  if (SIGNAL_LINES.test(t) || PULL_URL.test(t) || INSTRUCTION.test(t)) return false
  if (t.split('\n').some((line) => line.trimEnd().endsWith('?'))) return false
  return !edited.some((path) => t.includes(path))
}

/**
 * Keeps every parallel tool-call batch intact: groups calls sharing an assistant/result message
 * AND calls whose call-to-result row ranges overlap (split-row parallel batches in JSONL transcripts).
 * If any call in a batch is not dropped, every `drop_call` in that batch becomes `drop_result`
 * so no drop-note row is written into a kept assistant message or between a kept call and its result.
 */
export function downgradePartialBatches(messages: readonly Message[], tools: ReadonlyMap<string, ToolAction>): Map<string, ToolAction> {
  const parent = new Map<string, string>()
  const find = (id: string): string => {
    let cur = id
    while (parent.has(cur) && parent.get(cur) !== cur) cur = parent.get(cur)!
    let node = id
    while (parent.has(node) && parent.get(node) !== cur) {
      const next = parent.get(node)!
      parent.set(node, cur)
      node = next
    }
    return cur
  }
  const union = (ids: readonly string[]) => {
    if (ids.length === 0) return
    const first = ids[0]!
    if (!parent.has(first)) parent.set(first, first)
    const rootA = find(first)
    for (let i = 1; i < ids.length; i++) {
      const id = ids[i]!
      if (!parent.has(id)) parent.set(id, id)
      const rootB = find(id)
      if (rootB !== rootA) parent.set(rootB, rootA)
    }
  }
  const callIndexById = new Map<string, number>()
  const resultIndexById = new Map<string, number>()
  messages.forEach((m, index) => {
    if (m.toolUses.length > 0) {
      union(m.toolUses.map((t) => t.tool_use_id))
      for (const t of m.toolUses) callIndexById.set(t.tool_use_id, index)
    }
    const results = m.toolResults ?? []
    if (results.length > 0) {
      union(results.map((r) => r.tool_use_id))
      for (const r of results) resultIndexById.set(r.tool_use_id, index)
    }
  })
  const spans: { id: string; start: number; end: number }[] = []
  for (const [id, callIdx] of callIndexById) {
    const resIdx = resultIndexById.get(id)
    if (resIdx === undefined) continue
    spans.push({ id, start: Math.min(callIdx, resIdx), end: Math.max(callIdx, resIdx) })
  }
  spans.sort((a, b) => a.start - b.start || a.end - b.end)
  let groupId: string | undefined
  let groupEnd = -1
  for (const span of spans) {
    if (groupId !== undefined && span.start <= groupEnd) {
      union([groupId, span.id])
      groupEnd = Math.max(groupEnd, span.end)
    } else {
      groupId = span.id
      groupEnd = span.end
    }
  }
  const allDropped = new Map<string, boolean>()
  for (const id of parent.keys()) {
    const root = find(id)
    const isDropped = tools.get(id) === 'drop_call'
    allDropped.set(root, (allDropped.get(root) ?? true) && isDropped)
  }
  const out = new Map<string, ToolAction>(tools)
  for (const [id, action] of tools) {
    if (action === 'drop_call' && parent.has(id) && allDropped.get(find(id)) === false) out.set(id, 'drop_result')
  }
  return out
}

/**
 * Rebuilds the conversation. A dropped call leaves a one-line note in its assistant message and
 * takes its result with it; a dropped result keeps a bounded head, the failure lines and a note;
 * text is abridged or stubbed. Only messages whose content changes are rebuilt (the assistant-side
 * echo of a result is left alone); the rest, and every unchanged tool block, are the same objects.
 */
export function applyDecisions(
  messages: readonly Message[],
  tools: ReadonlyMap<string, ToolAction>,
  texts: ReadonlyMap<number, TextAction>,
  headChars: number,
  counts?: ApplyCounts,
  shrink?: Shrink,
): Message[] {
  const safeTools = downgradePartialBatches(messages, tools)
  const out: Message[] = []
  // Rebuilt assistant messages that hold nothing but a drop note; runs of them collapse into the first.
  const noteOnly = new Map<Message, Tally>()
  // How many note-only messages each run entry stands for, and the short narration rows (with their own drops, if any).
  const noteCount = new Map<Message, number>()
  const narr = new Map<Message, Tally | undefined>()
  // Narration rows that carry their own dropped calls (no tool use left): they count as notes in a run.
  const textCalls = new Set<Message>()
  const edited = shrink?.narration ? editedPaths(messages) : []
  messages.forEach((message, index) => {
    const dropped = (id: string) => safeTools.get(id) === 'drop_call'
    const rewritten = rewriteText(message, texts.get(index), index, shrink)
    let text = rewritten.text
    if (text !== message.text && text.length < message.text.length) {
      if (counts) {
        if (rewritten.stubbed) counts.stubbed++
        else if (rewritten.abridged) counts.abridged++
        counts.sentences = (counts.sentences ?? 0) + rewritten.sentences
        counts.wordChars = (counts.wordChars ?? 0) + rewritten.wordChars
      }
    } else text = message.text
    const gone = message.toolUses.filter((t) => dropped(t.tool_use_id))
    const tally = gone.length > 0 ? tallyOf(gone) : undefined
    if (tally) {
      text = [text, tallyNote(tally)].filter((x) => x !== '').join('\n')
      if (counts) counts.dropped += gone.length
    }
    const toolUses = message.toolUses.filter((t) => !dropped(t.tool_use_id))
    const toolResults = (message.toolResults ?? [])
      .filter((r) => !dropped(r.tool_use_id))
      .map((r) => {
        if (safeTools.get(r.tool_use_id) !== 'drop_result') return r
        const cut = truncatedResultText(r.text, r.isError, headChars)
        if (cut === r.text) return r
        if (counts) counts.truncated++
        return { tool_use_id: r.tool_use_id, text: cut, isError: r.isError }
      })
    const unchanged =
      text === message.text &&
      toolUses.length === message.toolUses.length &&
      toolResults.length === (message.toolResults ?? []).length &&
      toolResults.every((r, i) => r === message.toolResults?.[i])
    // A short narration row: assistant text only, nothing left to call, in the old part of the history.
    const narrates =
      shrink?.narration !== undefined &&
      message.role === 'assistant' &&
      toolUses.length === 0 &&
      toolResults.length === 0 &&
      (message.toolResults ?? []).length === 0 &&
      index < messages.length - NARRATION_RECENT &&
      !shrink.skip(index, 'assistant') &&
      !hasNote(message.text) &&
      !rewritten.stubbed &&
      !rewritten.abridged &&
      rewritten.sentences === 0 &&
      isShortNarration(message.text, shrink.narration.maxChars, edited)
    if (unchanged) {
      out.push(message)
      if (narrates) narr.set(message, undefined)
      return
    }
    if (text.trim().length === 0 && toolUses.length === 0 && toolResults.length === 0) return
    const rebuilt: Message = { role: message.role, text, toolUses }
    if (toolResults.length > 0) rebuilt.toolResults = toolResults
    if (tally && rebuilt.role === 'assistant' && toolUses.length === 0 && toolResults.length === 0 && text === tallyNote(tally)) {
      const prev = out[out.length - 1]
      const run = prev && noteOnly.get(prev)
      if (prev && run) {
        for (const [tool, k] of tally.tools) run.tools.set(tool, (run.tools.get(tool) ?? 0) + k)
        run.n += tally.n
        out[out.length - 1] = { ...prev, text: tallyNote(run) }
        noteOnly.set(out[out.length - 1], run)
        noteOnly.delete(prev)
        noteCount.set(out[out.length - 1], (noteCount.get(prev) ?? 1) + 1)
        noteCount.delete(prev)
        return
      }
      noteOnly.set(rebuilt, tally)
      noteCount.set(rebuilt, 1)
    } else if (narrates) {
      narr.set(rebuilt, tally)
      if (tally) textCalls.add(rebuilt)
    }
    out.push(rebuilt)
  })
  const clean = withoutInterleavedNotes(out, noteOnly)
  return shrink?.narration ? foldNarration(clean, noteOnly, noteCount, narr, textCalls, counts) : clean
}

const hasToolContent = (m: Message | undefined) => m !== undefined && (m.toolUses.length > 0 || (m.toolResults ?? []).length > 0)

/**
 * Removes note-only drop rows that sit directly between tool call/result rows (or between a
 * leading assistant text row and a following tool row) so they never split an interleaved
 * parallel batch or a multi-row assistant message (e.g. `text -> note -> tool_use`).
 */
function withoutInterleavedNotes(list: Message[], noteOnly: ReadonlyMap<Message, Tally>): Message[] {
  return list.filter((m, idx) => {
    if (!noteOnly.has(m)) return true
    let prevIdx = idx - 1
    while (prevIdx >= 0 && noteOnly.has(list[prevIdx]!)) prevIdx--
    let nextIdx = idx + 1
    while (nextIdx < list.length && noteOnly.has(list[nextIdx]!)) nextIdx++
    return !((hasToolContent(list[prevIdx]) || list[prevIdx]?.role === 'assistant') && hasToolContent(list[nextIdx]))
  })
}

/**
 * Folds a run of drop notes with short narration rows between them into one note in the first row of the run:
 * `[jev dropped 20 calls: Bash ×20; 19 short notes omitted]`. A run starts and ends at an anchor row: a
 * note-only message, or a short narration row that carries its own dropped calls (text plus note, no tool
 * use left). It needs at least two notes. The narration of every later row is removed and counted. The first
 * row of a run keeps its own narration text, as a narration row before a run stays: its note becomes the folded
 * note. Idempotent: a folded row holds a note, so it is no anchor of a later run.
 */
function foldNarration(
  out: Message[],
  noteOnly: ReadonlyMap<Message, Tally>,
  noteCount: ReadonlyMap<Message, number>,
  narr: ReadonlyMap<Message, Tally | undefined>,
  textCalls: ReadonlySet<Message>,
  counts?: ApplyCounts,
): Message[] {
  const anchor = (m: Message) => noteOnly.has(m) || textCalls.has(m)
  const result: Message[] = []
  let i = 0
  while (i < out.length) {
    const first = out[i]!
    if (!anchor(first)) {
      result.push(first)
      i++
      continue
    }
    let last = i
    for (let j = i + 1; j < out.length && (anchor(out[j]!) || narr.has(out[j]!)); j++) if (anchor(out[j]!)) last = j
    const run = out.slice(i, last + 1)
    i = last + 1
    const notes = run.reduce((sum, m) => sum + (noteCount.get(m) ?? (textCalls.has(m) ? 1 : 0)), 0)
    const omitted = run.filter((m, k) => narr.has(m) && (k > 0 || !textCalls.has(m))).length
    if (notes < 2 || run.length < 2) {
      result.push(...run)
      continue
    }
    const base = (noteOnly.get(first) ?? narr.get(first))!
    const total: Tally = { n: base.n, tools: new Map(base.tools), single: base.single }
    for (const m of run.slice(1)) {
      const t = noteOnly.get(m) ?? narr.get(m)
      if (!t) continue
      for (const [tool, k] of t.tools) total.tools.set(tool, (total.tools.get(tool) ?? 0) + k)
      total.n += t.n
    }
    result.push({ ...first, text: first.text.slice(0, first.text.length - tallyNote(base).length) + tallyNote(total, omitted) })
    if (counts) counts.narrationsMerged = (counts.narrationsMerged ?? 0) + omitted
  }
  return result
}

/** Characters of text, tool input and tool output a message holds. */
export function messageChars(message: Message): number {
  let total = message.text.length
  for (const tool of message.toolUses) {
    try {
      total += JSON.stringify(tool.input).length
    } catch {
      total += 20
    }
  }
  for (const result of message.toolResults ?? []) total += result.text.length
  return total
}

const totalChars = (messages: readonly Message[]) => messages.reduce((sum, m) => sum + messageChars(m), 0)

type Gathered = {
  calls: ToolCall[]
  texts: TextCandidate[]
  questions: Question[]
  scores: Map<string, number>
  fresh: Scores
  /** Sentence plans per message index; their questions are `sent_m<index>_s<segment>`. */
  plans: Map<number, SentencePlan>
  stateTokens: number
  stateStage: string
  requests: number
  abandoned: number
  failed: number
  reused: number
}

/**
 * Asks Jev what has no usable remembered score. A batch that fails or times out is dropped like an abandoned
 * one (its items stay as they are) and the scores of the others are kept; only a run in which every batch
 * failed throws, as nothing was learned. Sentence questions follow the text questions: they are asked about
 * the messages Jev did not stub, so a second phase runs once the text scores are known.
 */
async function gather(messages: readonly Message[], ask: JevAsker, opts: Options, memory: Scores, run: RunOptions): Promise<Gathered> {
  const goalHash = hash(opts.goal || goalFromMessages(messages))
  const calls = collectToolCalls(messages, opts.preserveRecentMessages, run.protect)
  const texts = collectTexts(messages, opts.preserveRecentMessages, run.protect)
  const questions = questionsFor(calls, texts, messages, opts, goalHash)
  const scores = new Map<string, number>()
  const fresh: Scores = {}
  const plans = new Map<number, SentencePlan>()
  const g: Gathered = { calls, texts, questions, scores, fresh, plans, stateTokens: 0, stateStage: '', requests: 0, abandoned: 0, failed: 0, reused: 0 }
  const reuseMargin = run.reuseAll ? 0 : REASK_MARGIN
  const classify = (qs: readonly Question[]) => {
    const toAsk: Question[] = []
    for (const q of qs) {
      const remembered = memory[q.key]
      if (reusable(remembered, q.thresholds, reuseMargin)) {
        scores.set(q.name, remembered)
        g.reused++
      } else toAsk.push(q)
    }
    return toAsk
  }
  // Long assistant messages that are scored and not stubbed get sentence questions (once per message).
  const planned = new Set<number>()
  const sentenceBatch = (): Question[] => {
    const out: Question[] = []
    if (!opts.textCompression) return out
    for (const t of texts) {
      const p = scores.get(`text_m${t.index}`)
      if (t.role !== 'assistant' || planned.has(t.index) || p === undefined || decideText('assistant', p, opts, t.chars) === 'stub') continue
      planned.add(t.index)
      const text = prepared(messages[t.index]?.text ?? '', opts)
      if (text.length <= SENTENCE_MIN_CHARS || hasNote(text)) continue
      const { plan, questions: qs } = sentenceQuestions(t.index, text, opts.sentenceKeepThreshold, goalHash)
      if (qs.length === 0) continue
      plans.set(t.index, plan)
      out.push(...qs)
    }
    questions.push(...out)
    return out
  }

  const toAsk = classify(questions)
  const sentences = classify(sentenceBatch())
  const pending = [...toAsk, ...sentences]
  if (pending.length === 0) return g
  if (pending.length < (run.minQuestions ?? 0)) return g
  // No request at all (the compaction is judged from remembered scores): the unscored items stay, and nothing is fitted or asked.
  if (run.maxBatches === 0) return g
  const fitted = fitState(messages, calls, opts)
  g.stateTokens = fitted.tokens
  g.stateStage = fitted.stage
  let firstError: unknown
  let rounds = 0
  let batchesLeft = run.maxBatches ?? Infinity
  const askAll = async (list: readonly Question[]) => {
    // A text the state no longer shows cannot be judged and stays as it is.
    const askable = list.filter((q) => (q.textIndex === undefined || fitted.visibleTexts.has(q.textIndex)) && (q.callId === undefined || fitted.visibleCalls.has(q.callId)))
    const batches = batchQuestions(askable, fitted.tokens, opts).slice(0, batchesLeft)
    batchesLeft -= batches.length
    for (let at = 0; at < batches.length; at += MAX_PARALLEL_REQUESTS) {
      if (rounds > 0 && run.stop?.()) {
        g.abandoned += batches.slice(at).reduce((n, b) => n + b.length, 0)
        break
      }
      rounds++
      const round = batches.slice(at, at + MAX_PARALLEL_REQUESTS)
      g.requests += round.length
      const answered = await Promise.all(
        round.map((batch) =>
          ask(fitted.state, Object.fromEntries(batch.map((q) => [q.name, { type: 'noul' as const, instructions: q.instructions }]))).then(
            (answers) => ({ answers }),
            (error: unknown) => ({ error }),
          ),
        ),
      )
      for (const [i, result] of answered.entries()) {
        const batch = round[i] ?? []
        if ('error' in result) {
          firstError ??= result.error
          g.failed += batch.length
          continue
        }
        for (const q of batch) {
          const p = result.answers[q.name]
          if (p === undefined) {
            firstError ??= new Error(`Invalid Jev answer for ${q.name}`)
            g.failed++
            continue
          }
          scores.set(q.name, p)
          fresh[q.key] = p
        }
      }
    }
  }
  await askAll(pending)
  const later = classify(sentenceBatch())
  if (later.length > 0 && batchesLeft > 0) await askAll(later)
  if (firstError !== undefined && Object.keys(fresh).length === 0) throw firstError
  return g
}

/** Scores up to `maxBatches` unscored candidates and returns what Jev answered, to be remembered; changes nothing. */
export async function prescore(messages: readonly Message[], ask: JevAsker, options: Partial<Options>, memory: Scores, run: RunOptions): Promise<{ scores: Scores; requests: number; pending: number }> {
  const g = await gather(messages, ask, resolveOptions(options), memory, { ...run, reuseAll: true })
  return { scores: g.fresh, requests: g.requests, pending: g.questions.length - g.reused - Object.keys(g.fresh).length }
}

/**
 * Asks Jev, for every tool call and every long text outside the pinned first and newest messages,
 * whether it must stay, then rebuilds the transcript. Remembered scores (`memory`) are reused unless
 * near a threshold. Throws when nothing could be scored or the history cannot be fitted; the caller decides.
 */
export async function compact(
  messages: readonly Message[],
  ask: JevAsker,
  options: Partial<Options> = {},
  memory: Scores = {},
  run: RunOptions = {},
): Promise<CompactResult> {
  const opts = resolveOptions(options)
  const { calls, texts, scores, fresh, plans, stateTokens, stateStage, requests, abandoned, failed, reused } = await gather(messages, ask, opts, memory, run)

  const score = (name: string) => scores.get(name) ?? 1
  const rawTools = new Map<string, ToolAction>()
  for (const call of calls) {
    if (call.pinned) continue
    let action = decideTool(call, score(`call_${call.id}`), score(`result_${call.id}`), opts.keepThreshold)
    if (action === 'drop_call' && isMutating(call.tool)) action = 'drop_result'
    if (action !== 'keep') rawTools.set(call.tool_use_id, action)
  }
  const tools = downgradePartialBatches(messages, rawTools)
  const activePrompts = activeUserPromptIndexes(messages)
  const textActions = new Map<number, TextAction>()
  for (const t of texts) {
    const action = decideText(t.role, score(`text_m${t.index}`), opts, t.chars)
    if (action !== 'keep') textActions.set(t.index, action)
  }

  const drops = new Map<number, { count: number; drop: Set<number> }>()
  for (const [index, plan] of plans) {
    const scored = plan.ask.flatMap((a) => {
      const p = scores.get(`sent_m${index}_s${a.segment}`)
      return p === undefined ? [] : [{ segment: a.segment, p }]
    })
    const drop = pickDrops(plan, scored, opts.sentenceKeepThreshold, opts.maxSentenceDropRatio)
    if (drop.size > 0 && textActions.get(index) !== 'stub') drops.set(index, { count: plan.segments.length, drop })
  }
  const skip = (index: number, role: 'user' | 'assistant') =>
    isPinned(index, messages.length, opts.preserveRecentMessages) ||
    activePrompts.has(index) ||
    run.protect?.indexes.has(index) === true ||
    (role === 'user' && run.protect?.noUserText === true) ||
    hasSkillMarker(messages[index]?.text ?? '')
  const counts: ApplyCounts = { truncated: 0, dropped: 0, abridged: 0, stubbed: 0, sentences: 0, wordChars: 0 }
  const out = applyDecisions(messages, tools, textActions, opts.truncateHeadChars, counts, { words: opts.textCompression, skip, drops, ...(opts.mergeShortNarration ? { narration: { maxChars: opts.narrationMaxChars } } : {}) })
  const candidates = calls.filter((c) => !c.pinned).length
  const stats = {
    toolsKept: candidates - counts.truncated - counts.dropped,
    resultsTruncated: counts.truncated,
    callsDropped: counts.dropped,
    textsKept: texts.length - counts.abridged - counts.stubbed,
    textsAbridged: counts.abridged,
    textsStubbed: counts.stubbed,
    sentencesDropped: counts.sentences ?? 0,
    wordCharsSaved: counts.wordChars ?? 0,
    narrationsMerged: counts.narrationsMerged ?? 0,
  }
  const result: CompactStats = {
    messagesBefore: messages.length,
    messagesAfter: out.length,
    charsBefore: totalChars(messages),
    charsAfter: totalChars(out),
    calls: calls.length,
    pinned: calls.filter((c) => c.pinned).length,
    stateTokens,
    stateStage,
    requests,
    reused,
    abandoned: abandoned + failed,
    failed,
    ...stats,
  }
  return { messages: out, stats: result, scores: fresh }
}
