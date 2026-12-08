// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface LcedaEnvelope<T = unknown> {
  ok: boolean;
  value?: T;
  error?: {
    code?: string;
    message?: string;
    cause?: unknown;
  };
  logs?: unknown[];
  durationMs?: number;
}

export interface LcedaSession {
  sessionId: string;
  renderId: number;
  status: string;
  headless: boolean;
  origin: string;
  path: string | null;
  title: string;
}

export interface LcedaOpenedSession {
  sessionId: string;
  renderId: number;
  path: string;
  headless: boolean;
}

export interface FormatValidateProblem {
  severity?: string;
  code?: string;
  message?: string;
  line?: number;
  field?: string;
}

export interface FormatValidateResult {
  ok: boolean;
  file: string;
  problemCount: number;
  warningCount?: number;
  problems: FormatValidateProblem[];
}

const DEFAULT_CANDIDATES = [
  process.env.LCEDA_PRO_BIN,
  process.env.EASYEDA_PRO_BIN,
  'E:\\lceda-pro\\lceda-pro.exe',
  'C:\\Program Files\\lceda-pro\\lceda-pro.exe',
  'C:\\Program Files\\easyeda-pro\\easyeda-pro.exe',
  'C:\\Program Files\\EasyEDA-Pro\\easyeda-pro.exe',
  '/Applications/JLCEDA-Pro.app/Contents/MacOS/lceda-pro',
  '/Applications/EasyEDA-Pro.app/Contents/MacOS/easyeda-pro',
].filter((p): p is string => Boolean(p));

export function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

export function resolveLcedaBinary(): string {
  for (const candidate of DEFAULT_CANDIDATES) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return 'lceda-pro';
}

export async function runLcedaCommand<T = unknown>(
  args: string[],
  timeoutMs = 60_000,
): Promise<LcedaEnvelope<T>> {
  const bin = resolveLcedaBinary();
  let raw = '';
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
    });
    raw = (stdout || stderr || '').trim();
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    raw = (e.stdout || e.stderr || '').trim();
    if (!raw.includes('{')) {
      throw err;
    }
  }

  const jsonStart = raw.indexOf('{');
  if (jsonStart === -1) {
    throw new Error(`Unexpected lceda-pro output: ${raw.slice(0, 300)}`);
  }
  const jsonEnd = raw.lastIndexOf('}');
  const slice = jsonEnd >= jsonStart ? raw.slice(jsonStart, jsonEnd + 1) : raw.slice(jsonStart);
  return JSON.parse(slice) as LcedaEnvelope<T>;
}

export async function listSessions(onlyAlive = false): Promise<LcedaSession[]> {
  const res = await runLcedaCommand<LcedaSession[]>(['session', 'list']);
  if (!res.ok || !Array.isArray(res.value)) {
    throw new Error(`Failed to list LCEDA sessions: ${JSON.stringify(res.error ?? res)}`);
  }
  return onlyAlive ? res.value.filter((s) => s.status === 'alive') : res.value;
}

export async function openProjectSession(
  eprj3FilePath?: string,
  headless = true,
  timeoutMs = 60_000,
): Promise<LcedaOpenedSession> {
  const args = ['open'];
  if (eprj3FilePath) {
    args.push('--path', toPosixPath(eprj3FilePath));
  }
  args.push('--headless', String(headless));
  const res = await runLcedaCommand<LcedaOpenedSession>(args, timeoutMs);
  if (!res.ok || !res.value?.sessionId) {
    throw new Error(`Failed to open .eprj3 project: ${JSON.stringify(res.error ?? res)}`);
  }
  return res.value;
}

export async function closeSession(sessionId: string, destroy = true): Promise<void> {
  const args = ['session', 'close', '--session', sessionId];
  if (destroy) args.push('--destroy');
  await runLcedaCommand(args, 15_000).catch(() => undefined);
}

export async function validateSourceFile(filePath: string): Promise<FormatValidateResult> {
  const res = await runLcedaCommand<{
    problems?: FormatValidateProblem[];
    summary?: { error?: number; warning?: number; info?: number; errorCount?: number; total?: number };
  }>(['format', 'validate', '--file', toPosixPath(filePath), '--lenient', 'true', '--max-problems', '200'], 30_000);

  const problems = Array.isArray(res.value?.problems) ? res.value!.problems! : [];
  const errorCount =
    res.value?.summary?.error ??
    res.value?.summary?.errorCount ??
    problems.filter((p) => p.severity === 'error').length;
  const warningCount =
    res.value?.summary?.warning ?? problems.filter((p) => p.severity === 'warning').length;
  return {
    ok: res.ok && errorCount === 0,
    file: filePath,
    problemCount: errorCount,
    warningCount,
    problems,
  };
}

export function buildInvokeArgs(
  sessionId: string,
  code: string,
  timeoutMs = 60_000,
  opts?: { codeFile?: string },
): string[] {
  // P1-55: Keep CLI internal budget slightly smaller than Node execFile timeout so CLI returns controlled REQUEST_TIMEOUT
  const cliBudget = Math.max(1_000, timeoutMs - 5_000);
  const args = ['invoke', '--session', sessionId, '--ext-uuid', 'eda', '--timeout', String(cliBudget)];
  if (opts?.codeFile) {
    args.push('--code-file', toPosixPath(opts.codeFile));
  } else {
    args.push('--code', code);
  }
  return args;
}

export class LcedaInvokeError extends Error {
  readonly kind: 'cli-timeout' | 'node-timeout' | 'cli-error';
  readonly envelope?: LcedaEnvelope<unknown>;

  constructor(
    message: string,
    kind: 'cli-timeout' | 'node-timeout' | 'cli-error',
    envelope?: LcedaEnvelope<unknown>,
  ) {
    super(message);
    this.name = 'LcedaInvokeError';
    this.kind = kind;
    this.envelope = envelope;
  }

  isTimeout(): boolean {
    return this.kind === 'cli-timeout' || this.kind === 'node-timeout';
  }
}

export async function invokeCode<T = unknown>(
  sessionId: string,
  code: string,
  timeoutMs = 60_000,
  opts?: { codeFile?: string },
): Promise<T> {
  let res: LcedaEnvelope<T>;
  try {
    res = await runLcedaCommand<T>(buildInvokeArgs(sessionId, code, timeoutMs, opts), timeoutMs);
  } catch (err) {
    const killed = (err as { killed?: boolean })?.killed === true;
    throw new LcedaInvokeError(
      killed
        ? `LCEDA invoke terminated by Node timeout (${timeoutMs}ms); injected code may still be running inside editor`
        : err instanceof Error
          ? err.message
          : String(err),
      killed ? 'node-timeout' : 'cli-error',
    );
  }
  if (!res.ok) {
    const codeTag = res.error?.code ? `[${res.error.code}] ` : '';
    const isCliTimeout = res.error?.code === 'REQUEST_TIMEOUT';
    throw new LcedaInvokeError(
      `LCEDA invoke failed ${codeTag}${JSON.stringify(res.error ?? res)}`,
      isCliTimeout ? 'cli-timeout' : 'cli-error',
      res,
    );
  }
  return res.value as T;
}
