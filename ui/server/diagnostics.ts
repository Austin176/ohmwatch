// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';

const stages = ['validate', 'queue', 'collect', 'audit', 'preflight', 'prepare', 'commit'] as const;
type Stage = typeof stages[number];
const errors = ['invalid_request', 'invalid_field', 'project_missing', 'gerber_missing', 'invalid_policy',
  'source_changed', 'invalid_archive', 'invalid_gerber', 'manifest_missing', 'ambiguous_project',
  'unsupported_project', 'offline_no_evidence', 'scan_cancelled', 'request_failed'] as const;
const defaultLimit = 512 * 1024;

export function scanDiagnostics(dir: string, version: string, mode: string,
  limit = Number(process.env.OHMWATCH_DIAGNOSTICS_MAX_BYTES)) {
  const maxBytes = Number.isSafeInteger(limit) && limit > 0 ? limit : defaultLimit;
  const file = join(dir, 'scan.jsonl');
  function append(line: string) {
    try {
      const size = Buffer.byteLength(line);
      if (size > maxBytes) return;
      mkdirSync(dir, { recursive: true });
      if (existsSync(file) && statSync(file).size + size > maxBytes) {
        if (existsSync(file + '.1')) renameSync(file + '.1', file + '.2');
        renameSync(file, file + '.1');
      }
      appendFileSync(file, line, { mode: 0o600 });
    } catch {
      // Diagnostics must never change a scan result or expose a filesystem error.
    }
  }

  return function startScan() {
    const requestId = randomUUID();
    const started = performance.now();
    let since = started;
    let stage: Stage = 'validate';
    let finished = false;
    let engine = 'undecided', cache = 'unchecked', fallback = 'none';
    const durationsMs: Partial<Record<Stage, number>> = {};
    // Never serialize caller objects, headers, request IDs, paths or error text.
    function emit(result: 'running' | 'failed' | 'cancelled' | 'committed', errorCode?: string) {
      append(JSON.stringify({
        time: new Date().toISOString(), event: 'scan', requestId,
        version: /^\d+\.\d+\.\d+$/.test(version) ? version : 'unknown',
        mode: ['installed', 'portable', 'dev'].includes(mode) ? mode : 'unknown',
        stage, engine, cache, fallback, durationsMs, elapsedMs: Math.round(performance.now() - started),
        result, errorCode: result === 'cancelled' ? 'scan_cancelled' : result === 'failed'
          ? errors.find(code => code === errorCode) ?? 'request_failed' : null,
      }) + '\n');
    }
    function measure() {
      const now = performance.now();
      durationsMs[stage] = (durationsMs[stage] ?? 0) + Math.round(now - since);
      since = now;
    }
    emit('running');
    return {
      requestId,
      select(gerber: boolean, native: boolean) {
        engine = gerber ? 'gerber' : native ? 'lceda' : 'offline';
      },
      reuse(hit: boolean, allowed: boolean, candidate: boolean) {
        cache = hit ? 'hit' : 'miss';
        fallback = hit ? 'none' : engine === 'gerber' ? 'standalone' : !allowed ? 'disabled'
          : candidate ? 'incompatible_snapshot' : 'cold';
      },
      enter(next: Stage) {
        if (finished || !stages.includes(next)) return;
        measure();
        stage = next;
        emit('running');
      },
      finish(result: 'failed' | 'cancelled' | 'committed', errorCode?: string) {
        if (finished) return;
        finished = true;
        measure();
        emit(result === 'committed' || result === 'cancelled' ? result : 'failed', errorCode);
      },
    };
  };
}
