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

export function getSeverityDisplay(severity: Finding['severity'], locale: UiLocale) {
  const base = SEVERITY_META[severity] ?? SEVERITY_META.info;
  if (locale !== 'en') return base;
  const en = EN_SEVERITY_LABELS[severity] ?? EN_SEVERITY_LABELS.info;
  return { ...base, label: en.label, shortLabel: en.shortLabel };
}

const RULE_TITLE_EN: Record<string, string> = {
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

  let title = RULE_TITLE_EN[f.ruleId] ?? f.title;
  if (f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE' && f.designators.length > 0) {
    title = `IC supply overvoltage / out-of-range (${f.designators.join(', ')})`;
  }

  let evidence = f.evidence;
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
      const m = evidence.match(/检测到 I2C 信号网络\s+(\S+)/);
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

  const suggestion = RULE_SUGGESTION_EN[f.ruleId] ?? f.suggestion;
  return { title, evidence, suggestion };
}
