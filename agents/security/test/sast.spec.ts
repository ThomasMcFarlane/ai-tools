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

  it('detects multiline wildcard CORS with credentials and ignores commented credentials', () => {
    const code = ['app.use(cors({', '  origin: "*",', '  credentials: true,', '}));'].join('\n');

    const findings = scanContentForSast('src/server.ts', code);
    expect(findings.some((f) => f.ruleId === 'sast.wildcard-cors-credentials')).toBe(true);

    const commentedCode = [
      'app.use(cors({',
      '  origin: "*",',
      '  // credentials: true,',
      '}));',
    ].join('\n');
    const commentedFindings = scanContentForSast('src/server.ts', commentedCode);
    expect(commentedFindings.some((f) => f.ruleId === 'sast.wildcard-cors-credentials')).toBe(
      false,
    );
  });

  it('does not trigger sql-interpolation on non-SQL prose containing update or select', () => {
    const code = [
      'throw new Error(`Failed to update ${resourceName}`);',
      'console.log(`Please select ${optionName} to continue`);',
      'db.query(`UPDATE users SET name = "${name}" WHERE id = 1`);',
    ].join('\n');

    const findings = scanContentForSast('src/service.ts', code);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.ruleId).toBe('sast.sql-interpolation');
    expect(findings[0]?.location?.line).toBe(3);
  });

  it('detects GitHub Actions script injection only in run steps and ignores comments, env, if and with', () => {
    const workflow = [
      'name: CI',
      'on: [pull_request]',
      'jobs:',
      '  lint:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      # - run: echo "${{ github.event.pull_request.title }}"',
      '      - name: Safe step',
      '        if: ${{ github.event.pull_request.title != "" }}',
      '        uses: actions/example@v1',
      '        with:',
      '          title: ${{ github.event.pull_request.title }}',
      '        env:',
      '          PR_TITLE: ${{ github.event.pull_request.title }}',
      '      - run: echo "${{ github.event.pull_request.title }}"',
      '      - name: Multiline run',
      '        run: |',
      '          echo "starting"',
      '          echo "${{ github.event.issue.body }}"',
      '        env:',
      '          ISSUE_BODY: ${{ github.event.issue.body }}',
    ].join('\n');

    const workflowFindings = scanContentForSast('.github/workflows/ci.yml', workflow);
    const ghaFindings = workflowFindings.filter((f) => f.ruleId === 'sast.gha-script-injection');
    expect(ghaFindings).toHaveLength(2);
    expect(ghaFindings.map((f) => f.location?.line)).toEqual([15, 19]);

    const docFindings = scanContentForSast('docs/ci.md', workflow);
    expect(docFindings).toHaveLength(0);
  });

  it('redacts secrets in SAST snippets before trimming', () => {
    const awsKey = ['AKIA', '9Z8Y7X6W5V4U3T2S'].join('');
    const line = `eval(userInput); // ${'x'.repeat(165)} ${awsKey}`;
    const findings = scanContentForSast('src/eval.ts', line);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.snippet).not.toContain('AKIA');
    expect(findings[0]?.snippet).toContain('[REDACTED]');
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
