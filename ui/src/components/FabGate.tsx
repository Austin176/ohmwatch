import { useMemo, useRef, useState } from 'react';
import { fabGate, gateMarkdown, targetLabel, type Probe } from '../lib/fabGate.ts';
import { saveTextDocument } from '../lib/desktopActions.ts';
import { localizeFindingDisplay, useI18n } from '../lib/i18n.tsx';
import { findingFingerprint } from '../lib/workbenchCore.ts';
import type { BoardPolicyModel, PowerOnSimulationModel, ScanRecord } from '../types/workbench.ts';

export function FabGate({ scan, checked, locate, model, policy }: {
  scan: ScanRecord; checked: string[]; locate: (probe: Probe) => void;
  model: PowerOnSimulationModel | null; policy: BoardPolicyModel | null;
}) {
  const { t, locale } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const key = 'ohmwatch.gate.' + scan.projectId + '.' + scan.sourceHash;
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState('');
  const [ticks, setTicks] = useState(() => {
    try { return new Set<string>(JSON.parse(localStorage.getItem(key) || '[]')); }
    catch { return new Set<string>(); }
  });
  const gate = useMemo(() => open ? fabGate(scan, locale === 'en', f => checked.includes(findingFingerprint(f)),
    f => localizeFindingDisplay(f, locale).title, model, policy) : null, [scan, checked, open, locale, model, policy]);
  function toggle(id: string) {
    const next = new Set(ticks);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setTicks(next);
    try { localStorage.setItem(key, JSON.stringify([...next])); }
    catch { setMessage(t('本次会话有效', 'Session only')); }
  }
  async function exportGate(copy: boolean) {
    if (!gate) return;
    const text = gateMarkdown(gate, ticks);
    try {
      if (copy) await navigator.clipboard.writeText(text);
      else {
        const result = await saveTextDocument(text, 'OhmWatch-fab-gate.md', 'md', 'text/markdown;charset=utf-8');
        if (result.cancelled) return;
        if (!result.ok) throw new Error();
      }
      setMessage(copy ? t('已复制', 'Copied') : t('已导出', 'Exported'));
    } catch { setMessage(t('导出失败', 'Export failed')); }
  }
  return <>
    <button className="dock-action fab-trigger" ref={trigger} onClick={() => {
      setOpen(true);
      dialog.current?.showModal();
    }}>{t('投板放行清单', 'Fab-Ready Gate')}</button>
    <dialog className="fab-gate" ref={dialog} aria-label={t('投板放行清单', 'Fab-Ready Gate')} onClose={() => {
      setOpen(false);
      setMessage('');
      trigger.current?.focus();
    }}>
      {gate && <>
        <div className="fab-bar"><strong>{gate.heading}</strong>
          <button onClick={() => dialog.current?.close()}>{t('关闭', 'Close')} ×</button>
        </div>
        <main>
          <p>{gate.revision} · <strong>{gate.verdict}</strong></p>
          <p>{gate.note}</p>
          {gate.sections.map((section, i) => <section key={section.title}>
            <h3>{section.title} · {section.rows.length}</h3>
            {!section.rows.length && <p>{section.empty}</p>}
            {section.rows.map(({ label, status, target, check }, j) => <div className="gate-row" key={j}>
              {status && <strong>{status}</strong>}
              {target && targetLabel(target) && <button onClick={() => {
                dialog.current?.close();
                locate(target);
              }}>{scan.snapshot?.boards?.length && scan.snapshot.boards.length > 1 ? target.boardId + ' · ' : ''}{targetLabel(target)}</button>}
              {check ? <label><input type="checkbox" checked={ticks.has(check)} onChange={() => toggle(check)} /> {label}</label> : <span>{label}</span>}
            </div>)}
            {i === 1 && section.rows.length > 0 && <p>{t('下单前请复核价格与库存。', 'Recheck price and stock before ordering.')}</p>}
          </section>)}
        </main>
        <div className="fab-bar"><span role="status">{message}</span>
          <button onClick={() => void exportGate(true)}>{t('复制工单', 'Copy worksheet')}</button>
          <button onClick={() => void exportGate(false)}>{t('下载 Markdown', 'Download Markdown')}</button>
        </div>
      </>}
    </dialog>
  </>;
}
