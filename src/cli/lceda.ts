// SPDX-License-Identifier: AGPL-3.0-only
import { atomicWriteJson, withFileLock } from '../security/stateFiles.ts';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface LcedaEnvelope<T = unknown> {
  ok: boolean; value?: T; error?: { code?: string; message?: string; cause?: unknown }; logs?: unknown[]; durationMs?: number;
}
export interface LcedaSession {
  sessionId: string; renderId: number; status: string; headless: boolean; origin: string; path: string | null; title: string;
}
export interface LcedaOpenedSession { sessionId: string; renderId: number; path: string; headless: boolean }
export interface FormatValidateProblem { severity?: string; code?: string; message?: string; line?: number; field?: string }
export interface FormatValidateResult { ok: boolean; file: string; problemCount: number; warningCount?: number; problems: FormatValidateProblem[] }
export interface LcedaBinaryInfo { detected: boolean; binaryPath: string | null; source: 'env' | 'saved' | 'auto' | 'path' | 'none' }

const settingsPath = () => join(homedir(), '.ohmwatch', 'settings.json');
const isExecutableFile = (p: string): boolean => { try { return existsSync(p) && statSync(p).isFile(); } catch { return false; } };

export function getSavedLcedaBinary(): string | null {
  try {
    const file = settingsPath();
    if (!existsSync(file)) return null;
    const bin = (JSON.parse(readFileSync(file, 'utf-8')) as { lcedaBin?: unknown }).lcedaBin;
    return typeof bin === 'string' && bin.trim() ? bin.trim() : null;
  } catch { return null; }
}

export function setSavedLcedaBinary(binPath: string | null): void {
  const file = settingsPath();
  return withFileLock(file + '.lock', () => {
    let cur: Record<string, unknown> = {};
    try { if (existsSync(file)) cur = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>; } catch { cur = {}; }
    if (binPath?.trim()) cur.lcedaBin = resolve(binPath.trim());
    else delete cur.lcedaBin;
    mkdirSync(dirname(file), { recursive: true });
    atomicWriteJson(file, cur);
  });
}

function buildAutoCandidates(): string[] {
  const pairs: [string, string][] = [
    ['lceda-pro', 'lceda-pro.exe'], ['JLCEDA-Pro', 'lceda-pro.exe'], ['LCEDA-Pro', 'lceda-pro.exe'],
    ['easyeda-pro', 'easyeda-pro.exe'], ['EasyEDA-Pro', 'easyeda-pro.exe'],
  ];
  const local = process.env.LOCALAPPDATA ? pairs.map(([d, e]) => join(process.env.LOCALAPPDATA!, 'Programs', d, e)) : [];
  return [
    ...local, ...pairs.map(([d, e]) => `C:\\Program Files\\${d}\\${e}`),
    'D:\\lceda-pro\\lceda-pro.exe', 'D:\\JLCEDA-Pro\\lceda-pro.exe', 'D:\\Program Files\\lceda-pro\\lceda-pro.exe',
    'D:\\Program Files\\JLCEDA-Pro\\lceda-pro.exe', 'E:\\lceda-pro\\lceda-pro.exe', 'E:\\JLCEDA-Pro\\lceda-pro.exe',
    'F:\\lceda-pro\\lceda-pro.exe', '/Applications/JLCEDA-Pro.app/Contents/MacOS/lceda-pro',
    '/Applications/EasyEDA-Pro.app/Contents/MacOS/easyeda-pro',
  ];
}

export function detectLcedaBinaryInfo(): LcedaBinaryInfo {
  for (const p of [process.env.LCEDA_PRO_BIN, process.env.EASYEDA_PRO_BIN]) {
    if (p?.trim() && isExecutableFile(p)) return { detected: true, binaryPath: resolve(p), source: 'env' };
  }
  const saved = getSavedLcedaBinary();
  if (saved && isExecutableFile(saved)) return { detected: true, binaryPath: resolve(saved), source: 'saved' };
  for (const c of buildAutoCandidates()) if (isExecutableFile(c)) return { detected: true, binaryPath: resolve(c), source: 'auto' };
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  for (const bin of ['lceda-pro', 'easyeda-pro']) {
    try {
      const first = execFileSync(cmd, [bin], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2500, windowsHide: true })
        .split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (first && isExecutableFile(first)) return { detected: true, binaryPath: resolve(first), source: 'path' };
    } catch { /* next */ }
  }
  return { detected: false, binaryPath: null, source: 'none' };
}

export const LCEDA_BARRIER_GUARD_SOURCE = `
const assertBarrierOk = (result, label) => {
  if (result === false || (result && typeof result === 'object' && result.ok === false)) throw new Error(label + ' failed: ' + JSON.stringify(result));
  return result;
};
const assertArrayResult = (result, label) => {
  if (!Array.isArray(result)) throw new Error(label + ' returned a non-array result: ' + JSON.stringify(result));
  return result;
};
`;

export const toPosixPath = (p: string): string => p.replace(/\\/g, '/');
export const resolveLcedaBinary = (): string => {
  const info = detectLcedaBinaryInfo();
  return info.detected && info.binaryPath ? info.binaryPath : 'lceda-pro';
};
const buildCleanLcedaEnv = (): NodeJS.ProcessEnv => { const env = { ...process.env }; delete env.NODE_OPTIONS; return env; };

export function isSpawnOwnerFailed(res: LcedaEnvelope<unknown>): boolean {
  return !res.ok && (res.error?.code === 'SPAWN_OWNER_FAILED' || /SPAWN_OWNER_FAILED|WMIC\.exe/i.test(res.error?.message ?? ''));
}

let inFlightOwnerLaunch: Promise<boolean> | null = null;
async function ensureLcedaOwnerRunning(maxWaitMs = 35_000): Promise<boolean> {
  if (inFlightOwnerLaunch) return inFlightOwnerLaunch;
  inFlightOwnerLaunch = (async () => {
    try { if ((await runLcedaCommand<{ connected?: boolean }>(['doctor'], 4_000)).value?.connected) return true; } catch { /* launch */ }
    const bin = resolveLcedaBinary();
    try {
      const child = spawn(bin, [], ownerLaunchOptions());
      await new Promise<void>((ok, fail) => {
        child.once('error', fail);
        child.once('spawn', ok);
      });
      child.unref();
    } catch { return false; }
    for (const deadline = Date.now() + maxWaitMs; Date.now() < deadline;) {
      await new Promise((r) => setTimeout(r, 350));
      try { if ((await runLcedaCommand<{ connected?: boolean }>(['doctor'], 5_000)).value?.connected) return true; } catch { /* retry */ }
    }
    return false;
  })().finally(() => { inFlightOwnerLaunch = null; });
  return inFlightOwnerLaunch;
}

export async function runLcedaCommand<T = unknown>(args: string[], timeoutMs = 60_000, signal?: AbortSignal): Promise<LcedaEnvelope<T>> {
  signal?.throwIfAborted();
  let raw = '';
  const command = execFileAsync(resolveLcedaBinary(), args, { timeout: timeoutMs, signal, maxBuffer: 10 * 1024 * 1024, windowsHide: true, env: buildCleanLcedaEnv() });
  // execFile can reject on abort before its child closes.
  const closed = signal && new Promise<void>((resolveClosed) => {
    command.child.once('close', () => resolveClosed());
  });
  try {
    const { stdout, stderr } = await command;
    signal?.throwIfAborted();
    raw = (stdout || stderr || '').trim();
  } catch (err: unknown) {
    if (signal?.aborted) {
      await closed;
      signal.throwIfAborted();
    }
    const e = err as { stdout?: string; stderr?: string };
    raw = (e.stdout || e.stderr || '').trim();
    if (!raw.includes('{')) throw err;
  }
  const s = raw.indexOf('{');
  if (s === -1) throw new Error(`Unexpected lceda-pro output: ${raw.slice(0, 300)}`);
  const e = raw.lastIndexOf('}');
  return JSON.parse(e >= s ? raw.slice(s, e + 1) : raw.slice(s)) as LcedaEnvelope<T>;
}

export async function listSessions(onlyAlive = false): Promise<LcedaSession[]> {
  const res = await runLcedaCommand<LcedaSession[]>(['session', 'list']);
  if (!res.ok || !Array.isArray(res.value)) throw new Error(`Failed to list LCEDA sessions: ${JSON.stringify(res.error ?? res)}`);
  return onlyAlive ? res.value.filter((s) => s.status === 'alive') : res.value;
}

export function selectInteractiveSession(sessions: readonly LcedaSession[]): LcedaSession | undefined {
  const candidates = sessions.filter((s) => s.status === 'alive' && !s.headless);
  if (candidates.length > 1) {
    const ids = candidates.map((s) => `${s.sessionId} (${s.title})`).join(', ');
    throw new Error(`Ambiguous live-session selection: found multiple interactive LCEDA sessions: ${ids}. Close unused editor sessions or pass --project <path> for an explicit read-only scan.`);
  }
  return candidates[0];
}

const headlessSessions = new Set<string>();
const scanSessions = new Map<string, LcedaOpenedSession>();
const closingScans = new WeakMap<LcedaOpenedSession, Promise<void>>();

export async function openScanSession(path?: string, signal?: AbortSignal): Promise<LcedaOpenedSession> {
  const session = await openProjectSession(path, true, 60_000, signal);
  headlessSessions.delete(session.sessionId);
  scanSessions.set(session.sessionId, session);
  return session;
}

async function destroyScanSession(session: LcedaOpenedSession): Promise<void> {
  const { sessionId, renderId } = session;
  let reason = 'ownership unconfirmed';
  try {
    // Recheck identity before every destroy, including after an ambiguous timeout.
    for (let attempt = 0; ; attempt++) {
      const list = await runLcedaCommand<LcedaSession[]>(['session', 'list'], 3000);
      if (list.ok !== true || !Array.isArray(list.value) || list.value.some(row => typeof row?.sessionId !== 'string' || !row.sessionId)) break;
      const matches = list.value.filter(row => row.sessionId === sessionId);
      if (!matches.length) return;
      const current = matches[0];
      if (scanSessions.get(sessionId) !== session || matches.length !== 1 ||
          session.headless !== true || current.headless !== true || current.status !== 'alive' ||
          !Number.isSafeInteger(renderId) || current.renderId !== renderId ||
          (session.path && (!current.path || toPosixPath(current.path) !== toPosixPath(session.path)))) break;
      if (attempt === 2) break; // Final read only.
      let code: unknown;
      try {
        const result = await runLcedaCommand(['session', 'close', '--session', sessionId, '--destroy'], 5000);
        if (result.ok === true) return;
        code = result.error?.code;
      } catch (error) {
        const failure = error as NodeJS.ErrnoException & { killed?: boolean };
        code = failure.killed ? 'ETIMEDOUT' : failure.code;
      }
      reason = 'close failed';
      if (!['EBUSY', 'EAGAIN', 'ETIMEDOUT', 'ECONNRESET', 'TIMEOUT', 'REQUEST_TIMEOUT', 'SESSION_BUSY'].includes(String(code))) break;
      if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 100));
    }
  } catch {
    reason = 'session list unavailable';
  } finally {
    if (scanSessions.get(sessionId) === session) scanSessions.delete(sessionId);
  }
  console.warn(`[OhmWatch] LCEDA cleanup unconfirmed (${reason}) for ${JSON.stringify(sessionId)}. ` +
    'Run lceda-pro session list, verify ownership and close only the matching scan session.');
}

export function closeScanSession(session: LcedaOpenedSession): Promise<void> {
  const pending = closingScans.get(session);
  if (pending) return pending;
  const closing = destroyScanSession(session);
  closingScans.set(session, closing);
  return closing;
}

export async function closeHeadlessSessions(): Promise<void> {
  await Promise.allSettled([
    ...Array.from(headlessSessions, id => closeSession(id)),
    ...Array.from(scanSessions.values(), closeScanSession),
  ]);
}

export async function openProjectSession(eprj3FilePath?: string, headless = true, timeoutMs = 60_000, signal?: AbortSignal): Promise<LcedaOpenedSession> {
  signal?.throwIfAborted();
  // Once dispatched, open must return its session ID so the caller can destroy it.
  const args = ['open', ...(eprj3FilePath ? ['--path', toPosixPath(eprj3FilePath)] : []), '--headless', String(headless)];
  let res = await runLcedaCommand<LcedaOpenedSession>(args, timeoutMs);
  if (isSpawnOwnerFailed(res)) {
    signal?.throwIfAborted();
    if (!(await ensureLcedaOwnerRunning(35_000))) {
      throw new Error('无法自动拉起嘉立创 EDA 专业版（Windows 11 已移除 WMIC.exe，且后台拉起超时）。请先手动打开「嘉立创 EDA 专业版」客户端后再点击重试扫描。');
    }
    signal?.throwIfAborted();
    res = await runLcedaCommand<LcedaOpenedSession>(args, timeoutMs);
  }
  if (!res.ok || !res.value?.sessionId) throw new Error(`Failed to open .eprj3 project: ${JSON.stringify(res.error ?? res)}`);
  if (headless) headlessSessions.add(res.value.sessionId);
  return res.value;
}

export async function closeSession(sessionId: string, destroy = true): Promise<void> {
  const result = await runLcedaCommand(['session', 'close', '--session', sessionId, ...(destroy ? ['--destroy'] : [])], 15_000).catch(() => undefined);
  if (result?.ok) headlessSessions.delete(sessionId);
}

export async function validateSourceFile(filePath: string, signal?: AbortSignal): Promise<FormatValidateResult> {
  const res = await runLcedaCommand<{ problems?: FormatValidateProblem[]; summary?: { error?: number; warning?: number; errorCount?: number } }>(
    ['format', 'validate', '--file', toPosixPath(filePath), '--lenient', 'true', '--max-problems', '200'], 30_000, signal,
  );
  const problems = Array.isArray(res.value?.problems) ? res.value.problems : [];
  const errorCount = res.value?.summary?.error ?? res.value?.summary?.errorCount ?? problems.filter((p) => p.severity === 'error').length;
  const warningCount = res.value?.summary?.warning ?? problems.filter((p) => p.severity === 'warning').length;
  return { ok: res.ok && errorCount === 0, file: filePath, problemCount: errorCount, warningCount, problems };
}

export function buildInvokeArgs(sessionId: string, code: string, timeoutMs = 60_000, opts?: { codeFile?: string }): string[] {
  const tail = opts?.codeFile ? ['--code-file', toPosixPath(opts.codeFile)] : ['--code', code];
  return ['invoke', '--session', sessionId, '--ext-uuid', 'eda', '--timeout', String(Math.max(1_000, timeoutMs - 5_000)), ...tail];
}

export class LcedaInvokeError extends Error {
  readonly kind: 'cli-timeout' | 'node-timeout' | 'cli-error';
  readonly envelope?: LcedaEnvelope<unknown>;
  constructor(message: string, kind: 'cli-timeout' | 'node-timeout' | 'cli-error', envelope?: LcedaEnvelope<unknown>) {
    super(message); this.name = 'LcedaInvokeError'; this.kind = kind; this.envelope = envelope;
  }
  isTimeout(): boolean { return this.kind === 'cli-timeout' || this.kind === 'node-timeout'; }
}

export async function invokeCode<T = unknown>(sessionId: string, code: string, timeoutMs = 60_000, opts?: { codeFile?: string; signal?: AbortSignal }): Promise<T> {
  let res: LcedaEnvelope<T>;
  try {
    res = await runLcedaCommand<T>(buildInvokeArgs(sessionId, code, timeoutMs, opts), timeoutMs, opts?.signal);
  } catch (err) {
    opts?.signal?.throwIfAborted();
    const killed = (err as { killed?: boolean })?.killed === true;
    throw new LcedaInvokeError(
      killed ? `LCEDA invoke terminated by Node timeout (${timeoutMs}ms); injected code may still be running inside editor` : err instanceof Error ? err.message : String(err),
      killed ? 'node-timeout' : 'cli-error',
    );
  }
  if (!res.ok) {
    const tag = res.error?.code ? `[${res.error.code}] ` : '';
    throw new LcedaInvokeError(`LCEDA invoke failed ${tag}${JSON.stringify(res.error ?? res)}`, res.error?.code === 'REQUEST_TIMEOUT' ? 'cli-timeout' : 'cli-error', res);
  }
  return res.value as T;
}

export function ownerLaunchOptions() {
  return { detached: true, stdio: 'ignore' as const, windowsHide: true, shell: false, env: buildCleanLcedaEnv() };
}
