// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { isIcOrActive } from '../analyzer/componentClassifiers.ts';
import { parseVoltageFromNetName } from '../analyzer/netParsers.ts';
import type { AuditFinding } from '../analyzer/types.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import {
  ALL_FIX_OPERATION_KINDS,
  isFixOperationKind,
  type FixOperationKind,
} from '../fixer/operations.ts';
import {
  detectDominantSmdPackage,
  isSupportedPassivePackage,
  type PassivePackage,
} from '../fixer/passiveCatalog.ts';

export type BoardPresetName =
  | 'mcu-mainboard'
  | 'sensor-breakout'
  | 'power-industrial'
  | 'compact-fc'
  | 'hand-solder-proto';

export type I2cPullupPolicyMode = 'required' | 'external-on-host';
export type UsbcRolePolicyMode = 'auto' | 'sink' | 'source' | 'drp';
export type I2cPullupValueMode = '4.7k' | '2.2k';
export type PlacementPolicyMode = 'hybrid' | 'safe-zone-only';

/**
 * Hard hardware safety floor rules that MUST NEVER be globally disabled by any policy.
 * Per-device/per-net waivers with explicit human rationale are still allowed and always surfaced.
 */
export const HARD_SAFETY_FLOOR_RULES = new Set<string>([
  'ELEC-POWER-RAIL-SHORT-RESISTOR',
  'ELEC-DIODE-POLARITY-REVERSED',
  'ELEC-CAP-POLARITY-REVERSED',
  'ELEC-CROSS-VOLTAGE-DOMAIN',
  'ELEC-POWER-VOLTAGE-RANGE',
  'ELEC-IC-UNCONNECTED-POWER',
  'ELEC-SCH-DRC-ERROR',
]);

export interface PolicyWaiver {
  ruleId: string;
  /** Exact designator (e.g. "U1") or net name (e.g. "UART1_RX") being waived. */
  target: string;
  /** Mandatory non-empty engineering rationale (e.g. "STM32 PA10 is 5V-Tolerant FT pin per DS5319"). */
  reason: string;
  approvedBy?: string;
}

export interface BoardRulesPolicy {
  capDeratingFactor: number;
  i2cPullupPolicy: I2cPullupPolicyMode;
  smtExtendedCheck: boolean;
  usbcRoleOverride: UsbcRolePolicyMode;
}

export interface BoardAutofixPolicy {
  allowedKinds: FixOperationKind[];
  preferredPackage: 'auto' | PassivePackage;
  i2cPullupValue: I2cPullupValueMode;
  placementMode: PlacementPolicyMode;
}

export interface BoardPolicy {
  schemaVersion: 1;
  preset?: BoardPresetName;
  description?: string;
  rules: BoardRulesPolicy;
  autofix: BoardAutofixPolicy;
  waivers?: PolicyWaiver[];
}

export interface ResolvedBoardPolicy {
  policy: BoardPolicy;
  source: 'default' | 'preset' | 'auto-file' | 'explicit-file';
  policyPath?: string;
  presetName?: BoardPresetName;
}

export interface WaivedFindingRecord {
  ruleId: string;
  title: string;
  designators: string[];
  nets: string[];
  waiver: PolicyWaiver;
}

export const BUILTIN_BOARD_PRESETS: Record<BoardPresetName, BoardPolicy> = {
  'mcu-mainboard': {
    schemaVersion: 1,
    preset: 'mcu-mainboard',
    description: '通用 MCU 主控开发板（标准 1.5x 电容降额、本板 I2C 上拉 4.7kΩ、开启 SMT 降本提示、全套一档安全修复）',
    rules: {
      capDeratingFactor: 1.5,
      i2cPullupPolicy: 'required',
      smtExtendedCheck: true,
      usbcRoleOverride: 'auto',
    },
    autofix: {
      allowedKinds: [...ALL_FIX_OPERATION_KINDS],
      preferredPackage: 'auto',
      i2cPullupValue: '4.7k',
      placementMode: 'hybrid',
    },
    waivers: [],
  },
  'sensor-breakout': {
    schemaVersion: 1,
    preset: 'sensor-breakout',
    description: '传感器/外设扩展子板（I2C 上拉由主板提供，关闭本板 I2C 上拉告警与自动补上拉，避免多子板并联过拉）',
    rules: {
      capDeratingFactor: 1.5,
      i2cPullupPolicy: 'external-on-host',
      smtExtendedCheck: true,
      usbcRoleOverride: 'auto',
    },
    autofix: {
      allowedKinds: ['assign_designator', 'ground_exposed_pad', 'attach_pin_passive'],
      preferredPackage: 'auto',
      i2cPullupValue: '4.7k',
      placementMode: 'hybrid',
    },
    waivers: [],
  },
  'power-industrial': {
    schemaVersion: 1,
    preset: 'power-industrial',
    description: '高压/电源/工业与电机驱动板（严格 2.0x 电容耐压降额，自动修复统一排入安全区避免干扰功率回路）',
    rules: {
      capDeratingFactor: 2.0,
      i2cPullupPolicy: 'required',
      smtExtendedCheck: true,
      usbcRoleOverride: 'auto',
    },
    autofix: {
      allowedKinds: [...ALL_FIX_OPERATION_KINDS],
      preferredPackage: '0603',
      i2cPullupValue: '4.7k',
      placementMode: 'safe-zone-only',
    },
    waivers: [],
  },
  'compact-fc': {
    schemaVersion: 1,
    preset: 'compact-fc',
    description: '高密度微型板/飞控/穿戴板（自动修复默认 0402 封装与 400kHz I2C 2.2kΩ 上拉，强制安全区排布）',
    rules: {
      capDeratingFactor: 1.5,
      i2cPullupPolicy: 'required',
      smtExtendedCheck: true,
      usbcRoleOverride: 'auto',
    },
    autofix: {
      allowedKinds: [...ALL_FIX_OPERATION_KINDS],
      preferredPackage: '0402',
      i2cPullupValue: '2.2k',
      placementMode: 'safe-zone-only',
    },
    waivers: [],
  },
  'hand-solder-proto': {
    schemaVersion: 1,
    preset: 'hand-solder-proto',
    description: '手工焊接原型/精密发烧板（关闭立创 SMT 扩展库换料费提示，自动修复偏好易焊 0603 封装）',
    rules: {
      capDeratingFactor: 1.5,
      i2cPullupPolicy: 'required',
      smtExtendedCheck: false,
      usbcRoleOverride: 'auto',
    },
    autofix: {
      allowedKinds: [...ALL_FIX_OPERATION_KINDS],
      preferredPackage: '0603',
      i2cPullupValue: '4.7k',
      placementMode: 'hybrid',
    },
    waivers: [],
  },
};

export const ALL_BOARD_PRESETS = Object.keys(BUILTIN_BOARD_PRESETS) as BoardPresetName[];

export function isBoardPresetName(value: string): value is BoardPresetName {
  return Object.prototype.hasOwnProperty.call(BUILTIN_BOARD_PRESETS, value);
}

export function clonePresetPolicy(preset: BoardPresetName): BoardPolicy {
  const base = BUILTIN_BOARD_PRESETS[preset];
  return {
    ...base,
    rules: { ...base.rules },
    autofix: { ...base.autofix, allowedKinds: [...base.autofix.allowedKinds] },
    waivers: [...(base.waivers ?? [])],
  };
}

export interface PolicyValidationResult {
  ok: boolean;
  policy?: BoardPolicy;
  errors: string[];
}

/**
 * Fail-closed validator for `ohmwatch.policy.json`:
 * - Rejects attempts to globally disable hard safety floor rules (`disabledRules`);
 * - Enforces sane physics bounds on `capDeratingFactor` ([1.2, 3.0]);
 * - Enforces mandatory non-empty `ruleId`, `target`, and `reason` (>= 6 chars) on every waiver;
 * - Validates all autofix knobs.
 */
export function validateBoardPolicy(raw: unknown): PolicyValidationResult {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['策略文件必须是一个 JSON 对象。'] };
  }
  const obj = raw as Record<string, unknown>;

  if (obj.schemaVersion !== 1) {
    errors.push(`不支持的 schemaVersion "${String(obj.schemaVersion)}"（当前仅支持 1）。`);
  }

  // Hard safety floor enforcement: forbid globally disabling fatal hardware rules
  if (obj.disabledRules !== undefined) {
    if (!Array.isArray(obj.disabledRules)) {
      errors.push('disabledRules 必须是字符串数组（且严禁关闭硬底线规则）。');
    } else {
      for (const r of obj.disabledRules) {
        const ruleStr = String(r ?? '').trim();
        if (HARD_SAFETY_FLOOR_RULES.has(ruleStr)) {
          errors.push(
            `安全拒绝 [HARD_FLOOR_DISABLE_FORBIDDEN]：禁止全局关闭致命硬件安全底线规则 "${ruleStr}"；如确属单个器件/网络设计特例，请改用带理由的 waivers 定点豁免。`,
          );
        } else {
          errors.push(
            `不支持通过 disabledRules 屏蔽规则 "${ruleStr}"；请使用标准场景字段（i2cPullupPolicy / smtExtendedCheck / usbcRoleOverride / waivers）。`,
          );
        }
      }
    }
  }

  let base: BoardPolicy = clonePresetPolicy('mcu-mainboard');
  if (obj.preset !== undefined) {
    if (typeof obj.preset !== 'string' || !isBoardPresetName(obj.preset)) {
      errors.push(`未知 preset "${String(obj.preset)}"（可选：${ALL_BOARD_PRESETS.join(', ')}）。`);
    } else {
      base = clonePresetPolicy(obj.preset);
    }
  }

  const rawRules = (obj.rules ?? {}) as Record<string, unknown>;
  if (typeof rawRules !== 'object' || Array.isArray(rawRules)) {
    errors.push('rules 必须是对象。');
  } else {
    if (rawRules.capDeratingFactor !== undefined) {
      const f = Number(rawRules.capDeratingFactor);
      if (!Number.isFinite(f) || f < 1.2 || f > 3.0) {
        errors.push(`rules.capDeratingFactor 超出安全范围 [1.2, 3.0]（收到 ${String(rawRules.capDeratingFactor)}）。`);
      } else {
        base.rules.capDeratingFactor = f;
      }
    }
    if (rawRules.i2cPullupPolicy !== undefined) {
      if (rawRules.i2cPullupPolicy !== 'required' && rawRules.i2cPullupPolicy !== 'external-on-host') {
        errors.push(`rules.i2cPullupPolicy 仅支持 "required" 或 "external-on-host"。`);
      } else {
        base.rules.i2cPullupPolicy = rawRules.i2cPullupPolicy;
      }
    }
    if (rawRules.smtExtendedCheck !== undefined) {
      if (typeof rawRules.smtExtendedCheck !== 'boolean') {
        errors.push('rules.smtExtendedCheck 必须是布尔值。');
      } else {
        base.rules.smtExtendedCheck = rawRules.smtExtendedCheck;
      }
    }
    if (rawRules.usbcRoleOverride !== undefined) {
      const v = rawRules.usbcRoleOverride;
      if (v !== 'auto' && v !== 'sink' && v !== 'source' && v !== 'drp') {
        errors.push('rules.usbcRoleOverride 仅支持 "auto" | "sink" | "source" | "drp"。');
      } else {
        base.rules.usbcRoleOverride = v;
      }
    }
  }

  const rawAutofix = (obj.autofix ?? {}) as Record<string, unknown>;
  if (typeof rawAutofix !== 'object' || Array.isArray(rawAutofix)) {
    errors.push('autofix 必须是对象。');
  } else {
    if (rawAutofix.allowedKinds !== undefined) {
      if (!Array.isArray(rawAutofix.allowedKinds)) {
        errors.push('autofix.allowedKinds 必须是数组。');
      } else {
        const kinds: FixOperationKind[] = [];
        for (const k of rawAutofix.allowedKinds) {
          if (typeof k !== 'string' || !isFixOperationKind(k)) {
            errors.push(`autofix.allowedKinds 包含非法操作类型 "${String(k)}"。`);
          } else if (!kinds.includes(k)) {
            kinds.push(k);
          }
        }
        base.autofix.allowedKinds = kinds;
      }
    }
    if (rawAutofix.preferredPackage !== undefined) {
      const p = String(rawAutofix.preferredPackage);
      if (p !== 'auto' && !isSupportedPassivePackage(p)) {
        errors.push(`autofix.preferredPackage 仅支持 "auto" | "0402" | "0603" | "0805"（收到 "${p}"）。`);
      } else {
        base.autofix.preferredPackage = p as 'auto' | PassivePackage;
      }
    }
    if (rawAutofix.i2cPullupValue !== undefined) {
      if (rawAutofix.i2cPullupValue !== '4.7k' && rawAutofix.i2cPullupValue !== '2.2k') {
        errors.push('autofix.i2cPullupValue 仅支持 "4.7k" 或 "2.2k"。');
      } else {
        base.autofix.i2cPullupValue = rawAutofix.i2cPullupValue;
      }
    }
    if (rawAutofix.placementMode !== undefined) {
      if (rawAutofix.placementMode !== 'hybrid' && rawAutofix.placementMode !== 'safe-zone-only') {
        errors.push('autofix.placementMode 仅支持 "hybrid" 或 "safe-zone-only"。');
      } else {
        base.autofix.placementMode = rawAutofix.placementMode;
      }
    }
  }

  const waivers: PolicyWaiver[] = [];
  if (obj.waivers !== undefined) {
    if (!Array.isArray(obj.waivers)) {
      errors.push('waivers 必须是数组。');
    } else {
      for (let i = 0; i < obj.waivers.length; i++) {
        const w = obj.waivers[i] as Partial<PolicyWaiver> | null;
        if (!w || typeof w !== 'object') {
          errors.push(`waivers[${i}] 必须是对象。`);
          continue;
        }
        const ruleId = String(w.ruleId ?? '').trim();
        const target = String(w.target ?? '').trim();
        const reason = String(w.reason ?? '').trim();
        if (!ruleId || !/^[A-Z0-9-]+$/.test(ruleId)) {
          errors.push(`waivers[${i}] 缺少合法 ruleId。`);
        }
        if (!target || target === '*' || target.toLowerCase() === 'all') {
          errors.push(`waivers[${i}] 必须指定具体单个器件位号或网络名（严禁使用通配符 "*" 或 "all"）。`);
        }
        if (reason.length < 6) {
          errors.push(`waivers[${i}] 必须填写清晰的工程豁免理由 reason（至少 6 个字符）。`);
        }
        waivers.push({
          ruleId,
          target,
          reason,
          ...(typeof w.approvedBy === 'string' && w.approvedBy.trim() ? { approvedBy: w.approvedBy.trim() } : {}),
        });
      }
    }
  }

  if (typeof obj.description === 'string' && obj.description.trim()) {
    base.description = obj.description.trim();
  }
  base.waivers = waivers;

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, policy: base, errors: [] };
}

function discoverPolicyFile(projectPath?: string): string | undefined {
  if (!projectPath || !existsSync(projectPath)) return undefined;
  const abs = resolve(projectPath);
  const st = statSync(abs);
  if (st.isDirectory()) {
    const candidate = join(abs, 'ohmwatch.policy.json');
    return existsSync(candidate) ? candidate : undefined;
  }
  // File path (.epro / .epro2 / .eprj3)
  const dir = dirname(abs);
  const stem = basename(abs, extname(abs));
  const named = join(dir, `${stem}.ohmwatch.policy.json`);
  if (existsSync(named)) return named;
  const shared = join(dir, 'ohmwatch.policy.json');
  return existsSync(shared) ? shared : undefined;
}

/**
 * Loads the effective BoardPolicy with precedence:
 * explicit `--policy` > explicit `--preset` > auto-discovered `ohmwatch.policy.json` > default `mcu-mainboard`.
 */
export function loadEffectiveBoardPolicy(options?: {
  projectPath?: string;
  explicitPolicyPath?: string;
  presetName?: BoardPresetName;
}): ResolvedBoardPolicy {
  if (options?.explicitPolicyPath) {
    const abs = resolve(options.explicitPolicyPath);
    if (!existsSync(abs)) {
      throw new Error(`未找到指定的策略文件：${abs}`);
    }
    const parsed = JSON.parse(readFileSync(abs, 'utf-8'));
    const checked = validateBoardPolicy(parsed);
    if (!checked.ok || !checked.policy) {
      throw new Error(`策略文件校验失败 (${abs})：\n  - ${checked.errors.join('\n  - ')}`);
    }
    return {
      policy: checked.policy,
      source: 'explicit-file',
      policyPath: abs,
      presetName: checked.policy.preset,
    };
  }

  if (options?.presetName) {
    return {
      policy: clonePresetPolicy(options.presetName),
      source: 'preset',
      presetName: options.presetName,
    };
  }

  const discovered = discoverPolicyFile(options?.projectPath);
  if (discovered) {
    const parsed = JSON.parse(readFileSync(discovered, 'utf-8'));
    const checked = validateBoardPolicy(parsed);
    if (!checked.ok || !checked.policy) {
      throw new Error(`自动发现的策略文件校验失败 (${discovered})：\n  - ${checked.errors.join('\n  - ')}`);
    }
    return {
      policy: checked.policy,
      source: 'auto-file',
      policyPath: discovered,
      presetName: checked.policy.preset,
    };
  }

  return {
    policy: clonePresetPolicy('mcu-mainboard'),
    source: 'default',
    presetName: 'mcu-mainboard',
  };
}

/**
 * Separates waived findings from active findings using exact per-device or per-net matching.
 * Never silently discards waivers: every matched waiver is returned in `waivedFindings` for report transparency.
 */
export function applyPolicyWaivers(
  findings: AuditFinding[],
  policy?: BoardPolicy,
): { activeFindings: AuditFinding[]; waivedFindings: WaivedFindingRecord[] } {
  const waivers = policy?.waivers ?? [];
  if (waivers.length === 0) {
    return { activeFindings: findings, waivedFindings: [] };
  }

  const activeFindings: AuditFinding[] = [];
  const waivedFindings: WaivedFindingRecord[] = [];

  for (const f of findings) {
    const normDes = f.designators.map((d) => d.replace(/\[.*\]$/, '').trim().toUpperCase());
    const normNets = f.nets.map((n) => n.trim().toUpperCase());

    const matchedWaiver = waivers.find((w) => {
      if (w.ruleId.toUpperCase() !== f.ruleId.toUpperCase()) return false;
      const t = w.target.trim().toUpperCase();
      return (
        normDes.includes(t) ||
        normNets.includes(t) ||
        normNets.some((n) => n.startsWith(`${t}.`) || n.includes(`(${t})`))
      );
    });

    if (matchedWaiver) {
      waivedFindings.push({
        ruleId: f.ruleId,
        title: f.title,
        designators: f.designators,
        nets: f.nets,
        waiver: matchedWaiver,
      });
    } else {
      activeFindings.push(f);
    }
  }

  return { activeFindings, waivedFindings };
}

export interface BoardProfileRecommendation {
  recommendedPreset: BoardPresetName;
  reasons: string[];
  signals: {
    activeIcCount: number;
    hasMcuOrDsp: boolean;
    hasI2c: boolean;
    hasUsbC: boolean;
    maxVoltage: number | null;
    dominantPackage: PassivePackage;
    componentCount: number;
  };
  suggestedPolicy: BoardPolicy;
}

const MCU_DSP_RE = /STM32|ESP32|ESP-?12|RP2040|ATMEGA|ATTINY|TMS320|F2800|AT32|GD32|NRF52|CH32|PIC16|PIC18|MSP430|LPC\d/i;

/**
 * Deterministic board profiler: inspects real components, voltage rails, and dominant SMD
 * footprint to recommend the best starting `ohmwatch.policy.json` preset for AI/user tuning.
 */
export function profileBoardFromSnapshot(snapshot: ProjectSnapshot): BoardProfileRecommendation {
  const activeIcs = snapshot.components.filter((c) => c.addIntoBom !== false && isIcOrActive(c) && c.pins.length >= 4);
  const hasMcuOrDsp = activeIcs.some((c) => MCU_DSP_RE.test(`${c.partNumber} ${c.displayName}`));
  const hasI2c = snapshot.nets.some((n) => /(^|_)(sda|scl|i2c_sda|i2c_scl)($|_|\d)/i.test(n.name));
  const hasUsbC = snapshot.components.some((c) => /type-?c|usb-?c/i.test(`${c.partNumber} ${c.displayName} ${c.footprint ?? ''}`));

  let maxVoltage: number | null = null;
  for (const n of snapshot.nets) {
    const v = parseVoltageFromNetName(n.name);
    if (v !== null && (maxVoltage === null || v > maxVoltage)) {
      maxVoltage = v;
    }
  }

  const pkgInfo = detectDominantSmdPackage(snapshot);
  const reasons: string[] = [];
  let recommendedPreset: BoardPresetName = 'mcu-mainboard';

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
    recommendedPreset = 'mcu-mainboard';
    reasons.push(
      hasMcuOrDsp
        ? `检测到主控 MCU/DSP（主流贴片封装 ${pkgInfo.package}），推荐通用主控开发板策略。`
        : `常规低压电子板（主流贴片封装 ${pkgInfo.package}），推荐通用主控/默认策略，可按需切换手焊或子板预设。`,
    );
  }

  return {
    recommendedPreset,
    reasons,
    signals: {
      activeIcCount: activeIcs.length,
      hasMcuOrDsp,
      hasI2c,
      hasUsbC,
      maxVoltage,
      dominantPackage: pkgInfo.package,
      componentCount: snapshot.components.length,
    },
    suggestedPolicy: clonePresetPolicy(recommendedPreset),
  };
}
