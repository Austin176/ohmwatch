export { localizeFindingDisplay } from './findingDisplay.ts';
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
    .replace('当前扫描未提供 Gerber/Excellon 制造文件，GBR 制造审查暂不适用（N/A）；可通过 --gerber <dir-or-zip> 执行独立 CAM 审查。', 'No Gerber/Excellon files supplied. GBR review is N/A. Run a standalone CAM review with --gerber <dir-or-zip>.')
    .replace('本次审查未包含 Gerber 外部导出包。', 'No external Gerber export was included.')
    .replace(/SCH↔PCB 有网名且可比的原理图端点 (\d+\/\d+)。/, 'Comparable named SCH↔PCB endpoints: $1.')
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
