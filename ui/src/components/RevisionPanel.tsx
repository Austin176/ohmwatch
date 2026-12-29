import { showPanel } from './LazyChunkBoundary.tsx';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { localizeFindingDisplay, useI18n } from '../lib/i18n.tsx';
import { compareRevisions, displayName, type Revision } from '../lib/revisions.ts';
import type { Probe } from '../lib/fabGate.ts';
import type { Finding, ScanRecord } from '../types/workbench.ts';

export function RevisionPanel({ scan, previous, close, locate }: {
  scan: ScanRecord; previous: Revision[]; close: () => void; locate: (target: Probe) => void;
}) {
  const { locale, t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [index, select] = useState(0);
  const a = previous[index];
  const diff = useMemo(() => a && compareRevisions(a, scan), [a, scan]);
  useLayoutEffect(() => {
    showPanel(dialog.current);
  }, []);
  const safe = (s: string, fallback = '—') => displayName(s, locale === 'en', fallback);
  const label = (r: Revision | ScanRecord) => [
    safe(r.projectPath.split(/[/\\]/).filter(Boolean).pop() || r.projectId, 'Board'),
    new Date(r.createdAt).toLocaleString(locale), r.sourceHash?.slice(0, 8),
  ].join(' · ');
  function group(title: string, rows: Finding[], active = false) {
    return <details open={active && rows.length > 0}>
      <summary>{title} · {rows.length}</summary>
      {rows.map((f, i) => {
        const designator = f.designators[0], net = f.nets[0];
        const text = safe(localizeFindingDisplay(f, locale).title, f.ruleId);
        const body = <><b>{safe([designator, net].filter(Boolean).join(' · ') || f.ruleId)}</b> {text}</>;
        return active && (designator || net)
          ? <button key={i} className="revision-probe" onClick={() => {
            dialog.current?.close();
            locate({ designator, net, boardId: f.boardId });
          }}>{body} ↗</button>
          : <p key={i}>{body} {active && t('· 无定位锚点', '· No probe target')}</p>;
      })}
    </details>;
  }
  function structural(title: string, rows: ReturnType<typeof compareRevisions>['parts']) {
    return <details>
      <summary>{title} · {rows?.length ?? 'UNKNOWN'}</summary>
      {rows?.map(({ key, before, after }) => <p key={key}>
        <b>{before == null ? '+' : after == null ? '−' : 'Δ'} {safe(key)}</b> {safe(before ?? '∅')} → {safe(after ?? '∅')}
      </p>)}
    </details>;
  }
  return <dialog ref={dialog} className="revision-panel" onClose={close} aria-labelledby="revision-title">
    <header className="flex items-center justify-between">
      <h2 tabIndex={-1} id="revision-title" className="panel-focus-title">{t('改板前后对比', 'Compare Revisions')}</h2>
      <button onClick={() => dialog.current?.close()}>{t('关闭', 'Close')} ×</button>
    </header>
    <p>B · {label(scan)}</p>
    {diff ? <>
      <label>A · {t('本次会话中的历史扫描', 'Earlier scan in this session')}
        <select value={index} onChange={e => select(Number(e.target.value))}>
          {previous.map((r, i) => <option key={r.scanId} value={i}>{label(r)}</option>)}
        </select>
      </label>
      <p>{t('请确认两版范围一致。仅有通过证据才计为修复。', 'Check that both scans cover the same board and stages. Only verified passes count as fixes.')}</p>
      {group(t('✓ 已修复', '✓ Fixed'), diff.fixed)}
      {group(t('✗ 新增 / 回归', '✗ New / Regressed'), diff.added, true)}
      {group(t('• 仍未修', '• Persisting'), diff.remaining, true)}
      {group(t('证据变化', 'Evidence changed'), diff.changed, true)}
      {group(t('未验证', 'Unverified'), diff.unverified)}
      {group(t('已豁免', 'Waived'), diff.waived)}
      {structural(t('器件变化', 'Component changes'), diff.parts)}
      {structural(t('网络变化', 'Net changes'), diff.nets)}
    </> : <p>{t('已保留当前扫描。打开下一版工程后再点改板对比。', 'This scan is saved for this session. Open the next revision, then choose Compare.')}</p>}
  </dialog>;
}
