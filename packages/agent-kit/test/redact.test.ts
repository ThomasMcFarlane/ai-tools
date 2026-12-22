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
});
