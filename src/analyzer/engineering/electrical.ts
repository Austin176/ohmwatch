// SPDX-License-Identifier: AGPL-3.0-only
import type { OperatingPoint } from './catalog.ts';
import type { CheckConclusion } from '../ruleContract.ts';

export interface Outcome {
  conclusion: CheckConclusion;
  detail: string;
}
export const unknown = (detail: string): Outcome => ({ conclusion: 'UNKNOWN', detail });
export const na = (detail: string): Outcome => ({ conclusion: 'NOT_APPLICABLE', detail });
export const fmt = (n: number) => Number(n.toPrecision(8));
// Resolve floating point round-off only. This is not an engineering tolerance.
export const above = (a: number, b: number) => a - b > 8 * Number.EPSILON * Math.max(Math.abs(a), Math.abs(b));
export function checked(bad: boolean, detail: string, hard = false): Outcome {
  if (/NaN|Infinity/.test(detail)) return unknown('计算超出数值范围');
  return { conclusion: bad ? (hard ? 'FAIL' : 'RISK') : 'PASS', detail };
}

const signed = new Set([
  'ambientC',
  'limitC',
  'cmMinV',
  'cmMaxV',
  'outMinV',
  'outMaxV',
  'cmLowV',
  'cmHighV',
  'swingLowV',
  'swingHighV',
  'vohMinV',
  'volMaxV',
  'vihMinV',
  'vilMaxV',
]);
const zeroAllowed = new Set([
  'csKPerW',
  'adjMinUa',
  'adjMaxUa',
  'allowedMinV',
  'loadMinA',
  'viaMohm',
  'sourceOhm',
  'switchOhm',
  'internalOhm',
  'driverOhm',
  'gateOhm',
  'amplifierUs',
  'temperatureUs',
  'requiredMarginV',
  'esrMohm',
  'tolerancePct',
  'tolerancePf',
  'strayPf',
]);
export function invalidInput(k: string, n: number): boolean {
  if (!Number.isFinite(n)) return true;
  if (signed.has(k)) return false;
  if (zeroAllowed.has(k)) return n < 0 || (k === 'tolerancePct' && n >= 100);
  return n <= 0 || (k === 'bits' && (!Number.isInteger(n) || n > 52)) || (k === 'duty' && n >= 1);
}

// Inputs are expressed in the engineering units in the catalog. Comparisons
// always use the unrounded values, including at datasheet limits.
export function electrical(p: OperatingPoint): Outcome {
  const v = p.values;
  switch (p.ruleId) {
    case 'ELEC-HEATSINK-JUNCTION': {
      if (!p.footprint || v.ambientC < -273.15 || v.limitC < -273.15) return unknown('需匹配封装和有效温度');
      const theta = v.jcKPerW + v.csKPerW + v.saKPerW;
      const tj = v.ambientC + theta * v.powerW;
      return checked(
        above(tj, v.limitC),
        'Σθ=' + fmt(theta) + ' K/W，Tj=' + fmt(tj) + ' °C，余量 ' + fmt(v.limitC - tj) + ' °C'
      );
    }
    case 'ELEC-BUCK-CCM-BOUNDARY': {
      if (v.vinMaxV <= v.voutV) return unknown('输入上限必须高于降压输出');
      const critical = (500 * v.voutV * (1 - v.voutV / v.vinMaxV)) / (v.fsMinKhz * v.inductanceMinUh);
      return checked(!above(v.loadMinA, critical), 'Icrit=' + fmt(critical) + ' A，最小负载 ' + v.loadMinA + ' A');
    }
    case 'ELEC-COMMON-IMPEDANCE': {
      if (!p.peer) return unknown('需指定受扰器件 peer');
      const mv = (v.sharedZMohm * v.currentMa) / 1000;
      return checked(
        above(mv, v.budgetMv),
        v.frequencyKhz + ' kHz 共享压降 ' + fmt(mv) + ' mV，预算 ' + v.budgetMv + ' mV'
      );
    }
    case 'ELEC-STARTUP-INRUSH': {
      const amps = (v.effectiveUf * v.swingV) / v.rampUs;
      return checked(above(amps, v.budgetA), 'Icharge=' + fmt(amps) + ' A，预算 ' + v.budgetA + ' A');
    }
    case 'ELEC-BUCK-PEAK-CURRENT': {
      if (v.vinV <= v.voutV) return unknown('不满足 Vin > Vout 的降压工作点');
      const ripple = (1e3 * (v.vinV - v.voutV) * v.duty) / (v.fsKhz * v.inductanceUh);
      if (v.loadA <= ripple / 2) return unknown('无法确认连续导通，谷值电流不为正');
      const peak = v.loadA + ripple / 2;
      return checked(
        above(peak, v.isatA),
        'ΔIL=' + fmt(ripple) + ' A，Ipk=' + fmt(peak) + ' A，Isat=' + v.isatA + ' A'
      );
    }
    case 'ELEC-BUCK-RIPPLE': {
      const cap = (v.rippleA * 1e6) / (8 * v.fsKhz * v.effectiveUf);
      const esr = v.rippleA * v.esrMohm;
      return checked(
        above(cap + esr, v.budgetMv),
        'ΔVc=' + fmt(cap) + ' mV，ΔVesr=' + fmt(esr) + ' mV，合计 ' + fmt(cap + esr) + ' mV'
      );
    }
    case 'ELEC-BUCK-UNLOAD': {
      const min = (1e3 * v.stepA ** 2 * v.inductanceUh) / (2 * v.voutV * v.allowedMv);
      return checked(above(min, v.effectiveUf), 'Cmin=' + fmt(min) + ' µF，Ceff=' + v.effectiveUf + ' µF');
    }
    case 'PROTO-DC-NOISE-MARGIN': {
      if (v.vohMinV <= v.volMaxV || v.vihMinV <= v.vilMaxV) return unknown('高低电平次序无效');
      const high = v.vohMinV - v.vihMinV,
        low = v.vilMaxV - v.volMaxV;
      return checked(
        above(v.requiredMarginV, Math.min(high, low)),
        'NMH=' + fmt(high) + ' V，NML=' + fmt(low) + ' V，要求 ≥ ' + v.requiredMarginV + ' V',
        true
      );
    }
    case 'ELEC-OPAMP-WINDOW': {
      if (v.cmMinV > v.cmMaxV || v.outMinV > v.outMaxV || v.cmLowV >= v.cmHighV || v.swingLowV >= v.swingHighV)
        return unknown('电压区间无效');
      const cm = Math.min(v.cmMinV - v.cmLowV, v.cmHighV - v.cmMaxV);
      const out = Math.min(v.outMinV - v.swingLowV, v.swingHighV - v.outMaxV);
      return checked(Math.min(cm, out) < 0, '共模余量 ' + fmt(cm) + ' V，输出余量 ' + fmt(out) + ' V', true);
    }
    case 'ELEC-OPAMP-SLEW': {
      const sr = (Math.PI * v.vppV * v.frequencyKhz) / 1e3;
      return checked(!above(v.slewVPerUs, sr), '峰值斜率 ' + fmt(sr) + ' V/µs，可用 ' + v.slewVPerUs + ' V/µs');
    }
    case 'ELEC-ADC-ACQUISITION': {
      const r = v.sourceOhm + v.switchOhm + v.internalOhm;
      if (!(r > 0)) return unknown('总采样阻抗须为正');
      const tc = r * v.holdPf * 1e-6 * Math.log(2 ** (v.bits + 1) - 1);
      const t = v.amplifierUs + tc + v.temperatureUs;
      return checked(
        above(t, v.acquisitionUs),
        'Tc=' + fmt(tc) + ' µs，最少 ' + fmt(t) + ' µs，采样窗 ' + v.acquisitionUs + ' µs'
      );
    }
    case 'ELEC-GATE-CHARGE': {
      const ma = (v.chargeNc * v.fsKhz) / 1000;
      const mw = ma * v.driveV;
      return checked(
        above(ma, v.budgetMa) || above(mw, v.budgetMw),
        'Iavg=' + fmt(ma) + ' mA，Pgate=' + fmt(mw) + ' mW'
      );
    }
    case 'ELEC-MILLER-TURNON': {
      const r = v.driverOhm + v.gateOhm + v.internalOhm;
      if (!(r > 0 && v.driveV > v.plateauV && v.plateauV > v.thresholdV))
        return unknown('需要正阻抗和 Vdrive > Vplateau > Vth');
      const i2 = (v.driveV - (v.plateauV + v.thresholdV) / 2) / r;
      const i3 = (v.driveV - v.plateauV) / r;
      const ns = ((v.cissPf * (v.plateauV - v.thresholdV)) / i2 + (v.crssPf * v.vdsV) / i3) / 1000;
      const mw = (v.vdsV * v.loadA * ns * v.fsKhz) / 2000;
      if (ns * v.fsKhz >= 1e6) return unknown('开通时间已达开关周期，线性模型不成立');
      return checked(above(mw, v.budgetMw), 'IG3=' + fmt(i3) + ' A，t2+t3=' + fmt(ns) + ' ns，Pon=' + fmt(mw) + ' mW');
    }
    default:
      return unknown('未提供相应电路模型');
  }
}
