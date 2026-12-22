import { describe, expect, it } from 'vitest';
import { scanContentForSecrets, shannonEntropy } from '../src/core/secrets.js';

function joinParts(...parts: string[]): string {
  return parts.join('');
}

describe('secrets scanner', () => {
  it('detects AWS access keys, GitHub tokens, private keys, Stripe, Slack, JWTs and URL credentials and redacts them', () => {
    const awsKey = joinParts('AKIA', '9Z8Y7X6W5V4U3T2S');
    const ghToken = joinParts('ghp_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8');
    const stripeKey = joinParts('sk_live_', '99aBcDeFgHiJkLmNoPqRsTuVwXyZ1234');
    const slackToken = joinParts('xoxb-', '123456789012-987654321098-AbCdEfGhIjKlMnOpQrStUvWx');
    const jwtToken = joinParts(
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      '.',
      'eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkV4YW1wbGUgVXNlciJ9',
      '.',
      'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    );
    const urlPassword = joinParts('S3cr3tP@ss', '987654321!');
    const privateKeyHeader = joinParts('-----BEGIN RSA ', 'PRIVATE KEY-----');

    const content = [
      `const aws = "${awsKey}";`,
      `const gh = "${ghToken}";`,
      `const stripe = "${stripeKey}";`,
      `const slack = "${slackToken}";`,
      `const jwt = "${jwtToken}";`,
      `const db = "postgres://appuser:${urlPassword}@db.example.com:5432/app";`,
      privateKeyHeader,
    ].join('\n');

    const findings = scanContentForSecrets('src/config.ts', content);
    const ruleIds = new Set(findings.map((f) => f.ruleId));

    expect(ruleIds.has('secret.aws-access-key-id')).toBe(true);
    expect(ruleIds.has('secret.github-token')).toBe(true);
    expect(ruleIds.has('secret.stripe-key')).toBe(true);
    expect(ruleIds.has('secret.slack-token')).toBe(true);
    expect(ruleIds.has('secret.jwt')).toBe(true);
    expect(ruleIds.has('secret.url-credentials')).toBe(true);
    expect(ruleIds.has('secret.private-key')).toBe(true);

    const serialised = JSON.stringify(findings);
    for (const rawSecret of [
      awsKey,
      ghToken,
      stripeKey,
      slackToken,
      jwtToken,
      urlPassword,
      privateKeyHeader,
    ]) {
      expect(serialised).not.toContain(rawSecret);
    }
    expect(serialised).toContain('[REDACTED]');
  });

  it('detects high-entropy generic secret assignments and .env leaks while ignoring placeholders', () => {
    const highEntropySecret = joinParts('k9M2pQ7xR4vL8nW3zB6yT1cF5hJ0dS', '8A');
    const envSecret = joinParts('pQ7xR4vL8nW3zB6yT1cF', '99');

    const code = [
      `const api_key = "${highEntropySecret}";`,
      'const api_key_placeholder = "YOUR_API_KEY";',
      'const token_env = "${MY_TOKEN}";',
      'const low_entropy = "aaaaaaaaaaaaaaaaaaaaaaaa";',
    ].join('\n');

    const codeFindings = scanContentForSecrets('src/client.ts', code);
    expect(codeFindings).toHaveLength(1);
    expect(codeFindings[0]?.ruleId).toBe('secret.generic-high-entropy');
    expect(JSON.stringify(codeFindings)).not.toContain(highEntropySecret);

    const envContent = [`API_SECRET_KEY=${envSecret}`, 'DB_PASSWORD=changeme'].join('\n');

    const envFindings = scanContentForSecrets('.env', envContent);
    expect(envFindings).toHaveLength(1);
    expect(envFindings[0]?.ruleId).toBe('secret.dotenv-leak');
    expect(JSON.stringify(envFindings)).not.toContain(envSecret);

    const exampleEnvFindings = scanContentForSecrets('.env.example', envContent);
    expect(exampleEnvFindings).toHaveLength(0);
  });

  it('detects unprefixed variable names in .env files', () => {
    const bareSecret = joinParts('k8M3pQ7xR4vL8nW3zB', '11');
    const barePassword = joinParts('P@ssW0rd9xR4vL8nW3', '22');
    const bareToken = joinParts('t0k3nQ7xR4vL8nW3zB', '33');
    const bareDsn = joinParts('https://dsn.example.com/p9Q8r7S6t5U4', '78');

    const envContent = [
      `SECRET=${bareSecret}`,
      `PASSWORD=${barePassword}`,
      `TOKEN=${bareToken}`,
      `DSN=${bareDsn}`,
    ].join('\n');

    const findings = scanContentForSecrets('.env', envContent);
    expect(findings.filter((f) => f.ruleId === 'secret.dotenv-leak')).toHaveLength(4);
    const serialised = JSON.stringify(findings);
    for (const raw of [bareSecret, barePassword, bareToken, bareDsn]) {
      expect(serialised).not.toContain(raw);
    }
  });

  it('redacts secrets crossing the 200-char boundary and multiple secrets on the same line', () => {
    const awsKey = joinParts('AKIA', '9Z8Y7X6W5V4U3T2S');
    const jwtToken = joinParts(
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      '.',
      'eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkV4YW1wbGUgVXNlciJ9',
      '.',
      'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    );
    const longPrefix = 'const padding = "' + 'a'.repeat(155) + '"; const key = "';
    const boundaryLine = `${longPrefix}${awsKey}";`;

    const boundaryFindings = scanContentForSecrets('src/long.ts', boundaryLine);
    expect(boundaryFindings).toHaveLength(1);
    const boundarySnippet = boundaryFindings[0]?.snippet ?? '';
    expect(boundarySnippet).not.toContain('AKIA');
    expect(boundarySnippet).not.toContain(awsKey.slice(0, 8));
    expect(boundarySnippet).toContain('[REDACTED]');

    const multiLine = `const creds = { aws: "${awsKey}", jwt: "${jwtToken}" };`;
    const multiFindings = scanContentForSecrets('src/multi.ts', multiLine);
    expect(multiFindings.length).toBeGreaterThanOrEqual(2);
    for (const finding of multiFindings) {
      expect(finding.snippet).not.toContain(awsKey);
      expect(finding.snippet).not.toContain(jwtToken);
      expect(finding.snippet).toContain('[REDACTED]');
    }
  });

  it('computes Shannon entropy accurately', () => {
    expect(shannonEntropy('')).toBe(0);
    expect(shannonEntropy('aaaaaaaaaa')).toBe(0);
    expect(shannonEntropy('aB3$kL9!mN2@pQ7#')).toBeGreaterThan(3.5);
  });

  it('handles pathological long lines without ReDoS', () => {
    const longLine = `const api_key = "${'a1B2'.repeat(15_000)}";`;
    const start = Date.now();
    scanContentForSecrets('src/minified.js', longLine);
    const elapsedMs = Date.now() - start;
    expect(elapsedMs).toBeLessThan(500);
  });
});
