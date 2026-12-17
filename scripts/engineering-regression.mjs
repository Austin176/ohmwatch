// SPDX-License-Identifier: AGPL-3.0-only
// Run against a read-only local corpus. No project upload or automatic retrieval.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [folder, root = resolve(import.meta.dirname, '..')] = process.argv.slice(2);
if (!folder) throw new Error('Usage: node scripts/engineering-regression.mjs BOARD_DIR [SOURCE_ROOT]');
const load = (file) => import(pathToFileURL(join(resolve(root), 'src', file)).href);
const { collectOfflineSnapshotFromProject } = await load('collector/offlineEdaParser.ts');
const { runDeterministicAuditWithCoverage } = await load('analyzer/rules.ts');
const { clonePresetPolicy } = await load('policy/boardPolicy.ts');
const corpus = JSON.parse(readFileSync(new URL('../docs/engineering-boards.json', import.meta.url)));
const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
for (const item of corpus) {
  try {
    const file = join(folder, item.file);
    if (digest(file) !== item.sha256) throw new Error('Source digest mismatch');
    const s = collectOfflineSnapshotFromProject(file);
    const { coverage: c, findings } = runDeterministicAuditWithCoverage(s, {
      policy: clonePresetPolicy('mcu-mainboard'),
    });
    if (digest(file) !== item.sha256) throw new Error('Source modified');
    const stages = Object.fromEntries(Object.entries(c.stageSummaries).map(([k, v]) => [k, v.conclusion]));
    const errors = Object.values(c.stageSummaries).filter((x) => x.runState === 'ERROR');
    if (errors.length) throw new Error(JSON.stringify(errors));
    console.log(
      JSON.stringify({
        file: item.file,
        sha256: item.sha256,
        components: s.components.length,
        nets: s.nets.length,
        segments: s.pcbTraceSegments?.length ?? 0,
        warnings: s.offlineCoverageWarnings ?? [],
        stages,
        matched: c.deviceCoverage.matchedBuiltinVerified,
        findings: findings.map((f) => [f.ruleId, f.conclusion, f.severity, f.designators, f.nets]),
        engineering: c.engineeringResults?.filter((r) => !['NOT_RUN', 'NOT_APPLICABLE'].includes(r.conclusion)),
      })
    );
  } catch (e) {
    console.error(item.file, e.message);
    process.exitCode = 1;
  }
}
