import type { EvidenceEnvelope, Learning } from '@ai-tools/agent-kit';

export function formatEnvelope(envelope: EvidenceEnvelope): string {
  const lines: string[] = [];
  lines.push(`webmaster ${envelope.command}: ${envelope.target}`);
  lines.push(`status: ${envelope.status.toUpperCase()} - ${envelope.summary}`);
  lines.push('');

  if (envelope.checks.length > 0) {
    lines.push('Checks:');
    for (const check of envelope.checks) {
      const detail =
        check.details !== undefined && check.details !== '' ? ` - ${check.details}` : '';
      lines.push(`  [${check.status.toUpperCase()}] ${check.id}: ${check.name}${detail}`);
    }
  }

  if (envelope.findings.length > 0) {
    lines.push('');
    lines.push('Findings:');
    for (const finding of envelope.findings) {
      lines.push(`  [${finding.severity.toUpperCase()}] ${finding.ruleId}: ${finding.title}`);
      lines.push(`    ${finding.message}`);
      if (finding.remediation !== undefined && finding.remediation !== '') {
        lines.push(`    Remediation: ${finding.remediation}`);
      }
    }
  }

  return lines.join('\n');
}

export function formatLearnings(entries: readonly Learning[]): string {
  if (entries.length === 0) return 'no learnings';
  const lines = ['kind\tsite\tkey\tvalue\texpires'];
  for (const entry of entries) {
    lines.push(
      [
        entry.kind,
        entry.site ?? '-',
        entry.key,
        JSON.stringify(entry.value),
        entry.expires ?? '-',
      ].join('\t'),
    );
  }
  return lines.join('\n');
}
