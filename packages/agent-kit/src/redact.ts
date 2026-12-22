const REDACTED = '[REDACTED]';

const PEM_BLOCK_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const AUTH_HEADER_PATTERN =
  /\b(Authorization["']?[ \t]*:[ \t]*["']?)(?:(Bearer|Basic|Token|ApiKey|Digest)[ \t]+)?([^\r\n'",;]+)/gi;

const BEARER_OR_BASIC_PATTERN = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{8,})/g;

const URL_USERINFO_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/[^/\s:@'"]+:)(?:[^/\s@'"]+)@/gi;

const ASSIGNMENT_PATTERN =
  /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{0,64}(?:api[_-]?key|token|secret|password|passwd|private[_-]?key)[A-Za-z0-9_.-]{0,64})(["']?\s*[:=]\s*)(?:(")[^"\r\n]+"|(')[^'\r\n]+'|([^\s'"\r\n,;}{&#]+))/gi;

const TOKEN_PATTERNS: readonly RegExp[] = [
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bASIA[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,255}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,255}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,255}\b/g,
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,255}\b/g,
  /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,255}\b/g,
];

const SENSITIVE_KEY_PATTERN =
  /(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|private[_-]?key)/i;

function ensureGlobal(pattern: RegExp): RegExp {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  return new RegExp(pattern.source, flags);
}

function isPlainAlphaWord(token: string): boolean {
  return /^[a-z]+$/.test(token) || /^[A-Z][a-z]+$/.test(token) || /^[A-Z]+$/.test(token);
}

function isLikelyCredentialToken(scheme: string, token: string): boolean {
  if (scheme === 'Basic') {
    if (!/^[A-Za-z0-9+/=-]+$/.test(token)) {
      return false;
    }
    return /[0-9+/=-]/.test(token) || (token.length >= 16 && !isPlainAlphaWord(token));
  }
  return /[0-9._~+/=-]/.test(token) || token.length >= 20;
}

export function redactSecrets(text: string, extraPatterns?: readonly RegExp[]): string {
  let result = text;

  result = result.replace(PEM_BLOCK_PATTERN, REDACTED);

  result = result.replace(
    AUTH_HEADER_PATTERN,
    (_match, prefix: string, scheme: string | undefined) => {
      return scheme ? `${prefix}${scheme} ${REDACTED}` : `${prefix}${REDACTED}`;
    },
  );

  result = result.replace(BEARER_OR_BASIC_PATTERN, (match, scheme: string, token: string) => {
    return isLikelyCredentialToken(scheme, token) ? `${scheme} ${REDACTED}` : match;
  });

  result = result.replace(URL_USERINFO_PATTERN, `$1${REDACTED}@`);

  result = result.replace(
    ASSIGNMENT_PATTERN,
    (
      _match,
      key: string,
      sep: string,
      doubleQuote: string | undefined,
      singleQuote: string | undefined,
    ) => {
      const quote = doubleQuote ?? singleQuote ?? '';
      return `${key}${sep}${quote}${REDACTED}${quote}`;
    },
  );

  for (const pattern of TOKEN_PATTERNS) {
    result = result.replace(pattern, REDACTED);
  }

  if (extraPatterns) {
    for (const pattern of extraPatterns) {
      result = result.replace(ensureGlobal(pattern), REDACTED);
    }
  }

  return result;
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

function redactValue(
  value: unknown,
  extraPatterns: readonly RegExp[] | undefined,
  seen: WeakMap<object, unknown>,
): unknown {
  if (typeof value === 'string') {
    return redactSecrets(value, extraPatterns);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return new Date(value.getTime());
  }
  if (value instanceof RegExp) {
    return new RegExp(value.source, value.flags);
  }
  if (value instanceof URL) {
    const redactedHref = redactSecrets(value.href, extraPatterns);
    try {
      return new URL(redactedHref);
    } catch {
      return redactedHref;
    }
  }
  if (Buffer.isBuffer(value)) {
    const asText = value.toString('utf8');
    const redacted = redactSecrets(asText, extraPatterns);
    return redacted === asText ? Buffer.from(value) : Buffer.from(redacted, 'utf8');
  }
  if (value instanceof Uint8Array) {
    const asText = Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8');
    const redacted = redactSecrets(asText, extraPatterns);
    return redacted === asText
      ? new Uint8Array(value)
      : new Uint8Array(Buffer.from(redacted, 'utf8'));
  }
  if (seen.has(value)) {
    return seen.get(value);
  }
  if (value instanceof Error) {
    const cloned = new Error(redactSecrets(value.message, extraPatterns));
    cloned.name = value.name;
    if (value.stack !== undefined) {
      cloned.stack = redactSecrets(value.stack, extraPatterns);
    }
    seen.set(value, cloned);
    if ('cause' in value && value.cause !== undefined) {
      (cloned as Error & { cause?: unknown }).cause = redactValue(value.cause, extraPatterns, seen);
    }
    return cloned;
  }
  if (value instanceof Map) {
    const out = new Map<unknown, unknown>();
    seen.set(value, out);
    for (const [key, entry] of value.entries()) {
      const redactedKey = redactValue(key, extraPatterns, seen);
      const redactedEntry =
        typeof key === 'string' && isSensitiveKey(key)
          ? entry === null || entry === undefined
            ? entry
            : REDACTED
          : redactValue(entry, extraPatterns, seen);
      out.set(redactedKey, redactedEntry);
    }
    return out;
  }
  if (value instanceof Set) {
    const out = new Set<unknown>();
    seen.set(value, out);
    for (const item of value.values()) {
      out.add(redactValue(item, extraPatterns, seen));
    }
    return out;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const item of value) {
      out.push(redactValue(item, extraPatterns, seen));
    }
    return out;
  }
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextValue = isSensitiveKey(key)
      ? entry === null || entry === undefined
        ? entry
        : REDACTED
      : redactValue(entry, extraPatterns, seen);
    if (key === '__proto__') {
      Object.defineProperty(out, key, {
        value: nextValue,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    } else {
      out[key] = nextValue;
    }
  }
  return out;
}

export function redactObject<T>(value: T, extraPatterns?: readonly RegExp[]): T {
  return redactValue(value, extraPatterns, new WeakMap()) as T;
}
