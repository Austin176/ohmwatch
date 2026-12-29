// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import type { CircuitContext } from '../analyzer/circuitContext.ts';
import { isCapacitor, isPopulated, isPopulatedResistor } from '../analyzer/componentClassifiers.ts';
import { GROUND_NET_RE, isPositivePowerRailNet, parseCapacitanceUf, parsePotentialFromNetName, parseResistanceOhms, supplyPinPattern } from '../analyzer/netParsers.ts';
import type { AuditFinding } from '../analyzer/types.ts';
import type { DatasheetConstraintProfile } from './types.ts';
import type { NamedSupplyProfile } from './wave1_hot_profiles.ts';

type Pin = ProjectComponent['pins'][number];
type Emit = (fields: Pick<AuditFinding, 'ruleId' | 'title' | 'nets' | 'evidence' | 'suggestion' | 'severity' | 'conclusion' | 'pinTarget'>) => void;

export function checkNamedSuppliesAndConnections(
  snapshot: ProjectSnapshot, comp: ProjectComponent, profile: DatasheetConstraintProfile,
  ctx: CircuitContext | undefined, emit: Emit,
): void {
  if (snapshot.netlistSource === 'canvas_fallback' || snapshot.schDocumentState === 'unknown' ||
      (snapshot.coverage && snapshot.coverage.pagesScanned < snapshot.coverage.pagesTotal)) return;
  const des = comp.designator.trim().toUpperCase();
  if (snapshot.uncertainDesignators?.includes(des) || snapshot.uncertainPinKeys?.some(k => k.startsWith(des + '.'))) return;

  const id = profile.profileId;
  const mpn = comp.partNumber.trim().toUpperCase();
  const pins = (re: RegExp) => comp.pins.filter(p => re.test(p.name.trim()));
  const one = (re: RegExp) => {
    const matches = pins(re);
    return matches.length === 1 ? matches[0] : undefined;
  };
  const volts = (net: string) => !net ? null : ctx ? ctx.resolveNetPotential(net) : parsePotentialFromNetName(net);
  const peers = (net: string) => (ctx?.netToComponents.get(net) ?? snapshot.components)
    .filter(c => c !== comp && isPopulated(c) && c.pins.length === 2 && c.pins.some(p => p.net === net));
  const other = (c: ProjectComponent, net: string) => c.pins.find(p => p.net !== net)?.net || '';
  const report = (pin: Pin, ruleId: string, title: string, expected: string, source: string, observed = pin.net || 'OPEN',
    conclusion: 'RISK' | 'FAIL' | 'UNKNOWN' = 'RISK') => {
    emit({ ruleId, title, severity: conclusion === 'UNKNOWN' ? 'low' : 'high', conclusion,
      evidence: `[${source}] ${des} (${mpn}) ${pin.name}: ${observed}。${expected}`,
      suggestion: expected, nets: pin.net ? [pin.net] : [],
      pinTarget: { instance: comp.uniqueId || des, name: pin.name, number: pin.number, expected, observed } });
  };

  // These fields are read only on registered built-ins, never on a project JSON profile.
  if ('rails' in profile) {
    const named = profile as NamedSupplyProfile;
    const negative = named.negative ? one(new RegExp(`^(?:${named.negative})$`, 'i')) : undefined;
    const reference = named.negative ? volts(negative?.net ?? '') : 0;
    if (reference !== null) for (const [names, min, max] of named.rails) {
      for (const pin of pins(new RegExp(`^(?:${names})$`, 'i'))) {
        // With the full audit context, the common supply checker already
        // evaluates these exact pin names. Do not duplicate its findings.
        if (ctx && profile.voltageConstraints && supplyPinPattern(profile).test(pin.name.trim()) &&
            ctx.resolveNetVoltage(pin.net) !== null) continue;
        const voltage = volts(pin.net);
        if (voltage === null || (id === 'DS3231-IC' && voltage === 0)) continue;
        const v = voltage - reference;
        if (v < min - 1e-9 || v > max + 1e-9) {
          report(pin, 'DS-PIN-SUPPLY-RANGE', `${mpn} ${pin.name} 超出工作范围`,
            `核对工作模式和供电范围 ${min}–${max} V。`, named.pinRules![0].sectionRef,
            `${pin.net} (${v} V${negative ? ' 相对 ' + negative.net : ''})`);
        }
      }
    }
  }

  if (/^TX[SB]01/.test(id)) {
    const a = one(/^VCC_?A$/i), b = one(/^VCC_?B$/i);
    if (a && b) {
      const va = volts(a.net), vb = volts(b.net);
      if (va !== null && vb !== null && va > vb && vb > 0) {
        report(a, 'DS-TRANSLATOR-RAIL-ORDER', '电平转换器两侧电源接反', '正常工作要求 VCCA ≤ VCCB。',
          profile.pinRules![0].sectionRef, `VCCA=${va} V, VCCB=${vb} V`, 'FAIL');
      }
    }
  }

  // A missing external component is a review risk. Its value can also be
  // unavailable in a netlist, which must not be reported as a known mismatch.
  function cap(pin: Pin, target: string | undefined, uf: number | undefined, source: string, minimum = false) {
    const net = pin.net;
    const returnNets = pins(/^(?:GND|VSS|AGND|PGND|VSSA)$/i).map(p => p.net).filter(Boolean);
    const caps = net ? peers(net).filter(c => {
      const end = other(c, net);
      return isCapacitor(c) && end && (target ? end === target : returnNets.includes(end) || GROUND_NET_RE.test(end));
    }) : [];
    const values = caps.map(parseCapacitanceUf);
    if (caps.length && (uf === undefined || values.some(v => v !== null && (minimum ? v >= uf : Math.abs(v - uf) < 1e-6)))) return;
    const unknown = values.includes(null);
    report(pin, 'DS-EXTERNAL-CAP', `${mpn} ${pin.name} 外接电容待核对`,
      `检查 ${pin.name} 与 ${target ?? 'GND'} 之间的${minimum ? '至少 ' : ''}${uf === undefined ? '' : uf + ' µF '}电容。`,
      source, net ? `${net}: ${values.map(v => v === null ? '?' : v + ' µF').join(', ') || '未找到电容'}` : 'OPEN',
      unknown ? 'UNKNOWN' : 'RISK');
  }
  function bridge(from: RegExp, to: RegExp, uf: number | undefined, source: string) {
    const a = one(from), b = one(to);
    if (!a?.net || !b?.net) return;
    // The existing bootstrap rule also accepts series damping up to 47 Ω.
    if (/^(?:BOOT|BST|BS|VB)$/i.test(a.name)) {
      const reachable = (net: string) => [net, ...peers(net).filter(c => isPopulatedResistor(c) &&
        (parseResistanceOhms(c) ?? Infinity) <= 47).map(c => other(c, net)).filter(n => n && !GROUND_NET_RE.test(n))];
      const ends = reachable(b.net);
      for (const start of reachable(a.net)) {
        const match = peers(start).find(c => isCapacitor(c) && ends.includes(other(c, start)));
        if (match) {
          cap({ ...a, net: start }, other(match, start), uf, source);
          return;
        }
      }
    }
    cap(a, b.net, uf, source);
  }

  if (id === 'STM32F4-MCU' && /^STM32F40(?:5RG|7VE)T6(?:TR)?$/.test(mpn)) {
    for (const pin of pins(/^VCAP_?[12]$/i)) {
      const v = volts(pin.net);
      const shared = pin.net && pins(/^VDD$/i).some(p => p.net === pin.net);
      const source = 'ST STM32F405xx/407xx · Voltage regulator / VCAP external capacitor';
      if (shared || (v !== null && (v > 1.5 || v <= 0))) {
        report(pin, 'DS-VCAP-RAIL', '内核稳压端误接电源或地', 'VCAP 不得直连 VDD、3.3 V 或地。', source, pin.net, 'FAIL');
      } else if (!pins(/^BYPASS_REG$/i).length) {
        cap(pin, undefined, 2.2, source);
      }
    }
  }
  if (id === 'CH340-USB-UART' && /^CH340[CNKE]$/.test(mpn)) {
    const vcc = one(/^VCC$/i), v3 = one(/^V3$/i);
    const v = volts(vcc?.net ?? '');
    const source = 'WCH CH340DS1 · Power supply';
    if (vcc && v3 && v !== null) {
      // A separate VBUS pin is inconsistent with these UART pin tables.
      // Do not infer an open strap from an ambiguous mixed-device symbol.
      if (v >= 3 && v <= 3.6 && v3.net !== vcc.net && (v3.net || !pins(/^VBUS$/i).length)) {
        const linked = v3.net && peers(v3.net).some(c => isPopulatedResistor(c) && parseResistanceOhms(c) === 0 && other(c, v3.net) === vcc.net);
        if (!linked) report(v3, 'DS-CH340-V3-LINK', '3.3 V 模式下 V3 与 VCC 未见短接', '将 V3 与 VCC 共接 3.3 V。', source);
      } else if (v >= 4.5 && v <= 5.5 && v3.net) {
        const rule = profile.pinRules?.find(p => p.wrongNetRuleCode === 'DS-CH340-V3-WRONG-NET');
        if (volts(v3.net) === v) {
          if (rule?.mustNotConnectToNetRegex && !new RegExp(rule.mustNotConnectToNetRegex, 'i').test(v3.net)) {
            report(v3, 'DS-CH340-V3-WRONG-NET', 'V3 接到 5 V 电源', '将 V3 通过 100 nF 电容接地。', source, v3.net, 'FAIL');
          }
        } else cap(v3, undefined, 0.1, source);
      }
    }
  }
  if (id === 'DRV8833-MOTOR' || id === 'DRV8848-IC') {
    const vint = one(/^VINT$/i);
    if (vint) cap(vint, undefined, 2.2, id === 'DRV8833-MOTOR' ? 'TI DRV8833 p.15' : 'TI DRV8848 p.3');
    if (id === 'DRV8833-MOTOR') bridge(/^VCP$/i, /^VM$/i, 0.01, 'TI DRV8833 p.3');
  }
  if (/^MSPM0/.test(id)) {
    const core = one(/^VCORE$/i);
    if (core) cap(core, undefined, 0.47, profile.pinRules![0].sectionRef, true);
  }
  if (id === 'TPS5450-BUCK' && /^TPS54[35]0(?:DDA[R]?)?$/.test(mpn)) bridge(/^BOOT$/i, /^PH$/i, 0.01, 'TI TPS5430 / TPS5450 p.3');
  if (id === 'TPS54331-IC') bridge(/^BOOT$/i, /^PH$/i, 0.1, 'TI TPS54331 p.3');
  if (id === 'TPS54302-BUCK' && /^TPS54202/.test(mpn)) bridge(/^BOOT$/i, /^SW$/i, 0.1, 'TI TPS54202 p.3');
  if (id === 'DRV8701-IC') {
    bridge(/^CPH$/i, /^CPL$/i, 0.1, 'TI DRV8701 p.3');
    bridge(/^VCP$/i, /^VM$/i, 1, 'TI DRV8701 p.3');
  }
  if (id === 'DRV8825-IC') bridge(/^CP1$/i, /^CP2$/i, 0.01, 'TI DRV8825 p.3');
  if (id === 'DRV8876-IC') {
    bridge(/^CPH$/i, /^CPL$/i, 0.022, 'TI DRV8876 p.3');
    bridge(/^VCP$/i, /^VM$/i, 0.1, 'TI DRV8876 p.10');
  }
  if (id === 'A4988-IC') bridge(/^CP1$/i, /^CP2$/i, 0.1, 'Allegro A4988 p.9');
  if (id === 'TMC2209-IC') {
    bridge(/^CPI$/i, /^CPO$/i, 0.022, 'TMC2209 Rev 1.09 p.9');
    bridge(/^VCP$/i, /^VS$/i, 0.1, 'TMC2209 Rev 1.09 p.9');
    const vs = one(/^VS$/i), out = one(/^5VOUT$/i);
    if (vs?.net && out?.net) {
      const v = volts(vs.net);
      const bypass = vs.net === out.net;
      if (v !== null && (bypass ? v < 4.7 || v > 5.4 : v < 5.5 || v > 29)) {
        report(vs, 'DS-TMC2209-VS', '电机电源与稳压模式不符', profile.summary, 'TMC2209 Rev 1.09 p.75');
      }
    }
  }
  if (id === 'MP2307-IC') bridge(/^BS$/i, /^SW$/i, 0.01, 'MPS MP2307 p.11');
  if (id === 'MP2315-IC') bridge(/^BST$/i, /^SW$/i, 0.1, 'MPS MP2315 p.17');
  if (id === 'MPU6050-IC') {
    const reg = one(/^REGOUT$/i), pump = one(/^CPOUT$/i);
    if (reg?.net) cap(reg, undefined, 0.1, 'MPU-6050 p.22');
    if (pump?.net) cap(pump, undefined, 0.0022, 'MPU-6050 p.22');
    const supply = one(/^VDD$/i), logic = one(/^VLOGIC$/i);
    if (supply?.net && logic?.net && supply.net !== logic.net) {
      const v = volts(logic.net);
      if (v !== null && (v < 1.71 || v > 1.89)) report(logic, 'DS-MPU6050-VLOGIC', '逻辑电源待核对',
        'VLOGIC 接 VDD 或独立 1.8 V ±5% 电源。', 'MPU-6050 pp.14,31');
    }
  }
  if (id === 'ESP32-C3-MCU' || id === 'ESP32-C3-WROOM-02-MOD') {
    const boot = one(/^(?:GPIO|IO)9$/i), strap = one(/^(?:GPIO|IO)8$/i);
    if (boot && volts(boot.net) === 0) report(boot, 'DS-C3-BOOT', 'GPIO9 固定低电平，无法正常 SPI 启动',
      strap && volts(strap.net) === 0 ? '联合下载模式要求 GPIO8 为高。' : '检查下载按键与 GPIO9 上拉，GPIO2 建议上拉。',
      'ESP32-C3 v2.5 Table 3-3');
  }
  if (id === 'RP2040-MCU') {
    const input = one(/^VREG_V?IN$/i), output = one(/^VREG_VOUT$/i);
    if (input) cap(input, undefined, 1, 'RP2040 §2.9.3');
    if (output?.net) {
      const v = volts(output.net);
      if (v !== null && v > 1.5) report(output, 'DS-RP2040-CORE', '内核稳压输出异常',
        'VREG_VOUT 标称 1.1 V，不得接至 3.3 V。', 'RP2040 §2.10', output.net, 'FAIL');
      else cap(output, undefined, 1, 'RP2040 §2.10');
    }
    for (const usb of pins(/^USB_D[PM]$/i)) {
      if (!usb.net) continue;
      const series = peers(usb.net).filter(c => isPopulatedResistor(c) && other(c, usb.net) &&
        !GROUND_NET_RE.test(other(c, usb.net)) && !isPositivePowerRailNet(other(c, usb.net)));
      if (!series.some(c => parseResistanceOhms(c) === 27)) report(usb, 'DS-RP2040-USB-SERIES',
        '未见 USB 串联终端电阻', '使用 USB 时 D+、D− 各串联 27 Ω。', 'RP2040 pp.13,589');
    }
  }
  if (id === 'IR2104-IC') {
    bridge(/^VB$/i, /^VS$/i, undefined, 'IR2104 · Typical connection');
    const vb = one(/^VB$/i), vcc = one(/^VCC$/i);
    if (vb?.net && vcc?.net && !peers(vb.net).some(c => /^D/i.test(c.designator) && other(c, vb.net) === vcc.net)) {
      report(vb, 'DS-BOOTSTRAP-DIODE', '未见从 VCC 至 VB 的自举二极管',
        '核对自举充电路径和二极管方向；独立浮动电源无需此二极管。', 'IR2104 · Typical connection');
    }
  }
  if (id === 'LM393-IC' || id === 'LM2903-IC') {
    for (const pin of pins(/^(?:[12AB]?OUT(?:[12AB]|\/[AB])?|VO[12AB]?)$/i)) {
      if (!pin.net) continue;
      const pullup = peers(pin.net).some(c => {
        const rail = other(c, pin.net);
        return isPopulatedResistor(c) && parseResistanceOhms(c) !== 0 && ((volts(rail) ?? 0) > 0 || isPositivePowerRailNet(rail));
      });
      if (!pullup) report(pin, 'DS-OPEN-COLLECTOR-PULLUP', '开集电极输出未见上拉',
        '需要逻辑高电平时请加上拉，或核实接收端内置上拉及外部负载。', 'TI SNOAA35F · Pull-up resistor');
    }
  }
}
