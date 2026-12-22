// SPDX-License-Identifier: AGPL-3.0-only
import type { DeviceDomain } from '../../lib/deviceDomain.ts';
import type { Evidence } from '../../lib/modelProof.ts';
import type { Signoff } from '../../lib/signoff.ts';
import type { Finding, ReviewStage, StageExecutionSummary } from '../../types/workbench.ts';

export type RigorState = 'PASS' | 'FAIL' | 'RISK' | 'UNKNOWN' | 'NOT_APPLICABLE';

export interface RunErrorClassification {
  state: 'UNKNOWN' | 'FAIL';
  reasonLabel: string;
}

export interface AutoLabDenominator {
  converged: number;
  attempted: number;
  planned: number;
  skipped: number;
  diagnostic: number;
  label: string;
}

export interface AutoLabCapsule {
  id: 'states' | 'parts' | 'extrapolation' | 'gaps';
  title: string;
  value: string;
  detail: string;
  tone: RigorState;
}

export interface AutoLabHeaderSummary {
  denominator: AutoLabDenominator;
  stateCounts: { PASS: number; RISK: number; FAIL: number; UNKNOWN: number };
  capsules: [AutoLabCapsule, AutoLabCapsule, AutoLabCapsule, AutoLabCapsule];
}

export interface SignoffItemDisplay {
  ref: string;
  part: string;
  cycles: number;
  electricalStatus: RigorState;
  fullSignoffStatus: RigorState;
  energyText: string;
  stressVoltageText: string;
  stressEnergyText: string;
  detail: string;
  missing: string[];
}

export interface SignoffTrackSummary {
  bannerLabel: string;
  electricalStatus: RigorState;
  electricalPass: number;
  total: number;
  fullSignoffStatus: RigorState;
  fullSignoffPass: number;
  energyChip: string;
  voltageChip: string;
  missingChips: string[];
  items: SignoffItemDisplay[];
}

export interface TriColumnRow {
  id: string;
  subject: string;
  stimulus: string;
  power: string;
  assumption: string;
}

export interface DashboardConclusionSummary {
  pass: number;
  risk: number;
  fail: number;
  unknown: number;
  na: number;
  stageUnknown: number;
  totalFindings: number;
}

const PROVEN_FAIL_RE =
  /解析值与仿真不符|支路非标称阻值|原图工况超出额定|台架超额定|降额功率越界|动态真值\/高阻偏差|传播延迟超窗|直流模型越界|过载电压不符|负载超过已知额定|输出电流.*超过|反向电流|位违例/;
const TIMEOUT_RE = /超时|timeout|timed out/i;
const ENDPOINT_UNVERIFIED_RE =
  /终点无法核实|瞬态波形不完整|未完整采样|缺完整瞬态|扫描跨度缺失|时序中断|观察窗内未确认|未确认|双向扫描不完整|时间轴无效/;

export function normalizeRigorState(raw?: string | null): RigorState {
  const norm = (raw ?? '').trim().toUpperCase();
  if (norm === 'PASS') return 'PASS';
  if (norm === 'FAIL') return 'FAIL';
  if (norm === 'RISK' || norm === 'WARN' || norm === 'WARNING') return 'RISK';
  if (norm === 'NOT_APPLICABLE' || norm === 'N/A' || norm === 'NA') return 'NOT_APPLICABLE';
  return 'UNKNOWN';
}

export function rigorBadgeClass(state: RigorState): string {
  switch (state) {
    case 'PASS':
      return 'border-[var(--ok-border)] bg-[var(--ok-soft)] text-[var(--ok)]';
    case 'FAIL':
      return 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]';
    case 'RISK':
      return 'border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--warn)]';
    case 'NOT_APPLICABLE':
      return 'border-[var(--na-border)] bg-[var(--na-soft)] text-[var(--na)]';
    case 'UNKNOWN':
    default:
      return 'border-[var(--unknown-border)] bg-[var(--unknown-soft)] text-[var(--unknown)]';
  }
}

export function rigorStateLabel(state: RigorState): string {
  return state === 'NOT_APPLICABLE' ? 'N/A' : state;
}

/**
 * Classifies simulation/runtime errors without falsely branding timeouts or
 * unverified transient endpoints as electrical FAIL.
 */
export function classifyRunError(error?: string | null): RunErrorClassification {
  const msg = (error ?? '').trim();
  if (!msg) return { state: 'UNKNOWN', reasonLabel: '未核实' };
  if (TIMEOUT_RE.test(msg)) return { state: 'UNKNOWN', reasonLabel: '求解超时' };
  if (ENDPOINT_UNVERIFIED_RE.test(msg)) return { state: 'UNKNOWN', reasonLabel: '终点未核实' };
  if (PROVEN_FAIL_RE.test(msg)) return { state: 'FAIL', reasonLabel: '规则/额定违例' };
  return { state: 'UNKNOWN', reasonLabel: '求解未完成' };
}

export function classifyModuleRunStatus(params: {
  errors: readonly string[];
  skipped: boolean;
  solved: boolean;
  diagnostic: boolean;
}): { state: RigorState; label: string; overlaySeverity: 'fail' | 'risk' | 'unknown' } {
  if (params.errors.length > 0) {
    const classified = params.errors.map((e) => classifyRunError(e));
    if (classified.some((c) => c.state === 'FAIL')) {
      return { state: 'FAIL', label: 'FAIL', overlaySeverity: 'fail' };
    }
    return { state: 'UNKNOWN', label: 'UNKNOWN', overlaySeverity: 'unknown' };
  }
  if (params.skipped) {
    return { state: 'UNKNOWN', label: 'UNKNOWN', overlaySeverity: 'unknown' };
  }
  if (params.solved) {
    return params.diagnostic
      ? { state: 'UNKNOWN', label: '局部诊断 · UNKNOWN', overlaySeverity: 'unknown' }
      : { state: 'RISK', label: '已求解 · 假设', overlaySeverity: 'risk' };
  }
  return { state: 'NOT_APPLICABLE', label: '待测试', overlaySeverity: 'unknown' };
}

export function formatNumberCompact(value: number): string {
  if (!Number.isFinite(value)) return 'UNKNOWN';
  if (value === 0) return '0';
  return Number(value.toPrecision(4)).toString();
}

export function formatEnergyJoules(joules: readonly number[]): string {
  const finite = joules.filter(Number.isFinite);
  if (!finite.length) return 'UNKNOWN';
  const min = Math.min(...finite);
  const max = Math.max(...finite);
  const useKj = max >= 1000;
  const scale = useKj ? 1000 : 1;
  const unit = useKj ? 'kJ' : 'J';
  if (Math.abs(max - min) <= Math.max(1e-9, max * 1e-4)) {
    return `${formatNumberCompact(min / scale)} ${unit}`;
  }
  return `${formatNumberCompact(min / scale)}–${formatNumberCompact(max / scale)} ${unit}`;
}

export function summarizeAutoLabHeader(params: {
  converged: number;
  attempted: number;
  planned: number;
  skipped: number;
  diagnostic: number;
  metrics: Record<string, { n: number; d: number }>;
  runErrors: readonly string[];
  verified?: readonly Evidence[];
}): AutoLabHeaderSummary {
  const { converged, attempted, planned, skipped, diagnostic, metrics, runErrors, verified } = params;
  const denominator: AutoLabDenominator = {
    converged,
    attempted,
    planned,
    skipped,
    diagnostic,
    label: `收敛 ${converged} / 尝试 ${attempted} / 计划 ${planned}`,
  };

  const stateCounts = { PASS: 0, RISK: 0, FAIL: 0, UNKNOWN: 0 };
  if (verified && verified.length > 0) {
    for (const row of verified) {
      const s = normalizeRigorState(row.status);
      if (s === 'PASS' || s === 'RISK' || s === 'FAIL' || s === 'UNKNOWN') stateCounts[s] += 1;
    }
    stateCounts.UNKNOWN += skipped;
  } else {
    for (const err of runErrors) {
      const c = classifyRunError(err);
      stateCounts[c.state] += 1;
    }
    stateCounts.RISK += Math.max(0, converged - diagnostic);
    stateCounts.UNKNOWN += skipped + Math.min(converged, diagnostic) + Math.max(0, planned - attempted);
  }

  const solvedParts = metrics['实际求解涉及元件'] ?? { n: 0, d: 0 };
  const directDc = metrics['额定直流域实接（不含温漂外推）'] ?? { n: 0, d: 0 };
  const extrapDc = metrics['额定直流域实接（含高温外推的型号）'] ?? { n: 0, d: 0 };
  const noEvidence = metrics['无标称校验证据'] ?? { n: 0, d: 0 };

  const statesTone: RigorState =
    stateCounts.FAIL > 0
      ? 'FAIL'
      : stateCounts.RISK > 0
        ? 'RISK'
        : stateCounts.PASS > 0 && stateCounts.UNKNOWN === 0
          ? 'PASS'
          : 'UNKNOWN';

  const partsTone: RigorState =
    solvedParts.d <= 0 || solvedParts.n === 0
      ? 'UNKNOWN'
      : solvedParts.n >= solvedParts.d
        ? 'PASS'
        : 'RISK';

  const extrapTone: RigorState =
    extrapDc.n > 0 ? 'RISK' : directDc.n > 0 ? 'PASS' : 'UNKNOWN';

  const extrapValue =
    extrapDc.n > 0
      ? `实接 ${directDc.n} · 外推 ${extrapDc.n}`
      : directDc.n > 0
        ? `无外推 ${directDc.n}/${directDc.d}`
        : '未核验 (UNKNOWN)';

  const gapsTone: RigorState = noEvidence.n > 0 || skipped > 0 ? 'UNKNOWN' : 'PASS';
  const gapsValue =
    noEvidence.d > 0
      ? `缺证 ${noEvidence.n}/${noEvidence.d}${skipped > 0 ? ` · 跳过 ${skipped}` : ''}`
      : skipped > 0
        ? `跳过 ${skipped} 模块`
        : '0 缺口';

  return {
    denominator,
    stateCounts,
    capsules: [
      {
        id: 'states',
        title: '四态分布',
        value: `P ${stateCounts.PASS} · R ${stateCounts.RISK} · F ${stateCounts.FAIL} · U ${stateCounts.UNKNOWN}`,
        detail: `PASS ${stateCounts.PASS} / RISK ${stateCounts.RISK} / FAIL ${stateCounts.FAIL} / UNKNOWN ${stateCounts.UNKNOWN}`,
        tone: statesTone,
      },
      {
        id: 'parts',
        title: '器件求解覆盖',
        value: solvedParts.d > 0 ? `${solvedParts.n}/${solvedParts.d}` : 'UNKNOWN',
        detail: `实际求解涉及元件 ${solvedParts.n}/${solvedParts.d} · 局部诊断 ${diagnostic}`,
        tone: partsTone,
      },
      {
        id: 'extrapolation',
        title: '直流域 / 外推',
        value: extrapValue,
        detail: `不含温漂外推 ${directDc.n}/${directDc.d} · 含高温外推 ${extrapDc.n}/${extrapDc.d}`,
        tone: extrapTone,
      },
      {
        id: 'gaps',
        title: '无校验证据 / 跳过',
        value: gapsValue,
        detail: `无标称校验证据 ${noEvidence.n}/${noEvidence.d} · 未生成工况 ${skipped} 模块`,
        tone: gapsTone,
      },
    ],
  };
}

export function summarizeSignoffTrack(
  life: readonly Signoff[],
  stress: readonly DeviceDomain[],
): SignoffTrackSummary {
  const stressByRef = new Map<string, DeviceDomain>();
  for (const s of stress) {
    if (!stressByRef.has(s.ref)) stressByRef.set(s.ref, s);
  }

  let electricalPass = 0;
  let electricalFail = 0;
  let fullSignoffPass = 0;
  let fullSignoffFail = 0;
  const allEnergies: number[] = [];
  const allVoltages: number[] = [];
  const allStressJoules: number[] = [];
  const missingSet = new Set<string>();

  const items: SignoffItemDisplay[] = life.map((x) => {
    const eState = normalizeRigorState(x.status);
    const fState = normalizeRigorState(x.fullSignoff);
    if (eState === 'PASS') electricalPass += 1;
    else if (eState === 'FAIL') electricalFail += 1;
    if (fState === 'PASS') fullSignoffPass += 1;
    else if (fState === 'FAIL') fullSignoffFail += 1;

    for (const j of x.energyJ) if (Number.isFinite(j)) allEnergies.push(j);
    for (const m of x.missing) if (m.trim()) missingSet.add(m.trim());

    const st = stressByRef.get(x.ref);
    if (st && Number.isFinite(st.volts) && st.volts > 0) allVoltages.push(st.volts);
    if (st && Number.isFinite(st.joules) && st.joules > 0) allStressJoules.push(st.joules);

    return {
      ref: x.ref,
      part: x.part,
      cycles: x.cycles,
      electricalStatus: eState,
      fullSignoffStatus: fState,
      energyText: x.energyJ.length ? formatEnergyJoules(x.energyJ) : 'UNKNOWN',
      stressVoltageText: st && Number.isFinite(st.volts) && st.volts > 0 ? `${formatNumberCompact(st.volts)} V` : '—',
      stressEnergyText: st && Number.isFinite(st.joules) && st.joules > 0 ? formatEnergyJoules([st.joules]) : '—',
      detail: x.detail,
      missing: [...x.missing],
    };
  });

  const electricalStatus: RigorState =
    electricalFail > 0
      ? 'FAIL'
      : life.length > 0 && electricalPass === life.length
        ? 'PASS'
        : 'UNKNOWN';

  const fullSignoffStatus: RigorState =
    fullSignoffFail > 0
      ? 'FAIL'
      : life.length > 0 && fullSignoffPass === life.length
        ? 'PASS'
        : 'UNKNOWN';

  const bannerLabel =
    fullSignoffStatus === 'PASS'
      ? '1000 h 电激励与全域签核 (PASS)'
      : `仅 1000 h 电激励 · 非全域签核 (${rigorStateLabel(fullSignoffStatus)})`;

  const energyChip = allEnergies.length
    ? `1000 h 平台电能 ${formatEnergyJoules(allEnergies)}`
    : allStressJoules.length
      ? `5 s 应力电能 ${formatEnergyJoules(allStressJoules)}`
      : '平台电能 UNKNOWN';

  const voltageChip = allVoltages.length
    ? `5 s 应力电压 ${
        Math.min(...allVoltages) === Math.max(...allVoltages)
          ? `${formatNumberCompact(allVoltages[0])} V`
          : `${formatNumberCompact(Math.min(...allVoltages))}–${formatNumberCompact(Math.max(...allVoltages))} V`
      }`
    : '脉冲电压待补';

  return {
    bannerLabel,
    electricalStatus,
    electricalPass,
    total: life.length,
    fullSignoffStatus,
    fullSignoffPass,
    energyChip,
    voltageChip,
    missingChips: [...missingSet],
    items,
  };
}

export interface BalanceDisplayInput {
  watts: number;
  current: number;
  errorW: number;
  beadLoss: number;
  portLoss: number;
  faultW: number;
  domainOhms: number;
  loadOhms: number;
  ports: ReadonlyArray<{ ref: string; net: string; volts: number; watts: number }>;
  bias: ReadonlyArray<{ net: string; rail: string; volts: number; ratio?: number; pins: readonly string[]; refs: readonly string[]; watts: number }>;
  rails: ReadonlyArray<{ net: string; volts: number; loadW: number }>;
}

export function buildBalanceTriColumns(input: BalanceDisplayInput): {
  summary: TriColumnRow;
  ports: TriColumnRow[];
  bias: TriColumnRow[];
  rails: TriColumnRow[];
} {
  const domain = input.domainOhms > 0 ? input.domainOhms : 1000;
  const load = input.loadOhms > 0 ? input.loadOhms : 1000;

  return {
    summary: {
      id: 'summary',
      subject: '板级直流收支',
      stimulus: `总电流 ${formatNumberCompact(input.current)} A`,
      power: `输入 ${formatNumberCompact(input.watts)} W · 残差 ${formatNumberCompact(input.errorW)} W · 磁珠 ${formatNumberCompact(input.beadLoss)} W · 端口 ${formatNumberCompact(input.portLoss)} W`,
      assumption: `每域 ${formatNumberCompact(domain)} Ω · 外接负载 ${formatNumberCompact(load)} Ω`,
    },
    ports: input.ports.map((p) => ({
      id: `${p.ref}:${p.net}`,
      subject: `${p.ref} · ${p.net}`,
      stimulus: `${formatNumberCompact(p.volts)} V / ${formatNumberCompact(p.volts / domain)} A`,
      power: `${formatNumberCompact(p.watts)} W`,
      assumption: `域等效 ${formatNumberCompact(domain)} Ω`,
    })),
    bias: input.bias.map((b) => ({
      id: b.net,
      subject: `${b.pins.length ? b.pins.join(' ') + ' ' : ''}${b.net}`,
      stimulus: `${formatNumberCompact(b.volts)} V`,
      power: `${formatNumberCompact(b.watts)} W`,
      assumption: `${b.rail} 占比 ${b.ratio === undefined ? 'UNKNOWN' : formatNumberCompact(100 * b.ratio) + '%'}${b.refs.length ? ` · ${b.refs.join('/')}` : ''}`,
    })),
    rails: input.rails.map((r) => ({
      id: r.net,
      subject: r.net,
      stimulus: `${formatNumberCompact(r.volts)} V`,
      power: `外接负载 ${formatNumberCompact(r.loadW)} W`,
      assumption: `负载假设 ${formatNumberCompact(load)} Ω`,
    })),
  };
}

export function summarizeDashboardConclusions(
  findings: readonly Finding[],
  stageSummaries?: Partial<Record<ReviewStage, StageExecutionSummary>>,
): DashboardConclusionSummary {
  let pass = 0;
  let risk = 0;
  let fail = 0;
  let unknown = 0;
  let na = 0;
  for (const f of findings) {
    const state = normalizeRigorState(f.conclusion);
    if (state === 'PASS') pass += 1;
    else if (state === 'RISK') risk += 1;
    else if (state === 'FAIL') fail += 1;
    else if (state === 'NOT_APPLICABLE') na += 1;
    else unknown += 1;
  }

  let stageUnknown = 0;
  if (stageSummaries) {
    for (const stage of ['SCH', 'PCB', 'GBR', 'SYNC'] as const) {
      const sum = stageSummaries[stage];
      if (!sum || sum.runState !== 'COMPLETED' || normalizeRigorState(sum.conclusion) === 'UNKNOWN') {
        stageUnknown += 1;
      }
    }
  }

  return {
    pass,
    risk,
    fail,
    unknown,
    na,
    stageUnknown,
    totalFindings: findings.length,
  };
}
