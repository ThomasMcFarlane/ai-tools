import { describe, expect, it } from 'vitest';
import { scanContentForSast } from '../src/core/sast.js';

describe('SAST pattern scanner', () => {
  it('detects dangerous JavaScript and TypeScript sinks', () => {
    const code = [
      'const out = eval(userInput);',
      'const fn = new Function("return " + expr);',
      'spawn("ls", ["-la"], { shell: true });',
      'execSync(`rm -rf ${dir}`);',
      'return <div dangerouslySetInnerHTML={{ __html: html }} />;',
      'db.query(`SELECT * FROM users WHERE id = ${userId}`);',
      'const agent = new https.Agent({ rejectUnauthorized: false });',
      'app.use(cors({ origin: "*", credentials: true }));',
      'server.listen(8080, "0.0.0.0");',
      'const digest = crypto.createHash("md5").update(password).digest("hex");',
    ].join('\n');

    const findings = scanContentForSast('src/app.tsx', code);
    const rules = new Set(findings.map((f) => f.ruleId));

    expect(rules.has('sast.eval-injection')).toBe(true);
    expect(rules.has('sast.child-process-shell')).toBe(true);
    expect(rules.has('sast.command-injection')).toBe(true);
    expect(rules.has('sast.dangerously-set-inner-html')).toBe(true);
    expect(rules.has('sast.sql-interpolation')).toBe(true);
    expect(rules.has('sast.insecure-tls')).toBe(true);
    expect(rules.has('sast.wildcard-cors-credentials')).toBe(true);
    expect(rules.has('sast.hardcoded-bind-all')).toBe(true);
    expect(rules.has('sast.weak-crypto')).toBe(true);
  });

  it('detects multiline wildcard CORS with credentials', () => {
    const code = ['app.use(cors({', '  origin: "*",', '  credentials: true,', '}));'].join('\n');

    const findings = scanContentForSast('src/server.ts', code);
    expect(findings.some((f) => f.ruleId === 'sast.wildcard-cors-credentials')).toBe(true);
  });

  it('detects GitHub Actions script injection in workflow files only', () => {
    const workflow = [
      'name: CI',
      'on: [pull_request]',
      'jobs:',
      '  lint:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: echo "${{ github.event.pull_request.title }}"',
    ].join('\n');

    const workflowFindings = scanContentForSast('.github/workflows/ci.yml', workflow);
    expect(workflowFindings.some((f) => f.ruleId === 'sast.gha-script-injection')).toBe(true);

    const docFindings = scanContentForSast('docs/ci.md', workflow);
    expect(docFindings).toHaveLength(0);
  });

  it('ignores comment lines in code files and stays fast on long lines', () => {
    const code = [
      '// eval(userInput) is forbidden here',
      `const x = "${'SELECT '.repeat(5_000)}";`,
    ].join('\n');

    const start = Date.now();
    const findings = scanContentForSast('src/safe.ts', code);
    expect(Date.now() - start).toBeLessThan(500);
    expect(findings).toHaveLength(0);
  });
});
