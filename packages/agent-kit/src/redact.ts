const REDACTED = '[REDACTED]';

const PEM_BLOCK_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const AUTH_HEADER_PATTERN = /\b(Authorization\s*:\s*)(?:(Bearer|Basic)\s+)?([^\s\r\n'",;]+)/gi;

const BEARER_OR_BASIC_PATTERN = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{8,})/g;

const ASSIGNMENT_PATTERN =
  /\b([A-Za-z0-9_.-]*(?:api[_-]?key|token|secret|password|passwd|private[_-]?key)[A-Za-z0-9_.-]*)(\s*[:=]\s*)(["']?)([^\s'"\r\n,;}{]+)\3/gi;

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

export function redactSecrets(text: string, extraPatterns?: readonly RegExp[]): string {
  let result = text;

  result = result.replace(PEM_BLOCK_PATTERN, REDACTED);

  result = result.replace(
    AUTH_HEADER_PATTERN,
    (_match, prefix: string, scheme: string | undefined) => {
      return scheme ? `${prefix}${scheme} ${REDACTED}` : `${prefix}${REDACTED}`;
    },
  );

  result = result.replace(BEARER_OR_BASIC_PATTERN, (_match, scheme: string) => {
    return `${scheme} ${REDACTED}`;
  });

  result = result.replace(ASSIGNMENT_PATTERN, (_match, key: string, sep: string, quote: string) => {
    return `${key}${sep}${quote}${REDACTED}${quote}`;
  });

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
  if (seen.has(value)) {
    return seen.get(value);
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
    if (isSensitiveKey(key)) {
      out[key] = entry === null || entry === undefined ? entry : REDACTED;
    } else {
      out[key] = redactValue(entry, extraPatterns, seen);
    }
  }
  return out;
}

export function redactObject<T>(value: T, extraPatterns?: readonly RegExp[]): T {
  return redactValue(value, extraPatterns, new WeakMap()) as T;
}
