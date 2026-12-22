import { redactSecrets, type EvidenceFinding, type Severity } from '@ai-tools/agent-kit';
import {
  MAX_SCAN_LINE_CHARS,
  escapeRegExp,
  makeFindingId,
  trimSnippet,
  type ScannableFile,
} from './types.js';

export interface NumberedLine {
  line: number;
  text: string;
}

interface SecretRule {
  ruleId: string;
  severity: Severity;
  title: string;
  pattern: RegExp;
  secretGroup?: number;
  minEntropy?: number;
  remediation: string;
  envFileOnly?: boolean;
}

const PLACEHOLDER_TOKENS = new Set([
  'example',
  'placeholder',
  'changeme',
  'replace_me',
  'replaceme',
  'your_api_key',
  'your_secret',
  'your_token',
  'your_password',
  'dummy',
  'test',
  'testing',
  'sample',
  'redacted',
  'none',
  'null',
  'undefined',
  'true',
  'false',
  'localhost',
]);

const ENV_FILE_PATTERN = /(?:^|\/)\.env(?:\.[^/]+)?$/i;
const SAFE_ENV_EXAMPLE_PATTERN = /(?:^|\/)\.env\.(?:example|sample|template|dist)$/i;

export function shannonEntropy(input: string): number {
  if (input.length === 0) return 0;
  const counts = new Map<string, number>();
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] as string;
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / input.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isPlaceholderValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return true;
  if (trimmed === '[REDACTED]') return true;
  if (/^\$\{[^}]+\}$/.test(trimmed) || /^\$[A-Z_][A-Z0-9_]*$/.test(trimmed)) return true;
  if (/^<[^>]+>$/.test(trimmed)) return true;
  if (/^(?:process\.env|import\.meta\.env|os\.environ|ENV\[)/i.test(trimmed)) return true;
  const lower = trimmed.toLowerCase();
  if (PLACEHOLDER_TOKENS.has(lower)) return true;
  if (/^(?:your|example|dummy|fake|mock|sample)[_-]/i.test(trimmed)) return true;
  if (/^([A-Za-z0-9_*-])\1{5,}$/.test(trimmed)) return true;
  return false;
}

const SECRET_RULES: readonly SecretRule[] = [
  {
    ruleId: 'secret.aws-access-key-id',
    severity: 'critical',
    title: 'AWS access key ID detected',
    pattern: /\b((?:AKIA|ASIA)[0-9A-Z]{16})\b/g,
    secretGroup: 1,
    remediation:
      'Rotate the AWS access key in IAM immediately and load credentials from a secret manager or IAM role.',
  },
  {
    ruleId: 'secret.aws-secret-access-key',
    severity: 'critical',
    title: 'AWS secret access key assignment detected',
    pattern:
      /\baws[_-]?secret[_-]?(?:access[_-]?)?key["']?[ \t]*[:=][ \t]*["']?([A-Za-z0-9/+=]{40})["']?/gi,
    secretGroup: 1,
    minEntropy: 3.5,
    remediation:
      'Rotate the AWS secret key in IAM immediately and remove hardcoded credentials from source control.',
  },
  {
    ruleId: 'secret.github-token',
    severity: 'critical',
    title: 'GitHub token detected',
    pattern: /\b(gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255})\b/g,
    secretGroup: 1,
    remediation:
      'Revoke the GitHub token immediately and use short-lived OIDC tokens or repository secrets.',
  },
  {
    ruleId: 'secret.private-key',
    severity: 'critical',
    title: 'Private key header detected',
    pattern: /(-----BEGIN (?:[A-Z0-9 ]{1,40} )?PRIVATE KEY-----)/g,
    secretGroup: 1,
    remediation:
      'Revoke and regenerate the private key, and store keys outside version control in a secret manager.',
  },
  {
    ruleId: 'secret.stripe-key',
    severity: 'critical',
    title: 'Stripe API key detected',
    pattern: /\b((?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,255})\b/g,
    secretGroup: 1,
    remediation: 'Roll the Stripe key in the Stripe dashboard and inject it at runtime.',
  },
  {
    ruleId: 'secret.slack-token',
    severity: 'high',
    title: 'Slack token detected',
    pattern: /\b(xox[baprs]-[A-Za-z0-9-]{10,255})\b/g,
    secretGroup: 1,
    remediation: 'Revoke the Slack token in Slack app settings and store it in a secret manager.',
  },
  {
    ruleId: 'secret.openai-key',
    severity: 'critical',
    title: 'API secret key prefix detected',
    pattern: /\b(sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,255})\b/g,
    secretGroup: 1,
    minEntropy: 3.2,
    remediation: 'Revoke the API key immediately and inject it via runtime environment secrets.',
  },
  {
    ruleId: 'secret.jwt',
    severity: 'high',
    title: 'Hardcoded JSON Web Token (JWT) detected',
    pattern: /\b(eyJ[A-Za-z0-9_-]{10,256}\.eyJ[A-Za-z0-9_-]{10,512}\.[A-Za-z0-9_-]{10,256})\b/g,
    secretGroup: 1,
    minEntropy: 3.2,
    remediation:
      'Remove hardcoded JWTs from code and fixtures, and rotate the signing secret if the token is live.',
  },
  {
    ruleId: 'secret.url-credentials',
    severity: 'high',
    title: 'Credentials embedded in URL',
    pattern:
      /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{1,20}:\/\/([^/\s:@'"]{1,64}):([^/\s@'"]{4,128})@[^\s'"]+/gi,
    secretGroup: 2,
    remediation:
      'Remove credentials from the URL and supply authentication via environment variables or a secret store.',
  },
  {
    ruleId: 'secret.generic-high-entropy',
    severity: 'high',
    title: 'High-entropy secret assignment detected',
    pattern:
      /\b[A-Za-z0-9_.-]{0,48}(?:api[_-]?key|secret[_-]?key|auth[_-]?token|access[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|bearer[_-]?token)[A-Za-z0-9_.-]{0,32}["']?[ \t]*[:=][ \t]*["']([A-Za-z0-9/+_.~=-]{16,256})["']/gi,
    secretGroup: 1,
    minEntropy: 3.5,
    remediation:
      'Remove the hardcoded secret, rotate the credential and load it from a secure secret manager.',
  },
  {
    ruleId: 'secret.dotenv-leak',
    severity: 'high',
    title: 'Secret value in .env file',
    pattern:
      /^[ \t]*(?:export[ \t]+)?([A-Z0-9_]{0,64}(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|DSN)[A-Z0-9_]{0,32})[ \t]*=[ \t]*["']?([^\s'"#]{8,256})["']?/gim,
    secretGroup: 2,
    minEntropy: 2.8,
    envFileOnly: true,
    remediation:
      'Exclude .env files from version control via .gitignore, rotate leaked values and keep only placeholder values in .env.example.',
  },
];

function redactLineWithMatches(line: string, matchedSecrets: readonly string[]): string {
  const uniqueSecrets = Array.from(new Set(matchedSecrets.filter((s) => s.length >= 4)));
  const extraPatterns = uniqueSecrets.map((secret) => new RegExp(escapeRegExp(secret), 'g'));
  let redacted = redactSecrets(line, extraPatterns);
  for (const secret of uniqueSecrets) {
    if (redacted.includes(secret)) {
      redacted = redacted.split(secret).join('[REDACTED]');
    }
  }
  return trimSnippet(redacted);
}

export function scanLinesForSecrets(
  relPath: string,
  lines: readonly NumberedLine[],
): EvidenceFinding[] {
  const findings: EvidenceFinding[] = [];
  const isEnvFile = ENV_FILE_PATTERN.test(relPath) && !SAFE_ENV_EXAMPLE_PATTERN.test(relPath);

  for (const entry of lines) {
    if (entry.text.length === 0) continue;
    const bounded =
      entry.text.length > MAX_SCAN_LINE_CHARS
        ? entry.text.slice(0, MAX_SCAN_LINE_CHARS)
        : entry.text;

    let specificRuleMatchedOnLine = false;
    const lineMatches: Array<{ rule: SecretRule; matchedSecret: string; column: number }> = [];

    for (const rule of SECRET_RULES) {
      if (rule.envFileOnly === true && !isEnvFile) continue;
      if (
        (rule.ruleId === 'secret.generic-high-entropy' || rule.ruleId === 'secret.dotenv-leak') &&
        specificRuleMatchedOnLine
      ) {
        continue;
      }

      const flags = rule.pattern.flags.includes('g')
        ? rule.pattern.flags
        : `${rule.pattern.flags}g`;
      const regex = new RegExp(rule.pattern.source, flags);
      let match: RegExpExecArray | null;

      while ((match = regex.exec(bounded)) !== null) {
        const matchedSecret =
          rule.secretGroup !== undefined ? (match[rule.secretGroup] ?? match[0]) : match[0];

        if (isPlaceholderValue(matchedSecret)) {
          continue;
        }

        if (rule.minEntropy !== undefined && shannonEntropy(matchedSecret) < rule.minEntropy) {
          continue;
        }

        if (rule.ruleId !== 'secret.generic-high-entropy' && rule.ruleId !== 'secret.dotenv-leak') {
          specificRuleMatchedOnLine = true;
        }

        lineMatches.push({
          rule,
          matchedSecret,
          column: match.index + 1,
        });

        if (match.index === regex.lastIndex) {
          regex.lastIndex += 1;
        }
      }
    }

    if (lineMatches.length === 0) continue;

    const snippet = redactLineWithMatches(
      bounded,
      lineMatches.map((item) => item.matchedSecret),
    );

    for (const item of lineMatches) {
      findings.push({
        id: makeFindingId(item.rule.ruleId, relPath, entry.line, String(item.column)),
        ruleId: item.rule.ruleId,
        severity: item.rule.severity,
        title: item.rule.title,
        message: `${item.rule.title} in ${relPath} at line ${entry.line}.`,
        location: {
          path: relPath,
          line: entry.line,
          column: item.column,
        },
        snippet,
        remediation: item.rule.remediation,
        metadata: {
          category: 'secrets',
          entropy: Number(shannonEntropy(item.matchedSecret).toFixed(2)),
        },
      });
    }
  }

  return findings;
}

export function scanContentForSecrets(relPath: string, content: string): EvidenceFinding[] {
  const rawLines = content.split(/\r?\n/);
  const numbered: NumberedLine[] = rawLines.map((text, idx) => ({ line: idx + 1, text }));
  return scanLinesForSecrets(relPath, numbered);
}

export function scanFilesForSecrets(files: readonly ScannableFile[]): EvidenceFinding[] {
  const findings: EvidenceFinding[] = [];
  for (const file of files) {
    findings.push(...scanContentForSecrets(file.relPath, file.content));
  }
  return findings;
}
