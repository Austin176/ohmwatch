// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ProjectSnapshot } from '../../collector/lcedaCollector.ts';
import { incompletePcbGeometry } from '../pcbCopperGeometry.ts';

const worker = fileURLToPath(new URL('./solve.py', import.meta.url));
const local = fileURLToPath(
  new URL(
    '../../../node_modules/.ohmwatch-pdn/' + (process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
    import.meta.url,
  ),
);
export const python =
  process.env.OHMWATCH_PYTHON || (existsSync(local) ? local : process.platform === 'win32' ? 'python' : 'python3');
let busy = false;

export async function simulatePdn(s: ProjectSnapshot, conditions: unknown, signal?: AbortSignal) {
  const unknown = (reason: string) => ({ status: 'UNKNOWN' as const, reason });
  if (s.boards?.length) return unknown('Select a single PCB / 仅支持独立单板扫描');
  const partial = incompletePcbGeometry(s);
  if (
    partial.vias ||
    partial.pads ||
    !s.pcbPads?.length ||
    !s.pcbTraceSegments?.length ||
    s.pcbRouting?.totalTraceSegments !== s.pcbTraceSegments.length ||
    s.pcbDrcApiFailures?.some((f) => /^pcb_Primitive(?:Line|Pour|Fill)\./.test(f))
  )
    return unknown('Incomplete PCB geometry / 请重新采集完整焊盘、走线、过孔和铺铜');
  if (!conditions || typeof conditions !== 'object' || JSON.stringify(conditions).length > 65536)
    return unknown('Invalid conditions / 工况格式错误或超过 64K');
  if (busy) return unknown('Solver busy / 求解器忙，请稍后再试');
  const board = {
    id: s.boardId,
    layers: s.pcbStackup?.enabledCopperLayerCount ?? s.pcbStackup?.layerCount ?? s.pcbRouting.copperLayerCount,
    pads: s.pcbPads,
    vias: s.pcbVias ?? [],
    segments: s.pcbTraceSegments,
    areas: s.pcbCopperAreas ?? [],
    outline: s.pcbOutlinePaths ?? [],
  };
  const input = JSON.stringify({ board, conditions });
  if (input.length > 32000000) return unknown('Geometry too large / 几何数据超过求解预算');
  const evidence = {
    model: 'pdn-2',
    boardId: s.boardId,
    projectHash: s.sourceProvenance?.sourceHash,
    gerberHash: (s.gerberData?.packageData as { sourceSha256?: string } | undefined)?.sourceSha256,
    inputHash: createHash('sha256').update(input).digest('hex'),
  };
  busy = true;
  try {
    return await new Promise<Record<string, unknown>>((resolve) => {
      const child = execFile(
        python,
        ['-I', '-B', '-X', 'utf8', worker],
        {
          windowsHide: true,
          timeout: 120000,
          maxBuffer: 4000000,
          signal,
          env: { ...process.env, OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1' },
        },
        (err, data) => {
          if (err)
            return resolve(
              unknown(
                err.code === 'ENOENT' ? 'Python missing / 找不到 Python' : 'Solver stopped / 求解超时、中断或环境异常',
              ),
            );
          try {
            resolve({ ...JSON.parse(data), evidence });
          } catch {
            resolve(unknown('Invalid solver output / 无法读取求解结果'));
          }
        },
      );
      child.stdin?.on('error', () => {
        /* Early worker exit is handled above. */
      });
      child.stdin?.end(input);
    });
  } finally {
    busy = false;
  }
}
