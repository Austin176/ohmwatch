import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function evaluate(json: string) {
  const report = JSON.parse(json);
  const { findings, coverage, summary } = report;
  if (report.tool !== 'OhmWatch' || report.mode !== 'offline-readonly' ||
      !Array.isArray(findings) || summary?.total !== findings.length ||
      !Array.isArray(coverage?.ruleEvaluations) || !coverage.ruleEvaluations.length ||
      !Array.isArray(coverage.engineeringResults) || !coverage.stageSummaries?.SCH ||
      coverage.ruleEvaluations.some((row: { runState: string }) =>
        !['COMPLETED', 'NOT_RUN', 'UNSUPPORTED'].includes(row.runState))) {
    throw new Error('Invalid offline report');
  }
  const statuses = new Set<string>();
  for (const [index, row] of [...findings, ...coverage.ruleEvaluations, ...coverage.engineeringResults,
                     ...Object.values(coverage.stageSummaries)].entries()) {
    if (row.runState && !['COMPLETED', 'NOT_RUN', 'UNSUPPORTED'].includes(row.runState))
      throw new Error('Incomplete scan');
    if (row.conclusion === 'NOT_RUN' && index >= findings.length && row.runState !== 'COMPLETED') continue;
    if (!['PASS', 'FAIL', 'RISK', 'UNKNOWN', 'NOT_APPLICABLE', 'N/A'].includes(row.conclusion))
      throw new Error('Invalid conclusion');
    statuses.add(row.conclusion);
  }
  if (coverage.stageSummaries.SCH.runState !== 'COMPLETED') throw new Error('Missing schematic scan');
  // Recompute from rows so the standalone gate also supports older scanner pins.
  const counts: Record<string, number> = { PASS: 0, FAIL: 0, RISK: 0, UNKNOWN: 0, 'N/A': 0, NOT_RUN: 0, UNSUPPORTED: 0 };
  for (const row of coverage.ruleEvaluations) {
    const key = row.runState !== 'COMPLETED' ? row.runState :
      row.conclusion === 'NOT_APPLICABLE' ? 'N/A' : row.conclusion;
    counts[key]++;
  }
  const stages = ['SCH', 'PCB', 'GBR', 'SYNC'].map(key => {
    const stage = coverage.stageSummaries[key];
    const state = stage?.runState === 'COMPLETED' ? stage.conclusion : stage?.runState ?? 'UNKNOWN';
    return key + '=' + state;
  });
  return {
    details: Object.entries(counts).map(([k, v]) => k + '=' + v).join(' · ') + ' / ' + stages.join(' · '),
    failed: statuses.has('FAIL'),
    review: statuses.has('RISK') || statuses.has('UNKNOWN') || !statuses.has('PASS'),
    total: findings.length,
  };
}

const limit = 64 * 1024 * 1024;
export function scanProject(cli: string, project: string) {
  const json = execFileSync(process.execPath, [resolve(cli), 'scan', '--project', project,
    '--offline', '--json'], { cwd: dirname(project), encoding: 'utf8', timeout: 120000,
    maxBuffer: limit, stdio: ['ignore', 'pipe', 'pipe'] });
  return evaluate(json);
}

export function reviewPR(repo: string, cli: string, base: string, head: string, summary: string) {
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args],
    { maxBuffer: limit, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = (line: string) => appendFileSync(summary, line + '\n');
  log('## OhmWatch · offline review\n');
  const decode = (data: Buffer) => new TextDecoder('utf-8', { fatal: true }).decode(data).split('\0');
  log('Offline only · native DRC and format NOT_RUN · missing layers remain unverified · no sign-off.\n');
  const fields = decode(git('diff', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff',
    '--diff-filter=ACDMT', '-z', base + '...' + head, '--'));
  let blocked = false;
  let count = 0;
  const projects = new Set<string>();
  const manifests = new Map<string, string[]>();
  const entries = new Map<string, string>();
  const parent = (name: string) => name.slice(0, name.lastIndexOf('/') + 1);
  const labelFor = (name: string) => (++count) + '. ' + name.replace(/[^a-zA-Z0-9./-]/g, '?').slice(-160);
  if (fields.some((name, i) => i % 2 && /\.(eprj3|esch2|epcb2)$/i.test(name))) {
    for (const entry of decode(git('ls-tree', '-rz', head))) {
      const name = entry.slice(entry.indexOf('\t') + 1);
      if (!/\.(eprj3|esch2|epcb2)$/i.test(name)) continue;
      entries.set(name, entry);
      if (/\.eprj3$/i.test(name)) {
        const dir = parent(name);
        const list = manifests.get(dir) ?? [];
        list.push(name);
        manifests.set(dir, list);
      }
    }
  }
  function owners(name: string) {
    let dir = parent(name);
    while (dir && !manifests.has(dir)) dir = parent(dir.slice(0, -1));
    return manifests.get(dir) ?? [];
  }
  for (let i = 0; i < fields.length - 1; i += 2) {
    const name = fields[i + 1];
    if (/\.(esch2|epcb2)$/i.test(name)) {
      const candidates = owners(name);
      if (candidates.length === 1) projects.add(candidates[0]);
      else {
        blocked = true;
        log(labelFor(name) + ' — blocked (' + (candidates.length ? 'ambiguous' : 'missing') + ' HEAD manifest)');
      }
    } else if (/\.(epro2|eprj3)$/i.test(name) && !fields[i].endsWith(' D')) {
      const [, mode, , oid] = fields[i].split(' ');
      entries.set(name, mode + ' blob ' + oid + '\t' + name);
      projects.add(name);
    }
  }
  const blobId = (entry: string) => {
    const id = entry.match(/^100(?:644|755) blob ([a-f0-9]+)\t/)?.[1];
    if (!id) throw new Error('Unsafe project entry');
    return id;
  };
  for (const name of projects) {
    const label = labelFor(name);
    const ext = name.slice(name.lastIndexOf('.')).toLowerCase();
    try {
      const oid = blobId(entries.get(name)!);
      const cwd = mkdtempSync(join(tmpdir(), 'ohmwatch-'));
      const project = join(cwd, 'board' + ext);
      writeFileSync(project, git('cat-file', 'blob', oid));
      if (ext === '.eprj3') {
        // The manifest alone contains no schematic or PCB evidence.
        let bytes = 0, index = 0;
        for (const [path, entry] of entries) {
          const suffix = path.match(/\.(esch2|epcb2)$/i)?.[0];
          if (!suffix || !owners(path).includes(name)) continue;
          const data = git('cat-file', 'blob', blobId(entry));
          bytes += data.length;
          if (bytes > limit) throw new Error('Project too large');
          writeFileSync(join(cwd, index++ + suffix), data);
        }
      }
      const result = scanProject(cli, project);
      blocked ||= result.failed;
      log(label + ' — ' + result.total + ' findings · ' + result.details + (result.failed ? ' · blocking FAIL' : '') +
        (result.review ? ' · RISK/UNKNOWN or insufficient evidence — manual review required' : ''));
      if (result.review) console.log('::warning::OhmWatch manual review required. See Job Summary.');
    } catch (err) {
      let reason = 'input, scan or report error';
      if (err instanceof Error && 'stdout' in err && typeof err.stdout === 'string') {
        try {
          const code = JSON.parse(err.stdout).error?.code;
          if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) reason = code;
        } catch { /* Never echo raw scanner output into Markdown. */ }
      } else if (err instanceof Error && ['Unsafe project entry', 'Project too large', 'Invalid offline report',
        'Incomplete scan', 'Invalid conclusion', 'Missing schematic scan'].includes(err.message)) reason = err.message;
      log(label + ' — blocked (' + reason + ')');
      blocked = true;
    }
  }
  if (!count) log('No changed board files.');
  return blocked ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , repo, cli, base, head] = process.argv;
  try {
    if (repo === '--report') {
      const result = evaluate(readFileSync(cli, 'utf8'));
      if (result.review) console.log('Manual review required');
      process.exitCode = result.failed ? 1 : 0;
    } else {
      process.exitCode = reviewPR(repo, cli, base, head, process.env.GITHUB_STEP_SUMMARY!);
    }
  } catch {
    console.error('OhmWatch gate failed to process input or write the summary.');
    process.exitCode = 1;
  }
}
