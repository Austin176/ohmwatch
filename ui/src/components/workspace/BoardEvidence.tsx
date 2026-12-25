// SPDX-License-Identifier: AGPL-3.0-only
import { useMemo, useState } from 'react';
import { useI18n } from '../../lib/i18n.tsx';
import { connectionGroups } from '../../lib/connectionGroups.ts';
import { manualPrompt, partPages, readManual, reviewManual, type Manual } from '../../lib/manualEvidence.ts';
import type { UniversalGraph } from '../../lib/universalGraph.ts';

const field = 'rounded border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] p-1.5 text-[var(--text-primary)]';
const button = field + ' hover:bg-[var(--surface-hover)] disabled:opacity-50';
const panel = 'space-y-2 rounded border border-[var(--border-subtle)] p-2 text-xs';
const heading = 'cursor-pointer font-medium text-[var(--accent)]';

export function BoardEvidence({ graph, uncertain, pins }: { graph: UniversalGraph; uncertain?: string[]; pins?: string[] }) {
  const { t } = useI18n();
  const { groups, unknown } = useMemo(() => connectionGroups(graph, uncertain, pins), [graph, uncertain, pins]);
  const [query, setQuery] = useState('');
  const withheld = useMemo(() => {
    const keys = new Set(pins);
    for (const p of graph.parts) for (const issue of p.issues) {
      const conflict = /^UNKNOWN 焊盘网络冲突 (.+)$/.exec(issue);
      if (conflict) keys.add(p.id + '.' + conflict[1]);
    }
    return [...keys];
  }, [graph, pins]);
  const visibleWithheld = withheld.filter(id => id.toLowerCase().includes(query.trim().toLowerCase()));
  const pinNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const p of graph.parts) for (const pin of p.endpoints) {
      if (pin.name && pin.number && pin.name !== pin.number) names.set(p.id + '.' + pin.number, pin.name);
    }
    return names;
  }, [graph]);
  const labels: Record<string,string> = { Pull: t('偏置电阻','Bias resistor'), Series: t('串联支路','Series branch'),
    'Ground LED': t('接地 LED 与串阻','Grounded LED and series resistor'),
    'Isolated supply': t('隔离电源转换 · 输入输出分网，实物隔离与导通 UNKNOWN',
      'Isolated supply conversion · separate nets, physical isolation and continuity UNKNOWN'),
    'Fuse holder': t('保险丝座两侧 · 装芯与导通 UNKNOWN','Fuse holder sides · fuse presence and continuity UNKNOWN'),
    Status: t('状态与使能','Status and enable'),
    Key: t('按键串阻','Button series resistor'),
    'CAN logic': t('CAN 逻辑侧收发','CAN logic TX/RX'),
    Gate: t('MOS 栅极驱动','MOS gate drive'), Fan: t('风扇供电与调速','Fan power and control'),
    Buck: t('降压输出与反馈','Buck output and feedback'), LED: t('LED 串阻','LED series resistor'),
    'RC reset': t('上拉、对地电容与按键复位','Pull-up, capacitor and reset switch'),
    'Filtered divider': t('电阻分压与对地滤波','Resistive divider with shunt filter'),
    'Crystal oscillator': t('晶振时钟回路','Crystal oscillator loop'),
    'Supply net': t('供电网络','Supply net'), 'Supply R': t('电源跨接电阻','Rail resistor'), 'Polarized port': t('极性支路','Polarized port'),
    'Supply C': t('电源旁路候选','Supply bypass candidate'), Signal: t('信号互连','Signal link'), Interface: t('接口','Interface'), 'Shunt C': t('对地电容','Shunt capacitor') };
  const groupLabel = (g: typeof groups[number]) => g.hints.includes('Antiparallel LEDs')
    ? t('反并联双灯与串阻','Antiparallel LEDs with series resistor') : labels[g.type] ?? g.type;
  const visible = groups.filter(g => !query.trim() || [groupLabel(g), g.type, ...g.refs, ...g.hints, ...g.nets.map(n => n.name),
    ...g.nets.flatMap(n => n.terminals.map(id => graph.pcbEvidence?.[id]?.pcbDesignator ?? ''))]
    .some(s => s.toLowerCase().includes(query.trim().toLowerCase())));
  const parts = graph.parts.filter(p => p.fitted && p.partNumber?.trim() &&
    !uncertain?.some(ref => ref.toUpperCase() === p.designator.toUpperCase()));
  const [selected, select] = useState('');
  const part = parts.find(p => p.id === selected) ?? parts.find(p => /^U\d/.test(p.designator)) ?? parts[0];
  return <>
    <details className={panel}>
      <summary className={heading}>{t('按连接拆分电路','Circuit groups by connectivity')} · {groups.length} / UNKNOWN · {unknown.length} {t('件','parts')}</summary>
      <p>{t('按信号网络和引脚用途追踪路径。仅共用电源、地或芯片不会合并分组。器件可跨组，功能均待核实。','Groups follow signals and pin roles. Sharing a rail, ground or chip alone does not join paths. Parts may overlap. Function remains unverified.')}</p>
      <p>{t('PCB 旁证仅核对焊盘网络归属，未验证实物连通。','PCB evidence checks pad net assignments only. Physical continuity is unverified.')}</p>
      <input className={field} placeholder={t('查位号、网络、类型','Find ref, net or type')} value={query} onChange={e => setQuery(e.target.value)} />
      <div className="max-h-72 space-y-1 overflow-auto break-words">
        {!!visibleWithheld.length && <p>UNKNOWN · {t('存疑脚不作肯定旁证','Unconfirmed pins')} · {visibleWithheld.join(', ')}</p>}
        {visible.map(g => <details key={JSON.stringify([g.refs,g.nets[0].id])} className={field}>
          <summary className="cursor-pointer">{t('候选','Candidate')} · {groupLabel(g)} · {g.refs.join(', ')} · {g.nets.filter(n => !n.boundary || g.refs.length === 1 || g.type === 'Supply net').map(n => n.name).join(' / ')} {g.hints.filter(h => h !== 'PCB UNKNOWN' && h !== 'Antiparallel LEDs').map(h => h.startsWith('Partial: ') ? t('仅含有旁证的部分引脚 ','Only corroborated pins included for ') + h.slice(9) : h).join(' / ')}
            {' '}{g.pcb && <span className="ml-2">{t('PCB 旁证','PCB evidence')} {g.pcb.matched}/{g.pcb.total}{g.pcb.matched < g.pcb.total ? ' · UNKNOWN' : ''}</span>}
          </summary>
          {g.nets.map((n, i) => <div key={n.id} className="mt-1 font-mono">
            {g.type === 'Isolated supply' && (i === 0 || i === 2) &&
              <strong>{i === 0 ? t('输入侧','Input side') : t('输出侧','Output side')}</strong>}
            <p>{n.boundary ? '↳ ' : ''}{n.name} {n.id !== n.name && n.id} · {n.terminals.map(id =>
              pinNames.has(id) ? id + ' (' + pinNames.get(id) + ')' : id).join(' ↔ ')}</p>
            <p className="text-[var(--text-secondary)]">PCB · {n.terminals.map(id => {
              const pin = graph.pcbEvidence?.[id];
              const original = pin?.pcbDesignator ? ' → ' + pin.pcbDesignator + id.slice(id.lastIndexOf('.')) : '';
              return id + original + ' = ' + (pin?.net || 'UNKNOWN');
            }).join(' / ')}</p>
          </div>)}
        </details>)}
        {!visible.length && <p>UNKNOWN · {t('无匹配连接','No matching connections')}</p>}
        {graph.emptyPads?.filter(p => p.noConnect && (!query.trim() || p.designator.toLowerCase().includes(query.trim().toLowerCase()))).map(p =>
          <p key={p.padIndex}>{p.designator}.{p.pinNumber} · {t('原图明确 NC，PCB 空网，实接 UNKNOWN','Schematic NC, PCB net empty, physical wiring UNKNOWN')}</p>)}
        {!!unknown.length && <p>UNKNOWN · {t('未分组或排除','Ungrouped or excluded')} · {unknown.join(', ')}</p>}
      </div>
    </details>
    <details className={panel}>
      <summary className={heading}>{t('用自己的 AI 阅读原厂手册','Read a datasheet with your AI')}</summary>
      {part ? <>
        <select className={field + ' max-w-full'} aria-label={t('手册器件','Datasheet part')} value={part.id} onChange={e => select(e.target.value)}>
          {parts.map(p => <option key={p.id} value={p.id}>{p.id} · {p.partNumber}</option>)}
        </select>
        <ManualReader key={part.id} part={part.partNumber!.trim()} />
      </> : <p>UNKNOWN · {t('缺少原图型号','No schematic part number')}</p>}
    </details>
  </>;
}

function ManualReader({ part }: { part: string }) {
  const { t, locale } = useI18n();
  const [doc, setDoc] = useState<Manual>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [page, setPage] = useState(1);
  const matches = useMemo(() => doc ? partPages(doc, part) : [], [doc, part]);
  return <div className="space-y-2 break-words">
    <p>{t('选择原厂 PDF（≤24 MiB）。仅在本机解析。复制前检查整页内容，手动发给可信 AI。','Choose a vendor PDF (≤24 MiB). Parsed locally. Review the entire page before sharing with a trusted AI.')}</p>
    <input type="file" accept=".pdf" aria-label={t('原厂 PDF','Vendor PDF')} disabled={busy} onChange={async e => {
      const file = e.target.files?.[0];
      setDoc(undefined); setError(''); setPage(1);
      if (!file) return;
      setBusy(true);
      try {
        if (file.size > 24 * 1024 * 1024) throw Error('PDF > 24 MiB');
        setDoc(await readManual(await file.arrayBuffer()));
      } catch (err) { setError(String(err)); } finally { setBusy(false); }
    }} />
    {busy && <p>{t('本地解析中…','Reading locally…')}</p>}
    {error && <p role="alert">UNKNOWN · {error}</p>}
    {doc && <><p className="break-all">SHA-256 · {doc.sha256}</p>
      {!matches.length ? <p>UNKNOWN · {t('未找到完整型号','Exact part number missing')} {part}</p> : <>
        <p>{t('完整型号所在页','Exact part pages')} · {matches.join(', ')}</p>
        <label>{t('引用页','Cited page')} <select className={field} value={page} onChange={e => setPage(Number(e.target.value))}>
          {doc.pages.map((_,i) => <option key={i}>{i+1}</option>)}
        </select></label>
        <Exchange key={page} doc={doc} page={page} part={part} zh={locale === 'zh'} />
      </>}
    </>}
  </div>;
}

function Exchange({ doc, part, page, zh }: { doc: Manual; part: string; page: number; zh: boolean }) {
  const { t } = useI18n();
  const [request] = useState(() => crypto.randomUUID());
  const req = { request, part, page, sha256: doc.sha256 };
  const prompt = manualPrompt(doc, req, zh);
  const [reply, setReply] = useState('');
  const [result, setResult] = useState<ReturnType<typeof reviewManual>>([]);
  const [notice, setNotice] = useState('');
  if (!prompt) return <p>UNKNOWN · {t('本页无文本','No text on this page')}</p>;
  return <div className="space-y-2">
    <textarea className={field + ' w-full'} rows={4} readOnly value={prompt} aria-label={t('手册请求','Manual prompt')} />
    <button className={button} onClick={async () => {
      try { await navigator.clipboard.writeText(prompt); setNotice(t('已复制本页','Page copied')); }
      catch { setNotice(t('请手动复制','Copy manually')); }
    }}>{t('复制本页给 AI','Copy page for AI')}</button>
    <textarea className={field + ' w-full'} aria-label={t('手册回复','Manual reply')} placeholder="JSON" value={reply}
      onChange={e => { setReply(e.target.value); setResult([]); setNotice(''); }} />
    <button className={button} disabled={!reply.trim()} onClick={() => {
      try { setResult(reviewManual(doc, req, reply)); setNotice(''); }
      catch (err) { setResult([]); setNotice(t('拒收 · 检查型号、页码和完整引文','Rejected · check part, page and full quote') + ' · ' + String(err)); }
    }}>{t('核验手册引文','Verify manual quotes')}</button>
    <p role="status">{notice}</p>
    {result.map(r => <div key={r.quote} className={field}>
      <strong>{r.label} · {r.qualifier} · {r.values.join(' – ')} {r.unit}{r.condition && ' · ' + r.condition}</strong>
      <p>p.{r.page} · {r.quote}</p>
    </div>)}
    <p>{t('核对本 PDF 型号匹配页内的同名参数和同条件限值。支持单个条件，如 @ TA=25°C。多型号适用性、版本、表格和工况需人工确认。建议不写入规则或仿真。','Checks same-name limits on matching PDF pages under a single condition such as @ TA=25°C. Review variant, revision, tables and conditions. Suggestions do not change rules or simulations.')} · UNKNOWN</p>
    {!!result.length && <a className={heading} download="manual-evidence.json" href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(result,null,2))}>{t('另存核验记录','Save evidence')}</a>}
  </div>;
}
