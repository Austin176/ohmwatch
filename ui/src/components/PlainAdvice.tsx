import { Consultation, LocateText } from './Consultation.tsx';
import { localizeFindingDisplay } from '../lib/i18n.tsx';
import { createContext, useContext } from 'react';
import { canonicalFindingConclusion } from '../lib/findingTiers.ts';
import { plainFinding } from '../lib/plainLanguage.ts';
import type { Finding } from '../types/workbench.ts';
import type { UiLocale } from '../lib/i18n.tsx';

export const PlainMode = createContext(true);

export function PlainAdvice({ finding, locale, compact }: { finding: Finding; locale: UiLocale; compact?: boolean }) {
  const enabled = useContext(PlainMode);
  const state = canonicalFindingConclusion(finding);
  const { evidence, suggestion } = localizeFindingDisplay(finding, locale);
  if (!enabled && compact) {
    return <><p>{evidence}</p><p>{suggestion}</p><Consultation finding={finding} /></>;
  }
  if (!enabled || state === 'NA' || state === 'PASS') return <Consultation finding={finding} />;
  const en = locale === 'en';
  const { why, next } = plainFinding(finding, state, locale);
  return <div className="plain-steps">
    <section><strong>{en ? '① What could happen' : '① 不修会怎样'}</strong><p>{why}</p></section>
    <section><strong>{en ? '② Evidence and location' : '② 证据与画布定位'}</strong>
      <p><LocateText text={[...finding.designators, ...finding.nets].join(' · ')} /></p>
      <p><LocateText text={evidence || finding.ruleId} /></p>
    </section>
    <section><strong>{en ? '③ How to fix it' : '③ 具体怎么改'}</strong>
      <p>{[...new Set([next, suggestion])].filter(Boolean).join(' ').split(/(\d+(?:\.\d+)?\s*(?:[kMmunµp]?(?:Ohm|Ω|V|A|F|Hz|W|H)|mm|mil|%|°C))/g)
        .map((part, i) => i % 2 ? <mark key={i}>{part}</mark> : part)}</p>
    </section>
    <Consultation finding={finding} />
  </div>;
}
