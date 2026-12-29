// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent as Part } from '../collector/lcedaCollector.ts';
import { matchDatasheetProfile } from '../datasheet/profileLoader.ts';
import type { CircuitContext } from './circuitContext.ts';
import { isCapacitor, isConnectorPlacement, isIcOrActive, isPopulated, isPopulatedResistor, isTwoPinDiode } from './componentClassifiers.ts';
import { parsePotentialFromNetName, isGroundNet, I2C_NET_RE, parseCapacitanceUf, parseResistanceOhms } from './netParsers.ts';
import type { PowerRuleRunContext } from './powerAndProtocolRules.ts';
import { getRuleContract } from './ruleContract.ts';

type Context = Pick<PowerRuleRunContext, 'snapshot' | 'trustedProfiles' | 'findings'> &
  { circuitContext: CircuitContext; uncertain: Set<string> };

const identity = (c: Part) => [c.partNumber, c.displayName, c.value, c.description, c.footprint].join(' ').replace(/_/g, ' ');
const pins = (c: Part, re: RegExp) => c.pins.filter(p => re.test(p.name.trim()) && !p.noConnect);
function singleNet(c: Part, re: RegExp) {
  const nets = new Set(pins(c, re).map(p => p.net.trim()));
  return nets.size === 1 ? [...nets][0] : '';
}
function opposite(c: Part, net: string) {
  return c.pins.length === 2 && c.pins.every(p => p.net && !p.noConnect) &&
    c.pins.some(p => p.net === net) ? c.pins.find(p => p.net !== net)?.net ?? '' : '';
}
const supply = /^(?:VDD|VCC|3V3|VDD3P3|VDD33)$/i;
const ioSupply = /^(?:VDD_?IO|VCC_?IO|IOVDD|VIO|IOVCC)$/i;
const reference = /^(?:VREF\+?|VREF_IN|ADC_VREF|AREF)$/i;
const adcPin = /^(?:ADC(?:\d+)?(?:[_-]?(?:IN|CH)?\d+)?|AIN\d+|GPIO\d+[/_]ADC\d+(?:_CH\d+)?)$/i;
const bareMcu = /^(?:ESP32(?:$|[-_]|[CSHP]\d|D0|U4)|RP2040\b)/i;
const modulePart = /\b(?:module|devkit|breakout|wroom|wrover|pico)\b|模块|开发板/i;
const protectedPart = /(?:reverse[- ](?:current|polarity|blocking|protection)|reverse[- ]?block|anti[- ]?reverse|built[- ]?in diode|flyback diode|续流二极管|防反接|防倒灌|反向电流阻断)/i;

export function runElectricalTraps({ snapshot, trustedProfiles, circuitContext: circuit, findings, uncertain }: Context): void {
  const { coverage } = snapshot;
  if (snapshot.schDocumentState === 'unknown' || snapshot.offlineCoverageWarnings?.length ||
      snapshot.uncertainDesignators?.length || (coverage && (coverage.pagesScanned < coverage.pagesTotal ||
      coverage.boardsScanned < coverage.boardsTotal))) return;

  const peers = (net: string) => (circuit.netToComponents.get(net) ?? []).filter(isPopulated);
  const voltage = circuit.resolveNetVoltage;
  const profiles = new Map<Part, ReturnType<typeof matchDatasheetProfile>>();
  function profile(c: Part) {
    if (!profiles.has(c)) profiles.set(c, matchDatasheetProfile(c, trustedProfiles));
    return profiles.get(c);
  }
  function spec(c: Part, name: string) {
    const matches = profile(c)?.digitalPinSpecs?.filter(s => new RegExp(s.pinNameRegex, 'i').test(name));
    return matches?.length === 1 ? matches[0] : undefined;
  }
  function report(id: string, parts: Part[], nets: string[], title: string, evidence: string, suggestion: string) {
    const rule = getRuleContract(id);
    findings.push({
      ruleId: id, category: rule.category, severity: rule.defaultSeverity, conclusion: rule.defaultConclusion,
      authority: rule.authority, factSources: ['eda_direct', 'conditional_inference'], title, evidence, suggestion,
      designators: parts.map(c => c.designator), componentIds: parts.map(c => c.uniqueId).filter(Boolean),
      nets: [...new Set(nets)], autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
    });
  }

  // Traverse only unambiguous fitted jumpers. Keep predecessors for evidence.
  const jumpers = new Map<string, Part[]>();
  for (const r of snapshot.components) {
    if (!isPopulatedResistor(r) || r.uncertainPinsOnly || !r.designator || r.designator.includes('?') ||
        !/^0(?:\.0+)?\s*(?:R|Ω|Ω|ohms?)?$/i.test(r.value?.trim() || r.libraryValue?.trim() || '') ||
        r.pins.length !== 2 || !r.pins[0].number || !r.pins[1].number || r.pins[0].number === r.pins[1].number ||
        !opposite(r, r.pins[0].net)) continue;
    for (const pin of r.pins) {
      const edges = jumpers.get(pin.net) ?? [];
      edges.push(r);
      jumpers.set(pin.net, edges);
    }
  }
  function jumperRail(start: string, accepts: (volts: number) => boolean) {
    if (!jumpers.has(start)) return;
    const parent = new Map<string, Part>();
    const queue = [start];
    for (const net of queue) {
      for (const r of jumpers.get(net) ?? []) {
        const next = opposite(r, net);
        if (!next || next === start || parent.has(next)) continue;
        parent.set(next, r);
        const volts = voltage(next);
        if (volts !== null && accepts(volts)) {
          const path: Part[] = [], nets = [next];
          for (let at = next; at !== start;) {
            const link = parent.get(at)!;
            path.push(link);
            at = opposite(link, at);
            nets.push(at);
          }
          return { volts, path, nets };
        }
        queue.push(next);
      }
    }
  }

  function checkInputs(ic: Part) {
    const knownMcu = bareMcu.test(ic.partNumber);
    const ioNet = singleNet(ic, pins(ic, ioSupply).length ? ioSupply : supply);
    const vdd = voltage(ioNet);
    for (const p of ic.pins) {
      if (!p.net || p.noConnect || isGroundNet(p.net) || supply.test(p.name) || ioSupply.test(p.name)) continue;
      const adc = adcPin.test(p.name);
      const bus = I2C_NET_RE.test(p.name) || I2C_NET_RE.test(p.net);
      const input = spec(ic, p.name);
      const negative = parsePotentialFromNetName(p.net);
      if (negative !== null && negative < -0.5 && vdd && vdd > 0 &&
          (knownMcu || /^STM32/i.test(ic.partNumber) || input?.fiveVoltTolerant === false) &&
          (adc || /^(?:GPIO\d+|IO\d+|P[A-K]\d+(?:[/_].*)?|SDA\d*|SCL\d*|RXD?\d*)$/i.test(p.name)) &&
          input?.direction !== 'output' && !pins(ic, /^(?:VEE|V-|VSS-)/i).length &&
          isGroundNet(singleNet(ic, /^(GND|VSS)$/i))) {
        report('ELEC-DOMAIN-OVERVOLTAGE', [ic], [p.net, ioNet],
          ic.designator + '.' + p.name + ' 负压超限',
          p.net + ' 为 ' + negative + 'V，低于单电源输入相对地的 -0.5V 筛查线，可能反灌或损伤输入口。',
          '断开负轨，核对输入下限和钳位电流，使用适配的电平转换。');
        continue;
      }
      if (input?.direction === 'output' || (!adc && !input && !(knownMcu &&
          /^(?:GPIO\d+|IO\d+|SDA\d*|SCL\d*|RXD?\d*)$/i.test(p.name)))) continue;
      const refNet = adc && pins(ic, reference).length ? singleNet(ic, reference) : ioNet;
      const ref = voltage(refNet);
      // The supply is a screening threshold, never a claimed absolute maximum.
      const limit = adc && knownMcu ? ref :
        input?.maxInputV ?? (input?.fiveVoltTolerant === false || (knownMcu && !input?.fiveVoltTolerant) ? vdd : null);
      if (!vdd || !limit) {
        uncertain.add(adc ? 'ELEC-ADC-OVERRANGE' : bus ? 'PROTO-I2C-PULLUP-OVERVOLTAGE' : 'ELEC-DOMAIN-OVERVOLTAGE');
        continue;
      }
      const label = `${ic.designator}.${p.name}`;
      const net = p.net;
      const direct = voltage(net);
      const margin = adc || input?.maxInputV ? 0 : 0.3;
      const exceeds = (v: number) => v > limit + margin + 1e-6 &&
        (adc || !profile(ic)?.compatibleIoRails?.includes(v));
      if (direct !== null) {
        if (exceeds(direct)) report('ELEC-DOMAIN-OVERVOLTAGE', [ic], [net, refNet],
          `${label} 直接接到高压轨`, `${net} 为 ${direct}V，高于 ${label} 的${adc ? '采样参考' : '输入核对值'} ${limit}V，可能${adc ? '使采样饱和' : '损伤输入口'}。`,
          `断开直连，${adc ? '分压' : '使用电平转换器'}将输入限制在 ${limit}V 以内，核对手册极限值。`);
        continue;
      }
      const rail = jumperRail(net, exceeds);
      if (rail) {
        report('ELEC-DOMAIN-OVERVOLTAGE', [ic, ...rail.path], [...rail.nets, refNet],
          label + ' 经零欧跳线接到高压轨',
          rail.nets[0] + ' (' + rail.volts + 'V) → ' + rail.path.map(r => r.designator + '(0Ω)').join(' → ') +
          ' → ' + net + ' → ' + label + '，超过输入核对值 ' + limit + 'V。',
          '断开跳线，核对装配选项和输入耐压，使用电平转换器。');
        continue;
      }
      const dc = peers(net).filter(c => c !== ic && !isCapacitor(c));
      if (ic.pins.filter(pin => pin.net === net).length !== 1 || dc.some(c => c.uncertainPinsOnly)) continue;
      const resistors = dc.filter(isPopulatedResistor);
      if (adc && dc.length === 2 && resistors.length === 2) {
        const low = resistors.find(r => isGroundNet(opposite(r, net)));
        const high = resistors.find(r => r !== low);
        if (!low || !high || !pins(ic, /^(?:GND|VSS|AGND|AVSS)$/i).some(g => g.net === opposite(low, net))) continue;
        const src = opposite(high, net), vin = voltage(src);
        const top = parseResistanceOhms(high), bottom = parseResistanceOhms(low);
        if (!vin || !top || !bottom || top < 0 || bottom < 0) { uncertain.add('ELEC-ADC-OVERRANGE'); continue; }
        const value = vin * bottom / (top + bottom);
        if (exceeds(value)) report('ELEC-ADC-OVERRANGE', [ic, high, low], [net, src, refNet],
          `${label} 分压后仍超量程`, `${src} 的 ${vin}V 经 ${high.designator} / ${low.designator} 分压，空载为 ${vin}×${bottom}/(${top}+${bottom}) ≈ ${+value.toPrecision(5)}V，超过 ${limit}V，读数可能饱和。`,
          `保持下臂 ${bottom}Ω，上臂 ${high.designator} 增至大于 ${Math.ceil(bottom * (vin / limit - 1))}Ω，按电源上限、电阻误差和采样阻抗复核。`);
      } else if (bus && resistors.length === 1 && dc.every(c => c === resistors[0] ||
          (isIcOrActive(c) && c.pins.some(pin => pin.net === net && I2C_NET_RE.test(pin.name))))) {
        const r = resistors[0], rail = opposite(r, net), high = voltage(rail);
        const ohms = parseResistanceOhms(r);
        if (high && ohms && ohms > 0 && exceeds(high)) report('PROTO-I2C-PULLUP-OVERVOLTAGE', [ic, r], [net, rail, ioNet],
          `${net} 上拉电压过高`, `${r.designator}（${ohms}Ω）把 ${label} 上拉到 ${high}V，超过 ${limit}V，可能向芯片倒灌电流。`,
          `核对全总线高电平门限，将上拉改接 ${vdd}V 兼容电源，或加 1 组双向电平转换器。`);
      } else if (!bus && dc.length === 1 && isIcOrActive(dc[0])) {
        const driver = dc[0], [out, extra] = driver.pins.filter(pin => pin.net === net && !pin.noConnect);
        if (!out || extra || modulePart.test(identity(driver))) continue;
        const level = spec(driver, out.name);
        const rail = singleNet(driver, pins(driver, ioSupply).length ? ioSupply : supply);
        const source = circuit.resolveNetVoltageSpec(rail);
        const range = level?.supplyRangeV ?? profile(driver)?.voltageConstraints?.operatingRange;
        const ground = singleNet(driver, /^(?:GND|VSS)$/i);
        if (!ground || ground !== singleNet(ic, /^(?:GND|VSS)$/i) ||
            level?.direction !== 'output' || !level.vohMinV || !source || !range ||
            source.minV < range.min || source.maxV > range.max || !exceeds(level.vohMinV)) continue;
        report('ELEC-DOMAIN-OVERVOLTAGE', [ic, driver], [net, rail, ioNet], `${label} 输入电平过高`,
          `${driver.designator}.${out.name} 高电平规格下限 ${level.vohMinV}V 超过 ${label} 核对值 ${limit}V，可能损伤输入口。`,
          `加 1 路电平转换，将接收端高电平限制在 ${limit}V 以内，并核对负载条件。`);
      }
    }
  }

  function checkConnector(c: Part, text: string) {
    const nets = c.pins.map(p => p.net.trim());
    // A named, unwired return is evidence for a debug header. Other missing pins
    // still make the topology ambiguous, including on FPC connectors.
    const openReturn = (p: Part['pins'][number]) => !p.net.trim() && /^(?:GND|VSS)$/i.test(p.name.trim());
    if (c.pins.length < 2 || c.pins.some(p => p.noConnect || (!p.net.trim() && !openReturn(p)))) return;
    if (/\b(?:FPC|FFC)(?=\b|\d)/i.test(text)) {
      if (nets.some(n => !n)) return;
      const ends = (part: Part) => [1, part.pins.length].map(i => part.pins.find(p => p.number === String(i))?.net);
      const [first, last] = ends(c);
      if (!first || !last || first === last) return;
      const pair = peers(first).find(other => other !== c && other.pins.length === c.pins.length &&
        /\b(?:FPC|FFC)(?=\b|\d)/i.test(identity(other)) && ends(other)[0] === first && ends(other)[1] === last &&
        !isGroundNet(first) && !isGroundNet(last) && !circuit.isRailCandidate(first) && !circuit.isRailCandidate(last));
      if (pair && pair.designator < c.designator) return;
      if (!pair && /(?:上接|下接|双面接|双接点|(?:top|bottom|upper|lower|dual|double)[- ]?(?:side|contact))/i.test(text)) return;
      report('CONN-FPC-CONTACT-SIDE', pair ? [c, pair] : [c], [first, last], `${c.designator} 排线接触面待核对`,
        `${pair ? `与 ${pair.designator} 首尾同序（${first}、${last}）` : '未标明上接或下接'}，翻面后可能接反电源与信号。`,
        `按座子图纸和排线露铜面，逐一核对 1 脚与第 ${nets.length} 脚的方向。`);
      return;
    }
    if (nets.length > 6 || nets.some(n => isGroundNet(n) || /GND|VSS|EARTH|RETURN|SHIELD/i.test(n))) return;
    const signal = (re: RegExp) => c.pins.find(p => re.test(p.net) || re.test(p.name));
    const a = signal(/^(?:SWD[_-]?)?SWDIO$/i), b = signal(/^(?:SWD[_-]?)?SWCLK$/i);
    const tx = signal(/^(?:(?:DBG|DEBUG|UART|USART)\d*[_-]?)?TXD?\d*$/i);
    const rx = signal(/^(?:(?:DBG|DEBUG|UART|USART)\d*[_-]?)?RXD?\d*$/i);
    const swd = a && b && a.net !== b.net;
    if (!swd && !(tx && rx && tx.net !== rx.net && /UART|USART|DEBUG|DBG|调试/i.test([text, ...nets].join(' ')))) return;
    if (c.pins.some(p => !openReturn(p) && /GND|VSS/i.test(p.name)) || nets.some(n => n && peers(n).some(o =>
        o.pins.some(p => p.net === n && isGroundNet(p.name))))) return;
    report('CONN-DEBUG-NO-GND', [c], nets.filter(Boolean), `${c.designator} 调试口未见参考地`,
      `${swd ? 'SWDIO / SWCLK' : 'UART TX / RX'} 所在的 ${nets.length} 针接口没有识别到地线，调试器可能连接不稳。`,
      '为该接口增加 1 根目标侧 GND 回线，隔离接口请核对隔离侧参考地。');
  }

  function checkCoil(load: Part, text: string) {
    if (modulePart.test(text) || protectedPart.test(text) || /latching|bistable|磁保持|BLDC|brushless|无刷/i.test(text)) return;
    const coil = /relay|继电器/i.test(text) ? pins(load, /^(?:A[12]|COIL[_-]?[12+-]?|线圈[12+-]?)$/i) : load.pins;
    if (coil.length !== 2 || coil.some(p => !p.net || p.noConnect)) return;
    for (const fixed of coil) {
      const lowSide = (voltage(fixed.net) ?? 0) > 0;
      if (!lowSide && !isGroundNet(fixed.net)) continue;
      const node = coil.find(p => p.net !== fixed.net)?.net;
      if (!node || voltage(node) !== null || isGroundNet(node)) continue;
      // Any third branch could be a clamp, snubber or integrated driver.
      const [q, other] = peers(node).filter(o => o !== load);
      if (!q || other || !/^Q\d+/i.test(q.designator) || protectedPart.test(identity(q))) continue;
      if (!(lowSide ? /\b(?:NMOS|N[- ]?MOSFET|N[- ]?channel|NPN|2N7002|AO3400A?|SS8050)\b/i :
          /\b(?:PMOS|P[- ]?MOSFET|P[- ]?channel|PNP|AO3401A?|SS8550)\b/i).test(identity(q))) continue;
      const source = singleNet(q, /^(?:S|E|SOURCE|EMITTER)$/i);
      if (singleNet(q, /^(?:D|C|DRAIN|COLLECTOR)$/i) !== node || !singleNet(q, /^(?:G|B|GATE|BASE)$/i) ||
          !(lowSide ? isGroundNet(source) : (voltage(source) ?? 0) > 0)) continue;
      const positive = lowSide ? fixed.net : node;
      report('PWR-INDUCTIVE-NO-FLYBACK', [load, q], [node, fixed.net, source], `${load.designator} 未见续流支路`,
        `${node} 仅连接负载和 ${q.designator}，关断时反电动势可能击穿开关管。`,
        `核实负载无内置钳位后并联 1 只续流二极管，阴极接 ${positive}，阳极接 ${lowSide ? node : fixed.net}，按线圈峰值电流和反压选型。`);
    }
  }

  function checkBattery(c: Part, text: string) {
    if (/coin|CR20\d\d|backup|RTC|纽扣|备用/i.test(text) || protectedPart.test(text) ||
        !c.pins.some(p => isGroundNet(p.net))) return;
    const positive = c.pins.filter(p => !p.noConnect && p.net && !isGroundNet(p.net));
    if (positive.length !== 1) return;
    const net = positive[0].net;
    const loads: Part[] = [];
    for (const o of peers(net)) {
      if (o === c) continue;
      if (isTwoPinDiode(o) || /^Q\d/i.test(o.designator) || protectedPart.test(identity(o)) ||
          /charger|TP405\d|BQ24|MCP738|充电|ideal diode/i.test(identity(o)) || profile(o)?.deviceModel === 'charger' ||
          pins(o, /^(?:BATT?\+?|VBAT)$/i).some(p => p.net === net)) return;
      if (isIcOrActive(o) && !modulePart.test(identity(o)) &&
          pins(o, /^(?:VIN|VDD|VCC|AVDD|DVDD)$/i).some(p => p.net === net)) loads.push(o);
    }
    if (loads.length >= 2) report('PWR-BATT-REVERSE-UNPROTECTED', [c, ...loads], [net], `${c.designator} 电池入口未见防反接`,
      `${net} 直接给 ${loads.length} 颗芯片供电，电池装反可能同时损坏它们。`,
      '核对电池包及插座防呆，必要时串联 1 只低导通电阻 PMOS 或压降允许的肖特基二极管。');
  }

  function capacitance(net: string, ground: string) {
    let sum = 0;
    for (const c of peers(net).filter(isCapacitor)) {
      if (opposite(c, net) !== ground) continue;
      const uf = parseCapacitanceUf(c);
      if (!uf || uf < 0) return null;
      sum += uf;
    }
    return sum || null;
  }

  function checkLdo(c: Part, text: string) {
    const model = profile(c);
    if (!model?.linearRegulator && model?.deviceModel !== 'ldo' &&
        !/\b(?:LDO|linear regulator|(?:AMS|LM|AP|LD)1117|78L?\d\d)|线性稳压/i.test(text)) return;
    if (protectedPart.test([text, model?.summary, ...(model?.errataNotes ?? [])].join(' '))) return;
    const vin = singleNet(c, /^(?:V?IN|VI)$/i), out = singleNet(c, /^(?:V?OUT|VO)$/i);
    const ground = singleNet(c, /^(?:GND|VSS)$/i);
    if (!vin || !out || vin === out || !isGroundNet(ground) || isGroundNet(vin) || isGroundNet(out)) return;
    if (peers(out).some(o => o !== c && o.pins.some(p => p.net === vin) &&
        (isTwoPinDiode(o) || /^Q\d/i.test(o.designator) || protectedPart.test(identity(o))))) return;
    const cin = capacitance(vin, ground), cout = capacitance(out, ground);
    if (!cin || !cout) { uncertain.add('PWR-LDO-BACKFEED-CAP'); return; }
    if (cout >= 47 && cout >= 5 * cin) report('PWR-LDO-BACKFEED-CAP', [c], [vin, out], `${c.designator} 断电倒灌待核对`,
      `输入 ${vin} 合计 ${+cin.toPrecision(6)}µF，输出 ${out} 合计 ${+cout.toPrecision(6)}µF，输入快速掉电时输出储能可能反向损坏稳压器。`,
      `查手册反向电流额定值，若允许旁路，增加 1 只二极管，阳极接 ${out}、阴极接 ${vin}，核对上游能否吸收放电电流。`);
  }

  for (const c of snapshot.components) {
    if (!isPopulated(c) || c.uncertainPinsOnly || !c.designator || c.designator.includes('?')) continue;
    const text = identity(c);
    if (isConnectorPlacement(c.designator, c.footprint ?? '', c) || /^(?:J_BAT|BT\d|BAT\d)/i.test(c.designator)) {
      checkConnector(c, text);
      if (/\b(?:V?BAT(?:T(?:ERY)?)?\d*|Li[- ]?ion|LiPo)\b|电池/i.test(`${text} ${c.designator.replace(/_/g, ' ')}`) ||
          (c.pins.length === 2 && c.pins.some(p => /^(?:V?BAT|BATT)\+?$/i.test(p.net)))) checkBattery(c, text);
    } else if (isIcOrActive(c) && !modulePart.test(text)) {
      checkInputs(c);
      checkLdo(c, text);
    }
    if (/\b(?:relay|solenoid|(?:brushed |DC )motor)\b|继电器|电磁阀|直流电机|有刷电机/i.test(text)) checkCoil(c, text);
  }
}
