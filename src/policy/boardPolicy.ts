// SPDX-License-Identifier: AGPL-3.0-only
import { parseOperatingPoints, type OperatingPoint } from '../analyzer/engineering/catalog.ts';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { isIcOrActive } from '../analyzer/componentClassifiers.ts';
import { I2C_NET_RE, parseVoltageFromNetName } from '../analyzer/netParsers.ts';
import type { AuditFinding, Severity } from '../analyzer/types.ts';
import type { CheckConclusion, RuleAuthority } from '../analyzer/ruleContract.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { ALL_FIX_OPERATION_KINDS, isFixOperationKind, type FixOperationKind } from '../fixer/operations.ts';
import { detectDominantSmdPackage, isSupportedPassivePackage, type PassivePackage } from '../fixer/passiveCatalog.ts';

export type BoardPresetName = 'mcu-mainboard' | 'sensor-breakout' | 'power-industrial' | 'compact-fc' | 'hand-solder-proto';
export type I2cPullupPolicyMode = 'required' | 'external-on-host';
export type UsbcRolePolicyMode = 'auto' | 'sink' | 'source' | 'drp';
export type I2cPullupValueMode = '4.7k' | '2.2k';
export type PlacementPolicyMode = 'hybrid' | 'safe-zone-only';

/** Hard hardware safety floor rules that MUST NEVER be globally disabled by any policy. */
export const HARD_SAFETY_FLOOR_RULES = new Set<string>([
  'ELEC-POWER-RAIL-SHORT-RESISTOR', 'ELEC-DIODE-POLARITY-REVERSED', 'ELEC-CAP-POLARITY-REVERSED',
  'ELEC-CROSS-VOLTAGE-DOMAIN', 'ELEC-POWER-VOLTAGE-RANGE', 'ELEC-IC-UNCONNECTED-POWER', 'ELEC-SCH-DRC-ERROR',
]);

export interface PolicyWaiver { findingKey?: string; evidenceHash?: string; ruleId: string; target: string; reason: string; approvedBy?: string; }
export interface BoardRulesPolicy { capDeratingFactor: number; i2cPullupPolicy: I2cPullupPolicyMode; smtExtendedCheck: boolean; usbcRoleOverride: UsbcRolePolicyMode; }
export interface BoardAutofixPolicy { allowedKinds: FixOperationKind[]; preferredPackage: 'auto' | PassivePackage; i2cPullupValue: I2cPullupValueMode; placementMode: PlacementPolicyMode; }
export interface OperatingConditionsPolicy {
  engineering?: OperatingPoint[];
  ambientTempC?: number; pcbCopperOz?: number; pcbLayers?: number;
  railVoltages?: Record<string, { min?: number; nom: number; max?: number }>;
  componentLoads?: Record<string, { currentA: number; dutyCycle?: number }>;
  externalPullups?: string[]; i2cBusSpeedKhz?: Record<string, number>;
  i2cBusCapPf?: Record<string, number>;
  railTransients?: Record<string, { returnNet: string; stepA: number; holdUs: number; maxDroopMv: number; esrMohm: number; effectiveUf: Record<string, number> }>;
  gateDrives?: Record<string, { switchingKhz: number; driveV: number; maxAverageMa: number; gateChargeNc: Record<string, number> }>;
  signalEdges?: Record<string, { riseNs: number; fallNs: number; delayPsPerMm: number; reviewFraction?: number }>;
  i2cSinkLimits?: Record<string, { volMaxV: number; iolMa: number }>;
}
export interface BoardPolicy {
  schemaVersion: 1; preset?: BoardPresetName; description?: string;
  rules: BoardRulesPolicy; autofix: BoardAutofixPolicy; waivers?: PolicyWaiver[]; operatingConditions?: OperatingConditionsPolicy;
}
export interface ResolvedBoardPolicy { policy: BoardPolicy; source: 'default' | 'preset' | 'auto-file' | 'explicit-file'; policyPath?: string; presetName?: BoardPresetName; }
export interface WaivedFindingRecord {
  findingKey?: string; evidenceHash?: string; boardId?: string;
  ruleId: string; title: string; designators: string[]; nets: string[]; waiver: PolicyWaiver;
  originalSeverity?: Severity; originalConclusion?: CheckConclusion; originalAuthority?: RuleAuthority; originalEvidence?: string;
}
export interface PolicyValidationResult { ok: boolean; policy?: BoardPolicy; errors: string[]; }
export interface BoardProfileRecommendation {
  recommendedPreset: BoardPresetName; reasons: string[]; suggestedPolicy: BoardPolicy;
  signals: { activeIcCount: number; hasMcuOrDsp: boolean; hasI2c: boolean; hasUsbC: boolean; maxVoltage: number | null; dominantPackage: PassivePackage; componentCount: number };
}

const makePreset = (preset: BoardPresetName, description: string, rules: Partial<BoardRulesPolicy> = {}, autofix: Partial<BoardAutofixPolicy> = {}): BoardPolicy => ({
  schemaVersion: 1, preset, description,
  rules: { capDeratingFactor: 1.5, i2cPullupPolicy: 'required', smtExtendedCheck: true, usbcRoleOverride: 'auto', ...rules },
  autofix: { allowedKinds: [...ALL_FIX_OPERATION_KINDS], preferredPackage: 'auto', i2cPullupValue: '4.7k', placementMode: 'hybrid', ...autofix },
  waivers: [],
});

export const BUILTIN_BOARD_PRESETS: Record<BoardPresetName, BoardPolicy> = {
  'mcu-mainboard': makePreset('mcu-mainboard', '通用 MCU 主控开发板（标准 1.5x 电容降额、本板 I2C 上拉 4.7kΩ、开启 SMT 降本提示、全套一档安全修复）'),
  'sensor-breakout': makePreset('sensor-breakout', '传感器/外设扩展子板（I2C 上拉由主板提供，关闭本板 I2C 上拉告警与自动补上拉，避免多子板并联过拉）', { i2cPullupPolicy: 'external-on-host' }, { allowedKinds: ['assign_designator', 'ground_exposed_pad', 'attach_pin_passive'] }),
  'power-industrial': makePreset('power-industrial', '高压/电源/工业与电机驱动板（严格 2.0x 电容耐压降额，自动修复统一排入安全区避免干扰功率回路）', { capDeratingFactor: 2.0 }, { preferredPackage: '0603', placementMode: 'safe-zone-only' }),
  'compact-fc': makePreset('compact-fc', '高密度微型板/飞控/穿戴板（自动修复默认 0402 封装与 400kHz I2C 2.2kΩ 上拉，强制安全区排布）', { capDeratingFactor: 1.25 }, { preferredPackage: '0402', i2cPullupValue: '2.2k', placementMode: 'safe-zone-only' }),
  'hand-solder-proto': makePreset('hand-solder-proto', '手工焊接原型/精密发烧板（关闭立创 SMT 扩展库换料费提示，自动修复偏好易焊 0603 封装）', { smtExtendedCheck: false }, { preferredPackage: '0603' }),
};

export const ALL_BOARD_PRESETS = Object.keys(BUILTIN_BOARD_PRESETS) as BoardPresetName[];
export const isBoardPresetName = (value: string): value is BoardPresetName => Object.prototype.hasOwnProperty.call(BUILTIN_BOARD_PRESETS, value);
export function clonePresetPolicy(preset: BoardPresetName): BoardPolicy {
  const b = BUILTIN_BOARD_PRESETS[preset];
  return { ...b, rules: { ...b.rules }, autofix: { ...b.autofix, allowedKinds: [...b.autofix.allowedKinds] }, waivers: [...(b.waivers ?? [])] };
}

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));

/** Fail-closed validator for `ohmwatch.policy.json`. */
export function validateBoardPolicy(raw: unknown): PolicyValidationResult {
  const errors: string[] = [];
  if (!isObj(raw)) return { ok: false, errors: ['策略文件必须是一个 JSON 对象。'] };
  if (raw.schemaVersion !== 1) errors.push(`不支持的 schemaVersion "${String(raw.schemaVersion)}"（当前仅支持 1）。`);

  const checkNum = (val: unknown, min: number, max: number, msg: string, ok: (n: number) => void, intOnly = false) => {
    if (val === undefined) return;
    const n = Number(val);
    if (!Number.isFinite(n) || (intOnly && !Number.isInteger(n)) || n < min || n > max) errors.push(msg);
    else ok(n);
  };
  const checkEnum = <T extends string>(val: unknown, allowed: readonly T[], msg: string, ok: (v: T) => void) => {
    if (val === undefined) return;
    if (typeof val !== 'string' || !allowed.includes(val as T)) errors.push(msg);
    else ok(val as T);
  };

  if (raw.disabledRules !== undefined) {
    if (!Array.isArray(raw.disabledRules)) errors.push('disabledRules 必须是字符串数组（且严禁关闭硬底线规则）。');
    else raw.disabledRules.forEach((r) => {
      const s = String(r ?? '').trim();
      errors.push(HARD_SAFETY_FLOOR_RULES.has(s)
        ? `安全拒绝 [HARD_FLOOR_DISABLE_FORBIDDEN]：禁止全局关闭致命硬件安全底线规则 "${s}"；如确属单个器件/网络设计特例，请改用带理由的 waivers 定点豁免。`
        : `不支持通过 disabledRules 屏蔽规则 "${s}"；请使用标准场景字段（i2cPullupPolicy / smtExtendedCheck / usbcRoleOverride / waivers）。`);
    });
  }

  let base = clonePresetPolicy('mcu-mainboard');
  if (raw.preset !== undefined) {
    if (typeof raw.preset !== 'string' || !isBoardPresetName(raw.preset)) errors.push(`未知 preset "${String(raw.preset)}"（可选：${ALL_BOARD_PRESETS.join(', ')}）。`);
    else base = clonePresetPolicy(raw.preset);
  }

  const rawRules = raw.rules ?? {};
  if (!isObj(rawRules)) errors.push('rules 必须是对象。');
  else {
    checkNum(rawRules.capDeratingFactor, 1.2, 3.0, `rules.capDeratingFactor 超出安全范围 [1.2, 3.0]（收到 ${String(rawRules.capDeratingFactor)}）。`, (n) => { base.rules.capDeratingFactor = n; });
    checkEnum(rawRules.i2cPullupPolicy, ['required', 'external-on-host'] as const, 'rules.i2cPullupPolicy 仅支持 "required" 或 "external-on-host"。', (v) => { base.rules.i2cPullupPolicy = v; });
    if (rawRules.smtExtendedCheck !== undefined) {
      if (typeof rawRules.smtExtendedCheck !== 'boolean') errors.push('rules.smtExtendedCheck 必须是布尔值。');
      else base.rules.smtExtendedCheck = rawRules.smtExtendedCheck;
    }
    checkEnum(rawRules.usbcRoleOverride, ['auto', 'sink', 'source', 'drp'] as const, 'rules.usbcRoleOverride 仅支持 "auto" | "sink" | "source" | "drp"。', (v) => { base.rules.usbcRoleOverride = v; });
  }

  const rawAf = raw.autofix ?? {};
  if (!isObj(rawAf)) errors.push('autofix 必须是对象。');
  else {
    if (rawAf.allowedKinds !== undefined) {
      if (!Array.isArray(rawAf.allowedKinds)) errors.push('autofix.allowedKinds 必须是数组。');
      else {
        const kinds: FixOperationKind[] = [];
        for (const k of rawAf.allowedKinds) {
          if (typeof k !== 'string' || !isFixOperationKind(k)) errors.push(`autofix.allowedKinds 包含非法操作类型 "${String(k)}"。`);
          else if (!kinds.includes(k)) kinds.push(k);
        }
        base.autofix.allowedKinds = kinds;
      }
    }
    if (rawAf.preferredPackage !== undefined) {
      const p = String(rawAf.preferredPackage);
      if (p !== 'auto' && !isSupportedPassivePackage(p)) errors.push(`autofix.preferredPackage 仅支持 "auto" | "0402" | "0603" | "0805"（收到 "${p}"）。`);
      else base.autofix.preferredPackage = p as 'auto' | PassivePackage;
    }
    checkEnum(rawAf.i2cPullupValue, ['4.7k', '2.2k'] as const, 'autofix.i2cPullupValue 仅支持 "4.7k" 或 "2.2k"。', (v) => { base.autofix.i2cPullupValue = v; });
    checkEnum(rawAf.placementMode, ['hybrid', 'safe-zone-only'] as const, 'autofix.placementMode 仅支持 "hybrid" 或 "safe-zone-only"。', (v) => { base.autofix.placementMode = v; });
  }

  const waivers: PolicyWaiver[] = [];
  if (raw.waivers !== undefined) {
    if (!Array.isArray(raw.waivers)) errors.push('waivers 必须是数组。');
    else raw.waivers.forEach((item, i) => {
      if (!isObj(item)) { errors.push(`waivers[${i}] 必须是对象。`); return; }
      const [ruleId, target, reason] = [String(item.ruleId ?? '').trim(), String(item.target ?? '').trim(), String(item.reason ?? '').trim()];
      if (!ruleId || !/^[A-Z0-9-]+$/.test(ruleId)) errors.push(`waivers[${i}] 缺少合法 ruleId。`);
      if (!target || target === '*' || target.toLowerCase() === 'all') errors.push(`waivers[${i}] 必须指定具体单个器件位号或网络名（严禁使用通配符 "*" 或 "all"）。`);
      if (reason.length < 6) errors.push(`waivers[${i}] 必须填写清晰的工程豁免理由 reason（至少 6 个字符）。`);
      const { findingKey, evidenceHash } = item;
      if ((findingKey !== undefined || evidenceHash !== undefined) &&
          ![findingKey, evidenceHash].every(s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s))) {
        errors.push(`waivers[${i}] 需同时提供有效的 findingKey 和 evidenceHash。`);
        return;
      }
      waivers.push({ ruleId, target, reason, ...(typeof findingKey === 'string' && typeof evidenceHash === 'string' ? {findingKey, evidenceHash} : {}), ...(typeof item.approvedBy === 'string' && item.approvedBy.trim() ? { approvedBy: item.approvedBy.trim() } : {}) });
    });
  }
  if (typeof raw.description === 'string' && raw.description.trim()) base.description = raw.description.trim();
  base.waivers = waivers;

  if (raw.operatingConditions !== undefined) {
    if (!isObj(raw.operatingConditions)) errors.push('operatingConditions 必须是对象。');
    else {
      const ocRaw = raw.operatingConditions, oc: OperatingConditionsPolicy = {};
      checkNum(ocRaw.ambientTempC, -55, 150, `operatingConditions.ambientTempC 超出合理范围 [-55, 150]（收到 ${String(ocRaw.ambientTempC)}）。`, (n) => { oc.ambientTempC = n; });
      checkNum(ocRaw.pcbCopperOz, 0.5, 6, 'operatingConditions.pcbCopperOz 超出范围 [0.5, 6]。', (n) => { oc.pcbCopperOz = n; });
      checkNum(ocRaw.pcbLayers, 1, 32, 'operatingConditions.pcbLayers 必须为 1..32 整数。', (n) => { oc.pcbLayers = n; }, true);
      if (ocRaw.railVoltages !== undefined) {
        if (!isObj(ocRaw.railVoltages)) errors.push('operatingConditions.railVoltages 必须是对象。');
        else {
          const rv: NonNullable<OperatingConditionsPolicy['railVoltages']> = {};
          for (const [net, spec] of Object.entries(ocRaw.railVoltages)) {
            if (!isObj(spec)) { errors.push(`operatingConditions.railVoltages["${net}"] 必须是对象。`); continue; }
            // Empty or boolean placeholders must never certify a zero-volt rail.
            if ([spec.nom, spec.min, spec.max].some(v => v !== undefined && typeof v !== 'number' && !(typeof v === 'string' && v.trim()))) {
              errors.push(`operatingConditions.railVoltages["${net}"] 需要明确电压值。`); continue;
            }
            const nom = Number(spec.nom), min = spec.min !== undefined ? Number(spec.min) : undefined, max = spec.max !== undefined ? Number(spec.max) : undefined;
            if (!Number.isFinite(nom)) { errors.push(`operatingConditions.railVoltages["${net}"].nom 必须是有限数值。`); continue; }
            if (min !== undefined && (!Number.isFinite(min) || min > nom)) { errors.push(`operatingConditions.railVoltages["${net}"].min 非法（必须 <= nom）。`); continue; }
            if (max !== undefined && (!Number.isFinite(max) || max < nom)) { errors.push(`operatingConditions.railVoltages["${net}"].max 非法（必须 >= nom）。`); continue; }
            rv[net] = { ...(min !== undefined ? { min } : {}), nom, ...(max !== undefined ? { max } : {}) };
          }
          oc.railVoltages = rv;
        }
      }
      if (ocRaw.componentLoads !== undefined) {
        if (!isObj(ocRaw.componentLoads)) errors.push('operatingConditions.componentLoads 必须是对象。');
        else {
          const cl: NonNullable<OperatingConditionsPolicy['componentLoads']> = {};
          for (const [des, spec] of Object.entries(ocRaw.componentLoads)) {
            if (!isObj(spec)) { errors.push(`operatingConditions.componentLoads["${des}"] 必须是对象。`); continue; }
            const currentA = Number(spec.currentA), dutyCycle = spec.dutyCycle !== undefined ? Number(spec.dutyCycle) : undefined;
            if (!Number.isFinite(currentA) || currentA < 0) { errors.push(`operatingConditions.componentLoads["${des}"].currentA 必须 >= 0。`); continue; }
            if (dutyCycle !== undefined && (!Number.isFinite(dutyCycle) || dutyCycle <= 0 || dutyCycle > 1)) { errors.push(`operatingConditions.componentLoads["${des}"].dutyCycle 必须在 (0, 1] 范围内。`); continue; }
            cl[des] = { currentA, ...(dutyCycle !== undefined ? { dutyCycle } : {}) };
          }
          oc.componentLoads = cl;
        }
      }
      if (ocRaw.externalPullups !== undefined) {
        if (!Array.isArray(ocRaw.externalPullups) || !ocRaw.externalPullups.every((x) => typeof x === 'string')) errors.push('operatingConditions.externalPullups 必须是字符串数组。');
        else oc.externalPullups = ocRaw.externalPullups.map((x) => x.trim()).filter(Boolean);
      }
      if (ocRaw.i2cBusSpeedKhz !== undefined) {
        if (!isObj(ocRaw.i2cBusSpeedKhz)) errors.push('operatingConditions.i2cBusSpeedKhz 必须是对象。');
        else {
          const sp: Record<string, number> = {};
          for (const [net, v] of Object.entries(ocRaw.i2cBusSpeedKhz)) {
            const khz = Number(v);
            if (!Number.isFinite(khz) || khz <= 0 || khz > 5000) errors.push(`operatingConditions.i2cBusSpeedKhz["${net}"] 必须在 (0, 5000] kHz 范围内。`);
            else sp[net] = khz;
          }
          oc.i2cBusSpeedKhz = sp;
        }
      }
      if (ocRaw.i2cBusCapPf !== undefined) {
        if (!isObj(ocRaw.i2cBusCapPf)) errors.push('operatingConditions.i2cBusCapPf 必须按网络填写总电容 (pF)。');
        else {
          const caps: Record<string, number> = {};
          for (const [net, v] of Object.entries(ocRaw.i2cBusCapPf)) {
            if (!net.trim() || typeof v !== 'number' || !Number.isFinite(v) || v <= 0) errors.push(`i2cBusCapPf["${net}"] 必须为正数 (pF)。`);
            else caps[net] = v;
          }
          oc.i2cBusCapPf = caps;
        }
      }
      if (ocRaw.i2cSinkLimits !== undefined) {
        if (!isObj(ocRaw.i2cSinkLimits)) errors.push('operatingConditions.i2cSinkLimits 必须按网络填写。');
        else {
          const limits: NonNullable<OperatingConditionsPolicy['i2cSinkLimits']> = {};
          for (const [net, v] of Object.entries(ocRaw.i2cSinkLimits)) {
            if (!net.trim() || !isObj(v) || typeof v.volMaxV !== 'number' || !Number.isFinite(v.volMaxV) || v.volMaxV < 0 ||
                typeof v.iolMa !== 'number' || !Number.isFinite(v.iolMa) || v.iolMa <= 0) errors.push(`i2cSinkLimits["${net}"] 需要 volMaxV ≥ 0 和 iolMa > 0。`);
            else limits[net] = { volMaxV: v.volMaxV, iolMa: v.iolMa };
          }
          oc.i2cSinkLimits = limits;
        }
      }
      const positive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
      const byPart = (entries: unknown): entries is Record<string, number> => isObj(entries) && Object.keys(entries).length > 0 &&
        Object.entries(entries).every(([id, n]) => id.trim() !== '' && id.trim() === id && positive(n));
      for (const key of ['railTransients', 'gateDrives', 'signalEdges'] as const) {
        const group = ocRaw[key];
        if (group === undefined) continue;
        if (!isObj(group)) { errors.push(`operatingConditions.${key} 必须按网络填写。`); continue; }
        for (const [net, v] of Object.entries(group)) {
          const where = `operatingConditions.${key}["${net}"]`;
          if (!net.trim() || net.trim() !== net || !isObj(v)) { errors.push(`${where} 请填写准确网名和参数对象。`); continue; }
          if (key === 'railTransients') {
            const { returnNet, stepA, holdUs, maxDroopMv, esrMohm, effectiveUf } = v;
            if (typeof returnNet !== 'string' || !returnNet.trim() || returnNet !== returnNet.trim() || returnNet === net ||
                !positive(stepA) || !positive(holdUs) || !positive(maxDroopMv) || typeof esrMohm !== 'number' ||
                !Number.isFinite(esrMohm) || esrMohm < 0 || !byPart(effectiveUf)) {
              errors.push(`${where} 需要不同的 returnNet、正数 stepA/holdUs/maxDroopMv、非负 esrMohm 和按位号填写的有效电容 effectiveUf。`);
            } else (oc.railTransients ??= Object.create(null))[net] = { returnNet, stepA, holdUs, maxDroopMv, esrMohm, effectiveUf };
          } else if (key === 'gateDrives') {
            const { switchingKhz, driveV, maxAverageMa, gateChargeNc } = v;
            if (!positive(switchingKhz) || !positive(driveV) || !positive(maxAverageMa) || !byPart(gateChargeNc)) {
              errors.push(`${where} 需要正数 switchingKhz/driveV/maxAverageMa 和按位号填写的栅极电荷 gateChargeNc。`);
            } else (oc.gateDrives ??= Object.create(null))[net] = { switchingKhz, driveV, maxAverageMa, gateChargeNc };
          } else {
            const { riseNs, fallNs, delayPsPerMm, reviewFraction } = v;
            if (!positive(riseNs) || !positive(fallNs) || !positive(delayPsPerMm) ||
                (reviewFraction !== undefined && (!positive(reviewFraction) || reviewFraction > 0.5))) {
              errors.push(`${where} 需要正数 riseNs/fallNs/delayPsPerMm，可选 reviewFraction 的范围为 (0, 0.5]。`);
            } else (oc.signalEdges ??= Object.create(null))[net] = { riseNs, fallNs, delayPsPerMm, ...(reviewFraction === undefined ? {} : { reviewFraction }) };
          }
        }
      }
      if (ocRaw.engineering !== undefined) oc.engineering = parseOperatingPoints(ocRaw.engineering, errors);
      base.operatingConditions = oc;
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, policy: base, errors: [] };
}

export function discoverPolicyFile(projectPath?: string): string | undefined {
  if (!projectPath || !existsSync(projectPath)) return undefined;
  const abs = resolve(projectPath);
  if (statSync(abs).isDirectory()) { const p = join(abs, 'ohmwatch.policy.json'); return existsSync(p) ? p : undefined; }
  const dir = dirname(abs), named = join(dir, `${basename(abs, extname(abs))}.ohmwatch.policy.json`);
  if (existsSync(named)) return named;
  const shared = join(dir, 'ohmwatch.policy.json');
  return existsSync(shared) ? shared : undefined;
}

function loadValidatedPolicyFile(absPath: string, source: 'explicit-file' | 'auto-file', errPrefix: string): ResolvedBoardPolicy {
  const checked = validateBoardPolicy(JSON.parse(readFileSync(absPath, 'utf-8')));
  if (!checked.ok || !checked.policy) throw new Error(`${errPrefix} (${absPath})：\n  - ${checked.errors.join('\n  - ')}`);
  return { policy: checked.policy, source, policyPath: absPath, presetName: checked.policy.preset };
}

/** Loads effective BoardPolicy: explicit `--policy` > explicit `--preset` > auto-discovered file > default `mcu-mainboard`. */
export function loadEffectiveBoardPolicy(options?: { projectPath?: string; explicitPolicyPath?: string; presetName?: BoardPresetName }): ResolvedBoardPolicy {
  if (options?.explicitPolicyPath) {
    const abs = resolve(options.explicitPolicyPath);
    if (!existsSync(abs)) throw new Error(`未找到指定的策略文件：${abs}`);
    return loadValidatedPolicyFile(abs, 'explicit-file', '策略文件校验失败');
  }
  if (options?.presetName) return { policy: clonePresetPolicy(options.presetName), source: 'preset', presetName: options.presetName };
  const discovered = discoverPolicyFile(options?.projectPath);
  if (discovered) return loadValidatedPolicyFile(discovered, 'auto-file', '自动发现的策略文件校验失败');
  return { policy: clonePresetPolicy('mcu-mainboard'), source: 'default', presetName: 'mcu-mainboard' };
}

/** Separates waived findings from active findings using exact per-device or per-net matching. */
export function applyPolicyWaivers(findings: AuditFinding[], policy?: BoardPolicy): { activeFindings: AuditFinding[]; waivedFindings: WaivedFindingRecord[] } {
  const waivers = policy?.waivers ?? [];
  if (waivers.length === 0) return { activeFindings: findings, waivedFindings: [] };
  const activeFindings: AuditFinding[] = [], waivedFindings: WaivedFindingRecord[] = [];
  // Old policies have no evidence digest. Never expand a single legacy target to several findings.
  const matches = new Map<AuditFinding, PolicyWaiver>();
  const stale = new Set<AuditFinding>();
  for (const w of waivers) {
    const t = w.target.trim().toUpperCase();
    const candidates = findings.filter(f => {
      if (w.ruleId.toUpperCase() !== f.ruleId.toUpperCase()) return false;
      if (w.findingKey || w.evidenceHash) return w.findingKey === f.findingKey;
      const des = f.designators.map(d => d.replace(/\[.*\]$/, '').trim().toUpperCase());
      const nets = f.nets.map(n => n.trim().toUpperCase());
      return (!des.length && !nets.length && t === f.ruleId.toUpperCase()) ||
        des.includes(t) || nets.some(n => n === t || n.startsWith(t + '.') || n.includes('(' + t + ')'));
    });
    const exact = candidates.filter(f => w.findingKey || w.evidenceHash
      ? !!w.findingKey && !!w.evidenceHash && f.evidenceHash === w.evidenceHash
      : !f.boardId);
    if (exact.length === 1) matches.set(exact[0], w);
    else for (const f of candidates) stale.add(f);
  }
  for (const f of findings) {
    const matched = matches.get(f);
    if (matched) {
      waivedFindings.push({
        findingKey: f.findingKey, evidenceHash: f.evidenceHash, boardId: f.boardId,
        ruleId: f.ruleId, title: f.title, designators: f.designators, nets: f.nets, waiver: matched,
        originalSeverity: f.severity, ...(f.conclusion ? { originalConclusion: f.conclusion } : {}),
        ...(f.authority ? { originalAuthority: f.authority } : {}), originalEvidence: f.evidence,
      });
    } else activeFindings.push(stale.has(f) ? { ...f, waiverStatus: 'stale' } : f);
  }
  return { activeFindings, waivedFindings };
}

const MCU_DSP_RE = /STM32|ESP32|ESP-?12|RP2040|ATMEGA|ATTINY|TMS320|F2800|AT32|GD32|NRF52|CH32|PIC16|PIC18|MSP430|LPC\d/i;

/** Deterministic board profiler: recommends the best starting `ohmwatch.policy.json` preset. */
export function profileBoardFromSnapshot(snapshot: ProjectSnapshot): BoardProfileRecommendation {
  const activeIcs = snapshot.components.filter((c) => c.addIntoBom !== false && isIcOrActive(c) && c.pins.length >= 4);
  const hasMcuOrDsp = activeIcs.some((c) => MCU_DSP_RE.test(`${c.partNumber} ${c.displayName}`));
  const hasI2c = snapshot.nets.some((n) => I2C_NET_RE.test(n.name));
  const hasUsbC = snapshot.components.some((c) => /type-?c|usb-?c/i.test(`${c.partNumber} ${c.displayName} ${c.footprint ?? ''}`));
  const maxVoltage = snapshot.nets.reduce<number | null>((mx, n) => { const v = parseVoltageFromNetName(n.name); return v !== null && (mx === null || v > mx) ? v : mx; }, null);
  const pkgInfo = detectDominantSmdPackage(snapshot);
  let recommendedPreset: BoardPresetName = 'mcu-mainboard';
  const reasons: string[] = [];

  if (maxVoltage !== null && maxVoltage >= 12) {
    recommendedPreset = 'power-industrial';
    reasons.push(`检测到高压/工业电源轨（最高 ${maxVoltage}V ≥ 12V），推荐启用 2.0x 电容耐压降额与安全区隔离修复。`);
  } else if (!hasMcuOrDsp && hasI2c && activeIcs.length <= 3 && snapshot.components.length <= 25) {
    recommendedPreset = 'sensor-breakout';
    reasons.push('板上无主控 MCU/DSP 且含 I2C 接口与少量传感器芯片，判定为扩展子板，默认由主板提供 I2C 上拉。');
  } else if (pkgInfo.package === '0402' && pkgInfo.counts['0402'] >= 8 && snapshot.components.length >= 40) {
    recommendedPreset = 'compact-fc';
    reasons.push(`高密度 0402 贴片板（0402 共 ${pkgInfo.counts['0402']} 颗、总器件 ${snapshot.components.length} 颗），推荐 0402 修复封装 + 2.2kΩ 400kHz I2C + 安全区排布。`);
  } else {
    reasons.push(hasMcuOrDsp ? `检测到主控 MCU/DSP（主流贴片封装 ${pkgInfo.package}），推荐通用主控开发板策略。` : `常规低压电子板（主流贴片封装 ${pkgInfo.package}），推荐通用主控/默认策略，可按需切换手焊或子板预设。`);
  }
  return {
    recommendedPreset, reasons, suggestedPolicy: clonePresetPolicy(recommendedPreset),
    signals: { activeIcCount: activeIcs.length, hasMcuOrDsp, hasI2c, hasUsbC, maxVoltage, dominantPackage: pkgInfo.package, componentCount: snapshot.components.length },
  };
}
