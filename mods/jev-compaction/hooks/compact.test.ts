import { describe, expect, test } from 'claude-code/testing'

import { abridgeText, applyDecisions, callKey, collectTexts, compact, downgradePartialBatches, hash, noteHead, prescore, resolveOptions, resultKey, signalLines, textKey } from './compact'
import { compressWords } from './squeeze'
import { STATE_CONTEXT, activeUserPromptIndexes, collectToolCalls, fitState, goalFromMessages, hasNote, hasSkillMarker, isRealUserPrompt, isSkillCall } from './state'
import type { JevAsker, Message, Scores } from './types'

const long = (n: number, ch = 'x') => ch.repeat(n)

type Table = Record<string, number>

// Answers every question from a table of name patterns; unmatched names get `fallback`.
function fakeJev(table: Table, fallback = 1) {
  const asked: string[] = []
  let requests = 0
  const ask: JevAsker = async (_state, questions) => {
    requests++
    const out: Record<string, number> = {}
    for (const name of Object.keys(questions)) {
      asked.push(name)
      out[name] = table[name] ?? fallback
    }
    return out
  }
  return { ask, asked, requests: () => requests }
}

const user = (text: string, extra: Partial<Message> = {}): Message => ({ role: 'user', text, toolUses: [], handle: `h-${text.length}`, ...extra })
const assistant = (text: string, extra: Partial<Message> = {}): Message => ({ role: 'assistant', text, toolUses: [], handle: `h-${text.length}`, ...extra })

function call(id: string, resultText: string, input: Record<string, unknown> = { file_path: `/src/${id}.ts` }): Message[] {
  return [
    assistant('', { handle: `a-${id}`, toolUses: [{ tool_use_id: id, tool: 'Read', input, text: resultText }] }),
    user('', { handle: `u-${id}`, toolResults: [{ tool_use_id: id, text: resultText, isError: false }] }),
  ]
}

// Six messages that stay pinned at the end.
const tail = (): Message[] => ['a', 'b', 'c'].flatMap((t) => [assistant(`reply ${t}`), user(`prompt ${t}`)])

const pairsIntact = (messages: readonly Message[]) => {
  const uses = new Set(messages.flatMap((m) => m.toolUses.map((t) => t.tool_use_id)))
  const results = new Set(messages.flatMap((m) => (m.toolResults ?? []).map((r) => r.tool_use_id)))
  return uses.size === results.size && [...uses].every((id) => results.has(id))
}

describe('tool pruning', () => {
  test('keeps, truncates or drops a call by its two probabilities and never breaks a pair', async () => {
    const messages = [user('start'), ...call('k', long(2000)), ...call('r', long(2000, 'r')), ...call('d', long(2000, 'd')), ...tail()]
    // ids are t1 (keep), t2 (truncate), t3 (drop)
    const jev = fakeJev({ call_t1: 0.9, result_t1: 0.9, call_t2: 0.9, result_t2: 0.1, call_t3: 0.1, result_t3: 0.1 })
    const { messages: out, stats } = await compact(messages, jev.ask)
    expect(stats).toMatchObject({ toolsKept: 1, resultsTruncated: 1, callsDropped: 1, requests: 1 })
    expect(pairsIntact(out)).toBe(true)
    const results = out.flatMap((m) => m.toolResults ?? [])
    expect(results.map((r) => r.tool_use_id)).toEqual(['k', 'r'])
    expect(results[0]?.text).toBe(long(2000))
    expect(results[1]?.text).toContain('jev-compaction truncated 1700 chars')
    expect(results[1]?.text.startsWith(long(300, 'r'))).toBe(true)
    expect(out.flatMap((m) => m.toolUses).map((t) => t.tool_use_id)).toEqual(['k', 'r'])
    expect(out.length).toBe(messages.length - 1)
    const note = out.find((m) => m.text.includes('jev dropped Read'))
    expect(note?.text).toBe('[jev dropped Read: /src/d.ts]')
  })

  test('two noul questions are asked per candidate call', async () => {
    const jev = fakeJev({})
    await compact([user('start'), ...call('a', 'x'), ...tail()], jev.ask)
    expect(jev.asked).toEqual(['call_t1', 'result_t1'])
  })

  test('first message and the newest six are pinned and untouched', async () => {
    const messages = [user('start ' + long(5000)), ...call('old', long(2000)), ...call('n1', long(2000)), ...call('n2', long(2000)), assistant(long(900)), user(long(3000))]
    const jev = fakeJev({}, 0)
    const { messages: out } = await compact(messages, jev.ask)
    expect(out[0]).toBe(messages[0])
    expect(out.slice(-6)).toEqual(messages.slice(-6))
    expect(out.slice(-6).every((m, i) => m === messages[messages.length - 6 + i])).toBe(true)
    expect(jev.asked.some((n) => n === 'text_m0' || n === 'text_m' + (messages.length - 1))).toBe(false)
  })

  test('unchanged messages are the engine objects, rebuilt ones carry no handle', async () => {
    const messages = [user('start'), ...call('a', long(2000)), ...call('b', long(2000)), ...tail()]
    const { messages: out } = await compact(messages, fakeJev({ call_t1: 0.9, result_t1: 0.1 }).ask)
    expect(out[0]).toBe(messages[0])
    const rebuilt = out.filter((m) => !messages.includes(m))
    expect(rebuilt.length).toBe(1)
    expect(rebuilt[0]?.toolResults?.[0]?.tool_use_id).toBe('a')
    expect(rebuilt.every((m) => m.handle === undefined)).toBe(true)
    expect(out.filter((m) => messages.includes(m)).length).toBe(messages.length - 1)
  })
})

describe('message text', () => {
  const body = (n: number) => 'abcdefghij'.repeat(n / 10)

  test('assistant text is kept, abridged or stubbed by probability', async () => {
    const messages = [user('start'), assistant(body(1500)), user('ok'), assistant(body(1500) + '!'), user('ok'), assistant(body(1500) + '?'), user('ok'), ...tail()]
    const jev = fakeJev({ text_m1: 0.6, text_m3: 0.3, text_m5: 0.1 })
    const { messages: out, stats } = await compact(messages, jev.ask)
    expect(stats).toMatchObject({ textsKept: 1, textsAbridged: 1, textsStubbed: 1 })
    expect(out[1]).toBe(messages[1])
    const abridged = out[3]!.text
    expect(abridged.startsWith(body(1500).slice(0, 600))).toBe(true)
    expect(abridged.endsWith(('abcdefghij'.repeat(150) + '!').slice(-300))).toBe(true)
    expect(abridged).toContain('[… 601 chars omitted by jev-compaction …]'.replace('601', String(1501 - 900)))
    expect(out[5]!.text).toBe('[earlier assistant message omitted by jev-compaction: 1501 chars]')
    expect(out[5]!.role).toBe('assistant')
    expect(out.length).toBe(messages.length)
  })

  test('assistant text of 400 characters or less is not judged', async () => {
    const jev = fakeJev({}, 0)
    const messages = [user('start'), assistant(body(400)), user('ok'), ...tail()]
    const { messages: out } = await compact(messages, jev.ask)
    expect(jev.asked).toEqual([])
    expect(out).toEqual(messages)
  })

  test('user text is never stubbed and only abridged above 2000 characters', async () => {
    const jev = fakeJev({}, 0)
    // Add a newer plain user prompt so text_m4 is an older user message rather than the active prompt (ASTRA-18).
    const messages = [user('start'), assistant('ok'), user(body(2000)), assistant('ok'), user(body(3000)), user('latest prompt'), ...tail()]
    const { messages: out, stats } = await compact(messages, jev.ask)
    expect(jev.asked).toEqual(['text_m4'])
    expect(out[2]).toBe(messages[2])
    expect(stats).toMatchObject({ textsAbridged: 1, textsStubbed: 0 })
    const text = out[4]!.text
    expect(text.startsWith(body(3000).slice(0, 1200))).toBe(true)
    expect(text.endsWith(body(3000).slice(-600))).toBe(true)
    expect(text).toContain('[… 1200 chars omitted by jev-compaction …]')
    expect(text).not.toContain('earlier assistant message')
  })

  test('user text Jev wants kept stays whole', async () => {
    const messages = [user('start'), assistant('ok'), user(body(3000)), user('latest prompt'), ...tail()]
    const { messages: out } = await compact(messages, fakeJev({ text_m2: 0.7 }).ask)
    expect(out[2]).toBe(messages[2])
  })

  test('an assistant message with tool calls keeps its tool_use when the text is stubbed', async () => {
    const withCall = assistant(body(1000), { toolUses: [{ tool_use_id: 'x', tool: 'Bash', input: { command: 'ls' }, text: 'out' }] })
    const messages = [user('start'), withCall, user('', { toolResults: [{ tool_use_id: 'x', text: 'out', isError: false }] }), ...tail()]
    const { messages: out } = await compact(messages, fakeJev({ text_m1: 0.05, call_t1: 0.9, result_t1: 0.9 }).ask)
    expect(out[1]!.text).toContain('omitted by jev-compaction')
    expect(out[1]!.toolUses[0]).toBe(withCall.toolUses[0])
    expect(pairsIntact(out)).toBe(true)
  })

  test('a text whose message is no longer visible in the state is not judged', async () => {
    const messages = [user('start'), ...Array.from({ length: 40 }, (_, i) => [assistant(body(1000) + i), user('ok')]).flat(), ...tail()]
    const jev = fakeJev({}, 0)
    const { stats } = await compact(messages, jev.ask, { maxStateTokens: 1500, maxRequestTokens: 4000 })
    expect(stats.stateStage).not.toBe('full')
    expect(stats.textsStubbed).toBeLessThan(40)
  })
})

describe('score memory', () => {
  const messages = [user('start'), ...call('a', long(2000)), assistant(long(1000)), user('ok'), ...tail()]
  const input = { file_path: '/src/a.ts' }
  const goalHash = hash(goalFromMessages(messages))
  const memoryFor = (p: number): Scores => ({
    [callKey({ tool: 'Read', input }, goalHash)]: p,
    [resultKey({ tool: 'Read', input, resultChars: 2000, resultHash: hash(long(2000)), isError: false }, goalHash)]: p,
    [textKey('assistant', long(1000), goalHash)]: p,
  })

  test('scores far from the thresholds are reused without a request', async () => {
    const jev = fakeJev({}, 0.5)
    const { stats, messages: out } = await compact(messages, jev.ask, {}, memoryFor(0.95))
    expect(jev.requests()).toBe(0)
    expect(stats).toMatchObject({ reused: 3, requests: 0, toolsKept: 1, textsKept: 1 })
    expect(out).toEqual(messages)
  })

  test('a score within 0.15 of a threshold is asked again, and the fresh score is returned', async () => {
    const jev = fakeJev({ call_t1: 0.9, result_t1: 0.9, text_m3: 0.9 })
    const { scores } = await compact(messages, jev.ask, {}, memoryFor(0.4))
    expect(jev.asked.sort()).toEqual(['call_t1', 'result_t1', 'text_m3'])
    expect(Object.values(scores)).toEqual([0.9, 0.9, 0.9])
  })

  test('a score near the abridge threshold is re-asked for assistant text only', async () => {
    const jev = fakeJev({ text_m3: 0.9 })
    await compact(messages, jev.ask, {}, { ...memoryFor(0.95), [textKey('assistant', long(1000), goalHash)]: 0.3 })
    expect(jev.asked).toEqual(['text_m3'])
  })

  test('hash differs for different text', () => {
    expect(hash('a')).not.toBe(hash('b'))
    expect(callKey({ tool: 'Read', input: { a: 1, b: 2 } })).toBe(callKey({ tool: 'Read', input: { b: 2, a: 1 } }))
  })
})

describe('failure lines survive compaction', () => {
  const log = Array.from({ length: 600 }, (_, i) => `line ${i} ok`)
  log[300] = 'FAIL  tests/example.test.ts > adds > src/example.ts:88'
  const logText = log.join('\n')

  test('a truncated tool result keeps the FAIL line with one line of context, after the head and before the note', async () => {
    const messages = [user('start'), ...call('a', logText), ...tail()]
    const { messages: out } = await compact(messages, fakeJev({ call_t1: 0.9, result_t1: 0.1 }).ask)
    const text = out.flatMap((m) => m.toolResults ?? [])[0]!.text
    expect(text.startsWith(logText.slice(0, 300))).toBe(true)
    const fail = text.indexOf('FAIL  tests/example.test.ts > adds > src/example.ts:88')
    expect(fail).toBeGreaterThan(300)
    expect(text).toContain('line 299 ok\nFAIL  tests/example.test.ts > adds > src/example.ts:88\nline 301 ok')
    expect(text).toContain('line 301 ok')
    expect(text).not.toContain('line 302 ok')
    expect(fail).toBeLessThan(text.indexOf('[jev-compaction truncated'))
  })

  test('abridged assistant and user text keep failure lines in the omitted middle', async () => {
    const filler = (n: number) => Array.from({ length: n }, (_, i) => `row ${i} fine`).join('\n')
    const a = `${filler(100)}\nTypeError: cannot read x\n${filler(100)}`
    const u = `${filler(150)}\nexit code 2\n${filler(150)}`
    const messages = [user('start'), assistant(a), user('ok'), assistant('ok'), user(u), ...tail()]
    const { messages: out } = await compact(messages, fakeJev({ text_m1: 0.3, text_m4: 0.1 }).ask)
    expect(out[1]!.text).toContain('TypeError: cannot read x')
    expect(out[1]!.text.indexOf('TypeError')).toBeLessThan(out[1]!.text.indexOf('omitted by jev-compaction'))
    expect(out[4]!.text).toContain('exit code 2')
  })

  test('signal lines are capped at 1500 characters in original order', () => {
    const noisy = Array.from({ length: 400 }, (_, i) => `error number ${i}`).join('\n')
    const kept = signalLines(noisy)
    expect(kept.length).toBeLessThanOrEqual(1500)
    expect(kept.startsWith('error number 0\n')).toBe(true)
    expect(signalLines('all fine\nnothing here')).toBe('')
  })
})

describe('safety of the rebuild', () => {
  const body = (n: number) => 'abcdefghij'.repeat(n / 10)

  test('a truncated result leaves the assistant message with its echo untouched', async () => {
    const messages = [user('start'), ...call('a', long(2000)), ...tail()]
    const { messages: out } = await compact(messages, fakeJev({ call_t1: 0.9, result_t1: 0.1 }).ask)
    expect(out[1]).toBe(messages[1])
    expect(out[2]).not.toBe(messages[2])
  })

  test('calls of mutating tools are never dropped, only their results truncated', async () => {
    const mk = (id: string, tool: string): Message[] => [
      assistant('', { toolUses: [{ tool_use_id: id, tool, input: { path: id }, text: long(2000) }] }),
      user('', { toolResults: [{ tool_use_id: id, text: long(2000), isError: false }] }),
    ]
    const messages = [user('start'), ...mk('e', 'Edit'), ...mk('w', 'mcp__files__write_file'), ...mk('b', 'Bash'), ...mk('m', 'mcp__files__read_file'), ...tail()]
    const { messages: out, stats } = await compact(messages, fakeJev({}, 0).ask)
    const uses = out.flatMap((m) => m.toolUses.map((t) => t.tool_use_id))
    expect(uses).toEqual(['e', 'w'])
    expect(stats).toMatchObject({ callsDropped: 2, resultsTruncated: 2 })
    expect(out.flatMap((m) => m.toolResults ?? []).map((r) => r.tool_use_id)).toEqual(['e', 'w'])
    expect(out.some((m) => m.text === '[jev dropped 2 calls: Bash ×1, mcp__files__read_file ×1]')).toBe(true)
    expect(out.some((m) => m.text.includes('jev dropped Edit'))).toBe(false)
  })

  test('a message that holds non-text content is never rebuilt, and neither are its neighbours in the pair', async () => {
    const shot = assistant('', { toolUses: [{ tool_use_id: 'img', tool: 'Read', input: { f: 'shot.png' }, text: 'image' }, { tool_use_id: 'sh', tool: 'Bash', input: { command: 'ls' }, text: long(2000) }] })
    const both = user('', { handle: 'both', toolResults: [{ tool_use_id: 'img', text: 'image', isError: false }, { tool_use_id: 'sh', text: long(2000), isError: false }] })
    const messages = [user('start'), shot, both, ...call('x', long(2000)), ...tail()]
    const jev = fakeJev({}, 0)
    const { messages: out } = await compact(messages, jev.ask, {}, {}, { protect: { ids: new Set(['img']), indexes: new Set() } })
    expect(out[1]).toBe(shot)
    expect(out[2]).toBe(both)
    expect(jev.asked.sort()).toEqual(['call_t3', 'result_t3'])
    expect(out.flatMap((m) => m.toolResults ?? []).map((r) => r.tool_use_id)).toEqual(['img', 'sh'])
  })

  test('a user text message marked as holding media is not judged', async () => {
    const messages = [user('start'), assistant('ok'), user(body(3000)), ...tail()]
    const jev = fakeJev({}, 0)
    const { messages: out } = await compact(messages, jev.ask, {}, {}, { protect: { ids: new Set(), indexes: new Set([2]) } })
    expect(jev.asked).toEqual([])
    expect(out[2]).toBe(messages[2])
  })

  test('applying the same decisions twice changes nothing more', async () => {
    const messages = [user('start'), ...call('a', long(2000)), assistant(body(2000)), user('ok'), assistant(body(1500)), user(body(3000)), ...tail()]
    const tools = new Map<string, 'drop_result'>([['a', 'drop_result']])
    const texts = new Map<number, 'abridge' | 'stub'>([[3, 'abridge'], [5, 'stub'], [6, 'abridge']])
    const once = applyDecisions(messages, tools, texts, 300)
    const twice = applyDecisions(once, tools, texts, 300)
    expect(twice).toEqual(once)
    expect(twice.every((m, i) => m === once[i])).toBe(true)
    expect(once[3]?.text).toContain('jev-compaction')
  })

  test('already compacted items are not asked about again', async () => {
    const messages = [user('start'), ...call('a', long(2000)), assistant(body(2000)), user('ok'), ...tail()]
    const first = await compact(messages, fakeJev({ call_t1: 0.9, result_t1: 0.1, text_m3: 0.1 }).ask)
    const jev = fakeJev({}, 0)
    const second = await compact(first.messages, jev.ask)
    expect(jev.asked).toEqual([])
    expect(second.messages).toEqual(first.messages)
  })

  test('an abridge that cannot save space leaves the text and is not counted', async () => {
    const messages = [user('start'), assistant(body(1000)), user('ok'), ...tail()]
    const { messages: out, stats } = await compact(messages, fakeJev({ text_m1: 0.3 }).ask)
    expect(out[1]).toBe(messages[1])
    expect(stats).toMatchObject({ textsAbridged: 0, textsKept: 1 })
  })
})

describe('partial failures, pre-scoring and notes', () => {
  const body = (n: number) => 'abcdefghij'.repeat(n / 10)
  // Enough calls that the questions need several batches.
  const many = (n = 24) => [user('start'), ...Array.from({ length: n }, (_, i) => call(`k${i}`, long(2000, 'x'), { file_path: `/src/f${i}.ts` })).flat(), ...tail()]
  const small = { maxStateTokens: 4000, maxRequestTokens: 4500 }

  // Answers the first batch, fails the others.
  const flaky = (failFrom: number) => {
    let n = 0
    const ask: JevAsker = async (_s, questions) => {
      if (n++ >= failFrom) throw new Error('Jev request timed out after 8000 ms')
      return Object.fromEntries(Object.keys(questions).map((name) => [name, 0.05]))
    }
    return ask
  }

  test('a failed batch is left unscored while the answered ones count and their scores are returned', async () => {
    const messages = many()
    const { stats, scores, messages: out } = await compact(messages, flaky(1), small)
    expect(stats.requests).toBeGreaterThan(1)
    expect(stats.failed).toBeGreaterThan(0)
    expect(stats.abandoned).toBe(stats.failed)
    expect(Object.keys(scores).length).toBeGreaterThan(0)
    expect(stats.callsDropped).toBeGreaterThan(0)
    expect(stats.callsDropped).toBeLessThan(24)
    expect(pairsIntact(out)).toBe(true)
  })

  test('when every batch fails nothing was learned and compact throws', async () => {
    await expect(compact(many(), flaky(0), small)).rejects.toThrow(/timed out/)
  })

  test('the stop check abandons later rounds but never the first', async () => {
    const jev = fakeJev({}, 0.05)
    const { stats } = await compact(many(80), jev.ask, { ...small }, {}, { stop: () => true })
    expect(stats.requests).toBeGreaterThan(0)
    expect(stats.requests).toBeLessThanOrEqual(4)
    expect(stats.abandoned).toBeGreaterThan(0)
  })

  test('pre-scoring asks at most maxBatches, reuses every remembered score and changes nothing', async () => {
    const messages = many()
    const jev = fakeJev({}, 0.05)
    const first = await prescore(messages, jev.ask, small, {}, { maxBatches: 1 })
    expect(jev.requests()).toBe(1)
    expect(Object.keys(first.scores).length).toBeGreaterThan(0)
    expect(first.pending).toBeGreaterThan(0)
    const again = await prescore(messages, jev.ask, small, { ...first.scores }, { maxBatches: 1 })
    expect(Object.keys(again.scores).filter((k) => k in first.scores)).toEqual([])
    // a remembered score right at a threshold is not asked again by pre-scoring
    const keys = Object.keys(first.scores)
    const near = Object.fromEntries(keys.map((k) => [k, 0.5]))
    const before = jev.requests()
    await prescore(messages, jev.ask, small, { ...near, ...again.scores }, { maxBatches: 1 })
    expect(Object.keys((await prescore(messages, jev.ask, small, near, { maxBatches: 1 })).scores).filter((k) => keys.includes(k))).toEqual([])
    expect(jev.requests()).toBeGreaterThan(before)
  })

  test('a judgement with no request (maxBatches 0) of a history Jev could not take whole still answers, and asks nothing', async () => {
    const jev = fakeJev({}, 0.05)
    // the newest messages are pinned and long: the state cannot be made small enough for any request
    const heavy = [user('start'), ...many(6).slice(1, -6), ...Array.from({ length: 3 }, (_, i) => [assistant(`${i}`.repeat(5000)), user(`${i}`.repeat(5000))]).flat()]
    const tiny = { maxStateTokens: 40, maxRequestTokens: 100 }
    // the same call fails when it may ask: the history does not fit
    await expect(compact(heavy, jev.ask, tiny, {}, { reuseAll: true })).rejects.toThrow(/too large/)
    const { messages: out } = await compact(heavy, jev.ask, tiny, {}, { reuseAll: true, maxBatches: 0 })
    expect(out.length).toBe(heavy.length)
    expect(jev.requests()).toBe(0)
  })

  test('only the mod notes pin an item: a path that contains the name does not', async () => {
    const path = '/home/u/.worktrees/jev-compaction/src/a.ts'
    const messages = [user('start'), assistant(`I edited ${path} ` + body(1000)), user('ok'), ...call('p', `${path}\n` + long(2000), { file_path: path }), ...tail()]
    expect(collectTexts(messages, 6).map((t) => t.index)).toEqual([1])
    const jev = fakeJev({}, 0.05)
    await compact(messages, jev.ask)
    expect(jev.asked.sort()).toEqual(['call_t1', 'result_t1', 'text_m1'])
  })

  test('with media in a user message no user text is judged', async () => {
    const messages = [user('start'), assistant('ok'), user(body(3000)), assistant(body(1500)), ...tail()]
    const jev = fakeJev({}, 0)
    const { messages: out } = await compact(messages, jev.ask, {}, {}, { protect: { ids: new Set(), indexes: new Set(), noUserText: true } })
    expect(jev.asked).toEqual(['text_m3'])
    expect(out[2]).toBe(messages[2])
  })
})

describe('a history too big for one state', () => {
  test('the oldest part is judged and the newest unpinned part stays, instead of failing', async () => {
    const messages = [user('start'), ...Array.from({ length: 120 }, (_, i) => call(`k${i}`, long(300, 'x'), { file_path: `/src/${'long/'.repeat(8)}f${i}.ts` })).flat(), ...tail()]
    const states: string[] = []
    const jev = fakeJev({}, 0.05)
    const ask: JevAsker = (state, q) => {
      states.push(JSON.stringify(state))
      return jev.ask(state, q)
    }
    const { stats, messages: out } = await compact(messages, ask, { maxStateTokens: 2500, maxRequestTokens: 3200 })
    expect(stats.stateStage).toBe('newest old messages left out')
    expect(states.at(-1)).toMatch(/\[\d+ messages left out\]/)
    expect(states.at(-1)).not.toContain('the whole conversation')
    expect(stats.callsDropped).toBeGreaterThan(0)
    expect(stats.callsDropped).toBeLessThan(120)
    expect(out.flatMap((m) => m.toolResults ?? []).map((r) => r.tool_use_id).slice(-3)).toEqual(['k119', 'k118', 'k117'].reverse())
    expect(pairsIntact(out)).toBe(true)
  })
})

describe('text compression', () => {
  const SENTENCES = [
    'The loader reads the config file once at startup and keeps it in memory.',
    'I then compared the new schema with the old one for each table in turn.',
    'This is a good moment to say that the approach looks sound so far.',
    'The decision is to keep the cache key as it is, because the hash is stable.',
    'Next I walked through the handlers one by one to see how they react.',
    'Overall the design holds up well and little else needs to change here.',
    'The constraint is that the batch has to finish within twenty seconds.',
    'As a recap, we have now covered everything that came up so far today.',
    'The result is that the parser accepts both forms of the header line.',
    'The next step is to run the suite once more after the rename lands.',
  ]
  const long = () => `${SENTENCES.join(' ')}\nSee \`src/load.ts\` and ${'/etc/app/conf.d/main.toml'} for the details of the setup.`
  const named = (message: string, p: Record<number, number>, base = 0.9) =>
    Object.fromEntries([[message, 0.9], ...SENTENCES.map((_, i) => [`sent_${message.replace('text_', '')}_s${i}`, p[i] ?? base])])

  test('Jev drops the low-scoring sentences of an old assistant message, in groups per message, keeping atomic lines', async () => {
    const messages = [user('start'), assistant(long()), user('ok'), ...tail()]
    const jev = fakeJev(named('text_m1', { 2: 0.1, 4: 0.2, 7: 0.05 }))
    const { messages: out, stats } = await compact(messages, jev.ask)
    expect(jev.asked.filter((n) => n.startsWith('sent_m1_s'))).toEqual(SENTENCES.map((_, i) => `sent_m1_s${i}`))
    expect(stats).toMatchObject({ sentencesDropped: 3, requests: 2 })
    const text = out[1]!.text
    for (const i of [2, 4, 7]) expect(text).not.toContain(compressWords(SENTENCES[i]!))
    for (const i of [0, 1, 3, 5, 6, 8, 9]) expect(text).toContain(compressWords(SENTENCES[i]!))
    expect(text).toContain('`src/load.ts`')
    expect(text.match(/\[… 1 sentence omitted by jev-compaction …\]/g)?.length).toBe(3)
    expect(text.indexOf('[… 1')).toBeLessThan(text.indexOf(compressWords(SENTENCES[3]!)))
    expect(out.length).toBe(messages.length)
    expect(out[0]).toBe(messages[0])
  })

  test('never more than 70 percent of a message is dropped, the highest scorers stay', async () => {
    const messages = [user('start'), assistant(long()), user('ok'), ...tail()]
    const scores: Record<number, number> = {}
    SENTENCES.forEach((_, i) => (scores[i] = i / 100))
    const { messages: out, stats } = await compact(messages, fakeJev(named('text_m1', scores)).ask)
    // 11 sentences in all (the line with a path counts), floor(0.7 * 11) = 7
    expect(stats.sentencesDropped).toBe(7)
    const text = out[1]!.text
    for (const i of [0, 1, 2, 3, 4, 5, 6]) expect(text).not.toContain(compressWords(SENTENCES[i]!))
    for (const i of [7, 8, 9]) expect(text).toContain(compressWords(SENTENCES[i]!))
  })

  test('sentenceKeepThreshold and maxSentenceDropRatio are options', async () => {
    const messages = [user('start'), assistant(long()), user('ok'), ...tail()]
    const low = Object.fromEntries(SENTENCES.map((_, i) => [i, 0.3]))
    const strict = await compact(messages, fakeJev(named('text_m1', low)).ask, { sentenceKeepThreshold: 0.2 })
    expect(strict.stats.sentencesDropped).toBe(0)
    const capped = await compact(messages, fakeJev(named('text_m1', low)).ask, { maxSentenceDropRatio: 0.2 })
    expect(capped.stats.sentencesDropped).toBe(2)
  })

  test('messages Jev stubbed, short messages, pinned ones and user text get no sentence questions', async () => {
    const messages = [user('start'), assistant(long()), user('ok'), assistant(SENTENCES.slice(0, 5).join(' ')), user(long()), assistant(long()), ...tail()]
    const jev = fakeJev({ text_m1: 0.05, text_m3: 0.9, text_m4: 0.9 })
    const { messages: out } = await compact(messages, jev.ask)
    expect(out[1]!.text).toContain('earlier assistant message omitted')
    expect(jev.asked.filter((n) => n.startsWith('sent_')).every((n) => n.startsWith('sent_m5_'))).toBe(true)
    expect(jev.asked.some((n) => n.startsWith('sent_m5_'))).toBe(true)
    expect(out[4]!.text).toContain(SENTENCES[2]!)
  })

  test('a second compaction of the result changes nothing and asks no sentence question', async () => {
    const messages = [user('start'), assistant(long()), user('ok'), ...tail()]
    const first = await compact(messages, fakeJev(named('text_m1', { 2: 0.1 })).ask)
    const jev = fakeJev({}, 0)
    const second = await compact(first.messages, jev.ask)
    expect(second.messages).toEqual(first.messages)
    expect(jev.asked.some((n) => n.startsWith('sent_'))).toBe(false)
  })

  test('remembered sentence scores are reused without a request', async () => {
    const messages = [user('start'), assistant(long()), user('ok'), ...tail()]
    const first = await compact(messages, fakeJev(named('text_m1', { 2: 0.1 })).ask)
    const jev = fakeJev({}, 0)
    const again = await compact(messages, jev.ask, {}, first.scores)
    expect(jev.requests()).toBe(0)
    expect(again.messages).toEqual(first.messages)
  })

  test('old user text is returned as the same message object, so the host keeps its metadata', async () => {
    const prompt = 'Sure! Can you please just look at the broken build in the CI and let me know why it does not work in order to fix it?'
    const messages = [user('start'), assistant('ok'), user(prompt), assistant('done'), ...tail()]
    const jev = fakeJev({}, 0)
    const { messages: out, stats } = await compact(messages, jev.ask)
    expect(jev.asked).toEqual([])
    expect(out[2]).toBe(messages[2])
    expect(stats.wordCharsSaved).toBe(0)
  })

  test('word compression of old assistant text keeps the failure lines and cuts the padding', async () => {
    const text = 'Sure! Let me check the build output for you now.\nERROR: the module was not found in the path\nHope this helps!'
    const messages = [user('start'), assistant(text), user('ok'), ...tail()]
    const { messages: out } = await compact(messages, fakeJev({}).ask)
    expect(out[1]!.text).toBe('Sure! Let me check build output for you now.\nERROR: the module was not found in the path')
  })

  test('textCompression off leaves text and questions as before', async () => {
    const messages = [user('start'), assistant(long()), user('ok'), assistant('Sure! Let me check the build output for you now.'), user('ok'), ...tail()]
    const jev = fakeJev({}, 0.9)
    const { messages: out, stats } = await compact(messages, jev.ask, { textCompression: false })
    expect(jev.asked.some((n) => n.startsWith('sent_'))).toBe(false)
    expect(out).toEqual(messages)
    expect(stats).toMatchObject({ sentencesDropped: 0, wordCharsSaved: 0 })
  })

  test('pre-scoring scores sentences as well, and a later compaction reuses them', async () => {
    const messages = [user('start'), assistant(long()), user('ok'), ...tail()]
    const jev = fakeJev(named('text_m1', { 2: 0.1 }))
    const memory: Scores = {}
    for (let round = 0; round < 2; round++) {
      const { scores } = await prescore(messages, jev.ask, {}, memory, {})
      Object.assign(memory, scores)
    }
    expect(Object.keys(memory).length).toBe(1 + SENTENCES.length)
    const final = fakeJev({}, 0)
    const { stats } = await compact(messages, final.ask, {}, memory)
    expect(final.requests()).toBe(0)
    expect(stats.sentencesDropped).toBe(1)
  })

  test('word compression never changes a message in the pinned ends or under protection', async () => {
    const padded = 'Sure! Let me check the build output for you now.'
    const messages = [user(padded), assistant(padded), user('ok'), assistant(padded), user('x'), assistant(padded), user('y'), assistant(padded), user('z'), assistant(padded), user('w'), assistant(padded)]
    const { messages: out } = await compact(messages, fakeJev({}).ask, {}, {}, { protect: { ids: new Set(), indexes: new Set([1]), noUserText: true } })
    expect(out[0]).toBe(messages[0])
    expect(out[1]).toBe(messages[1])
    expect(out[3]!.text).toBe('Sure! Let me check build output for you now.')
    expect(out.slice(-6)).toEqual(messages.slice(-6))
  })
})

describe('text compression safety', () => {
  test('a user message whose text would compress to nothing is kept', async () => {
    const messages = [user('start'), assistant('ok'), user('Hope this helps!'), assistant('done'), ...tail()]
    const { messages: out } = await compact(messages, fakeJev({}).ask)
    expect(out.length).toBe(messages.length)
    expect(out[2]!.text).toBe('Hope this helps!')
  })

  test('the entry note does not pin a message: a compaction still judges it', async () => {
    const text = `[… 3 sentences cut on entry …] ${Array.from({ length: 12 }, (_, i) => `Step number ${i} of the plan reads the input and writes the matching output file.`).join(' ')}`
    const jev = fakeJev({}, 0.9)
    await compact([user('start'), assistant(text), user('ok'), ...tail()], jev.ask)
    expect(jev.asked).toContain('text_m1')
    expect(jev.asked.some((n) => n.startsWith('sent_m1_'))).toBe(true)
  })
})

describe('dropped-call notes', () => {
  const old = '[jev-compaction dropped Read call: {"file_path":"/a"}; re-run if needed]'
  const fresh = '[jev dropped Read: /a]'

  test('hasNote recognises the old and the new format', () => {
    expect(hasNote(old)).toBe(true)
    expect(hasNote(`text\n${fresh}`)).toBe(true)
    expect(hasNote('plain text')).toBe(false)
  })

  test('head: Bash command, other tool field, JSON fallback, whitespace, cap', () => {
    expect(noteHead('Bash', { command: 'ls\n  -la', description: 'x' })).toBe('ls -la')
    expect(noteHead('Grep', { pattern: 'foo', path: '/p' })).toBe('foo')
    expect(noteHead('Read', { file_path: '/src/a.ts' })).toBe('/src/a.ts')
    expect(noteHead('Other', { n: 1 })).toBe('{"n":1}')
    expect(noteHead('Bash', { command: 'a'.repeat(80) })).toBe('a'.repeat(80))
    expect(noteHead('Bash', { command: 'a'.repeat(81) })).toBe(`${'a'.repeat(80)}…`)
  })
})

describe('drop note collapsing', () => {
  const bash = (id: string, tool = 'Bash'): Message[] => [
    assistant('', { toolUses: [{ tool_use_id: id, tool, input: { command: `cmd ${id}` }, text: 'r' }] }),
    user('', { toolResults: [{ tool_use_id: id, text: 'r', isError: false }] }),
  ]
  const dropAll = (messages: Message[], ids: string[]) => {
    const counts = { truncated: 0, dropped: 0, abridged: 0, stubbed: 0 }
    const out = applyDecisions(messages, new Map(ids.map((id) => [id, 'drop_call' as const])), new Map(), 300, counts)
    return { out, counts }
  }

  test('a single drop keeps the one-call form', () => {
    const { out, counts } = dropAll([user('go'), ...bash('a')], ['a'])
    expect(out.map((m) => m.text)).toEqual(['go', '[jev dropped Bash: cmd a]'])
    expect(counts.dropped).toBe(1)
  })

  test('several drops in one message make one tallied note', () => {
    const calls = ['a', 'b', 'c'].map((id, i) => ({ tool_use_id: id, tool: i < 2 ? 'Bash' : 'Read', input: { command: id, file_path: id }, text: 'r' }))
    const m = assistant('', { toolUses: calls })
    const { out, counts } = dropAll([user('go'), m], ['a', 'b', 'c'])
    expect(out[1]?.text).toBe('[jev dropped 3 calls: Bash ×2, Read ×1]')
    expect(counts.dropped).toBe(3)
  })

  test('a run of note-only messages collapses into the first', () => {
    const messages = [user('go'), ...bash('a'), ...bash('b'), ...bash('c', 'Read'), assistant('done')]
    const { out, counts } = dropAll(messages, ['a', 'b', 'c'])
    expect(out.map((m) => m.text)).toEqual(['go', '[jev dropped 3 calls: Bash ×2, Read ×1]', 'done'])
    expect(counts.dropped).toBe(3)
  })

  test('a message with real text or a kept tool use breaks the run', () => {
    const messages = [user('go'), ...bash('a'), assistant('keep this'), ...bash('b'), ...bash('c'), ...bash('k'), user('end')]
    const { out } = dropAll(messages, ['a', 'b', 'c'])
    // OPUS-01: drop note between leading assistant text ('keep this') and following kept tool call ('k') is omitted so it never splits a multi-row assistant message.
    expect(out.map((m) => m.text)).toEqual(['go', '[jev dropped Bash: cmd a]', 'keep this', '', '', 'end'])
    expect(out[3]?.toolUses.length).toBe(1)
  })
})

describe('cuts never split a surrogate pair', () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
  test('abridgeText at every offset around the head and the tail', () => {
    for (let shift = -2; shift <= 2; shift++) {
      const text = `${'x'.repeat(398 + shift)}\u{1F600}${'y'.repeat(3000)}\u{1F600}\u{1F600}${'z'.repeat(148 + shift)}`
      expect(abridgeText(text, 400, 150)).not.toMatch(lone)
    }
  })
  test('the signal lines of the omitted middle never start or end inside a pair, at the head cut and at the tail cut', () => {
    // The pair sits on the head boundary and the signal line starts with it; the same at the tail boundary. Short filler lines keep the context small.
    const filler = `${'y'.repeat(40)}\n`.repeat(60)
    const headSide = `${'x'.repeat(399)}\u{1F600}Error: failed at the head\n${filler}${'z'.repeat(150)}`
    const tailSide = `${'x'.repeat(400)}\n${filler}Error: failed at the tail \u{1F600}${'z'.repeat(149)}`
    for (const text of [headSide, tailSide]) {
      const out = abridgeText(text, 400, 150)
      expect(out).toContain('Error: failed')
      expect(out).not.toMatch(lone)
    }
  })
  test('the signal lines of a truncated result never start inside a pair at the cut', () => {
    const body = `${'x'.repeat(299)}\u{1F600}Error: failed at the cut\n${'y'.repeat(600)}`
    const messages: Message[] = [
      { role: 'user', text: 'start', toolUses: [] },
      { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'c1', tool: 'Bash', input: { command: 'ls' }, text: body }] },
      { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'c1', text: body, isError: false }] },
    ]
    const out = applyDecisions(messages, new Map([['c1', 'drop_result' as const]]), new Map(), 300)
    const text = out.flatMap((m) => m.toolResults ?? []).map((r) => r.text).join('\n')
    expect(text).toContain('Error: failed at the cut')
    expect(text).not.toMatch(lone)
  })
  test('a truncated tool result, and the signal lines it keeps', () => {
    for (let shift = -2; shift <= 2; shift++) {
      const body = `${'x'.repeat(298 + shift)}\u{1F600}${'y'.repeat(400)}\nError: failed \u{1F600} here\n${'z'.repeat(400)}`
      const messages: Message[] = [
        { role: 'user', text: 'start', toolUses: [] },
        { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'c1', tool: 'Bash', input: { command: 'ls' }, text: body }] },
        { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'c1', text: body, isError: false }] },
      ]
      const out = applyDecisions(messages, new Map([['c1', 'drop_result' as const]]), new Map(), 300)
      for (const m of out) expect(JSON.stringify(m.toolResults ?? [])).not.toMatch(/\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])|(?<!\\ud[89ab][0-9a-f]{2})\\ud[c-f][0-9a-f]{2}/i)
    }
  })
})

describe('merging notes across short narration rows', () => {
  const bashCall = (id: string, tool = 'Bash'): Message[] => [
    assistant('', { toolUses: [{ tool_use_id: id, tool, input: { command: `cmd ${id}` }, text: 'r' }] }),
    user('', { toolResults: [{ tool_use_id: id, text: 'r', isError: false }] }),
  ]
  // 60 plain rows after the run, so the run sits outside the newest 50 messages.
  const rest = (): Message[] => Array.from({ length: 30 }, (_, i) => [assistant(`plain ${i}`), user(`ask ${i}`)]).flat()
  const run = (middle: Message[], ids: string[], narration: { maxChars: number } | null = { maxChars: 400 }, after: Message[] = rest()) => {
    const messages = [user('go'), ...middle, ...after]
    const counts: { truncated: number; dropped: number; abridged: number; stubbed: number; narrationsMerged?: number } = { truncated: 0, dropped: 0, abridged: 0, stubbed: 0 }
    const shrink = { words: false, skip: () => false, drops: new Map(), ...(narration ? { narration } : {}) }
    const tools = new Map(ids.map((id) => [id, 'drop_call' as const]))
    const out = applyDecisions(messages, tools, new Map(), 300, counts, shrink)
    return { out, counts, messages, tools, shrink }
  }
  // note, narration, note
  const sandwich = (narration: Message, tool = 'Bash') => [...bashCall('a'), narration, ...bashCall('b', tool)]
  const merged = (out: Message[]) => out.filter((m) => m.text.includes('short note'))

  test('the owner shape: 20 pairs of narration and one dropped Bash call make one note', () => {
    const middle = Array.from({ length: 20 }, (_, i) => [assistant(`I am checking step ${i}`), ...bashCall(`c${i}`)]).flat()
    const { out, counts } = run(middle, Array.from({ length: 20 }, (_, i) => `c${i}`))
    expect(out[1]?.text).toBe('I am checking step 0')
    expect(out[2]?.text).toBe('[jev dropped 20 calls: Bash ×20; 19 short notes omitted]')
    expect(out.slice(0, 3).length).toBe(3)
    expect(out.length).toBe(1 + 1 + 1 + 60)
    expect(counts.dropped).toBe(20)
    expect(counts.narrationsMerged).toBe(19)
  })

  test('a mixed run counts every tool', () => {
    const { out } = run(sandwich(assistant('looking at the next file'), 'Read'), ['a', 'b'])
    expect(out[1]?.text).toBe('[jev dropped 2 calls: Bash ×1, Read ×1; 1 short note omitted]')
  })

  test('without the narration option the rows stay as they are', () => {
    const { out } = run(sandwich(assistant('looking at the next file')), ['a', 'b'], null)
    expect(out.slice(1, 4).map((m) => m.text)).toEqual(['[jev dropped Bash: cmd a]', 'looking at the next file', '[jev dropped Bash: cmd b]'])
  })

  test('a narration row at either end of the run stays', () => {
    const middle = [assistant('first'), ...sandwich(assistant('middle')), assistant('last')]
    const { out } = run(middle, ['a', 'b'])
    expect(out.slice(1, 4).map((m) => m.text)).toEqual(['first', '[jev dropped 2 calls: Bash ×2; 1 short note omitted]', 'last'])
  })

  test('a run of one note-only message is not merged', () => {
    const { out } = run([...bashCall('a'), assistant('just text')], ['a'])
    expect(out.slice(1, 3).map((m) => m.text)).toEqual(['[jev dropped Bash: cmd a]', 'just text'])
  })

  // One test for each of the rules (a) to (f).
  test('(a) a row that keeps a tool call breaks the run', () => {
    const keeper = assistant('checking', { toolUses: [{ tool_use_id: 'k', tool: 'Read', input: { file_path: '/x' }, text: 'r' }] })
    const results = user('', { toolResults: [{ tool_use_id: 'k', text: 'r', isError: false }] })
    const { out } = run([...bashCall('a'), keeper, results, ...bashCall('b')], ['a', 'b'])
    expect(merged(out)).toEqual([])
    expect(out.some((m) => m.toolUses.length === 1)).toBe(true)
  })

  test('(a) a row whose own calls were all dropped counts as a short row and shares its tally', () => {
    const own = assistant('checking this', { toolUses: [{ tool_use_id: 'o', tool: 'Grep', input: { pattern: 'x' }, text: 'r' }] })
    const results = user('', { toolResults: [{ tool_use_id: 'o', text: 'r', isError: false }] })
    const { out } = run([...bashCall('a'), own, results, ...bashCall('b')], ['a', 'o', 'b'])
    expect(out[1]?.text).toBe('[jev dropped 3 calls: Bash ×2, Grep ×1; 1 short note omitted]')
  })

  test('(b) a row over narrationMaxChars stays and splits the run', () => {
    const { out } = run(sandwich(assistant('x'.repeat(401))), ['a', 'b'])
    expect(merged(out)).toEqual([])
    expect(run(sandwich(assistant('x'.repeat(400))), ['a', 'b']).out[1]?.text).toContain('1 short note omitted')
    expect(run(sandwich(assistant('x'.repeat(40))), ['a', 'b'], { maxChars: 30 }).out.length).toBe(1 + 3 + 60)
  })

  for (const [name, text] of [
    ['(c) failure words', 'the build failed with an error'],
    ['(d) a pull request URL', 'opened https://github.com/o/r/pull/12 for review'],
    ['(d) a question', 'Which file next?'],
    ['(d) an instruction', 'We never push to main'],
    ['(d) an instruction with do not', 'do not touch the lock file'],
  ] as const)
    test(`${name} keep the row`, () => {
      const { out } = run(sandwich(assistant(text)), ['a', 'b'])
      expect(merged(out)).toEqual([])
      expect(out.map((m) => m.text)).toContain(text)
    })

  test('(d) the path of an edited file keeps the row', () => {
    const edit = assistant('', { toolUses: [{ tool_use_id: 'e', tool: 'Edit', input: { file_path: '/src/app/main.ts' }, text: 'r' }] })
    const editResult = user('', { toolResults: [{ tool_use_id: 'e', text: 'r', isError: false }] })
    const { out } = run([...bashCall('a'), assistant('now changing /src/app/main.ts again'), ...bashCall('b'), edit, editResult], ['a', 'b'])
    expect(merged(out)).toEqual([])
    expect(out.map((m) => m.text)).toContain('now changing /src/app/main.ts again')
  })

  test('(e) pinned and recent rows stay, and so do user rows', () => {
    const pinned = run(sandwich(assistant('pinned row')), ['a', 'b'])
    const skipAll = applyDecisions(pinned.messages, pinned.tools, new Map(), 300, undefined, { ...pinned.shrink, skip: (i: number) => i === 3, narration: { maxChars: 400 } })
    expect(merged(skipAll)).toEqual([])
    const recent = run(sandwich(assistant('recent row')), ['a', 'b'], { maxChars: 400 }, rest().slice(0, 40))
    expect(merged(recent.out)).toEqual([])
    const asUser = run(sandwich(user('user words')), ['a', 'b'])
    expect(merged(asUser.out)).toEqual([])
    expect(asUser.out.map((m) => m.text)).toContain('user words')
  })

  test('(e) the newest 50 messages are the boundary: index len-51 folds, index len-50 stays', () => {
    const tail = (n: number): Message[] => Array.from({ length: n }, (_, i) => user(`later ${i}`))
    // The narration row sits at index 3, so the length decides how far it is from the end.
    const old = run(sandwich(assistant('older row')), ['a', 'b'], { maxChars: 400 }, tail(48))
    expect(old.messages.length - 3).toBe(51)
    expect(merged(old.out).length).toBe(1)
    const edge = run(sandwich(assistant('edge row')), ['a', 'b'], { maxChars: 400 }, tail(47))
    expect(edge.messages.length - 3).toBe(50)
    expect(merged(edge.out)).toEqual([])
    expect(edge.out.map((m) => m.text)).toContain('edge row')
  })

  test('narrationMaxChars is limited to 2000', () => {
    expect(resolveOptions({ narrationMaxChars: 1_000_000 }).narrationMaxChars).toBe(2000)
    expect(resolveOptions({ narrationMaxChars: 2000 }).narrationMaxChars).toBe(2000)
    expect(resolveOptions({ narrationMaxChars: 150 }).narrationMaxChars).toBe(150)
    expect(resolveOptions({}).narrationMaxChars).toBe(400)
  })

  test('(f) a row already marked by a jev note stays', () => {
    const { out } = run(sandwich(assistant('[… 40 sentences omitted by jev-compaction …]')), ['a', 'b'])
    expect(merged(out)).toEqual([])
  })

  test('the verification gate still holds: PR URLs, newest questions, pairs and the first message survive', () => {
    const middle = [
      assistant('opened https://github.com/o/r/pull/7'),
      ...Array.from({ length: 5 }, (_, i) => [assistant(`step ${i}`), ...bashCall(`c${i}`)]).flat(),
    ]
    const after = [...rest(), assistant('Shall I deploy now?'), user('wait')]
    const { out, messages } = run(middle, ['c0', 'c1', 'c2', 'c3', 'c4'], { maxChars: 400 }, after)
    expect(out[0]).toBe(messages[0])
    expect(out.map((m) => m.text).join('\n')).toContain('https://github.com/o/r/pull/7')
    expect(out.slice(-2).map((m) => m.text)).toEqual(['Shall I deploy now?', 'wait'])
    expect(pairsIntact(out)).toBe(true)
    expect(merged(out).length).toBe(1)
  })

  test('running the fold twice changes nothing more', () => {
    const middle = Array.from({ length: 6 }, (_, i) => [assistant(`checking ${i}`), ...bashCall(`c${i}`)]).flat()
    const first = run(middle, Array.from({ length: 6 }, (_, i) => `c${i}`))
    const again = applyDecisions(first.out, new Map(), new Map(), 300, undefined, first.shrink)
    expect(again.map((m) => m.text)).toEqual(first.out.map((m) => m.text))
  })

  test('the folded note is still protected from later cuts and recognised as a mod note', () => {
    const note = '[jev dropped 20 calls: Bash ×20; 19 short notes omitted]'
    expect(hasNote(note)).toBe(true)
    expect(compressWords(`Done. ${note} Next.`)).toContain(note)
  })
})

describe('folding rows that carry narration and a dropped call', () => {
  // One assistant row: narration text and one call, then the result row.
  const pair = (text: string, id: string, tool = 'Bash'): Message[] => [
    assistant(text, { toolUses: [{ tool_use_id: id, tool, input: { command: `cmd ${id}` }, text: 'r' }] }),
    user('', { toolResults: [{ tool_use_id: id, text: 'r', isError: false }] }),
  ]
  const rest = (): Message[] => Array.from({ length: 30 }, (_, i) => [assistant(`plain ${i}`), user(`ask ${i}`)]).flat()
  const run = (middle: Message[], ids: string[], narration: { maxChars: number } | null = { maxChars: 400 }, after: Message[] = rest()) => {
    const messages = [user('go'), ...middle, ...after]
    const counts: { truncated: number; dropped: number; abridged: number; stubbed: number; narrationsMerged?: number } = { truncated: 0, dropped: 0, abridged: 0, stubbed: 0 }
    const shrink = { words: false, skip: () => false, drops: new Map(), ...(narration ? { narration } : {}) }
    const tools = new Map(ids.map((id) => [id, 'drop_call' as const]))
    const out = applyDecisions(messages, tools, new Map(), 300, counts, shrink)
    return { out, counts, messages, tools, shrink }
  }
  const texts = (out: Message[], from: number, to: number) => out.filter((m) => m.role === 'assistant').slice(from, to).map((m) => m.text)
  // A, X, C, D: X carries the text under test. A and X stay apart, C and D fold into one note.
  const withText = (text: string) => [...pair('first step', 'a'), ...pair(text, 'x'), ...pair('third step', 'c'), ...pair('fourth step', 'd')]
  const ids = ['a', 'x', 'c', 'd']

  test('the owner shape: 20 rows of narration plus one dropped Bash call make one note', () => {
    const middle = Array.from({ length: 20 }, (_, i) => pair(`I am checking step ${i}`, `c${i}`)).flat()
    const { out, counts } = run(middle, Array.from({ length: 20 }, (_, i) => `c${i}`))
    expect(out[1]?.text).toBe('I am checking step 0\n[jev dropped 20 calls: Bash ×20; 19 short notes omitted]')
    expect(out.length).toBe(1 + 1 + 60)
    expect(out.some((m) => m.text.includes('I am checking step 1'))).toBe(false)
    expect(counts.dropped).toBe(20)
    expect(counts.narrationsMerged).toBe(19)
  })

  test('a mixed run counts every tool', () => {
    const { out } = run([...pair('one', 'a'), ...pair('two', 'b', 'Read'), ...pair('three', 'c', 'Grep')], ['a', 'b', 'c'])
    expect(out[1]?.text).toBe('one\n[jev dropped 3 calls: Bash ×1, Read ×1, Grep ×1; 2 short notes omitted]')
  })

  test('the first row of a run keeps its own narration, as a narration row at the start does', () => {
    const { out } = run([...pair('first words', 'a'), ...pair('second words', 'b')], ['a', 'b'])
    expect(out[1]?.text).toBe('first words\n[jev dropped 2 calls: Bash ×2; 1 short note omitted]')
  })

  test('note-only rows, narration rows and text-plus-call rows fold together', () => {
    const { out, counts } = run([...pair('', 'a'), assistant('plain words'), ...pair('call words', 'b'), ...pair('', 'c')], ['a', 'b', 'c'])
    expect(out[1]?.text).toBe('[jev dropped 3 calls: Bash ×3; 2 short notes omitted]')
    expect(counts.narrationsMerged).toBe(2)
  })

  test('without the narration option each row keeps its text and its own note', () => {
    const { out } = run([...pair('first words', 'a'), ...pair('second words', 'b')], ['a', 'b'], null)
    expect(out.slice(1, 3).map((m) => m.text)).toEqual(['first words\n[jev dropped Bash: cmd a]', 'second words\n[jev dropped Bash: cmd b]'])
  })

  for (const [name, text] of [
    ['a failure word', 'the build failed with an error'],
    ['a pull request URL', 'opened https://github.com/o/r/pull/12 for review'],
    ['a question', 'Which file next?'],
    ['an instruction word', 'We never push to main'],
    ['do not', 'do not touch the lock file'],
  ] as const)
    test(`${name} keeps the row and breaks the run`, () => {
      const { out } = run(withText(text), ids)
      expect(texts(out, 0, 3)).toEqual([
        'first step\n[jev dropped Bash: cmd a]',
        `${text}\n[jev dropped Bash: cmd x]`,
        'third step\n[jev dropped 2 calls: Bash ×2; 1 short note omitted]',
      ])
    })

  test('the path of an edited file keeps the row', () => {
    const edit = assistant('', { toolUses: [{ tool_use_id: 'e', tool: 'Edit', input: { file_path: '/src/app/main.ts' }, text: 'r' }] })
    const editResult = user('', { toolResults: [{ tool_use_id: 'e', text: 'r', isError: false }] })
    const { out } = run([...withText('now changing /src/app/main.ts again'), edit, editResult], ids)
    expect(out.map((m) => m.text)).toContain('now changing /src/app/main.ts again\n[jev dropped Bash: cmd x]')
  })

  test('a row over narrationMaxChars keeps its text and breaks the run', () => {
    const over = 'x'.repeat(401)
    const { out } = run(withText(over), ids)
    expect(out.map((m) => m.text)).toContain(`${over}\n[jev dropped Bash: cmd x]`)
    expect(run(withText('x'.repeat(400)), ids).out[1]?.text).toContain('3 short notes omitted')
  })

  test('the newest 50 messages are the boundary: index len-51 folds, index len-50 stays', () => {
    const tail = (n: number): Message[] => Array.from({ length: n }, (_, i) => user(`later ${i}`))
    // The row under test sits at index 4 (go, a, result, x, result): its index is 3.
    const old = run([...pair('first step', 'a'), ...pair('older row', 'x')], ['a', 'x'], { maxChars: 400 }, tail(49))
    expect(old.messages.length - 3).toBe(51)
    expect(old.out[1]?.text).toBe('first step\n[jev dropped 2 calls: Bash ×2; 1 short note omitted]')
    const edge = run([...pair('first step', 'a'), ...pair('edge row', 'x')], ['a', 'x'], { maxChars: 400 }, tail(48))
    expect(edge.messages.length - 3).toBe(50)
    expect(edge.out.slice(1, 3).map((m) => m.text)).toEqual(['first step\n[jev dropped Bash: cmd a]', 'edge row\n[jev dropped Bash: cmd x]'])
  })

  test('a row that keeps a tool use breaks the run', () => {
    const keeper = assistant('checking', {
      toolUses: [
        { tool_use_id: 'x', tool: 'Bash', input: { command: 'cmd x' }, text: 'r' },
        { tool_use_id: 'k', tool: 'Read', input: { file_path: '/x' }, text: 'r' },
      ],
    })
    const results = user('', { toolResults: [{ tool_use_id: 'x', text: 'r', isError: false }, { tool_use_id: 'k', text: 'r', isError: false }] })
    const { out } = run([...pair('first step', 'a'), keeper, results, ...pair('third step', 'c'), ...pair('fourth step', 'd')], ['a', 'x', 'c', 'd'])
    // OPUS-01: 'x' shares a parallel batch with kept 'k', so 'x' stays as a tool use (downgraded to drop_result) instead of writing a drop note.
    expect(texts(out, 0, 3)).toEqual(['first step\n[jev dropped Bash: cmd a]', 'checking', 'third step\n[jev dropped 2 calls: Bash ×2; 1 short note omitted]'])
    expect(out[2]?.toolUses.length).toBe(2)
  })

  test('a mutating call is never dropped, so its row breaks the run', () => {
    const edit = assistant('editing now', { toolUses: [{ tool_use_id: 'e', tool: 'Edit', input: { file_path: '/src/z.ts' }, text: 'r' }] })
    const editResult = user('', { toolResults: [{ tool_use_id: 'e', text: 'r', isError: false }] })
    const { out } = run([...pair('first step', 'a'), edit, editResult, ...pair('third step', 'c'), ...pair('fourth step', 'd')], ['a', 'c', 'd'])
    expect(texts(out, 0, 3)).toEqual(['first step\n[jev dropped Bash: cmd a]', 'editing now', 'third step\n[jev dropped 2 calls: Bash ×2; 1 short note omitted]'])
    expect(out[2]?.toolUses[0]?.tool).toBe('Edit')
  })

  test('running the fold twice changes nothing more', () => {
    const middle = Array.from({ length: 6 }, (_, i) => pair(`checking ${i}`, `c${i}`)).flat()
    const first = run(middle, Array.from({ length: 6 }, (_, i) => `c${i}`))
    const again = applyDecisions(first.out, new Map(), new Map(), 300, undefined, first.shrink)
    expect(again.map((m) => m.text)).toEqual(first.out.map((m) => m.text))
    expect(first.out[1]?.text).toBe('checking 0\n[jev dropped 6 calls: Bash ×6; 5 short notes omitted]')
  })

  test('the verification gate still holds: PR URLs, newest questions, pairs and the first message survive', () => {
    const middle = [...pair('opened https://github.com/o/r/pull/7', 'p'), ...Array.from({ length: 5 }, (_, i) => pair(`step ${i}`, `c${i}`)).flat()]
    const after = [...rest(), assistant('Shall I deploy now?'), user('wait')]
    const { out, messages } = run(middle, ['p', 'c0', 'c1', 'c2', 'c3', 'c4'], { maxChars: 400 }, after)
    expect(out[0]).toBe(messages[0])
    expect(out.map((m) => m.text).join('\n')).toContain('https://github.com/o/r/pull/7')
    expect(out.slice(-2).map((m) => m.text)).toEqual(['Shall I deploy now?', 'wait'])
    expect(pairsIntact(out)).toBe(true)
    expect(out.filter((m) => m.text.includes('short note')).length).toBe(1)
  })
})

describe('a row marked in the same pass is never folded', () => {
  const bashCall = (id: string): Message[] => [
    assistant('', { toolUses: [{ tool_use_id: id, tool: 'Bash', input: { command: `cmd ${id}` }, text: 'r' }] }),
    user('', { toolResults: [{ tool_use_id: id, text: 'r', isError: false }] }),
  ]
  const rest = (): Message[] => Array.from({ length: 30 }, (_, i) => [assistant(`plain ${i}`), user(`ask ${i}`)]).flat()
  // An abridge only shortens text above 1100 characters, so that row is longer.
  for (const [action, size] of [['stub', 660], ['abridge', 1300]] as const)
    test(`a ${size}-character clean row set to ${action} stays out of the fold`, () => {
      const row = 'a'.repeat(size)
      const messages = [user('go'), ...bashCall('a'), assistant(row), ...bashCall('b'), ...rest()]
      const counts: { truncated: number; dropped: number; abridged: number; stubbed: number; narrationsMerged?: number } = { truncated: 0, dropped: 0, abridged: 0, stubbed: 0 }
      const tools = new Map([['a', 'drop_call' as const], ['b', 'drop_call' as const]])
      const shrink = { words: false, skip: () => false, drops: new Map(), narration: { maxChars: 2000 } }
      const out = applyDecisions(messages, tools, new Map([[3, action]]), 300, counts, shrink)
      expect(out.some((m) => m.text.includes('short note'))).toBe(false)
      const rows = out.filter((m) => m.role === 'assistant').slice(0, 3).map((m) => m.text)
      expect(rows[0]).toBe('[jev dropped Bash: cmd a]')
      expect(rows[1]).not.toContain('[jev dropped')
      expect(rows[2]).toBe('[jev dropped Bash: cmd b]')
      expect(counts.narrationsMerged ?? 0).toBe(0)
      expect(counts.stubbed + counts.abridged).toBe(1)
    })
})

describe('loaded skill protection', () => {
  const toolPair = (id: string, tool: string, input: Record<string, unknown>, resultText: string): Message[] => [
    assistant('', { handle: `a-${id}`, toolUses: [{ tool_use_id: id, tool, input, text: resultText }] }),
    user('', { handle: `u-${id}`, toolResults: [{ tool_use_id: id, text: resultText, isError: false }] }),
  ]

  test('Skill tool call and its paired tool_result are never dropped or truncated while ordinary Read calls still compact', async () => {
    const skillBody = long(2000, 's')
    const normalBody = long(2000, 'n')
    const messages = [
      user('start'),
      ...toolPair('sk', 'Skill', { skill: 'momento-openui' }, skillBody),
      ...toolPair('rd', 'Read', { file_path: '/src/app.ts' }, normalBody),
      ...tail(),
    ]
    const jev = fakeJev({}, 0)
    const { messages: out, stats } = await compact(messages, jev.ask)
    expect(jev.asked).toEqual(['call_t2', 'result_t2'])
    expect(stats.callsDropped).toBe(1)
    expect(pairsIntact(out)).toBe(true)
    expect(out.find((m) => m.handle === 'a-sk')).toBe(messages[1])
    expect(out.find((m) => m.handle === 'u-sk')).toBe(messages[2])
    expect(out.flatMap((m) => m.toolResults ?? []).find((r) => r.tool_use_id === 'sk')?.text).toBe(skillBody)
    expect(out.flatMap((m) => m.toolUses).some((t) => t.tool_use_id === 'rd')).toBe(false)
  })

  test('parallel Skill and ordinary Read in the same turn protect only the Skill pair', async () => {
    const skillBody = long(2000, 's')
    const normalBody = long(2000, 'n')
    const messages = [
      user('start'),
      assistant('', {
        handle: 'a-mix',
        toolUses: [
          { tool_use_id: 'sk', tool: 'Skill', input: { skill: 'inbox' }, text: skillBody },
          { tool_use_id: 'rd', tool: 'Read', input: { file_path: '/src/plain.ts' }, text: normalBody },
        ],
      }),
      user('', {
        handle: 'u-mix',
        toolResults: [
          { tool_use_id: 'sk', text: skillBody, isError: false },
          { tool_use_id: 'rd', text: normalBody, isError: false },
        ],
      }),
      ...tail(),
    ]
    const jev = fakeJev({}, 0)
    const { messages: out } = await compact(messages, jev.ask)
    expect(jev.asked).toEqual(['call_t2', 'result_t2'])
    expect(pairsIntact(out)).toBe(true)
    // OPUS-01: because 'sk' stays in the parallel batch, 'rd' is downgraded to drop_result so no drop note breaks the batch.
    expect(out.flatMap((m) => m.toolUses).map((t) => t.tool_use_id)).toEqual(['sk', 'rd'])
    expect(out.flatMap((m) => m.toolResults ?? []).map((r) => r.tool_use_id)).toEqual(['sk', 'rd'])
    expect(out.flatMap((m) => m.toolResults ?? []).find((r) => r.tool_use_id === 'sk')?.text).toBe(skillBody)
    expect(out.flatMap((m) => m.toolResults ?? []).find((r) => r.tool_use_id === 'rd')?.text).toContain('jev-compaction truncated')
    expect(out[1]).toBe(messages[1])
  })

  test('Read and file-read calls targeting SKILL.md are protected while non-skill reads remain compactable', async () => {
    expect(isSkillCall('Read', { file_path: '/home/u/.claude/skills/inbox/SKILL.md' })).toBe(true)
    expect(isSkillCall('Read', { file_path: 'C:\\skills\\inbox\\SKILL.md' })).toBe(true)
    expect(isSkillCall('Read', { file_path: 'SKILL.md' })).toBe(true)
    expect(isSkillCall('read_file', { Path: '/skills/a/SKILL.md' })).toBe(true)
    expect(isSkillCall('ReadFile', { path: 'skills/a/SKILL.md' })).toBe(true)
    expect(isSkillCall('view_file', { filePath: '/skills/a/SKILL.md' })).toBe(true)
    expect(isSkillCall('Read', { file_path: '/src/index.ts' })).toBe(false)
    expect(isSkillCall('Read', { file_path: '/docs/NOT_SKILL.md' })).toBe(false)
    expect(isSkillCall('Read', { file_path: '/skills/SKILL.md.bak' })).toBe(false)
    expect(isSkillCall('Bash', { command: 'cat SKILL.md' })).toBe(false)

    const body = long(2000, 'k')
    const messages = [
      user('start'),
      ...toolPair('unix', 'Read', { file_path: '/skills/inbox/SKILL.md' }, body),
      ...toolPair('win', 'Read', { file_path: 'C:\\skills\\inbox\\SKILL.md' }, body),
      ...toolPair('bare', 'read_file', { Path: 'SKILL.md' }, body),
      ...toolPair('other', 'Read', { file_path: '/docs/NOT_SKILL.md' }, long(2000, 'o')),
      ...tail(),
    ]
    const jev = fakeJev({}, 0)
    const { messages: out } = await compact(messages, jev.ask)
    expect(jev.asked).toEqual(['call_t4', 'result_t4'])
    expect(pairsIntact(out)).toBe(true)
    expect(out.flatMap((m) => m.toolUses).map((t) => t.tool_use_id)).toEqual(['unix', 'win', 'bare'])
    expect(out.flatMap((m) => m.toolResults ?? []).every((r) => r.text === body)).toBe(true)
  })

  test('MCP-prefixed file-read calls targeting SKILL.md are protected while non-skill reads remain compactable', async () => {
    expect(isSkillCall('mcp__files__read_file', { path: '/abs/skills/inbox/SKILL.md' })).toBe(true)
    expect(isSkillCall('mcp__fs__read_text_file', { filepath: '/abs/skills/inbox/SKILL.md' })).toBe(true)
    expect(isSkillCall('mcp__github__get_file_contents', { target_file: 'skills/inbox/SKILL.md' })).toBe(true)
    expect(isSkillCall('mcp__files__read_file', { path: '/abs/README.md' })).toBe(false)

    const skillBody = long(2000, 's')
    const readmeBody = long(2000, 'r')
    const messages = [
      user('start'),
      ...toolPair('mcp-skill', 'mcp__files__read_file', { path: '/abs/skills/inbox/SKILL.md' }, skillBody),
      ...toolPair('mcp-readme', 'mcp__files__read_file', { path: '/abs/README.md' }, readmeBody),
      ...tail(),
    ]
    const jev = fakeJev({}, 0)
    const { messages: out } = await compact(messages, jev.ask)
    expect(jev.asked).toEqual(['call_t2', 'result_t2'])
    expect(pairsIntact(out)).toBe(true)
    expect(out.flatMap((m) => m.toolUses).map((t) => t.tool_use_id)).toEqual(['mcp-skill'])
    expect(out.flatMap((m) => m.toolResults ?? []).map((r) => r.tool_use_id)).toEqual(['mcp-skill'])
    expect(out.flatMap((m) => m.toolResults ?? [])[0]?.text).toBe(skillBody)
  })

  test('messages with <pinned_skill or <reloaded_skill markers are protected from abridging, stubbing and word compression', async () => {
    expect(hasSkillMarker('<pinned_skill name="inbox">rules</pinned_skill>')).toBe(true)
    expect(hasSkillMarker('<reloaded_skill name="momento-openui">rules</reloaded_skill>')).toBe(true)
    expect(hasSkillMarker('ordinary message')).toBe(false)

    const pinnedUser = `<pinned_skill name="inbox">\n${long(2500, 'p')}\n</pinned_skill>`
    const reloadedAssistant = `Great question! It is worth noting that <reloaded_skill name="momento-openui">\n${long(1500, 'r')}\n</reloaded_skill>`
    const ordinaryUser = long(2500, 'u')
    const ordinaryAssistant = long(1500, 'a')
    const messages = [
      user('start'),
      user(pinnedUser, { handle: 'u-pin' }),
      assistant(reloadedAssistant, { handle: 'a-rel' }),
      user(ordinaryUser, { handle: 'u-ord' }),
      assistant(ordinaryAssistant, { handle: 'a-ord' }),
      ...tail(),
    ]
    expect(collectTexts(messages, 6).map((t) => t.index)).toEqual([3, 4])
    const jev = fakeJev({}, 0)
    const { messages: out } = await compact(messages, jev.ask)
    expect(jev.asked).toEqual(['text_m3', 'text_m4'])
    expect(out[1]).toBe(messages[1])
    expect(out[1]?.text).toBe(pinnedUser)
    expect(out[2]).toBe(messages[2])
    expect(out[2]?.text).toBe(reloadedAssistant)
    expect(out[3]?.text).toContain('omitted by jev-compaction')
    expect(out[4]?.text).toContain('earlier assistant message omitted by jev-compaction')
  })

  test('a tool_result carrying <pinned_skill or <reloaded_skill pins its paired tool call', () => {
    const messages = [
      user('start'),
      ...toolPair('m1', 'Bash', { command: 'echo skill' }, '<reloaded_skill name="x">instructions</reloaded_skill>'),
      ...toolPair('m2', 'Bash', { command: 'echo plain' }, 'plain output'),
      ...tail(),
    ]
    const calls = collectToolCalls(messages, 6)
    expect(calls.map((c) => ({ id: c.tool_use_id, pinned: c.pinned }))).toEqual([
      { id: 'm1', pinned: true },
      { id: 'm2', pinned: false },
    ])
  })

  test('STATE_CONTEXT tells Jev that loaded skill instructions are load-bearing state', () => {
    expect(STATE_CONTEXT.toLowerCase()).toContain('loaded skill instructions')
    expect(STATE_CONTEXT.toLowerCase()).toContain('load-bearing state')
  })
})

const pairsAdjacent = (messages: readonly Message[]) => {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!
    if (m.toolUses.length === 0) continue
    const useIds = m.toolUses.map((t) => t.tool_use_id)
    const next = messages[i + 1]
    if (!next || next.role !== 'user') return false
    const resIds = new Set((next.toolResults ?? []).map((r) => r.tool_use_id))
    if (!useIds.every((id) => resIds.has(id))) return false
  }
  return true
}

describe('OPUS-01: parallel tool_use batches stay intact and adjacent', () => {
  test('mixed kept and dropped calls in a parallel batch downgrade drop_call to drop_result and preserve handle and adjacency', async () => {
    const resA = long(2000, 'a')
    const resB = long(2000, 'b')
    const resC = long(2000, 'c')
    const batch = assistant('', {
      handle: 'a-batch',
      toolUses: [
        { tool_use_id: 'p1', tool: 'Bash', input: { command: 'echo 1' }, text: resA },
        { tool_use_id: 'p2', tool: 'Bash', input: { command: 'echo 2' }, text: resB },
        { tool_use_id: 'p3', tool: 'Bash', input: { command: 'echo 3' }, text: resC },
      ],
    })
    const results = user('', {
      handle: 'u-batch',
      toolResults: [
        { tool_use_id: 'p1', text: resA, isError: false },
        { tool_use_id: 'p2', text: resB, isError: false },
        { tool_use_id: 'p3', text: resC, isError: false },
      ],
    })
    const messages = [user('start'), batch, results, ...tail()]
    const jev = fakeJev({ call_t1: 0.9, result_t1: 0.9, call_t2: 0.1, result_t2: 0.1, call_t3: 0.1, result_t3: 0.1 })
    const { messages: out, stats } = await compact(messages, jev.ask)
    expect(pairsIntact(out)).toBe(true)
    expect(pairsAdjacent(out)).toBe(true)
    expect(out[1]).toBe(batch)
    expect(out[1]?.handle).toBe('a-batch')
    expect(out[1]?.toolUses.map((t) => t.tool_use_id)).toEqual(['p1', 'p2', 'p3'])
    expect(out.some((m) => m.text.includes('jev dropped'))).toBe(false)
    expect(stats).toMatchObject({ toolsKept: 1, resultsTruncated: 2, callsDropped: 0 })
    const outRes = out[2]?.toolResults ?? []
    expect(outRes.map((r) => r.tool_use_id)).toEqual(['p1', 'p2', 'p3'])
    expect(outRes[0]?.text).toBe(resA)
    expect(outRes[1]?.text).toContain('jev-compaction truncated')
    expect(outRes[2]?.text).toContain('jev-compaction truncated')
  })

  test('applyDecisions directly downgrades partial batch drop_call to drop_result', () => {
    const batch = assistant('', {
      handle: 'a-dir',
      toolUses: [
        { tool_use_id: 'k', tool: 'Bash', input: { command: 'keep' }, text: long(1000) },
        { tool_use_id: 'd', tool: 'Bash', input: { command: 'drop' }, text: long(1000) },
      ],
    })
    const results = user('', {
      handle: 'u-dir',
      toolResults: [
        { tool_use_id: 'k', text: long(1000), isError: false },
        { tool_use_id: 'd', text: long(1000), isError: false },
      ],
    })
    const tools = new Map<'k' | 'd', 'drop_call'>([['d', 'drop_call']])
    const out = applyDecisions([user('go'), batch, results], tools, new Map(), 300)
    expect(pairsAdjacent(out)).toBe(true)
    expect(out[1]).toBe(batch)
    expect(out[2]?.toolResults?.map((r) => r.tool_use_id)).toEqual(['k', 'd'])
    expect(out[2]?.toolResults?.[1]?.text).toContain('jev-compaction truncated')
    expect(out.some((m) => m.text.includes('jev dropped'))).toBe(false)
    expect(downgradePartialBatches([user('go'), batch, results], tools).get('d')).toBe('drop_result')
  })

  test('an all-dropped parallel batch drops cleanly as one unit', async () => {
    const resA = long(2000, 'a')
    const resB = long(2000, 'b')
    const batch = assistant('', {
      toolUses: [
        { tool_use_id: 'p1', tool: 'Bash', input: { command: 'echo 1' }, text: resA },
        { tool_use_id: 'p2', tool: 'Read', input: { file_path: '/tmp/b' }, text: resB },
      ],
    })
    const results = user('', {
      toolResults: [
        { tool_use_id: 'p1', text: resA, isError: false },
        { tool_use_id: 'p2', text: resB, isError: false },
      ],
    })
    const messages = [user('start'), batch, results, ...tail()]
    const { messages: out, stats } = await compact(messages, fakeJev({}, 0.1).ask)
    expect(pairsIntact(out)).toBe(true)
    expect(pairsAdjacent(out)).toBe(true)
    expect(stats).toMatchObject({ toolsKept: 0, resultsTruncated: 0, callsDropped: 2 })
    expect(out[1]?.text).toBe('[jev dropped 2 calls: Bash ×1, Read ×1]')
  })

  test('split-row parallel batch (one tool_use per JSONL row) downgrades drop_call to drop_result when any call stays', async () => {
    const resA = long(2000, 'a')
    const resB = long(2000, 'b')
    const useA = assistant('', { handle: 'a-split-1', toolUses: [{ tool_use_id: 's1', tool: 'Bash', input: { command: 'echo 1' }, text: resA }] })
    const useB = assistant('', { handle: 'a-split-2', toolUses: [{ tool_use_id: 's2', tool: 'Bash', input: { command: 'echo 2' }, text: resB }] })
    const gotA = user('', { handle: 'u-split-1', toolResults: [{ tool_use_id: 's1', text: resA, isError: false }] })
    const gotB = user('', { handle: 'u-split-2', toolResults: [{ tool_use_id: 's2', text: resB, isError: false }] })
    const messages = [user('start'), useA, useB, gotA, gotB, ...tail()]
    // s1 kept, s2 dropped -> row ranges [1,3] and [2,4] overlap, so s2 must downgrade to drop_result.
    const jev = fakeJev({ call_t1: 0.9, result_t1: 0.9, call_t2: 0.1, result_t2: 0.1 })
    const { messages: out, stats } = await compact(messages, jev.ask)
    expect(pairsIntact(out)).toBe(true)
    expect(out[1]).toBe(useA)
    expect(out[2]).toBe(useB)
    expect(out.some((m) => m.text.includes('jev dropped'))).toBe(false)
    expect(stats).toMatchObject({ toolsKept: 1, resultsTruncated: 1, callsDropped: 0 })
    expect(out[3]?.toolResults?.[0]?.text).toBe(resA)
    expect(out[4]?.toolResults?.[0]?.text).toContain('jev-compaction truncated')
  })

  test('all-dropped split-row parallel batch still drops cleanly', async () => {
    const resA = long(2000, 'a')
    const resB = long(2000, 'b')
    const messages = [
      user('start'),
      assistant('', { toolUses: [{ tool_use_id: 's1', tool: 'Bash', input: { command: 'echo 1' }, text: resA }] }),
      assistant('', { toolUses: [{ tool_use_id: 's2', tool: 'Read', input: { file_path: '/tmp/b' }, text: resB }] }),
      user('', { toolResults: [{ tool_use_id: 's1', text: resA, isError: false }] }),
      user('', { toolResults: [{ tool_use_id: 's2', text: resB, isError: false }] }),
      ...tail(),
    ]
    const { messages: out, stats } = await compact(messages, fakeJev({}, 0.1).ask)
    expect(pairsIntact(out)).toBe(true)
    expect(stats).toMatchObject({ toolsKept: 0, resultsTruncated: 0, callsDropped: 2 })
    expect(out.some((m) => m.text.includes('jev dropped'))).toBe(true)
  })

  test('interleaved non-overlapping parallel rows omit note-only row between tool rows', async () => {
    const resA = long(1200, 'a')
    const resB = long(1200, 'b')
    const resC = long(1200, 'c')
    const messages = [
      user('start'),
      ...call('a', resA),
      ...call('b', resB),
      ...call('c', resC),
      ...tail(),
    ]
    // Keep A and C, drop only B (interleaved: use A, result A, use B, result B, use C, result C).
    const jev = fakeJev({ call_t1: 0.9, result_t1: 0.9, call_t2: 0.1, result_t2: 0.1, call_t3: 0.9, result_t3: 0.9 })
    const { messages: out, stats } = await compact(messages, jev.ask)
    expect(pairsIntact(out)).toBe(true)
    expect(pairsAdjacent(out)).toBe(true)
    expect(stats).toMatchObject({ toolsKept: 2, resultsTruncated: 0, callsDropped: 1 })
    expect(out.flatMap((m) => m.toolUses).map((t) => t.tool_use_id)).toEqual(['a', 'c'])
    expect(out.some((m) => m.text.includes('jev dropped'))).toBe(false)
  })

  test('leading assistant text row followed by a dropped call and a kept call omits the note-only row', async () => {
    const resD = long(1200, 'd')
    const resK = long(1200, 'k')
    const lead = assistant('Checking both files now.', { handle: 'a-lead' })
    const messages = [user('start'), lead, ...call('d', resD), ...call('k', resK), ...tail()]
    const jev = fakeJev({ call_t1: 0.1, result_t1: 0.1, call_t2: 0.9, result_t2: 0.9 })
    const { messages: out, stats } = await compact(messages, jev.ask)
    expect(pairsIntact(out)).toBe(true)
    expect(pairsAdjacent(out)).toBe(true)
    expect(stats).toMatchObject({ toolsKept: 1, resultsTruncated: 0, callsDropped: 1 })
    expect(out.some((m) => m.text.includes('jev dropped'))).toBe(false)
    expect(out[1]?.role).toBe('assistant')
    expect(out[2]?.toolUses.map((t) => t.tool_use_id)).toEqual(['k'])
    expect(out[3]?.toolResults?.map((r) => r.tool_use_id)).toEqual(['k'])
  })
})

describe('ASTRA-18: active user prompt is pinned verbatim', () => {
  test('active user prompt outside preserveRecentMessages stays untouched at score 0.49 and 0.50', async () => {
    const destination = 'Deploy the release strictly to staging-eu-west-2 only. ' + 'x'.repeat(2400)
    const messages = [
      user('session start'),
      assistant('ready'),
      user(destination, { handle: 'u-active' }),
      ...call('c1', long(1500)),
      ...call('c2', long(1500)),
      ...call('c3', long(1500)),
      ...call('c4', long(1500)),
    ]
    expect(activeUserPromptIndexes(messages).has(2)).toBe(true)
    for (const score of [0.49, 0.5, 0.0]) {
      const jev = fakeJev({}, score)
      const { messages: out } = await compact(messages, jev.ask)
      expect(jev.asked).not.toContain('text_m2')
      expect(out[2]).toBe(messages[2])
      expect(out[2]?.text).toBe(destination)
    }
  })

  test('activeUserPromptIndexes and goalFromMessages skip notifications, meta rows, and command output', () => {
    const meta = user('internal meta row', { isMeta: true } as Partial<Message>)
    const notif = user('<task-notification><task-id>s1</task-id><status>completed</status></task-notification>')
    const sysRem = user('<system-reminder>hook note</system-reminder>')
    const cmdOut = user('<local-command-stdout>ok</local-command-stdout>')
    const cmdName = user('<command-name>/status</command-name>')
    const interrupted = user('[Request interrupted by user for tool use]')
    const messages = [user('first'), assistant('ok'), user('active real prompt'), ...call('c1', 'out'), meta, notif, sysRem, cmdOut, cmdName, interrupted, user('   ')]
    expect(isRealUserPrompt(meta)).toBe(false)
    expect(isRealUserPrompt(notif)).toBe(false)
    expect(isRealUserPrompt(sysRem)).toBe(false)
    expect(isRealUserPrompt(cmdOut)).toBe(false)
    expect(isRealUserPrompt(cmdName)).toBe(false)
    expect(isRealUserPrompt(interrupted)).toBe(false)
    expect([...activeUserPromptIndexes(messages)]).toEqual([2])
    expect(goalFromMessages(messages)).toBe('first\nactive real prompt')
  })

  test('fitState preserves the full pinned active user prompt under tight maxStateTokens', () => {
    const constraint = 'CONSTRAINT_KEEP_MIDDLE_EXACTLY_9421'
    const activePrompt = 'Start. ' + 'a'.repeat(500) + ` ${constraint} ` + 'b'.repeat(500) + ' End.'
    const messages = [
      user('session start'),
      assistant('filler ' + 'z'.repeat(1500)),
      user(activePrompt),
      ...call('c1', long(1500)),
      ...call('c2', long(1500)),
      ...call('c3', long(1500)),
      ...call('c4', long(1500)),
    ]
    const calls = collectToolCalls(messages, 6)
    const fitted = fitState(messages, calls, { maxStateTokens: 900, preserveRecentMessages: 6, goal: '' })
    const entry = fitted.state.history.find((e) => e.i === 2)
    expect(entry?.text).toBe(activePrompt)
    expect(entry?.text).toContain(constraint)
  })

  test('fitState falls back to abridging a giant active prompt instead of throwing while leaving transcript verbatim', () => {
    const giantPrompt = 'Giant prompt start. ' + 'word '.repeat(8000) + 'Giant prompt end.'
    const messages = [
      user('session start'),
      user(giantPrompt),
      ...call('c1', long(1500)),
      ...call('c2', long(1500)),
      ...call('c3', long(1500)),
      ...call('c4', long(1500)),
    ]
    const calls = collectToolCalls(messages, 6)
    const fitted = fitState(messages, calls, { maxStateTokens: 1500, preserveRecentMessages: 6, goal: '' })
    expect(fitted.stage).toBe('active prompt abridged')
    const entry = fitted.state.history.find((e) => e.i === 1)
    expect(entry?.text).toContain('chars omitted')
    expect(fitted.visibleCalls.size).toBeGreaterThan(0)
    expect(messages[1]?.text).toBe(giantPrompt)
  })
})

describe('ASTRA-19: score cache keys include content hash, isError and goal hash', () => {
  const input = { command: 'check-status' }
  const green = 'STATUS=GREEN ' + 'x'.repeat(1987)
  const amber = 'STATUS=AMBER ' + 'x'.repeat(1987)

  test('equal-length content change produces a different resultKey and re-scores', async () => {
    expect(green.length).toBe(amber.length)
    const kGreen = resultKey({ tool: 'Bash', input, resultChars: green.length, resultHash: hash(green), isError: false }, hash('goal-a'))
    const kAmber = resultKey({ tool: 'Bash', input, resultChars: amber.length, resultHash: hash(amber), isError: false }, hash('goal-a'))
    expect(kGreen).not.toBe(kAmber)

    const messages = [user('goal-a'), ...call('c1', amber, input), ...tail()]
    const staleMemory: Scores = { [kGreen]: 0.05 }
    const jev = fakeJev({ call_t1: 0.9, result_t1: 0.9 })
    await compact(messages, jev.ask, {}, staleMemory)
    expect(jev.asked).toContain('result_t1')
  })

  test('isError flip with identical content produces a different resultKey and re-scores', async () => {
    const kOk = resultKey({ tool: 'Bash', input, resultChars: green.length, resultHash: hash(green), isError: false }, hash('goal-a'))
    const kErr = resultKey({ tool: 'Bash', input, resultChars: green.length, resultHash: hash(green), isError: true }, hash('goal-a'))
    expect(kOk).not.toBe(kErr)

    const messages = [
      user('goal-a'),
      assistant('', { toolUses: [{ tool_use_id: 'c1', tool: 'Bash', input, text: green }] }),
      user('', { toolResults: [{ tool_use_id: 'c1', text: green, isError: true }] }),
      ...tail(),
    ]
    const goalHash = hash(goalFromMessages(messages))
    const staleMemory: Scores = {
      [resultKey({ tool: 'Bash', input, resultChars: green.length, resultHash: hash(green), isError: false }, goalHash)]: 0.05,
    }
    const jev = fakeJev({ call_t1: 0.9, result_t1: 0.9 })
    await compact(messages, jev.ask, {}, staleMemory)
    expect(jev.asked).toContain('result_t1')
  })

  test('goal change invalidates cached call, result and text scores', async () => {
    const messagesA = [user('start'), ...call('c1', green, input), assistant(long(800)), ...tail()]
    const first = await compact(messagesA, fakeJev({ call_t1: 0.9, result_t1: 0.9, text_m3: 0.9 }).ask, { goal: 'goal one' })
    const jevB = fakeJev({ call_t1: 0.9, result_t1: 0.9, text_m3: 0.9 })
    const second = await compact(messagesA, jevB.ask, { goal: 'goal two' }, first.scores)
    expect(jevB.asked).toEqual(['call_t1', 'result_t1', 'text_m3'])
    expect(second.stats.reused).toBe(0)
  })

  test('new task-notification does not invalidate cached scores', async () => {
    const messagesA = [user('real goal'), ...call('c1', green, input), assistant(long(800)), ...tail()]
    const first = await compact(messagesA, fakeJev({ call_t1: 0.9, result_t1: 0.9, text_m3: 0.9 }).ask)
    const messagesB = [...messagesA, user('<task-notification><status>completed</status></task-notification>')]
    const jevB = fakeJev({}, 0.1)
    const second = await compact(messagesB, jevB.ask, {}, first.scores)
    expect(jevB.asked).toEqual([])
    expect(second.stats.reused).toBe(3)
  })
})
