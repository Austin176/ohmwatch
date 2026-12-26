// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { python } from '../analyzer/pdn/run.ts';
import { listSessions, resolveLcedaBinary, runLcedaCommand } from '../cli/lceda.ts';
import { resolveLlmConfigFromEnv } from '../llm/providerConfig.ts';
import { getDefaultOhmWatchTmpDir } from '../security/pathGuard.ts';

const execute = promisify(execFile);
type Bridge = { connected?: boolean; bridgeVersion?: string | null; endpoint?: string };
type Check = {
  id: 'node' | 'lceda' | 'workspace' | 'pdn' | 'ai_mcp';
  status: 'PASS' | 'WARN' | 'FAIL'; reason: string; fix?: string;
};

async function readVersion(bin: string) {
  const { stdout } = await execute(bin, ['--help'], { timeout: 6000, windowsHide: true });
  return stdout.match(/(?:LCEDA|EasyEDA) Pro\s+v?(\d+\.\d+\.\d+)/i)?.[1] ?? null;
}

async function checkPdn() {
  await execute(python, ['-I', '-B', '-c', [
    'import numpy, scipy.signal, shapely',
    'for lib, low, high in [(numpy,(2,1),3),(scipy,(1,14),2),(shapely,(2,1),3)]:',
    ' v = tuple(map(int,lib.__version__.split(".")[:2]))',
    ' if v < low or v[0] >= high: raise SystemExit(1)',
  ].join('\n')], { timeout: 8000, windowsHide: true });
  return true;
}

function checkWorkspace(root: string) {
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'ohmwatch-doctor-'));
  try {
    const file = join(dir, 'probe');
    writeFileSync(file, 'ok', { flag: 'wx' });
    return readFileSync(file, 'utf8') === 'ok';
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export async function executeDoctor(options: {
  bin?: string; listSessionsFn?: typeof listSessions; workspace?: string; nodeVersion?: string;
  versionFn?: typeof readVersion; bridgeFn?: () => Promise<Bridge | null>; pdnFn?: typeof checkPdn;
  env?: NodeJS.ProcessEnv;
} = {}) {
  const bin = options.bin ?? resolveLcedaBinary();
  const workspace = options.workspace ?? (process.env.OHMWATCH_TMP_DIR || getDefaultOhmWatchTmpDir());
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const [major, minor] = nodeVersion.split('.').map(Number);
  const bridgeFn = options.bridgeFn ?? (async () => {
    const result = await runLcedaCommand<Bridge>(['doctor'], 6000);
    return result.ok ? result.value ?? null : null;
  });
  const [version, bridge, sessions, pdn] = await Promise.all([
    (options.versionFn ?? readVersion)(bin).catch(() => null),
    bridgeFn().catch(() => null),
    (options.listSessionsFn ?? listSessions)(true).catch(() => null),
    (options.pdnFn ?? checkPdn)().catch(() => false),
  ]);
  let writable = false, ai = false, mcp = false;
  try { writable = checkWorkspace(workspace); } catch { /* reported below */ }
  try { resolveLlmConfigFromEnv(options.env); ai = true; } catch { /* never echo credentials */ }
  try { accessSync(new URL('../mcp/server.ts', import.meta.url), constants.R_OK); mcp = true; } catch { /* reported below */ }

  const checks: Check[] = [];
  checks.push(major > 22 || (major === 22 && minor >= 18)
    ? { id: 'node', status: 'PASS', reason: `Node.js ${nodeVersion} 满足要求` }
    : { id: 'node', status: 'FAIL', reason: `Node.js ${nodeVersion} 低于 22.18.0`, fix: '安装 Node.js 22.18.0 或更高版本，重新打开终端并运行 node -v。' });
  checks.push(!version
    ? { id: 'lceda', status: 'FAIL', reason: `无法读取嘉立创专业版版本（${bin}）`, fix: '将 LCEDA_PRO_BIN 设为专业版可执行文件的完整路径，再运行 ohmwatch doctor。' }
    : !bridge?.connected || !sessions
      ? { id: 'lceda', status: 'WARN', reason: `专业版 ${version}，${!sessions ? '无法读取会话' : '编辑器桥接未连接'}`, fix: '启动嘉立创专业版并运行 lceda-pro session list。' }
      : { id: 'lceda', status: 'PASS', reason: `专业版 ${version} 已连接，可读取会话` });
  checks.push(writable
    ? { id: 'workspace', status: 'PASS', reason: `隔离目录读写回验成功（${workspace}）` }
    : { id: 'workspace', status: 'FAIL', reason: '隔离目录无法创建、写入、回读或清理', fix: '将 OHMWATCH_TMP_DIR 指向工程外有读写权限的独立目录，再运行 ohmwatch doctor。' });
  checks.push(pdn
    ? { id: 'pdn', status: 'PASS', reason: '可选 PDN 求解依赖已通过导入和版本检查' }
    : { id: 'pdn', status: 'WARN', reason: '可选 Python 环境或 NumPy、SciPy、Shapely 不可用或版本不符', fix: `在项目根目录使用选定的 Python 运行 -m pip install -r src/analyzer/pdn/requirements.txt（解释器：${python}）。` });
  const reason = `AI 网关配置${ai ? '有效' : '缺失或无效'}，MCP 入口${mcp ? '可读' : '不可读'}（未联网）`;
  checks.push(!mcp ? { id: 'ai_mcp', status: 'FAIL', reason, fix: '恢复完整安装后运行 ohmwatch mcp --print-config。' }
    : !ai ? { id: 'ai_mcp', status: 'WARN', reason, fix: '设置 OHMWATCH_LLM_PROVIDER、OHMWATCH_LLM_MODEL 和 OHMWATCH_LLM_API_KEY 后运行 ohmwatch doctor。' }
    : { id: 'ai_mcp', status: 'PASS', reason });
  return { bin, activeSessions: sessions ?? [], sessionsKnown: sessions !== null, version, bridge, nodeVersion, workspace, ai, mcp, checks };
}
