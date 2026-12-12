import { expect, test } from 'claude-code/testing'

import { REPORT_PATH, REPORT_TIMEOUT_MS, endpoint, eventBody, eventResult, eventTrigger, modelFamily, pickToken, postEvent } from './report'
import type { CompactionEvent, ReportIo } from './report'

const EVENT: CompactionEvent = { trigger: 'periodic', provider: 'jev', outcome: 'applied', role: 'main', model_family: 'opus', tokens_before: 200_000, tokens_after: 120_000, duration_ms: 900 }

const io = (fetch: ReportIo['fetch']): ReportIo => ({ fetch, after: () => ({ cancel: () => undefined }) })
const BASE = 'http://agent-resource.example.org:8080'

test('model family comes from the model name', () => {
  expect(modelFamily('claude-opus-5-5')).toBe('opus')
  expect(modelFamily('claude-sonnet-5-5')).toBe('sonnet')
  expect(modelFamily('claude-haiku-5-5')).toBe('haiku')
  expect(modelFamily('claude-fable-5-2')).toBe('fable')
  expect(modelFamily('CLAUDE-OPUS-4-1[1m]')).toBe('opus')
  expect(modelFamily('gpt-6.2-sol')).toBe('other')
  expect(modelFamily('')).toBe('other')
  expect(modelFamily(undefined)).toBe('other')
})

test('trigger mapping', () => {
  expect(eventTrigger('plugin')).toBe('periodic')
  expect(eventTrigger('auto')).toBe('auto')
  expect(eventTrigger('manual')).toBe('manual')
  expect(eventTrigger('plugin', true)).toBe('manual')
  expect(eventTrigger('precompute')).toBe('unknown')
  expect(eventTrigger(undefined)).toBe('unknown')
})

test('verdict mapping: outcome and provider', () => {
  expect(eventResult('apply', false)).toEqual({ outcome: 'applied', provider: 'jev' })
  expect(eventResult('skip', false)).toEqual({ outcome: 'deferred', provider: 'jev' })
  expect(eventResult('next', false)).toEqual({ outcome: 'fallback', provider: 'builtin' })
  expect(eventResult('next', true)).toEqual({ outcome: 'error', provider: 'builtin' })
  expect(eventResult('skip', true)).toEqual({ outcome: 'error', provider: 'jev' })
})

test('the body keeps the contract fields only, with whole numbers of 0 or more', () => {
  const body = eventBody({ ...EVENT, tokens_before: 12.6, tokens_after: -3, duration_ms: Number.NaN, extra: 'secret path /home/u' } as CompactionEvent)
  expect(Object.keys(body).sort()).toEqual(['duration_ms', 'model_family', 'outcome', 'provider', 'role', 'tokens_after', 'tokens_before', 'trigger'])
  expect([body.tokens_before, body.tokens_after, body.duration_ms]).toEqual([13, 0, 0])
})

test('the endpoint is the base plus the path, for an http or https base only', () => {
  expect(endpoint('http://agent-resource.example.org:8080/')).toBe(`http://agent-resource.example.org:8080${REPORT_PATH}`)
  expect(endpoint('https://agent-resource.example.org')).toBe(`https://agent-resource.example.org${REPORT_PATH}`)
  expect(endpoint('agent-resource')).toBeUndefined()
  expect(endpoint('')).toBeUndefined()
  expect(endpoint(undefined)).toBeUndefined()
})

test('postEvent posts the body once with the bearer token', async () => {
  const calls: { url: string; init: { method: string; headers: Record<string, string>; body: string } }[] = []
  const ok = await postEvent(io(async (url, init) => (calls.push({ url, init }), { ok: true })), BASE, 't0ken', EVENT)
  expect(ok).toBe(true)
  expect(calls).toHaveLength(1)
  expect(calls[0]!.url).toBe('http://agent-resource.example.org:8080/compaction/event')
  expect(calls[0]!.init.method).toBe('POST')
  expect(calls[0]!.init.headers['authorization']).toBe('Bearer t0ken')
  expect(JSON.parse(calls[0]!.init.body)).toEqual(EVENT)
})

test('postEvent does nothing when a variable is missing', async () => {
  let calls = 0
  const fetch: ReportIo['fetch'] = async () => (calls++, { ok: true })
  expect(await postEvent(io(fetch), undefined, 't0ken', EVENT)).toBe(false)
  expect(await postEvent(io(fetch), BASE, undefined, EVENT)).toBe(false)
  expect(await postEvent(io(fetch), BASE, '', EVENT)).toBe(false)
  expect(await postEvent(io(fetch), undefined, undefined, EVENT)).toBe(false)
  expect(calls).toBe(0)
})

test('postEvent swallows a failed request and does not retry', async () => {
  let calls = 0
  expect(await postEvent(io(async () => (calls++, Promise.reject(new Error('refused')))), BASE, 't0ken', EVENT)).toBe(false)
  expect(await postEvent(io(async () => (calls++, { ok: false })), BASE, 't0ken', EVENT)).toBe(false)
  expect(calls).toBe(2)
})

test('postEvent gives up after the timeout', async () => {
  let fire: (() => void) | undefined
  let waited = 0
  const never: ReportIo = { fetch: () => new Promise(() => undefined), after: (ms, fn) => ((waited = ms), (fire = fn), { cancel: () => undefined }) }
  const result = postEvent(never, BASE, 't0ken', EVENT)
  await new Promise((resolve) => setTimeout(resolve, 5))
  fire?.()
  expect(await result).toBe(false)
  expect(waited).toBe(REPORT_TIMEOUT_MS)
  expect(REPORT_TIMEOUT_MS).toBe(500)
})

test('pickToken: the file wins, then the variable, trimmed, empty counts as missing', () => {
  expect(pickToken('file-token\n', 'env-token')).toBe('file-token')
  expect(pickToken('  file-token \r\n', undefined)).toBe('file-token')
  expect(pickToken(undefined, ' env-token ')).toBe('env-token')
  expect(pickToken('', 'env-token')).toBe('env-token')
  expect(pickToken(' \n', 'env-token')).toBe('env-token')
  expect(pickToken(undefined, undefined)).toBeUndefined()
  expect(pickToken('', '  ')).toBeUndefined()
})
