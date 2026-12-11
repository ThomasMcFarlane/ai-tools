// The compaction event report. Every server detail (path, header, scheme, limits) is a constant in this file.
// The engine needs a literal name in each `$.env.get` call, so the variable names are spelled in `reportEvent` in register.ts and passed in here:
// AGENT_RESOURCE_URL (the base address), AGENT_RESOURCE_TOKEN_FILE (the path of the token file, which the kubelet rotates)
// and AGENT_RESOURCE_TOKEN (the token itself, used when the file gives none).

export const REPORT_PATH = '/compaction/event'
export const REPORT_AUTH_HEADER = 'authorization'
export const REPORT_AUTH_SCHEME = 'Bearer'
export const REPORT_TIMEOUT_MS = 500

export type EventTrigger = 'periodic' | 'auto' | 'manual' | 'unknown'
export type EventProvider = 'jev' | 'builtin'
export type EventOutcome = 'applied' | 'deferred' | 'fallback' | 'error'
export type EventRole = 'main' | 'subagent' | 'oneshot'
export type ModelFamily = 'opus' | 'sonnet' | 'haiku' | 'fable' | 'other'

/** The body of one report: these fields only, no free text. */
export type CompactionEvent = {
  trigger: EventTrigger
  provider: EventProvider
  outcome: EventOutcome
  role: EventRole
  model_family: ModelFamily
  tokens_before: number
  tokens_after: number
  duration_ms: number
}

const FAMILIES: readonly Exclude<ModelFamily, 'other'>[] = ['opus', 'sonnet', 'haiku', 'fable']

/** The family of a model name. The name is never sent. */
export function modelFamily(name: unknown): ModelFamily {
  if (typeof name !== 'string') return 'other'
  const lower = name.toLowerCase()
  return FAMILIES.find((family) => lower.includes(family)) ?? 'other'
}

/** The trigger the plugin saw (`plugin` is its own periodic compaction) as the report names it. `/jev-compact now` counts as manual. */
export function eventTrigger(trigger: string | undefined, now = false): EventTrigger {
  if (now) return 'manual'
  if (trigger === 'plugin') return 'periodic'
  if (trigger === 'auto' || trigger === 'manual') return trigger
  return 'unknown'
}

/** What a verdict is as an outcome and as a provider. `error`: a Jev request or the attempt failed (a missing key is not an error). */
export function eventResult(act: 'apply' | 'skip' | 'next', failed: boolean): { outcome: EventOutcome; provider: EventProvider } {
  return { outcome: failed ? 'error' : act === 'apply' ? 'applied' : act === 'skip' ? 'deferred' : 'fallback', provider: act === 'next' ? 'builtin' : 'jev' }
}

const whole = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0)

/** The body as it is sent: the known fields, the numbers whole and not below 0. */
export function eventBody(e: CompactionEvent): CompactionEvent {
  return {
    trigger: e.trigger,
    provider: e.provider,
    outcome: e.outcome,
    role: e.role,
    model_family: e.model_family,
    tokens_before: whole(e.tokens_before),
    tokens_after: whole(e.tokens_after),
    duration_ms: whole(e.duration_ms),
  }
}

/** The bearer token: the trimmed file contents when there are any, else the trimmed variable. Empty counts as missing. */
export function pickToken(fileText: string | undefined, envToken: string | undefined): string | undefined {
  return (fileText ?? '').trim() || (envToken ?? '').trim() || undefined
}

export type ReportIo = {
  fetch: (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<unknown>
  /** Runs `fn` after `ms`; the answer cancels it. */
  after: (ms: number, fn: () => void) => { cancel: () => void }
}

/** The URL of the endpoint, or nothing when the base is not an http(s) address. */
export function endpoint(base: string | undefined): string | undefined {
  const trimmed = (base ?? '').trim().replace(/\/+$/, '')
  return /^https?:\/\/\S+$/i.test(trimmed) ? trimmed + REPORT_PATH : undefined
}

/**
 * Sends one report. One try, `REPORT_TIMEOUT_MS`, no retry. With a missing variable it does nothing. Never throws, never logs:
 * the token must not reach a log and a failed report must not change a compaction. `true` when the server answered.
 */
export async function postEvent(io: ReportIo, base: string | undefined, rawToken: string | undefined, event: CompactionEvent): Promise<boolean> {
  let timer: { cancel: () => void } | undefined
  try {
    const url = endpoint(base)
    const token = (rawToken ?? '').trim()
    if (!url || !token) return false
    const late = new Promise<never>((_, reject) => {
      timer = io.after(REPORT_TIMEOUT_MS, () => reject(new Error('timeout')))
    })
    late.catch(() => undefined)
    const sent = io.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', [REPORT_AUTH_HEADER]: `${REPORT_AUTH_SCHEME} ${token}` }, body: JSON.stringify(eventBody(event)) })
    sent.catch(() => undefined)
    const answer = await Promise.race([sent, late])
    return (answer as { ok?: boolean } | undefined)?.ok === true
  } catch {
    return false
  } finally {
    timer?.cancel()
  }
}
