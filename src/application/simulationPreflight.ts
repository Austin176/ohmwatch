// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import type { GraphModule, SimulationJob, EmptyPad as Pad, SkippedJob } from './simulationTypes.ts';

type Job = Pick<SimulationJob, 'moduleId' | 'mode' | 'refs' | 'probe' | 'assumption' | 'diagnostic'> & {
  state: 'unattempted' | 'outOfScope' | 'succeeded' | 'error';
  reason?: string;
  result?: { samples: number; value: number; unit: string; end?: number };
};
type Ratio = { n: number; d: number };
export interface PreflightBoard {
  boardId: string;
  reason: string;
  coverage: { classified: Ratio; connectedPins: Ratio; solvedParts: Ratio; converged: Ratio };
  counts: {
    planned: number; attempted: number; succeeded: number; errors: number;
    unattempted: number; outOfScope: number; skipped: number; rejected: number;
  };
  jobs: Job[];
  skipped: SkippedJob[];
  rejected: SkippedJob[];
  regulatorTraces: { moduleId: string; refs: string[]; steps: NonNullable<GraphModule['regulatorTrace']> }[];
  emptyPads: { available: boolean; counts: Record<Pad['reason'], number>; items: Pad[] };
}
export interface SimulationPreflight {
  scope: string;
  status: 'UNKNOWN';
  reason: string;
  boards: PreflightBoard[];
}
export type PreflightMessage =
  | { plan: Pick<PreflightBoard, 'coverage' | 'jobs' | 'skipped' | 'rejected' | 'regulatorTraces' | 'emptyPads'> }
  | { start: number }
  | { index: number; result?: Job['result']; error?: string }
  | { done: true };

function emptyBoard(boardId: string): PreflightBoard {
  const unknown = () => ({ n: 0, d: 0 });
  return {
    boardId, reason: '', jobs: [], skipped: [], rejected: [], regulatorTraces: [],
    coverage: { classified: unknown(), connectedPins: unknown(), solvedParts: unknown(), converged: unknown() },
    counts: { planned: 0, attempted: 0, succeeded: 0, errors: 0, unattempted: 0, outOfScope: 0, skipped: 0, rejected: 0 },
    emptyPads: { available: false, counts: { SCHEMATIC_NC: 0, PCB_EMPTY: 0, MAPPING_MISSING_OR_AMBIGUOUS: 0 }, items: [] },
  };
}

async function runBoard(snapshot: ProjectSnapshot, board: PreflightBoard, deadline: number, jobMs: number, signal?: AbortSignal) {
  const source = new URL('ui/scripts/simulationWorker.ts', new URL('../../', import.meta.url));
  // A bundled desktop server ships the same worker beside its own .mjs entry.
  const entry = import.meta.url.endsWith('.mjs') ? new URL('./simulationWorker.mjs', import.meta.url)
    : existsSync(source) ? source : new URL('../../dist/simulationWorker.mjs', import.meta.url);
  if (!existsSync(entry)) throw Error('缺少预检求解资源 simulationWorker.mjs，请安装完整发行包');
  const { components, pcbPads, schDocumentState, uncertainPinKeys, uncertainDesignators } = snapshot;
  const worker = new Worker(entry, { workerData: { components, pcbPads, schDocumentState, uncertainPinKeys, uncertainDesignators }, stdout: true, stderr: true });
  let active: Job | undefined;
  let jobTimer: NodeJS.Timeout | undefined;
  let totalTimer: NodeJS.Timeout | undefined;
  let cancel: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      cancel = () => reject(signal?.reason);
      signal?.addEventListener("abort", cancel, { once: true });
      signal?.throwIfAborted();
      const fail = (reason: string) => reject(Error(reason));
      totalTimer = setTimeout(() => fail('预检总时限已到'), Math.max(0, deadline - Date.now()));
      worker.once('error', reject);
      worker.once('exit', code => fail('求解进程提前结束 ' + code));
      worker.on('message', (message: PreflightMessage) => {
        if ('plan' in message) Object.assign(board, message.plan);
        else if ('start' in message) {
          active = board.jobs[message.start];
          jobTimer = setTimeout(() => fail('单工况求解超时'), jobMs);
        } else if ('index' in message) {
          const job = board.jobs[message.index];
          if (message.result) Object.assign(job, { state: 'succeeded', result: message.result });
          else Object.assign(job, { state: 'error', reason: message.error });
          active = undefined;
          clearTimeout(jobTimer);
        } else resolve();
      });
    });
  } catch (err) {
    if (active) Object.assign(active, { state: 'error', reason: String(err) });
    throw err;
  } finally {
    if (cancel) signal?.removeEventListener("abort", cancel);
    clearTimeout(totalTimer);
    clearTimeout(jobTimer);
    worker.removeAllListeners('message');
    await worker.terminate();
  }
}

// Only snapshot data crosses the worker boundary. No caller-supplied decks or models.
export async function runSimulationPreflight(
  snapshot: ProjectSnapshot, { jobMs = 30_000, totalMs = 90_000, signal }: { jobMs?: number; totalMs?: number; signal?: AbortSignal } = {},
): Promise<SimulationPreflight> {
  const deadline = Date.now() + totalMs;
  const boards: PreflightBoard[] = [];
  for (const item of snapshot.boards?.length ? snapshot.boards : [snapshot]) {
    signal?.throwIfAborted();
    const board = emptyBoard(item.boardId || item.boardName || String(boards.length + 1));
    boards.push(board);
    if (item.schDocumentState === 'not_available' || !item.components.length) board.reason = '缺少原理图元件，无法预检';
    else if (Date.now() >= deadline) board.reason = '预检总时限已到，未运行';
    else {
      try {
        await runBoard(item, board, deadline, jobMs, signal);
      } catch (err) {
        signal?.throwIfAborted();
        board.reason = '预检求解不可用或中断 · ' + (err instanceof Error ? err.message : String(err));
      }
    }
    const { jobs, counts } = board;
    const refs = new Set<string>();
    counts.planned = jobs.length;
    counts.skipped = board.skipped.length;
    counts.rejected = board.rejected.length;
    for (const job of jobs) {
      if (job.state === 'error') counts.errors++;
      else counts[job.state]++;
      if (job.state === 'unattempted') job.reason = board.reason;
      if (job.state === 'succeeded') for (const ref of job.refs) refs.add(ref);
    }
    counts.attempted = counts.succeeded + counts.errors;
    board.coverage.solvedParts.n = refs.size;
    board.coverage.converged = { n: counts.succeeded, d: counts.attempted };
    board.reason ||= !counts.attempted ? '没有可执行的局部直流工况' :
      counts.errors ? '部分或全部工况求解失败' : '仅验证所列工况，功能未核实';
  }
  return {
    scope: '离线局部直流/电路预检（非整板功能/实板硬件签核）', status: 'UNKNOWN',
    reason: boards.length === 1 ? boards[0].reason : '逐板结果见明细，收敛不代表功能通过', boards,
  };
}
