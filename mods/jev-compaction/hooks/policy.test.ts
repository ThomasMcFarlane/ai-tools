import { describe, expect, test } from 'claude-code/testing'

import { keyFromFile, parseEnvFile, redact } from './key'
import { DEFAULT_SCALE, DEFAULTS, calibrateScale, estimateAfter, failure, guardAfter, judge, readsStreamInput, resolveConfig, shouldTrigger, thresholdsFor } from './policy'
import type { Judgement } from './policy'

// The 0.2 thresholds: the tests below were written against them and check the mechanics, not the defaults.
const WIDE = { ...DEFAULTS, triggerTokens: 400_000, targetTokens: 256_000, hardTokens: 500_000 }

describe('thresholds', () => {
  test('a 1M window uses the absolute token defaults', () => {
    expect(thresholdsFor(DEFAULTS, 1_000_000)).toEqual({ trigger: 200_000, target: 120_000, hard: 250_000, softMinFreed: 12_000 })
  })
  test('the defaults act before the engine: target below trigger below hard limit, all under its auto point (~366k on a 400k autoCompactWindow)', () => {
    const t = thresholdsFor(DEFAULTS, 1_000_000)
    expect(t.target).toBeLessThan(t.trigger)
    expect(t.trigger).toBeLessThan(t.hard)
    expect(t.hard).toBeLessThan(366_000)
  })
  test('a small window uses percentages', () => {
    expect(thresholdsFor(DEFAULTS, 200_000)).toEqual({ trigger: 120_000, target: 80_000, hard: 170_000, softMinFreed: 20_000 })
    expect(thresholdsFor(DEFAULTS, 300_000).trigger).toBe(180_000)
    expect(thresholdsFor(DEFAULTS, 300_001).trigger).toBe(200_000)
  })
  test('userConfig numbers override the defaults, junk is ignored', () => {
    const config = resolveConfig({ triggerTokens: 350_000, minFreedTokens: 'x', model: 'jev-x', keyFile: '' })
    expect(config.triggerTokens).toBe(350_000)
    expect(config.minFreedTokens).toBe(10_000)
    expect(config.model).toBe('jev-x')
    expect(config.keyFile).toBe('')
  })
})

describe('periodic trigger and regrowth guard', () => {
  const t = thresholdsFor(WIDE, 1_000_000)
  test('fires at the trigger, not below', () => {
    expect(shouldTrigger(399_999, t, 0, 25_000)).toBe(false)
    expect(shouldTrigger(400_000, t, 0, 25_000)).toBe(true)
  })
  test('at or above the hard limit the guard never blocks an attempt', () => {
    expect(shouldTrigger(499_999, t, 480_000, 50_000)).toBe(false)
    expect(shouldTrigger(500_000, t, 480_000, 50_000)).toBe(true)
    expect(shouldTrigger(372_000, thresholdsFor({ ...DEFAULTS, triggerTokens: 200_000, hardTokens: 300_000 }, 1_000_000), 372_000, 50_000)).toBe(true)
  })
  test('after an attempt it waits for 50000 tokens of regrowth', () => {
    expect(shouldTrigger(420_000, t, 410_000, 50_000)).toBe(false)
    expect(shouldTrigger(459_999, t, 410_000, 50_000)).toBe(false)
    expect(shouldTrigger(460_000, t, 410_000, 50_000)).toBe(true)
  })
  test('apply, then back at 400k with low gains: one apply, then a wait for regrowth', () => {
    let guard = 0
    let applies = 0
    const attempts: number[] = []
    // [tokens at the turn end, tokens freed by Jev at that point]
    for (const [tokens, freed] of [[400_000, 150_000], [400_000, 10_000], [420_000, 10_000], [449_000, 10_000], [450_000, 10_000]] as const) {
      if (!shouldTrigger(tokens, t, guard, 50_000)) continue
      attempts.push(tokens)
      const verdict = judge({ trigger: 'plugin', isNow: false, tokensBefore: tokens, tokensAfter: tokens - freed, thresholds: t, minFreedTokens: 20_000 })
      if (verdict.act === 'apply') applies++
      guard = guardAfter(tokens, verdict.act === 'apply' ? tokens - freed : undefined)
    }
    expect(applies).toBe(1)
    expect(attempts).toEqual([400_000, 400_000, 450_000])
  })
})

describe('policy levels', () => {
  const base: Judgement = {
    trigger: 'plugin',
    isNow: false,
    tokensBefore: 420_000,
    tokensAfter: 300_000,
    thresholds: thresholdsFor(WIDE, 1_000_000),
    minFreedTokens: 20_000,
  }
  test('soft: applied when it reaches the target', () => {
    expect(judge({ ...base, tokensAfter: 256_000, tokensBefore: 270_000 })).toEqual({ act: 'apply' })
  })
  test('soft: applied when it frees the soft minimum even above the target', () => {
    expect(judge({ ...base, tokensAfter: 320_000 })).toEqual({ act: 'apply' })
  })
  test('soft: deferred when it frees too little', () => {
    expect(judge({ ...base, tokensAfter: 410_000 }).act).toBe('skip')
  })
  test('soft: at the hard limit a small gain falls back to the built-in summary', () => {
    expect(judge({ ...base, tokensBefore: 520_000, tokensAfter: 510_000 }).act).toBe('next')
  })
  test('auto: applied below the hard limit, built-in summary otherwise', () => {
    expect(judge({ ...base, trigger: 'auto', tokensBefore: 520_000, tokensAfter: 499_999 }).act).toBe('apply')
    expect(judge({ ...base, trigger: 'auto', tokensBefore: 620_000, tokensAfter: 500_000 }).act).toBe('next')
  })
  test('auto: a compaction that frees nothing is not applied even under the hard limit', () => {
    const small = thresholdsFor(DEFAULTS, 200_000)
    expect(judge({ ...base, trigger: 'auto', thresholds: small, tokensBefore: 167_000, tokensAfter: 167_000 }).act).toBe('next')
  })
  test('soft: freeing less than the soft minimum above the target is deferred, enough is applied', () => {
    expect(judge({ ...base, tokensBefore: 420_000, tokensAfter: 408_001 }).act).toBe('skip')
    expect(judge({ ...base, tokensBefore: 420_000, tokensAfter: 408_000 }).act).toBe('apply')
  })
  test('soft: default 1M thresholds apply moderate gains at 200k and defer tiny ones', () => {
    const t = thresholdsFor(DEFAULTS, 1_000_000)
    const soft = { trigger: 'plugin' as const, isNow: false, tokensBefore: 200_000, thresholds: t, minFreedTokens: DEFAULTS.minFreedTokens }
    expect(judge({ ...soft, tokensAfter: 175_000 })).toEqual({ act: 'apply' })
    expect(judge({ ...soft, tokensAfter: 188_000 })).toEqual({ act: 'apply' })
    expect(judge({ ...soft, tokensAfter: 188_001 }).act).toBe('skip')
    expect(judge({ ...soft, tokensAfter: 195_000 }).act).toBe('skip')
  })
  test('soft: default small-window 10% soft minimum applies at 20k freed on 200k and defers below', () => {
    const t = thresholdsFor(DEFAULTS, 200_000)
    const soft = { trigger: 'plugin' as const, isNow: false, tokensBefore: 140_000, thresholds: t, minFreedTokens: DEFAULTS.minFreedTokens }
    expect(judge({ ...soft, tokensAfter: 120_000 })).toEqual({ act: 'apply' })
    expect(judge({ ...soft, tokensAfter: 120_001 }).act).toBe('skip')
  })
  test('defaults: manual, auto and now honour the 10k minimum freed threshold', () => {
    const t = thresholdsFor(DEFAULTS, 1_000_000)
    const common = { isNow: false, tokensBefore: 200_000, thresholds: t, minFreedTokens: DEFAULTS.minFreedTokens }
    expect(judge({ ...common, trigger: 'manual', tokensAfter: 190_000 })).toEqual({ act: 'apply' })
    expect(judge({ ...common, trigger: 'manual', tokensAfter: 190_001 }).act).toBe('next')
    expect(judge({ ...common, trigger: 'auto', tokensAfter: 190_000 })).toEqual({ act: 'apply' })
    expect(judge({ ...common, trigger: 'auto', tokensAfter: 190_001 }).act).toBe('next')
    expect(judge({ ...common, trigger: 'manual', isNow: true, tokensAfter: 190_000 })).toEqual({ act: 'apply' })
    expect(judge({ ...common, trigger: 'manual', isNow: true, tokensAfter: 190_001 }).act).toBe('skip')
  })
  test('manual: applied when it frees the minimum, else built-in summary', () => {
    expect(judge({ ...base, trigger: 'manual', tokensAfter: 399_999 }).act).toBe('apply')
    expect(judge({ ...base, trigger: 'manual', tokensAfter: 410_000 }).act).toBe('next')
  })
  test('now: manual-like, deferred below the hard limit, built-in summary above it', () => {
    expect(judge({ ...base, isNow: true, tokensAfter: 410_000 }).act).toBe('skip')
    expect(judge({ ...base, isNow: true, tokensBefore: 620_000, tokensAfter: 610_000 }).act).toBe('next')
    expect(judge({ ...base, isNow: true, tokensBefore: 620_000, tokensAfter: 450_000 }).act).toBe('apply')
    expect(judge({ ...base, isNow: true }).act).toBe('apply')
  })
  test('hard ceiling: a periodic result that ends at or above the hard limit falls back, below it is applied', () => {
    const live = { ...base, tokensBefore: 466_000, thresholds: thresholdsFor({ ...DEFAULTS, triggerTokens: 200_000, targetTokens: 120_000, hardTokens: 300_000, softMinFreedTokens: 50_000 }, 1_000_000) }
    // the live case: ~466k to ~372k frees 94k, more than the soft minimum, yet stays above the limit
    expect(judge({ ...live, tokensAfter: 372_000 }).act).toBe('next')
    expect(judge({ ...live, tokensAfter: 300_000 }).act).toBe('next')
    expect(judge({ ...live, tokensAfter: 299_999 })).toEqual({ act: 'apply' })
    expect(judge({ ...live, tokensAfter: 120_000 })).toEqual({ act: 'apply' })
  })
  test('hard ceiling: below the hard limit a small gain is still deferred', () => {
    expect(judge({ ...base, tokensBefore: 299_000, tokensAfter: 290_000, thresholds: thresholdsFor({ ...DEFAULTS, hardTokens: 300_000 }, 1_000_000) }).act).toBe('skip')
  })
  test('hard ceiling: manual applies only below the hard limit when it started at or above it', () => {
    expect(judge({ ...base, trigger: 'manual', tokensBefore: 620_000, tokensAfter: 550_000 }).act).toBe('next')
    expect(judge({ ...base, trigger: 'manual', tokensBefore: 620_000, tokensAfter: 450_000 }).act).toBe('apply')
  })
  test('failures defer a soft compaction and fall back for auto and manual', () => {
    expect(failure('plugin', 'x').act).toBe('skip')
    expect(failure('plugin', 'x', 400_000, 500_000).act).toBe('skip')
    expect(failure('plugin', 'x', 500_000, 500_000).act).toBe('next')
    expect(failure('plugin', 'x', 466_000, 300_000).act).toBe('next')
    expect(failure('auto', 'x').act).toBe('next')
    expect(failure('manual', 'x').act).toBe('next')
  })
  test('tokens after: the fixed part stays, the messages keep their share of characters', () => {
    // 400k: 50k fixed, 350k messages; a quarter of the characters kept
    expect(estimateAfter(400_000, 50_000, 1_000_000, 250_000)).toBe(137_500)
    expect(estimateAfter(400_000, 50_000, 0, 0)).toBe(400_000)
    expect(estimateAfter(400_000, 50_000, 1_000_000, 0)).toBe(50_000)
    // no fixed part known: everything scales
    expect(estimateAfter(400_000, 0, 1_000_000, 250_000)).toBe(100_000)
    // a fixed part above the total is held to it; a scale never keeps more than everything
    expect(estimateAfter(10_000, 50_000, 1_000_000, 0)).toBe(10_000)
    expect(estimateAfter(400_000, 50_000, 1_000_000, 900_000, 2)).toBe(400_000)
    expect(estimateAfter(400_000, 50_000, 1_000_000, 250_000, 0.5)).toBe(93_750)
  })
  test('tokens after: the live T3 case lands within 20% of the next request, where the old subtraction read ~6k', () => {
    // 16 Nov 2026, stream-json session: 233,036 before; the host's breakdown puts ~28.3k outside Messages; the
    // compaction kept about 10.8% of the messages' characters (the host counted 22,184 message tokens after); the first
    // request after it measured 50,471.
    const after = estimateAfter(233_036, 28_287, 1_000_000, 108_000, DEFAULT_SCALE)
    expect(Math.abs(after - 50_471) / 50_471).toBeLessThan(0.2)
    expect(after).toBeGreaterThan(28_287)
  })
  test('calibration: the real count moves the scale towards the measured share, step by step', () => {
    const e = { fixed: 30_000, messages: 270_000, kept: 0.25 }
    // estimated 30k + 67.5k; the request after showed 30k + 40.5k (thinking blocks dropped with rebuilt rows)
    const once = calibrateScale(1, e, 70_500)
    expect(Math.abs(once - (1 + 0.6) / 2)).toBeLessThan(1e-9)
    expect(calibrateScale(once, e, 70_500)).toBeLessThan(once)
    expect(calibrateScale(1, e, 30_000 + 67_500)).toBe(1)
  })
  test('calibration: a tiny estimate or a reading at or under the fixed part is ignored; 0.2 and 2 are the bounds', () => {
    expect(calibrateScale(1, { fixed: 30_000, messages: 270_000, kept: 0.005 }, 60_000)).toBe(1)
    expect(calibrateScale(1, { fixed: 30_000, messages: 270_000, kept: 0.25 }, 29_000)).toBe(1)
    expect(calibrateScale(2, { fixed: 30_000, messages: 270_000, kept: 0.25 }, 900_000)).toBe(2)
    expect(calibrateScale(0.2, { fixed: 30_000, messages: 270_000, kept: 0.25 }, 30_100)).toBe(0.2)
  })
})

describe('key file', () => {
  test('parses KEY=value lines, comments, export and quotes', () => {
    const text = '# a comment\n\nexport TYPESAFE_API_KEY="k-two"\nJEV_COMPACTION_API_KEY = k-one # trailing\nOTHER=x\nnot a line\n'
    expect(parseEnvFile(text)).toEqual({ TYPESAFE_API_KEY: 'k-two', JEV_COMPACTION_API_KEY: 'k-one', OTHER: 'x' })
    expect(keyFromFile(text)).toBe('k-one')
  })
  test('falls back to TYPESAFE_API_KEY', () => {
    expect(keyFromFile('TYPESAFE_API_KEY=k-two\n')).toBe('k-two')
  })
  test('an empty value counts as missing, so the next variable is used', () => {
    expect(keyFromFile('JEV_COMPACTION_API_KEY=\nTYPESAFE_API_KEY=k-two')).toBe('k-two')
    expect(keyFromFile('JEV_COMPACTION_API_KEY=""\nTYPESAFE_API_KEY=')).toBeUndefined()
    expect(keyFromFile('# JEV_COMPACTION_API_KEY=commented\n')).toBeUndefined()
  })
  test('redacts the key from a message', () => {
    expect(redact('bad key k-one in text', 'k-one')).toBe('bad key *** in text')
    expect(redact('plain', undefined)).toBe('plain')
  })
})

test('readsStreamInput: the stream-json input flag in either spelling, not a one-shot -p run', () => {
  expect(readsStreamInput(['claude', '--output-format', 'stream-json', '--input-format', 'stream-json'])).toBe(true)
  expect(readsStreamInput(['claude', '--input-format=stream-json'])).toBe(true)
  expect(readsStreamInput(['claude', '-p', '--output-format', 'stream-json', 'hi'])).toBe(false)
  expect(readsStreamInput(['claude', '--input-format', 'text'])).toBe(false)
})

test('the request ceilings stay under Jev\'s 32768 token input limit, with room for an estimate that runs low', () => {
  expect(DEFAULTS.maxStateTokens).toBe(20_000)
  expect(DEFAULTS.maxRequestTokens).toBe(24_000)
  expect(resolveConfig({}).maxRequestTokens).toBe(24_000)
})
