import { invokeCode, listSessions, resolveLcedaBinary } from './cli/lceda.ts';
import { runDeterministicAudit, type ProjectSnapshot } from './analyzer/rules.ts';

async function cmdDoctor(): Promise<void> {
  const bin = resolveLcedaBinary();
  console.log(`[OhmWatch] LCEDA binary: ${bin}`);
  const sessions = await listSessions();
  console.log(`[OhmWatch] Active sessions: ${sessions.length}`);
  for (const s of sessions) {
    console.log(`  - ${s.sessionId} | ${s.title} | status=${s.status}`);
  }
}

async function cmdScan(): Promise<void> {
  const sessions = await listSessions();
  if (sessions.length === 0) {
    throw new Error('未检测到运行中的嘉立创EDA专业版会话，请先打开客户端。');
  }
  const session = sessions[0];
  console.log(`[OhmWatch] Connecting to session ${session.sessionId} (${session.title})...`);

  const snapshot = await invokeCode<ProjectSnapshot>(
    session.sessionId,
    `
      const proj = await eda.dmt_Project.getCurrentProjectInfo();
      const compsRaw = await eda.sch_PrimitiveComponent.getAll() || [];
      const components = [];
      for (const c of compsRaw) {
        const pinsRaw = (typeof c.getAllPins === 'function') ? (await c.getAllPins() || []) : [];
        components.push({
          designator: c.getState_Designator?.() || '?',
          name: c.getState_Name?.() || '',
          lcscId: c.getState_SupplierId?.() || '',
          pins: pinsRaw.map(p => ({
            number: String(p.getState_PinNumber?.() || ''),
            name: String(p.getState_PinName?.() || ''),
            net: String(p.getState_Net?.() || '')
          }))
        });
      }
      const schDrcPassed = await eda.sch_Drc.check(false, false, false);
      return {
        projectName: proj?.friendlyName || 'Untitled',
        projectUuid: proj?.uuid,
        components,
        nets: [],
        schDrcPassed
      };
    `,
  );

  const findings = runDeterministicAudit(snapshot);
  console.log(`\n[OhmWatch] Project: ${snapshot.projectName} | Components: ${snapshot.components.length} | SCH DRC: ${snapshot.schDrcPassed ? 'PASS' : 'FAIL'}`);
  console.log(`[OhmWatch] Findings: ${findings.length}`);
  for (const f of findings) {
    console.log(`  [${f.severity.toUpperCase()}] ${f.ruleId} - ${f.title}`);
    console.log(`    Devices: ${f.designators.join(', ')}`);
    console.log(`    Evidence: ${f.evidence}`);
    console.log(`    Suggestion: ${f.suggestion}`);
  }
}

async function main(): Promise<void> {
  const cmd = process.argv[2] || 'doctor';
  if (cmd === 'doctor') {
    await cmdDoctor();
  } else if (cmd === 'scan') {
    await cmdScan();
  } else {
    console.log('Usage: node src/index.ts <doctor|scan>');
  }
}

main().catch((err) => {
  console.error('[OhmWatch] Error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
