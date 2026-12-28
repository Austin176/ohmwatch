// SPDX-License-Identifier: AGPL-3.0-only
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { relative } from 'node:path';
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

export const PDN_REQUIREMENTS_SPEC = 'numpy>=2.1,<3, scipy>=1.14,<2, shapely>=2.1,<3';
const requirements = fileURLToPath(new URL('./requirements.txt', import.meta.url));
export const pdnInstallCommand = (pythonBin = python): string =>
  `"${pythonBin}" -m pip install -r "${requirements}"`;

export type PdnProbeFailureKind =
  | 'ok'
  | 'interpreter_launch_failed'
  | 'missing_packages'
  | 'version_mismatch'
  | 'import_error';

export interface PdnProbeResult {
  readonly ok: boolean;
  readonly kind: PdnProbeFailureKind;
  readonly pythonBin: string;
  readonly reason: string;
  readonly missingPackages?: readonly string[];
  readonly versionMismatches?: readonly string[];
  readonly installCommand?: string;
}

const PDN_PROBE_SCRIPT = `
import importlib, json, re, sys
specs = [
    ("numpy", ["numpy"], (2, 1), (3, 0)),
    ("scipy", ["scipy", "scipy.sparse", "scipy.sparse.linalg", "scipy.signal"], (1, 14), (2, 0)),
    ("shapely", ["shapely", "shapely.affinity"], (2, 1), (3, 0)),
]
def parse_ver(raw):
    m = re.match(r"^(\\d+)\\.(\\d+)", str(raw or ""))
    return (int(m.group(1)), int(m.group(2))) if m else None
missing, mismatches, errors, versions = [], [], [], {}
for pkg, mods, lo, hi in specs:
    try:
        top = importlib.import_module(mods[0])
        for m in mods[1:]:
            importlib.import_module(m)
        ver_str = getattr(top, "__version__", "")
        versions[pkg] = ver_str
        pv = parse_ver(ver_str)
        if pv is None or not (lo <= pv < hi):
            mismatches.append(f"{pkg}=={ver_str or 'unknown'} (required >={lo[0]}.{lo[1]},<{hi[0]})")
    except ModuleNotFoundError as exc:
        name = (getattr(exc, "name", None) or pkg).split(".")[0]
        if name not in missing:
            missing.append(name)
    except Exception as exc:
        errors.append(f"{pkg}: {type(exc).__name__}: {exc}")
print(json.dumps({"ok": not (missing or mismatches or errors), "missing": missing, "mismatches": mismatches, "errors": errors, "versions": versions}))
`.trim();

export function diagnosePdnWorkerFailure(
  err: { code?: string | number; name?: string; killed?: boolean; signal?: NodeJS.Signals | null } | null,
  stderr = '',
  pythonBin = python,
): string {
  // In a source checkout the equivalent command relative to this working directory is portable.
  const localPath = relative(process.cwd(), requirements).replace(/\\/g, '/');
  const alternative = /^[\w./-]+$/.test(localPath) && !localPath.startsWith('.') && existsSync(localPath)
    ? ` (from current directory: "${pythonBin}" -m pip install -r ${localPath})` : '';
  const installCmd = pdnInstallCommand(pythonBin) + alternative;
  const code = err?.code;
  if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM' || code === 'EISDIR' || code === 'ENOTDIR') {
    return `Python interpreter launch failed (${pythonBin}: ${code}) / Python 解释器启动失败，请安装 Python 3 或设置 OHMWATCH_PYTHON`;
  }
  const modMatch = stderr.match(/ModuleNotFoundError:\s*No module named ['"]([^'"]+)['"]/i);
  if (modMatch) {
    const mod = modMatch[1]!.split('.')[0]!;
    return `Missing Python package "${mod}" (${PDN_REQUIREMENTS_SPEC}) / 缺失 Python 依赖 ${mod}，请运行: ${installCmd}`;
  }
  if (/version mismatch|版本不符/i.test(stderr)) {
    const line = stderr.trim().split(/\r?\n/).find((l) => /version mismatch|版本不符/i.test(l))?.trim() ?? '';
    return `Python dependency version mismatch (${line || PDN_REQUIREMENTS_SPEC}) / Python 依赖版本不符，请运行: ${installCmd}`;
  }
  const impMatch = stderr.match(/ImportError:\s*([^\r\n]+)/i);
  if (impMatch) {
    return `Python dependency import failed (${impMatch[1]!.trim()}) / Python 依赖导入失败（需要 ${PDN_REQUIREMENTS_SPEC}），请运行: ${installCmd}`;
  }
  if (err?.killed || err?.name === 'AbortError' || err?.signal === 'SIGTERM') {
    return 'Solver timed out or aborted / 求解超时或已中止';
  }
  const firstErrLine = stderr
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-1)[0];
  if (firstErrLine) {
    return `Solver exited abnormally (${firstErrLine.slice(0, 180)}) / 求解器异常退出`;
  }
  return 'Solver stopped / 求解超时、中断或环境异常';
}

export function probePdnPython(pythonBin = python): PdnProbeResult {
  const installCommand = pdnInstallCommand(pythonBin);
  const res = spawnSync(pythonBin, ['-I', '-B', '-X', 'utf8', '-c', PDN_PROBE_SCRIPT], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
  });
  if (res.error || res.status === null) {
    const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code ?? 'LAUNCH_FAILED';
    return {
      ok: false,
      kind: 'interpreter_launch_failed',
      pythonBin,
      reason: `Python interpreter launch failed (${pythonBin}: ${errCode}) / Python 解释器启动失败，请安装 Python 3 或设置 OHMWATCH_PYTHON`,
      installCommand,
    };
  }
  const stdout = String(res.stdout ?? '').trim();
  const stderr = String(res.stderr ?? '').trim();
  if (res.status === 0 && stdout) {
    try {
      const parsed = JSON.parse(stdout) as {
        ok?: boolean;
        missing?: string[];
        mismatches?: string[];
        errors?: string[];
      };
      if (parsed.ok) {
        return { ok: true, kind: 'ok', pythonBin, reason: 'OK' };
      }
      const missing = Array.isArray(parsed.missing) ? parsed.missing.filter(Boolean) : [];
      if (missing.length > 0) {
        return {
          ok: false,
          kind: 'missing_packages',
          pythonBin,
          missingPackages: missing,
          installCommand,
          reason: `ModuleNotFoundError: missing ${missing.join(', ')} (${PDN_REQUIREMENTS_SPEC}); install via: ${installCommand}`,
        };
      }
      const mismatches = Array.isArray(parsed.mismatches) ? parsed.mismatches.filter(Boolean) : [];
      if (mismatches.length > 0) {
        return {
          ok: false,
          kind: 'version_mismatch',
          pythonBin,
          versionMismatches: mismatches,
          installCommand,
          reason: `Python dependency version mismatch: ${mismatches.join(', ')} (need ${PDN_REQUIREMENTS_SPEC}); upgrade via: ${installCommand}`,
        };
      }
      const errors = Array.isArray(parsed.errors) ? parsed.errors.filter(Boolean) : [];
      return {
        ok: false,
        kind: 'import_error',
        pythonBin,
        installCommand,
        reason: `Python dependency import error (${errors.join('; ') || 'unknown'}); install via: ${installCommand}`,
      };
    } catch {
      // fall through to generic stderr diagnosis
    }
  }
  const diagnosed = diagnosePdnWorkerFailure(null, stderr, pythonBin);
  const kind: PdnProbeFailureKind = /ModuleNotFoundError|Missing Python package/i.test(diagnosed)
    ? 'missing_packages'
    : /version mismatch/i.test(diagnosed)
      ? 'version_mismatch'
      : 'import_error';
  return {
    ok: false,
    kind,
    pythonBin,
    installCommand,
    reason: diagnosed,
  };
}

let busy = false;

export async function simulatePdn(s: ProjectSnapshot, conditions: unknown, signal?: AbortSignal) {
  const unknown = (reason: string) => ({ status: 'UNKNOWN' as const, reason });
  if (s.boards?.length) return unknown('Select a single PCB / 仅支持独立单板扫描');
  const partial = incompletePcbGeometry(s);
  if (
    partial.drills ||
    s.pcbDrcState === 'unknown' ||
    s.offlineCoverageWarnings?.some(w => /^(PCB_|PAD_NET_|BOARD_SCOPE_)/.test(w)) ||
    s.pcbVias?.some(v => typeof v.plated !== 'boolean') ||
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
    padDrills: s.pcbPadDrills ?? [],
    roundCutouts: s.pcbRoundCutouts ?? [],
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
        (err, data, stderr) => {
          if (err) return resolve(unknown(diagnosePdnWorkerFailure(err, String(stderr ?? ''), python)));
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
