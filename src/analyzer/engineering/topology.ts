// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent as Part, ProjectSnapshot } from '../../collector/lcedaCollector.ts';
import type { BoardPolicy } from '../../policy/boardPolicy.ts';
import type { CircuitContext } from '../circuitContext.ts';
import { isCapacitor, isCrystalOrOscillator, isInductorOrBead, isResistor } from '../componentClassifiers.ts';
import { computeI2cPullupBounds, parseCapacitanceUf, parseResistanceOhms } from '../netParsers.ts';
import { definitions, type OperatingPoint } from './catalog.ts';
import { above, checked, electrical, fmt, invalidInput, na, unknown, type Outcome } from './electrical.ts';
import { route } from './route.ts';

export function uncertain(s: ProjectSnapshot, c: Part): boolean {
  const des = c.designator.trim().toUpperCase();
  return (
    !!s.uncertainDesignators?.some((d) => d.trim().toUpperCase() === des) ||
    !!s.uncertainPinKeys?.some((k) => k.toUpperCase().startsWith(des + '.'))
  );
}
const attached = (c: Part, net: string) => !!net && c.pins.some((pin) => pin.net?.trim() === net);
const across = (c: Part, a: string, b?: string) =>
  !!b && b !== a && c.pins.length === 2 && attached(c, a) && attached(c, b);

function pullup(p: OperatingPoint, parts: Part[], policy?: BoardPolicy): Outcome {
  const oc = policy?.operatingConditions,
    v = p.values;
  if (
    policy?.rules.i2cPullupPolicy === 'external-on-host' ||
    oc?.externalPullups?.some((n) => n.trim().toUpperCase() === p.net.toUpperCase())
  )
    return unknown('主板/外部上拉未纳入并联模型');
  const mode =
    v.modeKhz === 100 ? 'standard' : v.modeKhz === 400 ? 'fast' : v.modeKhz === 1000 ? 'fast-plus' : undefined;
  const speed = oc?.i2cBusSpeedKhz?.[p.net];
  const rail = p.rail && oc?.railVoltages?.[p.rail];
  if (
    !mode ||
    (speed !== undefined && speed > v.modeKhz) ||
    !rail ||
    v.volMaxV < 0 ||
    v.volMaxV >= (rail.min ?? rail.nom)
  )
    return unknown('需要一致的模式、VOL 与 railVoltages 供电数据');
  if (parts.some((c) => /^(TXS010|PCA9306|TCA9|TCA39306|LTC4311|ISO154)/i.test(c.partNumber)))
    return unknown('电平转换、缓冲器或边沿加速器需要分段建模');
  const rs = parts.filter(isResistor);
  if (!rs.length || rs.some((c) => !across(c, p.net, p.rail))) return unknown('无直接上拉，或存在其它电阻支路');
  const conductance = rs.reduce((sum, c) => sum + 1 / (parseResistanceOhms(c) ?? NaN), 0);
  if (!Number.isFinite(conductance) || conductance <= 0) return unknown('上拉阻值未解析或为零');
  const voltage = rail.max ?? rail.nom;
  const b = computeI2cPullupBounds({ vPullup: voltage, mode, cbPf: v.busPf, volMaxV: v.volMaxV, iolMa: v.iolMa });
  if (b.rpMinOhm === undefined || b.rpMaxOhm === undefined) return unknown('缺少上拉参数');
  const rp = 1 / conductance,
    tol = v.tolerancePct / 100;
  const bad = above(b.rpMinOhm, rp * (1 - tol)) || above(rp * (1 + tol), b.rpMaxOhm);
  if (![rp, b.rpMinOhm, b.rpMaxOhm].every(Number.isFinite)) return unknown('上拉计算超出范围');
  return checked(
    bad,
    rs.map((c) => c.designator).join('∥') +
      '=' +
      fmt(rp) +
      ' Ω，Vpu=' +
      voltage +
      ' V，窗口 ' +
      fmt(b.rpMinOhm) +
      '–' +
      fmt(b.rpMaxOhm) +
      ' Ω，tr(max)=' +
      fmt(0.0008473 * rp * (1 + tol) * v.busPf) +
      ' ns'
  );
}

export function evaluatePoint(
  s: ProjectSnapshot,
  ctx: CircuitContext,
  p: OperatingPoint,
  policy?: BoardPolicy
): Outcome {
  const d = definitions.get(p.ruleId)!;
  const targets = s.components.filter((c) => c.designator === p.designator);
  const peers = p.peer ? s.components.filter((c) => c.designator === p.peer) : [];
  const main = targets[0],
    peer = peers[0];
  if (targets.length !== 1 || (p.peer && (peers.length !== 1 || main === peer))) return unknown('位号缺失或不唯一');
  if (main.addIntoBom === false || peer?.addIntoBom === false) return na('目标或对端未装配');
  if (
    s.netlistSource === 'canvas_fallback' ||
    s.schDocumentState === 'not_available' ||
    s.schDocumentState === 'unknown' ||
    (s.coverage && s.coverage.pagesScanned < s.coverage.pagesTotal)
  )
    return unknown('缺少完整网表');
  if (
    (p.partNumber && p.partNumber.toUpperCase() !== main.partNumber?.trim().toUpperCase()) ||
    (p.footprint && p.footprint.toUpperCase() !== main.footprint?.trim().toUpperCase())
  )
    return unknown('器件或封装与工况不符');
  if (!attached(main, p.net) || (peer && !attached(peer, p.net))) return unknown('未在目标引脚核对到指定网络');
  const active = (net: string) => (ctx.netToComponents.get(net) ?? []).filter((c) => c.addIntoBom !== false);
  const parts = active(p.net);
  if ((s.coverage?.boardsTotal ?? 1) > 1) return unknown('多板工程未提供独立网络作用域');
  if (parts.some((c) => uncertain(s, c))) return unknown('网络上存在解析歧义');
  if (!p.source?.trim()) return unknown('缺少工况出处 source');
  const v = p.values,
    missing = d.inputs.filter((k) => invalidInput(k, v?.[k]));
  if (missing.length) return unknown('缺失或非法参数 ' + missing.join(', '));
  if (d.stage === 'PCB') {
    if (!peer || (s.coverage && s.coverage.boardsScanned !== s.coverage.boardsTotal)) return unknown('PCB 目标不完整');
    return route(s, p);
  }
  switch (p.ruleId) {
    case 'PROTO-DC-NOISE-MARGIN':
      if (!peer) return unknown('未指定接收端 peer');
      break;
    case 'PROTO-I2C-PULLUP-WINDOW':
      return pullup(p, parts, policy);
    case 'ELEC-STARTUP-INRUSH':
    case 'ELEC-BUCK-RIPPLE':
    case 'ELEC-BUCK-UNLOAD':
      if (!isCapacitor(main) || !across(main, p.net, p.rail)) return unknown('无法确认电容跨接到指定参考');
      break;
    case 'ELEC-ADJ-OUTPUT': {
      const out = main.pins.filter((t) => /^(OUT|VOUT)$/i.test(t.name.trim()));
      const adj = main.pins.filter((t) => /^ADJ$/i.test(t.name.trim()));
      const feedback = adj[0]?.net?.trim();
      if (
        !p.rail ||
        !feedback ||
        new Set([feedback, p.net, p.rail]).size !== 3 ||
        out.length !== 1 ||
        out[0].net.trim() !== p.net ||
        adj.length !== 1
      )
        return unknown('需明确 OUT、ADJ 和参考网');
      const branches = active(feedback).filter((c) => c !== main);
      if (branches.length !== 2 || branches.some((c) => !isResistor(c) || uncertain(s, c)))
        return unknown('调整端不是独立双电阻网络');
      const resistance = (net: string) => {
        const r = branches.find((c) => across(c, feedback, net));
        return r ? parseResistanceOhms(r) : null;
      };
      const r1 = resistance(p.net),
        r2 = resistance(p.rail);
      if (
        !r1 ||
        !r2 ||
        r1 < 0 ||
        r2 < 0 ||
        v.refMinV > v.refMaxV ||
        v.adjMinUa > v.adjMaxUa ||
        v.allowedMinV > v.allowedMaxV
      )
        return unknown('分压阻值或区间无效');
      const tol = v.tolerancePct / 100;
      const voltage = (ref: number, ua: number, delta: number) => {
        const bottom = r2 * (1 + delta);
        return ref * (1 + bottom / (r1 * (1 - delta))) + ua * 1e-6 * bottom;
      };
      const min = voltage(v.refMinV, v.adjMinUa, -tol),
        max = voltage(v.refMaxV, v.adjMaxUa, tol);
      return checked(
        above(v.allowedMinV, min) || above(max, v.allowedMaxV),
        'R1=' + r1 + ' Ω，R2=' + r2 + ' Ω，Vo=[' + fmt(min) + ', ' + fmt(max) + '] V'
      );
    }
    case 'ELEC-BUCK-CCM-BOUNDARY':
    case 'ELEC-BUCK-PEAK-CURRENT':
      if (!isInductorOrBead(main) || !across(main, p.net, p.rail) || /bead|磁珠/i.test(main.displayName))
        return unknown('未确认开关节点至输出的电感');
      break;
    case 'ELEC-INAMP-BIAS-RETURN': {
      if (!p.rail || p.rail === p.net) return unknown('缺少偏置参考');
      const branches = parts.filter((c) => c !== main);
      if (!branches.some(isCapacitor)) return unknown('未确认交流耦合');
      if (
        branches.some(
          (c) =>
            c.pins.length !== 2 ||
            c.pins.some((pin) => !pin.net?.trim()) ||
            !(isCapacitor(c) || (isResistor(c) && across(c, p.net, p.rail) && (parseResistanceOhms(c) ?? 0) > 0))
        )
      )
        return unknown('存在复杂偏置支路或未知阻值');
      return checked(
        !branches.some(isResistor),
        '直达偏置参考的电阻数 ' + branches.filter(isResistor).length + '，仅检查直流通路'
      );
    }
    case 'ELEC-XTAL-LOAD-VALUE': {
      // Some passive crystals expose two extra grounded case pads.
      const shell = main.pins.filter((pin) => /^(GND|VSS)$/i.test(pin.name.trim()));
      const terminals = main.pins.filter((pin) => !shell.includes(pin));
      const other = terminals.find((pin) => pin.net && pin.net !== p.net)?.net;
      if (
        !isCrystalOrOscillator(main) ||
        !p.rail ||
        p.rail === p.net ||
        !other ||
        other === p.rail ||
        terminals.length !== 2 ||
        (shell.length !== 0 && shell.length !== 2) ||
        shell.some((pin) => pin.net !== p.rail) ||
        terminals.some((pin) => /^(VCC|VDD|OUT|EN|OE)$/i.test(pin.name.trim()))
      )
        return unknown('需双端无源晶体，外壳接地焊盘必须接指定参考');
      const [a, b] = [p.net, other].map((n) => {
        const caps = active(n).filter(isCapacitor);
        if (!caps.length || caps.some((c) => uncertain(s, c) || !across(c, n, p.rail))) return NaN;
        return caps.reduce((acc, c) => acc + (parseCapacitanceUf(c) ?? NaN) * 1e6, 0);
      });
      if (!Number.isFinite(a + b) || a <= 0 || b <= 0) return unknown('两侧负载电容不完整或连接有歧义');
      const cl = (a * b) / (a + b) + v.strayPf;
      return checked(
        above(Math.abs(cl - v.targetPf), v.tolerancePf),
        'C1=' + fmt(a) + ' pF，C2=' + fmt(b) + ' pF，CL=' + fmt(cl) + ' pF'
      );
    }
    case 'ELEC-GATE-CHARGE':
    case 'ELEC-MILLER-TURNON':
      if (
        !main.pins.some((pin) => pin.net === p.net && /^(G|GATE)\d*$/i.test(pin.name.trim())) ||
        ![/^(D|DRAIN)\d*$/i, /^(S|SOURCE)\d*$/i].every((re) =>
          main.pins.some((pin) => pin.net && re.test(pin.name.trim()))
        )
      )
        return unknown('未确认 G/D/S 引脚及栅极网络');
      break;
  }
  return electrical(p);
}
