import { describe, expect, it } from 'vitest';
import { redactObject, redactSecrets } from '../src/index.js';

describe('redactSecrets', () => {
  it('redacts AWS access keys while preserving surrounding text', () => {
    const input = 'key=AKIAIOSFODNN7EXAMPLE used in region eu-west-1';
    const out = redactSecrets(input);
    expect(out).toBe('key=[REDACTED] used in region eu-west-1');
  });

  it('redacts GitHub tokens of all common prefixes', () => {
    const tokens = [
      'ghp_1234567890abcdefghij1234567890abcd',
      'gho_1234567890abcdefghij1234567890abcd',
      'ghs_1234567890abcdefghij1234567890abcd',
      'github_pat_11ABCDEFG_1234567890abcdefghij1234567890',
    ];
    for (const token of tokens) {
      expect(redactSecrets(`using ${token} now`)).toBe('using [REDACTED] now');
    }
  });

  it('redacts Authorization Bearer and Basic headers', () => {
    const input = [
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def',
      'authorization: Basic dXNlcjpwYXNzMTIzNA==',
      'Header Bearer superSecretToken12345',
    ].join('\n');
    const out = redactSecrets(input);
    expect(out).toBe(
      [
        'Authorization: Bearer [REDACTED]',
        'authorization: Basic [REDACTED]',
        'Header Bearer [REDACTED]',
      ].join('\n'),
    );
  });

  it('redacts generic secret, token, api_key and password assignments', () => {
    const input = [
      'API_KEY="my-secret-key-value"',
      "password: 'correct-horse-battery'",
      'db_secret=s3cr3tVal',
      'access_token=tok_abc123456',
      'normal_field=keep_me',
    ].join('\n');
    const out = redactSecrets(input);
    expect(out).toBe(
      [
        'API_KEY="[REDACTED]"',
        "password: '[REDACTED]'",
        'db_secret=[REDACTED]',
        'access_token=[REDACTED]',
        'normal_field=keep_me',
      ].join('\n'),
    );
  });

  it('redacts PEM private key blocks across multiple lines', () => {
    const input = [
      'before',
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAnFakeKeyDataLine1',
      'MIIEowIBAAKCAQEAnFakeKeyDataLine2',
      '-----END RSA PRIVATE KEY-----',
      'after',
    ].join('\n');
    const out = redactSecrets(input);
    expect(out).toBe(['before', '[REDACTED]', 'after'].join('\n'));
  });

  it('redacts Slack, Stripe and OpenAI-style tokens', () => {
    const slack = ['xoxb', '1234567890', '1234567890', 'abcdefghijklmnopqrstuvwx'].join('-');
    const stripe = ['sk', 'live', '51AbCdEfGhIjKlMnOpQrStUvWxYz'].join('_');
    const openai = ['sk', 'proj', '1234567890abcdefghijklmnopqrstuvwxyz'].join('-');
    const out = redactSecrets(`${slack} | ${stripe} | ${openai}`);
    expect(out).toBe('[REDACTED] | [REDACTED] | [REDACTED]');
  });

  it('applies extra caller-supplied patterns even without the global flag', () => {
    const out = redactSecrets('id=CUSTOM-111 and id=CUSTOM-222', [/CUSTOM-\d+/]);
    expect(out).toBe('id=[REDACTED] and id=[REDACTED]');
  });

  it('leaves benign text untouched', () => {
    const input = 'GET https://example.com/items?page=2 -> 200 OK (14ms)';
    expect(redactSecrets(input)).toBe(input);
  });

  it('does not redact ordinary English prose starting with Basic or Bearer', () => {
    const lines = [
      'Basic authentication failed',
      'Basic configuration check passed',
      'Bearer authentication required',
    ];
    for (const line of lines) {
      expect(redactSecrets(line)).toBe(line);
    }
  });

  it('redacts non-Bearer Authorization headers and multi-token credential values', () => {
    const input = [
      'Authorization: Token tok_abc123',
      'Authorization: ApiKey key-xyz-987',
      'Authorization: Digest opaque-digest-value',
      'Authorization: AWS4-HMAC-SHA256 Credential=AKIA123/20260101 SignedHeaders=host',
    ].join('\n');
    expect(redactSecrets(input)).toBe(
      [
        'Authorization: Token [REDACTED]',
        'Authorization: ApiKey [REDACTED]',
        'Authorization: Digest [REDACTED]',
        'Authorization: [REDACTED]',
      ].join('\n'),
    );
  });

  it('redacts JSON key-value secrets, quoted values with spaces and query parameters', () => {
    expect(redactSecrets('{"password": "hunter2", "user": "alice"}')).toBe(
      '{"password": "[REDACTED]", "user": "alice"}',
    );
    expect(redactSecrets('password="my secret pass" other=ok')).toBe(
      'password="[REDACTED]" other=ok',
    );
    expect(redactSecrets('https://example.com/items?token=abc123&page=2')).toBe(
      'https://example.com/items?token=[REDACTED]&page=2',
    );
  });

  it('redacts URL userinfo credentials', () => {
    expect(redactSecrets('https://alice:s3cr3t@example.com/path')).toBe(
      'https://alice:[REDACTED]@example.com/path',
    );
    expect(redactSecrets('postgres://admin:secret@db.example.com/app')).toBe(
      'postgres://admin:[REDACTED]@db.example.com/app',
    );
  });

  it('redacts short mixed-case Basic base64 tokens while preserving English prose', () => {
    expect(redactSecrets('Basic dXNlcjpwYXNz')).toBe('Basic [REDACTED]');
    expect(redactSecrets('Basic authentication failed')).toBe('Basic authentication failed');
  });

  it('completes quickly on adversarial repeated token-like strings without ReDoS', () => {
    const input = 'a-token-'.repeat(5000) + 'end';
    const started = performance.now();
    const out = redactSecrets(input);
    const elapsedMs = performance.now() - started;
    expect(out).toBe(input);
    expect(elapsedMs).toBeLessThan(100);
  });
});

describe('redactObject', () => {
  it('recursively redacts sensitive keys and secret strings without mutating input', () => {
    const input = {
      service: 'example-api',
      apiKey: 'plain-key',
      nested: {
        password: 'hunter2',
        authorization: 'Bearer abcdefgh123456',
        cookie: 'sid=xyz',
        privateKey: 'raw-key',
        token: 'tok-value',
        secret: 'sec-value',
        note: 'found ghp_1234567890abcdefghij1234567890abcd in log',
        count: 3,
        ok: true,
        empty: null,
      },
      items: ['ok', 'AKIAIOSFODNN7EXAMPLE'],
    };
    const out = redactObject(input);

    expect(out).toEqual({
      service: 'example-api',
      apiKey: '[REDACTED]',
      nested: {
        password: '[REDACTED]',
        authorization: '[REDACTED]',
        cookie: '[REDACTED]',
        privateKey: '[REDACTED]',
        token: '[REDACTED]',
        secret: '[REDACTED]',
        note: 'found [REDACTED] in log',
        count: 3,
        ok: true,
        empty: null,
      },
      items: ['ok', '[REDACTED]'],
    });
    expect(input.apiKey).toBe('plain-key');
  });

  it('handles circular references safely', () => {
    const obj: Record<string, unknown> = { name: 'node', secret: 'top' };
    obj['self'] = obj;
    const out = redactObject(obj);
    expect(out['secret']).toBe('[REDACTED]');
    expect(out['self']).toBe(out);
  });

  it('preserves null and undefined on sensitive keys', () => {
    const out = redactObject({ token: null, password: undefined, safe: 'ok' });
    expect(out).toEqual({ token: null, password: undefined, safe: 'ok' });
  });

  it('handles Map, Set, URL, Error, Buffer and Uint8Array without collapsing them', () => {
    const secret = 'ghp_1234567890abcdefghij1234567890abcd';
    const map = new Map<string, unknown>([
      ['password', 'hunter2'],
      ['note', `saw ${secret}`],
      ['empty', null],
    ]);
    const set = new Set<string>(['ok', `Bearer ${secret}`]);
    const url = new URL('https://alice:s3cr3t@example.com/path?token=abc123&page=2');
    const cause = new Error(`inner password="my secret pass"`);
    const err = new Error(`outer ${secret}`, { cause });
    const buf = Buffer.from(`token=${secret}`, 'utf8');
    const bytes = new Uint8Array(Buffer.from(`api_key=mysecret123`, 'utf8'));
    const rawBytes = new Uint8Array([0xff, 0x00, 0xfe]);

    const out = redactObject({ map, set, url, err, buf, bytes, rawBytes });

    expect(out.map).toBeInstanceOf(Map);
    expect(out.map.get('password')).toBe('[REDACTED]');
    expect(out.map.get('note')).toBe('saw [REDACTED]');
    expect(out.map.get('empty')).toBeNull();
    expect(map.get('password')).toBe('hunter2');

    expect(out.set).toBeInstanceOf(Set);
    expect([...out.set]).toEqual(['ok', 'Bearer [REDACTED]']);

    expect(out.url).toBeInstanceOf(URL);
    expect(out.url.href).not.toContain('s3cr3t');
    expect(out.url.href).not.toContain('abc123');
    expect(out.url.searchParams.get('page')).toBe('2');

    expect(out.err).toBeInstanceOf(Error);
    expect(out.err.message).toBe('outer [REDACTED]');
    expect((out.err as Error & { cause?: Error }).cause?.message).toBe(
      'inner password="[REDACTED]"',
    );

    expect(Buffer.isBuffer(out.buf)).toBe(true);
    expect(out.buf.toString('utf8')).toBe('token=[REDACTED]');

    expect(out.bytes).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(out.bytes).toString('utf8')).toBe('api_key=[REDACTED]');

    expect(out.rawBytes).toBeInstanceOf(Uint8Array);
    expect([...out.rawBytes]).toEqual([0xff, 0x00, 0xfe]);
  });

  it('copies __proto__ as an own property safely', () => {
    const input = JSON.parse('{"__proto__":{"token":"secret123","safe":"ok"}}') as Record<
      string,
      unknown
    >;
    const out = redactObject(input);
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(out, '__proto__')?.value).toEqual({
      token: '[REDACTED]',
      safe: 'ok',
    });
  });
});
