import { genericSupply } from './plainLanguage.ts';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { SEVERITY_META, type Finding } from '../types/workbench.ts';

export type UiLocale = 'zh' | 'en';

const LOCALE_STORAGE_KEY = 'ohmwatch_ui_locale';

function loadInitialLocale(): UiLocale {
  try {
    const params = new URLSearchParams(window.location.search);
    const paramLang = params.get('lang')?.toLowerCase();
    if (paramLang === 'en' || paramLang === 'en-us') return 'en';
    if (paramLang === 'zh' || paramLang === 'zh-cn') return 'zh';
  } catch {
    // ignore
  }
  try {
    const saved = localStorage.getItem(LOCALE_STORAGE_KEY);
    if (saved === 'en' || saved === 'zh') return saved;
  } catch {
    // ignore
  }
  return 'zh';
}

interface I18nContextValue {
  locale: UiLocale;
  isEn: boolean;
  setLocale: (next: UiLocale) => void;
  toggleLocale: () => void;
  t: (zh: string, en: string) => string;
}

const I18nContext = createContext<I18nContextValue>({
  locale: 'zh',
  isEn: false,
  setLocale: () => {},
  toggleLocale: () => {},
  t: (zh) => zh,
});

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<UiLocale>(loadInitialLocale);

  useEffect(() => {
    document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN';
    try {
      localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    } catch {
      // ignore
    }
  }, [locale]);

  const setLocale = useCallback((next: UiLocale) => {
    setLocaleState(next);
  }, []);

  const toggleLocale = useCallback(() => {
    setLocaleState((prev) => (prev === 'zh' ? 'en' : 'zh'));
  }, []);

  const t = useCallback(
    (zh: string, en: string) => (locale === 'en' ? en : zh),
    [locale],
  );

  const value = useMemo(
    () => ({ locale, isEn: locale === 'en', setLocale, toggleLocale, t }),
    [locale, setLocale, toggleLocale, t],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n() {
  return useContext(I18nContext);
}

const EN_SEVERITY_LABELS: Record<Finding['severity'], { label: string; shortLabel: string }> = {
  critical: { label: 'Critical', shortLabel: 'Crit' },
  high: { label: 'High Risk', shortLabel: 'High' },
  medium: { label: 'Medium', shortLabel: 'Med' },
  low: { label: 'Low / Hint', shortLabel: 'Low' },
  info: { label: 'Info', shortLabel: 'Info' },
};

export function stageNote(note: string, locale: UiLocale) {
  if (locale === 'zh') return note;
  return note
    .replace(/已完成 Gerber\/CAM 审查（工艺基准：(.+?)，(\d+)层\/(.+?)；纯 Gerber 不含完整原理图网络语义）。/, 'Gerber/CAM review complete ($1, $2 layers / $3). Gerber alone lacks complete schematic net information.')
    .replace('已核对 PCB↔Gerber 图形一致（容差内），但该 Gerber 为外部导入且缺少可信导出链记录，未核实导出来源（不以文件名或修改时间证明一致）。', 'PCB and Gerber geometry match within tolerance. The imported Gerber export history is unverified. Filenames and timestamps are insufficient proof.')
    .replace(/PCB 同层铺铜轮廓与过孔网络相符，核对了 (\d+) 个孔的 (\d+) 段接触。/, 'Copper pours match via nets on the same layer. Checked $2 contacts across $1 holes.')
    .replace('无匹配器件或无完整网表', 'No matching component or incomplete netlist')
    .replace('未指定检查工况', 'Operating conditions not specified')
    .replace(/表(?=\d)/g, 'Table ');
}

export function getSeverityDisplay(severity: Finding['severity'], locale: UiLocale) {
  const base = SEVERITY_META[severity] ?? SEVERITY_META.info;
  if (locale !== 'en') return base;
  const en = EN_SEVERITY_LABELS[severity] ?? EN_SEVERITY_LABELS.info;
  return { ...base, label: en.label, shortLabel: en.shortLabel };
}

const RULE_TITLE_EN: Record<string, string> = {
  'ELEC-LED-CURRENT-LIMIT': 'LED connected directly across supply rails without a current-limiting resistor',
  'DS-LDO-INPUT-CAP-INSUFFICIENT': 'Insufficient LDO input capacitance',
  'DS-LDO-DROPOUT-UNDERVOLT': 'Insufficient LDO voltage headroom',
  'DS-LDO-THERMAL-DISSIPATION': 'Review LDO power dissipation',
  'PCB-DECOUPLING-LOOP-DISTANCE': 'Decoupling capacitor too far from the supply pin',
  'PCB-HIGH-SPEED-RETURN-PATH': 'Review high-speed return path',
  'PCB-NET-OPEN': 'PCB open circuit',
  'GBR-NET-OPEN': 'Gerber open circuit',
  'GBR-DRILL-ANNULAR-RING': 'Review drill and annular ring dimensions',
  'GBR-SOLDERMASK-SILKSCREEN': 'Review solder mask and silkscreen clearances',
  'PCB-POWER-TRACE-TOO-NARROW': 'Power trace may be too narrow',
  'PCB-UNROUTED-RATLINE': 'Unrouted PCB connection',
  'PCB-VIA-ANNULAR-RING-SMALL': 'Via annular ring too small',
  'PCB-DIFF-PAIR-LENGTH-MISMATCH': 'Differential pair length mismatch',
  'SCH-DETACHED-NET-LABEL': 'Detached net label',
  'SCH-DANGLING-WIRE': 'Dangling wire',
  'ELEC-XTAL-LOAD-CAP-MISSING': 'Missing crystal load capacitor',
  'ELEC-POWER-VOLTAGE-RANGE': 'Supply rail exceeds IC operating/absolute voltage range',
  'ELEC-CROSS-VOLTAGE-DOMAIN': 'Direct signal connection across incompatible IC voltage domains (level conflict / IO damage risk)',
  'ELEC-POWER-RAIL-SHORT-RESISTOR': 'Low-impedance path or short between power rail and GND',
  'ELEC-DIODE-POLARITY-REVERSED': 'Reversed diode polarity on power rail',
  'ELEC-CAP-POLARITY-REVERSED': 'Reversed polarized capacitor orientation',
  'ELEC-IC-UNCONNECTED-POWER': 'IC power or ground pin left unconnected',
  'ELEC-EP-CONNECTION-REVIEW': 'Exposed thermal pad (EP) connection requires review',
  'DS-STM32-BOOT0-FLOAT': 'Datasheet violation: STM32 BOOT0 boot-mode pin left floating',
  'DS-CH340-V3-DECOUPLE': 'Datasheet violation: CH340 V3 internal regulator pin floating under 5V supply',
  'PROTO-I2C-MISSING-PULLUP': 'Missing I2C bus pull-up resistor',
  'DFM-UNANNOTATED-DESIGNATOR': 'Unannotated component designator ("?" or blank) affects BOM & SMT placement',
  'EDA-SCH-DRC-FAILURE': 'Native EasyEDA Pro schematic DRC check reported errors',
  'EDA-PCB-DRC-FAILURE': 'Native EasyEDA Pro PCB DRC check reported errors',
};

const RULE_SUGGESTION_EN: Record<string, string> = {
  'ELEC-CROSS-VOLTAGE-DOMAIN':
    'Verify whether the lower-voltage pin is 5V-tolerant; otherwise add a level shifter or resistor divider / clamp protection.',
  'DS-STM32-BOOT0-FLOAT':
    'Tie BOOT0 to GND through a 10 kOhm pull-down resistor (optionally add a jumper to 3V3 if ISP boot is needed).',
  'DS-CH340-V3-DECOUPLE':
    'Place a 100 nF (0.1 uF) decoupling capacitor close between the CH340 V3 pin and GND.',
  'PROTO-I2C-MISSING-PULLUP':
    'Confirm I/O rail voltage, speed mode, and bus capacitance Cb, then size pull-up resistors per NXP UM10204 (or configure external-on-host in policy).',
  'DFM-UNANNOTATED-DESIGNATOR':
    'Use OhmWatch controlled approval workflow (plan -> approve -> apply) to safely assign unique designators in an isolated copy.',
};

/**
 * UI-only display localization for deterministic findings when locale === 'en'.
 * Preserves all model numbers, designators, net names, voltages, and rule IDs verbatim.
 */
export function localizeFindingDisplay(f: Finding, locale: UiLocale): {
  title: string;
  evidence?: string;
  suggestion?: string;
} {
  if (locale !== 'en') {
    return { title: f.title, evidence: f.evidence, suggestion: f.suggestion };
  }

  const rail = genericSupply(f, f.conclusion);
  if (rail) return {
    title: `Confirm the intended voltage of supply net ${rail}`,
    evidence: `No reliable voltage evidence for ${rail}. Checks that depend on this voltage remain UNKNOWN.`,
    suggestion: `Check the schematic, supply specification or measurements first. Never assume 3.3V or 5V. Once verified, label ${rail} with its voltage or declare it in operatingConditions.railVoltages.`,
  };

  let title = Object.hasOwn(RULE_TITLE_EN, f.ruleId) ? RULE_TITLE_EN[f.ruleId] : f.title;
  let evidence = f.evidence;
  let suggestion = Object.hasOwn(RULE_SUGGESTION_EN, f.ruleId) ? RULE_SUGGESTION_EN[f.ruleId] : f.suggestion;
  // Some checks share an ID across different failure modes. Translate only known templates.
  switch (f.ruleId) {
    case 'SIM-THERMAL-HOTSPOT':
      title = f.title.replace(/实验工况热预警：(.+) 估算结温 (.+)/, 'Thermal warning for $1 · estimated junction temperature $2');
      break;
    case 'ELEC-POWER-VOLTAGE-RANGE':
      if (f.designators.length) title = `IC supply overvoltage / out-of-range (${f.designators.join(', ')})`;
      break;
    case 'ELEC-CROSS-VOLTAGE-DOMAIN':
      if (f.title.includes('5V-Tolerant FT')) {
        title = f.title.replace(/跨电压域直连（已识别 (.+) 为 5V-Tolerant FT 引脚，请核对上电时序）/, 'Check power sequencing for 5V-tolerant pin $1');
        evidence = evidence?.replace(/信号网络 (\S+) 连接 (\S+) 的 5V-Tolerant 引脚 (\S+) 与 (\S+)；稳态耐压允许至 (\S+)，但仍需确认掉电状态与 VIH 电平。/, '$1 connects $2 pin $3 (5V-tolerant) to $4. Steady-state limit $5. Check power-off conditions and VIH.');
        suggestion = 'Verify simultaneous power-up and receiver VIH. Use isolation or level shifting if either supply can turn off independently.';
      }
      break;
    case 'ELEC-LED-CURRENT-LIMIT':
      if (f.conclusion === 'UNKNOWN') {
        title = 'LED current limiting could not be verified';
        evidence = evidence?.replace(/^LED (.+?) 接入 (.+?)。/, 'LED $1 connects to $2. ')
          .replaceAll('、', ', ')
          .replace('两端直连电源与地，回路中未串联限流电阻。', 'Direct supply-to-ground connection without a series resistor. ')
          .replace(' 的电压未知。', ' voltage is unknown.')
          .replace('无法确认唯一电流路径或恒流驱动方式。', 'A unique current path or constant-current drive could not be confirmed.');
        suggestion = 'Verify the driver, supply voltage and installed series resistor.';
      } else {
        if (f.conclusion === 'RISK') title = 'LED connected to a driver without a detected series resistor';
        evidence = evidence?.replace(/检测到 LED (.+?) (?:引脚直接接入了|直接接入) (.+?)，回路中未串联限流电阻。/,
          (_, led, nets) => `LED ${led} connects directly to ${nets.replaceAll(' 与 ', ' and ')} without a series resistor.`);
        suggestion = 'Check for a constant-current driver. Otherwise verify forward voltage Vf, target current I and resistor power rating. Estimate series resistance with R=(Vdrive-Vf)/I.';
      }
      break;
    case 'DS-LDO-INPUT-CAP-INSUFFICIENT':
      title += f.title.match(/（[^）]+<[^）]+）$/)?.[0] ?? '';
      evidence = evidence?.replace(/输入电源轨 (\S+) 对地总电容仅 (.+?)（(.+?)），低于芯片规格书推荐最小输入电容 (\S+)，负载阶跃或长走线供电时易引发输入跌落或稳压振荡。/, 'Input $1 has $2 to ground ($3), below the recommended input capacitance of $4. Load steps or long traces can cause voltage dips or oscillation.');
      suggestion = suggestion?.replace(/请在 (\S+) 的 VIN 与 GND 之间就近放置至少一颗 (\S+) 低 ESR 陶瓷电容（X5R\/X7R，耐压满足 (\S+) 降额）。/, 'Place a $2 low-ESR X5R/X7R ceramic capacitor close to $1 between VIN and GND. Use a voltage rating of $3 the rail voltage.');
      break;
    case 'PCB-DECOUPLING-LOOP-DISTANCE':
      evidence = evidence?.replace(/芯片 (\S+) 电源焊盘 (\S+)（第 (\d+) 层，坐标 (.+?)）到同轨最近去耦电容 (\S+)（第 (\d+) 层，坐标 (.+?)）的直线物理距离为 (.+?)，超过建议的 (.+?) 物理就近上限，高频去耦回路寄生电感偏大。/, '$1 pad $2 (L$3 $4) to nearest decoupler $5 (L$6 $7) measures $8, above the recommended $9. Loop inductance may be excessive.');
      suggestion = suggestion?.replace(/请将去耦电容 (\S+) 移至距 (\S+) 电源引脚 (.+?) 内，并为其 GND 焊盘就近打地过孔以缩短回流环路。/, 'Move $1 within $3 of the $2 supply pin and place a via near its ground pad.');
      break;
    case 'PCB-HIGH-SPEED-RETURN-PATH':
      if (f.title.includes('跨越参考地平面')) title = 'Possible reference plane split under high-speed trace';
      if (f.title.includes('换层缺少')) title = 'No nearby ground return via at layer change';
      evidence = evidence
        ?.replace(/高速网络 (\S+) 在 (\S+) 的走线段 (.+?) 有一段长 (.+?) 的投影未被相邻层已知地铜覆盖，中心 (.+?)，疑似跨分割走线（静态几何检查，非 SI\/EMC 仿真）。/, '$1 on $2, $3 has $4 without known adjacent ground coverage near $5. Possible split crossing. Geometry only, no SI/EMC simulation.')
        .replace(/高速\/时钟网络 (\S+) 在 (.+?) 处通过信号过孔换层，但半径 (.+?) 内未检测到参考地回流过孔（最近 GND 过孔距离：([\d.]+ mm)）。高频回流路径被迫绕行将增大环路面积与辐射风险（几何回流检查，非 SI\/EMC 仿真）。/, '$1 changes layers at $2. No return via within $3. Nearest GND via: $4. A longer return path may increase emissions. Geometry only, no SI/EMC simulation.')
        .replace(/高速\/时钟网络 (\S+) 在 (.+?) 处通过信号过孔换层，但半径 (.+?) 内未检测到参考地回流过孔（最近 GND 过孔距离：未找到覆盖所需参考层的地过孔）。高频回流路径被迫绕行将增大环路面积与辐射风险（几何回流检查，非 SI\/EMC 仿真）。/, '$1 changes layers at $2. No ground via spanning the reference layers was found within $3. A longer return path may increase emissions. Geometry only, no SI/EMC simulation.');
      suggestion = suggestion
        ?.replace(/请调整 (\S+) 走线，使其全程位于连续的 GND 参考平面上方。/, 'Route $1 over a continuous ground plane.')
        .replace(/请在 (\S+) 换层过孔旁 (.+?) 范围内添加 (\S+) 颗 GND 回流过孔。/, 'Add $3 ground return vias within $2 of the $1 signal via.');
      break;
    case 'PCB-NET-OPEN':
    case 'GBR-NET-OPEN':
      if (f.conclusion !== 'FAIL') title = 'Check possible open circuit';
      title += ' · ' + f.nets.join(', ');
      evidence = evidence?.replace(' 与 ', ' and ').replace(' 位于不同铜岛。', ' are on separate copper islands. ')
        .replace('换层断点', 'Layer change at').replace('缺少可连通这两层的金属化孔。', 'has no plated connection.')
        .replace('制造几何未发现连接这些铜岛的路径。', 'No connecting copper path was found.');
      suggestion = 'Verify the required pins and trace path. Repair any gap or missing via and recheck.';
      break;
    case 'GBR-DRILL-ANNULAR-RING':
      if (f.title.includes('金属化槽孔')) {
        title = f.title.replace(/金属化槽孔尺寸不符合 (.+) 制造能力/, 'Plated slot outside $1 process limits');
        evidence = evidence?.replace(/检测到 (\d+) 个不合规槽孔（首个：(.+?) 槽宽 (.+?) × 长 (.+?)），要求最小金属化槽宽 (.+?) 且槽长 (.+?)槽宽。/, '$1 noncompliant slots. First $2 width $3 × length $4. Required plated width $5 and length $6 width.');
        suggestion = suggestion?.replace(/加宽金属化槽孔至 (.+?) 并确保长宽比 (.+?)。/, 'Use plated slot width $1 and length-to-width ratio $2.');
      }
      break;
    case 'GBR-SOLDERMASK-SILKSCREEN':
      if (f.title.includes('阻焊桥')) title = 'Solder mask dam too narrow';
      if (f.title.includes('丝印上焊盘')) title = 'Silkscreen overlaps pad';
      if (f.title.includes('丝印线宽')) title = 'Silkscreen stroke too thin';
      evidence = evidence
        ?.replace(/检测到 (\d+) 处阻焊开窗间阻焊桥过窄，最小 (.+?)（(.+?)），低于 (\S+) 油墨最小阻焊桥能力 (.+?)，回流焊易发生连锡。/, '$1 narrow mask dams. Minimum $2 ($3) is below the $4 mask limit of $5. Solder bridging risk.')
        .replace(/检测到 (\d+) 段丝印线条落入阻焊开窗\/焊盘区域（首个：(.+?) 覆盖开窗 (.+?)），可能影响焊接润湿或被板厂自动削字。/, '$1 silkscreen segments overlap pads. First $2 overlaps opening $3. Wetting or printing may be affected.')
        .replace(/检测到 (\d+) 段丝印线宽过细，最细 (.+?)，低于最小要求 (.+?)，成品字符可能模糊不清。/, '$1 thin strokes. Minimum $2 is below $3. Text may be illegible.');
      suggestion = suggestion
        ?.replace(/减小阻焊开窗单边扩张或选用绿色阻焊油墨，保证焊盘间阻焊桥 (.+?)。/, 'Reduce mask expansion or use green solder mask to keep dams $1.')
        .replace(/调整丝印位置避开焊盘阻焊开窗区域（建议保持 (.+?) 间距）。/, 'Move silkscreen clear of pad openings with $1 clearance.')
        .replace(/将丝印线宽调整至 (.+?)（(.+?)）。/, 'Use silkscreen stroke width $1 ($2).');
      break;
  }

  if (evidence) {
    if (f.ruleId === 'ELEC-CROSS-VOLTAGE-DOMAIN') {
      const m = evidence.match(/信号网络\s+(\S+)\s+同时直连了\s+([^\s，]+)\s+与\s+([^\s，]+)，供电域无交集且最小压差达\s+([0-9.]+V)/);
      if (m) {
        evidence = `Signal net ${m[1]} directly connects ${m[2]} and ${m[3]} with non-overlapping supply domains (minimum delta ${m[4]}).`;
      }
    } else if (f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE') {
      const m = evidence.match(/([^\s(]+)\(([^)]+)\)[^\d]*([0-9.]+V)[^\d]*([0-9.]+V)\s*[~～-]\s*([0-9.]+V)/);
      if (m) {
        evidence = `${m[1]} (${m[2]}) is connected to ${m[3]}, outside its datasheet operating supply range ${m[4]}–${m[5]}.`;
      }
    } else if (f.ruleId === 'DS-STM32-BOOT0-FLOAT') {
      const m = evidence.match(/^(\[[^\]]+\])\s+(\S+)\s+的\s+(\S+)\s+引脚悬空/);
      if (m) {
        evidence = `${m[1]} ${m[2]} pin ${m[3]} is floating. BOOT0 is latched on the 4th rising edge of SYSCLK after reset; a high-Z floating pin can randomly enter the built-in bootloader instead of user firmware.`;
      }
    } else if (f.ruleId === 'DS-CH340-V3-DECOUPLE') {
      const m = evidence.match(/^(\[[^\]]+\])\s+(\S+)\s+的\s+(\S+)\s+引脚悬空/);
      if (m) {
        evidence = `${m[1]} ${m[2]} pin ${m[3]} is floating. When VCC is 5V, the internal 3.3V LDO feeds the USB transceiver via V3; leaving V3 floating causes USB enumeration failure, and tying it to 5V can damage the internal regulator.`;
      }
    } else if (f.ruleId === 'PROTO-I2C-MISSING-PULLUP') {
      const m = evidence.match(/检测到 I2C 信号网络\s+([^\s，]+)/);
      if (m) {
        evidence = `Detected I2C signal net ${m[1]} without a pull-up resistor connecting the signal (directly or via series protection resistor) to a valid positive I/O power rail.`;
      }
    } else if (f.ruleId === 'DFM-UNANNOTATED-DESIGNATOR') {
      const m = evidence.match(/共有\s+(\d+)\s+个器件/);
      if (m) {
        evidence = `${m[1]} component(s) have not been assigned a valid annotated designator.`;
      }
    }
  }

  return { title, evidence, suggestion };
}
