import { createContext, useContext } from 'react';
import { canonicalFindingConclusion } from '../lib/findingTiers.ts';
import { plainFinding } from '../lib/plainLanguage.ts';
import type { Finding } from '../types/workbench.ts';
import type { UiLocale } from '../lib/i18n.tsx';

export const PlainMode = createContext(true);

export function PlainAdvice({ finding, locale }: { finding: Finding; locale: UiLocale }) {
  const enabled = useContext(PlainMode);
  const state = canonicalFindingConclusion(finding);
  if (!enabled || state === 'NA' || state === 'PASS') return null;
  const { why, next } = plainFinding(finding, state, locale);
  return (
    <div className="space-y-1 rounded-md bg-[var(--accent-soft)] px-3 py-2 text-xs leading-relaxed text-[var(--text-secondary)]">
      <p><strong>{locale === 'zh' ? '通俗解读' : 'In plain language'}</strong> · {why}</p>
      <p><strong>{locale === 'zh' ? '下一步' : 'Next step'}</strong> · {next}</p>
    </div>
  );
}
