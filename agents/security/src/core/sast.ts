import { redactSecrets, type EvidenceFinding, type Severity } from '@ai-tools/agent-kit';
import { MAX_SCAN_LINE_CHARS, makeFindingId, trimSnippet, type ScannableFile } from './types.js';
import type { NumberedLine } from './secrets.js';

interface SastRule {
  ruleId: string;
  severity: Severity;
  title: string;
  pattern: RegExp;
  fileMatcher: (relPath: string) => boolean;
  remediation: string;
  cwe?: string;
}

const CODE_FILE_EXT = /\.(?:[cm]?[jt]sx?|py|rb|php|go|java|cs|sh|bash|zsh)$/i;
const WORKFLOW_FILE = /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i;
const CONFIG_OR_CODE = /\.(?:[cm]?[jt]sx?|py|rb|php|go|java|cs|ya?ml|json|toml|ini|conf|env)$/i;

function isCodeFile(relPath: string): boolean {
  return CODE_FILE_EXT.test(relPath);
}

function isWorkflowFile(relPath: string): boolean {
  return WORKFLOW_FILE.test(relPath);
}

function isConfigOrCode(relPath: string): boolean {
  return CONFIG_OR_CODE.test(relPath);
}

function isCommentLine(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed.startsWith('//') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('#')
  );
}

const SAST_RULES: readonly SastRule[] = [
  {
    ruleId: 'sast.eval-injection',
    severity: 'high',
    title: 'Dynamic code execution via eval or Function constructor',
    pattern: /\b(?:eval\s*\(|new\s+Function\s*\()/,
    fileMatcher: isCodeFile,
    remediation:
      'Replace eval() and new Function() with static parsing, structured data formats (JSON.parse) or an explicit dispatch table.',
    cwe: 'CWE-95',
  },
  {
    ruleId: 'sast.child-process-shell',
    severity: 'high',
    title: 'Subprocess invoked with shell: true',
    pattern: /\bshell\s*:\s*true\b/,
    fileMatcher: isCodeFile,
    remediation:
      'Pass executable and arguments as an array with shell: false to prevent command injection.',
    cwe: 'CWE-78',
  },
  {
    ruleId: 'sast.command-injection',
    severity: 'high',
    title: 'Shell command execution with interpolated string',
    pattern:
      /\b(?:exec|execSync)\s*\(\s*(?:`[^`\r\n]{0,300}\$\{[^}\r\n]{1,120}\}[^`\r\n]{0,300}`|['"][^'"\r\n]{0,200}['"]\s*\+)/,
    fileMatcher: isCodeFile,
    remediation:
      'Use execFile, execFileSync or spawn with an argument array and shell: false instead of interpolated shell strings.',
    cwe: 'CWE-78',
  },
  {
    ruleId: 'sast.dangerously-set-inner-html',
    severity: 'high',
    title: 'Raw HTML injection via dangerouslySetInnerHTML',
    pattern: /\bdangerouslySetInnerHTML\b/,
    fileMatcher: isCodeFile,
    remediation:
      'Render structured JSX instead of raw HTML, or sanitise HTML with a vetted allow-list sanitiser.',
    cwe: 'CWE-79',
  },
  {
    ruleId: 'sast.sql-interpolation',
    severity: 'high',
    title: 'SQL query built with string interpolation',
    pattern:
      /\b(?:(?:SELECT\b[^`\r\n]{1,120}\bFROM|UPDATE\b[^`\r\n]{1,80}\bSET|INSERT\s+INTO|DELETE\s+FROM)\b[^`\r\n]{0,200}\$\{[^}\r\n]{1,120}\}|(?:SELECT\b[^`\r\n]{0,80}\$\{[^}\r\n]{1,120}\}[^`\r\n]{0,80}\bFROM|UPDATE\b[^`\r\n]{0,80}\$\{[^}\r\n]{1,120}\}[^`\r\n]{0,80}\bSET)\b)/i,
    fileMatcher: isCodeFile,
    remediation:
      'Use parameterised queries or prepared statements instead of interpolating variables into SQL strings.',
    cwe: 'CWE-89',
  },
  {
    ruleId: 'sast.insecure-tls',
    severity: 'high',
    title: 'TLS certificate verification disabled',
    pattern: /\brejectUnauthorized\s*:\s*false\b|\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0['"]?/,
    fileMatcher: isConfigOrCode,
    remediation:
      'Keep TLS certificate verification enabled and configure a trusted CA bundle when connecting to internal services.',
    cwe: 'CWE-295',
  },
  {
    ruleId: 'sast.wildcard-cors-credentials',
    severity: 'high',
    title: 'Wildcard CORS origin combined with credentials',
    pattern:
      /(?:origin\s*:\s*['"]\*['"][^\r\n]{0,160}credentials\s*:\s*true|credentials\s*:\s*true[^\r\n]{0,160}origin\s*:\s*['"]\*['"])/,
    fileMatcher: isCodeFile,
    remediation:
      'Use an explicit allow-list of trusted origins whenever Access-Control-Allow-Credentials is enabled.',
    cwe: 'CWE-942',
  },
  {
    ruleId: 'sast.hardcoded-bind-all',
    severity: 'medium',
    title: 'Hardcoded bind address 0.0.0.0',
    pattern: /\b(?:listen|bind|host)\b[^\r\n]{0,60}['"]0\.0\.0\.0['"]/i,
    fileMatcher: isConfigOrCode,
    remediation:
      'Bind to 127.0.0.1 by default and make the bind address configurable via environment variables.',
    cwe: 'CWE-668',
  },
  {
    ruleId: 'sast.weak-crypto',
    severity: 'medium',
    title: 'Weak hash algorithm (MD5 or SHA-1) used',
    pattern: /\b(?:createHash|hashlib\.)\s*\(?\s*['"]?(?:md5|sha1)['"]?/i,
    fileMatcher: isCodeFile,
    remediation:
      'Use SHA-256 or SHA-512 for integrity checks, and Argon2id, scrypt or bcrypt for password hashing.',
    cwe: 'CWE-328',
  },
  {
    ruleId: 'sast.gha-script-injection',
    severity: 'high',
    title: 'Untrusted GitHub Actions event expression in run step',
    pattern:
      /\$\{\{\s*github\.event\.(?:issue|pull_request|comment|review|discussion|head_commit|commits|pages|workflow_run)\.[A-Za-z0-9_.-]{1,80}\s*\}\}/,
    fileMatcher: isWorkflowFile,
    remediation:
      'Pass untrusted github.event.* values through a step env: variable and quote "$VAR" in the shell script instead of inline ${{ ... }} interpolation.',
    cwe: 'CWE-78',
  },
];

function checkMultilineCors(relPath: string, lines: readonly NumberedLine[]): EvidenceFinding[] {
  if (!isCodeFile(relPath)) return [];
  const findings: EvidenceFinding[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const entry = lines[i] as NumberedLine;
    if (isCommentLine(entry.text)) continue;
    if (!/\borigin\s*:\s*['"]\*['"]/.test(entry.text)) continue;
    if (/\bcredentials\s*:\s*true\b/.test(entry.text)) continue;
    const windowEnd = Math.min(lines.length, i + 5);
    const windowStart = Math.max(0, i - 4);
    for (let j = windowStart; j < windowEnd; j += 1) {
      if (j === i) continue;
      const nearby = lines[j] as NumberedLine;
      if (Math.abs(nearby.line - entry.line) > 5) continue;
      if (isCommentLine(nearby.text)) continue;
      if (/\bcredentials\s*:\s*true\b/.test(nearby.text)) {
        const boundedLine =
          entry.text.length > MAX_SCAN_LINE_CHARS
            ? entry.text.slice(0, MAX_SCAN_LINE_CHARS)
            : entry.text;
        findings.push({
          id: makeFindingId('sast.wildcard-cors-credentials', relPath, entry.line, 'multiline'),
          ruleId: 'sast.wildcard-cors-credentials',
          severity: 'high',
          title: 'Wildcard CORS origin combined with credentials',
          message: `Wildcard CORS origin combined with credentials in ${relPath} at line ${entry.line}.`,
          location: {
            path: relPath,
            line: entry.line,
          },
          snippet: trimSnippet(redactSecrets(boundedLine)),
          remediation:
            'Use an explicit allow-list of trusted origins whenever Access-Control-Allow-Credentials is enabled.',
          metadata: {
            category: 'sast',
            cwe: 'CWE-942',
          },
        });
        break;
      }
    }
  }
  return findings;
}

const GHA_RUN_LINE = /^([ \t]*)(-[ \t]+)?run[ \t]*:(.*)$/;
const YAML_MAPPING_KEY = /^[A-Za-z0-9_-]+[ \t]*:/;

export function scanLinesForSast(
  relPath: string,
  lines: readonly NumberedLine[],
): EvidenceFinding[] {
  const findings: EvidenceFinding[] = [];
  const applicableRules = SAST_RULES.filter((rule) => rule.fileMatcher(relPath));
  if (applicableRules.length === 0) return findings;

  const workflowFile = isWorkflowFile(relPath);
  let runBlockParentIndent: number | null = null;
  let runBlockKeyIndent: number | null = null;

  for (const entry of lines) {
    if (entry.text.length === 0) continue;
    const bounded =
      entry.text.length > MAX_SCAN_LINE_CHARS
        ? entry.text.slice(0, MAX_SCAN_LINE_CHARS)
        : entry.text;

    if (workflowFile) {
      const trimmed = bounded.trim();
      if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    } else if (isCommentLine(bounded)) {
      continue;
    }

    let inRunStep = false;
    if (workflowFile) {
      const trimmed = bounded.trimStart();
      const indent = bounded.length - trimmed.length;

      if (runBlockParentIndent !== null && runBlockKeyIndent !== null) {
        if (
          indent <= runBlockParentIndent ||
          (indent <= runBlockKeyIndent && YAML_MAPPING_KEY.test(trimmed))
        ) {
          runBlockParentIndent = null;
          runBlockKeyIndent = null;
        }
      }

      const runMatch = GHA_RUN_LINE.exec(bounded);
      if (runMatch !== null) {
        const rest = (runMatch[3] ?? '').trim();
        if (rest === '' || /^[|>][+-]?(?:[ \t]+#.*)?$/.test(rest)) {
          runBlockParentIndent = indent;
          runBlockKeyIndent = (runMatch[1]?.length ?? 0) + (runMatch[2]?.length ?? 0);
          inRunStep = false;
        } else {
          runBlockParentIndent = null;
          runBlockKeyIndent = null;
          inRunStep = true;
        }
      } else {
        inRunStep = runBlockParentIndent !== null;
      }
    }

    for (const rule of applicableRules) {
      if (rule.ruleId === 'sast.gha-script-injection' && !inRunStep) continue;
      const match = rule.pattern.exec(bounded);
      if (match === null) continue;
      const column = match.index + 1;
      findings.push({
        id: makeFindingId(rule.ruleId, relPath, entry.line, String(column)),
        ruleId: rule.ruleId,
        severity: rule.severity,
        title: rule.title,
        message: `${rule.title} in ${relPath} at line ${entry.line}.`,
        location: {
          path: relPath,
          line: entry.line,
          column,
        },
        snippet: trimSnippet(redactSecrets(bounded)),
        remediation: rule.remediation,
        metadata: {
          category: 'sast',
          ...(rule.cwe !== undefined ? { cwe: rule.cwe } : {}),
        },
      });
    }
  }

  findings.push(...checkMultilineCors(relPath, lines));
  return findings;
}

export function scanContentForSast(relPath: string, content: string): EvidenceFinding[] {
  const rawLines = content.split(/\r?\n/);
  const numbered: NumberedLine[] = rawLines.map((text, idx) => ({ line: idx + 1, text }));
  return scanLinesForSast(relPath, numbered);
}

export function scanFilesForSast(files: readonly ScannableFile[]): EvidenceFinding[] {
  const findings: EvidenceFinding[] = [];
  for (const file of files) {
    findings.push(...scanContentForSast(file.relPath, file.content));
  }
  return findings;
}
