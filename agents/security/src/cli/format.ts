import type { EvidenceEnvelope, Learning } from '@ai-tools/agent-kit';

export function formatEnvelopeText(envelope: EvidenceEnvelope): string {
  const lines: string[] = [];
  lines.push(`[${envelope.status.toUpperCase()}] ${envelope.command}: ${envelope.summary}`);
  if (envelope.checks.length > 0) {
    lines.push('Checks:');
    for (const check of envelope.checks) {
      const detail = check.details ? ` — ${check.details}` : '';
      lines.push(`  - [${check.status}] ${check.name}${detail}`);
    }
  }
  if (envelope.findings.length > 0) {
    lines.push('Findings:');
    for (const finding of envelope.findings) {
      const loc =
        finding.location?.path !== undefined
          ? `${finding.location.path}${finding.location.line !== undefined ? `:${finding.location.line}` : ''}`
          : '-';
      lines.push(`  - [${finding.severity}] ${finding.ruleId} (${loc}): ${finding.title}`);
      if (finding.snippet !== undefined && finding.snippet !== '') {
        lines.push(`      ${finding.snippet}`);
      }
      if (finding.remediation !== undefined && finding.remediation !== '') {
        lines.push(`      Fix: ${finding.remediation}`);
      }
    }
  }
  return lines.join('\n');
}

export function formatLearningsText(entries: readonly Learning[]): string {
  if (entries.length === 0) return 'no learnings';
  const lines: string[] = [];
  for (const entry of entries) {
    const scope = entry.site ?? '-';
    const expires = entry.expires ?? '-';
    lines.push(`${entry.kind}\t${scope}\t${entry.key}\t${JSON.stringify(entry.value)}\t${expires}`);
  }
  return lines.join('\n');
}
