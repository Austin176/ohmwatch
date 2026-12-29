import { useEffect, useRef, useState } from 'react';
import { projectMatch } from '../../../src/focusFields.ts';
import type { PendingFocus } from '../../server/handoff.ts';
import { apiUrl } from '../lib/api.ts';
import type { Probe } from '../lib/fabGate.ts';
import { useI18n } from '../lib/i18n.tsx';
import type { ScanRecord } from '../types/workbench.ts';

export function Handoff({ scan, locate, recent }: { recent: string[]; scan: ScanRecord | null; locate: (target: Probe) => void }) {
  const { t } = useI18n();
  const [pending, setPending] = useState<PendingFocus | null>(null);
  const [busy, setBusy] = useState(false);
  const current = useRef(scan);
  useEffect(() => { current.current = scan; }, [scan]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function read() {
      try {
        const response = await fetch(apiUrl('/api/handoff/pending'), { signal: controller.signal, cache: 'no-store' });
        const next = response.ok ? (await response.json()).pending : null;
        if (!controller.signal.aborted) setPending(old => old?.id === next?.id && old?.ambiguous === next?.ambiguous ? old : next);
      } catch { if (!controller.signal.aborted) setPending(null); }
      if (!controller.signal.aborted) timer = window.setTimeout(read, 1800);
    }
    void read();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, []);
  if (!pending) return null;
  const { ref, pin, net, project, id } = pending;
  const snapshot = scan?.snapshot;
  const boards = snapshot?.boards?.length ? snapshot.boards : snapshot ? [snapshot] : [];
  const identity = projectMatch(pending, scan, recent, pending.ambiguous);
  const sameProject = identity === 'match';
  const matches = boards.filter(board => {
    if (!sameProject) return false;
    if (!ref) return board.nets?.some(n => n.name === net) ||
      board.components?.some(c => c.pins?.some(p => p.net === net));
    const parts = board.components?.filter(c => c.designator === ref);
    if (parts?.length !== 1) return false;
    const pins = parts[0].pins?.filter(p => !pin || p.number === pin || p.name === pin) ?? [];
    if (pin && pins.length !== 1) return false;
    if (!net) return true;
    const connected = board.nets?.filter(n => n.pins?.some(p =>
      p.designator === ref && (!pin || p.pinNumber === pins[0].number))) ?? [];
    if (pin && (pins[0].net !== net || connected.some(n => n.name !== net))) return false;
    return pins.some(p => p.net === net) || connected.some(n => n.name === net);
  });
  const match = matches.length === 1 ? matches[0] : undefined;
  async function consume(accept: boolean) {
    setBusy(true);
    try {
      const response = await fetch(apiUrl('/api/handoff/consume'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }),
      });
      if (response.ok && accept && match && current.current === scan) locate({ designator: ref, net,
        pin: pin && match.components?.find(c => c.designator === ref)?.pins?.find(p => p.number === pin || p.name === pin)?.number,
        boardId: 'boardId' in match ? String(match.boardId) : undefined });
    } catch { /* The next poll will restore any unconsumed prompt. */ }
    finally {
      setPending(old => old?.id === id ? null : old);
      setBusy(false);
    }
  }
  return <div className="handoff-bar" role="status">
    <span style={{ overflowWrap: 'anywhere' }}>
      {t('来源工程', 'Source project')} {project || '—'}{ref && <> · {t('目标', 'Target')} {[ref, pin].filter(Boolean).join('.')}</>}
      {net && <> · {t('网络', 'Net')} {net}</>} · {t('规则', 'Rule')} {pending.ruleId || '—'} · {pending.summary}
    </span>
    {!match && <span>{identity === 'ambiguous' ? t('检测到同名多工程，身份未核实已拦截自动跨工程跳转',
      'Multiple projects share this name. Identity unverified. Cross-project navigation blocked.') : !sameProject ? t('工程不匹配', 'Project mismatch') :
      t('网表不匹配或目标不唯一', 'Netlist mismatch or ambiguous target')}</span>}
    <button disabled={!match || busy} onClick={() => void consume(true)}>{t('立即定位', 'Locate now')}</button>
    <button disabled={busy} onClick={() => void consume(false)}>{t('忽略', 'Ignore')}</button>
  </div>;
}
