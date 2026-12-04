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

const DEFAULT_CANDIDATES = [
  process.env.LCEDA_PRO_BIN,
  'E:\\lceda-pro\\lceda-pro.exe',
  'C:\\Program Files\\lceda-pro\\lceda-pro.exe',
  'C:\\Program Files\\EasyEDA-Pro\\easyeda-pro.exe',
].filter((p): p is string => Boolean(p));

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
  const { stdout, stderr } = await execFileAsync(bin, args, {
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
  });

  const raw = (stdout || stderr || '').trim();
  const jsonStart = raw.indexOf('{');
  if (jsonStart === -1) {
    throw new Error(`Unexpected lceda-pro output: ${raw.slice(0, 300)}`);
  }
  return JSON.parse(raw.slice(jsonStart)) as LcedaEnvelope<T>;
}

export async function listSessions(): Promise<LcedaSession[]> {
  const res = await runLcedaCommand<LcedaSession[]>(['session', 'list']);
  if (!res.ok || !Array.isArray(res.value)) {
    throw new Error(`Failed to list LCEDA sessions: ${JSON.stringify(res.error ?? res)}`);
  }
  return res.value;
}

export async function invokeCode<T = unknown>(
  sessionId: string,
  code: string,
  timeoutMs = 60_000,
): Promise<T> {
  const res = await runLcedaCommand<T>(
    ['invoke', '--session', sessionId, '--ext-uuid', 'eda', '--code', code],
    timeoutMs,
  );
  if (!res.ok) {
    throw new Error(`LCEDA invoke failed: ${JSON.stringify(res.error ?? res)}`);
  }
  return res.value as T;
}
