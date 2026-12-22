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
  return {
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
  const fields = decode(git('diff', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff',
    '--diff-filter=ACMT', '-z', base + '...' + head, '--'));
  let blocked = false;
  let count = 0;
  for (let i = 0; i < fields.length - 1; i += 2) {
    const name = fields[i + 1];
    const ext = name.match(/\.(epro2|eprj3)$/i)?.[0].toLowerCase();
    if (!ext) continue;
    // Keep hostile filenames out of shell commands, workflow commands and Markdown.
    const label = (++count) + '. ' + name.replace(/[^a-zA-Z0-9./-]/g, '?').slice(-160);
    try {
      const [, mode, , oid] = fields[i].split(' ');
      if (!/^100(644|755)$/.test(mode)) throw new Error('Not a regular blob');
      const cwd = mkdtempSync(join(tmpdir(), 'ohmwatch-'));
      const project = join(cwd, 'board' + ext);
      writeFileSync(project, git('cat-file', 'blob', oid));
      if (ext === '.eprj3') {
        // The manifest alone contains no schematic or PCB evidence.
        const dir = name.slice(0, name.lastIndexOf('/') + 1);
        const entries = decode(git('ls-tree', '-rz', head + ':' + dir));
        let bytes = 0;
        for (const [index, entry] of entries.entries()) {
          const suffix = entry.match(/\.(esch2|epcb2)$/i)?.[0];
          if (!suffix) continue;
          const blob = entry.match(/^100(?:644|755) blob ([a-f0-9]+)\t/)?.[1];
          if (!blob) throw new Error('Unsafe project entry');
          const data = git('cat-file', 'blob', blob);
          bytes += data.length;
          if (bytes > limit) throw new Error('Project too large');
          writeFileSync(join(cwd, index + suffix), data);
        }
      }
      const result = scanProject(cli, project);
      blocked ||= result.failed;
      log(label + ' — ' + result.total + ' findings · ' + (result.failed ? 'FAIL' : 'no FAIL') +
        (result.review ? ' · RISK/UNKNOWN or insufficient evidence — manual review required' : ''));
      if (result.review) console.log('::warning::OhmWatch manual review required. See Job Summary.');
    } catch {
      log(label + ' — blocked (input, scan or report error)');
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
