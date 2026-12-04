import { writeFileSync } from 'node:fs';
import { listSessions, resolveLcedaBinary } from './cli/lceda.ts';
import { collectProjectSnapshot } from './collector/lcedaCollector.ts';
import { runDeterministicAudit, type Severity } from './analyzer/rules.ts';

const SEVERITY_ORDER: Record<Severity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

async function cmdDoctor(): Promise<void> {
  const bin = resolveLcedaBinary();
  console.log(`[OhmWatch] LCEDA binary: ${bin}`);
  const sessions = await listSessions();
  console.log(`[OhmWatch] Active sessions: ${sessions.length}`);
  for (const s of sessions) {
    console.log(`  - ${s.sessionId} | ${s.title} | status=${s.status}`);
  }
}

async function cmdScan(args: string[]): Promise<void> {
  const outIdx = args.indexOf('--out');
  const outPath = outIdx !== -1 ? args[outIdx + 1] : undefined;
  const asJson = args.includes('--json');

  const sessions = await listSessions();
  if (sessions.length === 0) {
    throw new Error('未检测到运行中的嘉立创EDA专业版会话，请先打开客户端。');
  }
  const session = sessions[0];
  if (!asJson) {
    console.log(`[OhmWatch] Connecting to session ${session.sessionId} (${session.title})...`);
  }

  const snapshot = await collectProjectSnapshot(session.sessionId);
  const findings = runDeterministicAudit(snapshot).sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
  );

  const report = {
    tool: 'OhmWatch',
    version: '0.2.1',
    project: {
      name: snapshot.projectName,
      uuid: snapshot.projectUuid,
      boardName: snapshot.boardName,
      capturedAt: snapshot.capturedAt,
      netlistSource: snapshot.netlistSource,
      componentCount: snapshot.components.length,
      netCount: snapshot.nets.length,
      schDrcPassed: snapshot.schDrcPassed,
      schDrcStrictPassed: snapshot.schDrcStrictPassed,
      schDrcItemCount: snapshot.schDrcItems.length,
      pcbDrcState: snapshot.pcbDrcState,
      pcbDrcCount: snapshot.pcbDrcItems.length,
    },
    summary: {
      total: findings.length,
      critical: findings.filter((f) => f.severity === 'critical').length,
      high: findings.filter((f) => f.severity === 'high').length,
      medium: findings.filter((f) => f.severity === 'medium').length,
      low: findings.filter((f) => f.severity === 'low').length,
      autoFixable: findings.filter((f) => f.autoFixable).length,
    },
    findings,
  };

  if (outPath) {
    writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf-8');
  }

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(
    `\n[OhmWatch] Project: ${report.project.name} | Source: ${report.project.netlistSource} | Components: ${report.project.componentCount} | Nets: ${report.project.netCount}`,
  );
  console.log(
    `[OhmWatch] Native DRC: SCH=${report.project.schDrcPassed ? 'PASS' : 'FAIL'} (items=${report.project.schDrcItemCount}) | PCB=${report.project.pcbDrcState} (violations=${report.project.pcbDrcCount})`,
  );
  console.log(
    `[OhmWatch] Summary: total=${report.summary.total} (critical=${report.summary.critical}, high=${report.summary.high}, medium=${report.summary.medium}, low=${report.summary.low}, autoFixable=${report.summary.autoFixable})`,
  );

  for (const f of findings) {
    console.log(`\n  [${f.severity.toUpperCase()}] ${f.ruleId} (${f.category}) - ${f.title}`);
    if (f.designators.length > 0) console.log(`    Devices: ${f.designators.join(', ')}`);
    if (f.nets.length > 0) console.log(`    Nets/Pins: ${f.nets.join(', ')}`);
    console.log(`    Evidence: ${f.evidence}`);
    console.log(`    Suggestion: ${f.suggestion}`);
  }
}

async function main(): Promise<void> {
  const [cmd = 'doctor', ...rest] = process.argv.slice(2);
  if (cmd === 'doctor') {
    await cmdDoctor();
  } else if (cmd === 'scan') {
    await cmdScan(rest);
  } else {
    console.log('Usage: node src/index.ts <doctor|scan> [--json] [--out <report.json>]');
  }
}

main().catch((err) => {
  console.error('[OhmWatch] Error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
