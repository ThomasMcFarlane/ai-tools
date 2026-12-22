import type { EvidenceEnvelope, Learning } from '@ai-tools/agent-kit';

export function formatEnvelopeHuman(envelope: EvidenceEnvelope): string {
  const lines: string[] = [];
  lines.push(`[${envelope.status.toUpperCase()}] ${envelope.command}: ${envelope.target}`);
  lines.push(envelope.summary);

  if (envelope.checks.length > 0) {
    lines.push('');
    lines.push('Checks:');
    for (const check of envelope.checks) {
      const detail = check.details !== undefined ? ` - ${check.details}` : '';
      lines.push(`  [${check.status.toUpperCase()}] ${check.name}${detail}`);
    }
  }

  if (envelope.findings.length > 0) {
    lines.push('');
    lines.push('Findings:');
    for (const finding of envelope.findings) {
      const loc =
        finding.location?.path !== undefined
          ? ` (${finding.location.path}${finding.location.line !== undefined ? `:${finding.location.line}` : ''})`
          : finding.location?.url !== undefined
            ? ` (${finding.location.url})`
            : '';
      lines.push(`  [${finding.severity.toUpperCase()}] ${finding.ruleId}: ${finding.title}${loc}`);
      lines.push(`    ${finding.message}`);
    }
  }

  if (envelope.artifacts.length > 0) {
    lines.push('');
    lines.push('Artifacts:');
    for (const artifact of envelope.artifacts) {
      lines.push(`  [${artifact.kind}] ${artifact.path}`);
    }
  }

  return lines.join('\n');
}

export function formatLearningsHuman(learnings: readonly Learning[]): string {
  if (learnings.length === 0) {
    return 'No learnings recorded.';
  }
  return learnings
    .map((entry) => {
      const site = entry.site !== null ? ` site=${entry.site}` : '';
      const exp = entry.expires !== null ? ` expires=${entry.expires}` : '';
      return `${entry.ts} [${entry.kind}] ${entry.key}=${JSON.stringify(entry.value)}${site}${exp}`;
    })
    .join('\n');
}
