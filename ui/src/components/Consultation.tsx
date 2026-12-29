import { createContext, useContext, useState } from 'react';
import { consultation, locateIndex, locateParts, type Target } from '../lib/companion.ts';
import { useI18n } from '../lib/i18n.tsx';
import type { Finding, ScanRecord } from '../types/workbench.ts';

export const Companion = createContext<{
  scan: ScanRecord | null;
  selected: Finding | null;
  locate: (target: Target) => void;
} | null>(null);

export function LocateText({ text }: { text: string }) {
  const ctx = useContext(Companion);
  const snapshot = ctx?.scan?.snapshot;
  const board = snapshot?.boards?.find(b => b.boardId === ctx?.selected?.boardId)
    ?? (snapshot?.boards?.length === 1 ? snapshot.boards[0] : snapshot);
  const index = locateIndex(board);
  if (!ctx || !index.size) return text;
  return locateParts(text, index).map(({ text, target }, i) => target
    ? <button className="locate-chip" key={i} onClick={() => ctx.locate(target)}>{text}</button>
    : text);
}

export function Consultation({ finding }: { finding?: Finding }) {
  const ctx = useContext(Companion);
  const { t, locale } = useI18n();
  const [answer, setAnswer] = useState('');
  const [copied, setCopied] = useState<boolean>();
  const scan = ctx?.scan;
  const issue = finding ?? ctx?.selected ?? scan?.findings[0];
  if (!scan) return null;
  async function copy() {
    if (!issue || !scan) return;
    try {
      await navigator.clipboard.writeText(consultation(issue, scan, locale === 'en'));
      setCopied(true);
    } catch { setCopied(false); }
  }
  return <div className="consult">
    {!finding && issue && <span>{issue.ruleId} · </span>}
    {issue && <button onClick={copy}>{t('免 Key 复制 AI 问诊包', 'Copy AI brief · No key')}</button>}
    {copied !== undefined && <span role="status">{copied ? t('已复制', 'Copied') : t('剪贴板不可用', 'Clipboard unavailable')}</span>}
    <details>
      <summary>{t('粘贴网页 AI 答复解析', 'Paste web AI reply')}</summary>
      <textarea aria-label={t('网页 AI 答复', 'Web AI reply')} maxLength={30000} value={answer} onChange={e => setAnswer(e.target.value)} />
      <p className="whitespace-pre-wrap"><LocateText text={answer} /></p>
    </details>
  </div>;
}
