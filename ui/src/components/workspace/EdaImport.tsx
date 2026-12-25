// SPDX-License-Identifier: AGPL-3.0-only
import { useMemo, useState } from 'react';
import { useI18n } from '../../lib/i18n.tsx';
import { extract, matchPart, mergeSymbols, normalizeLocalModel, parseModels } from '../../lib/edaCircuit.ts';
import { k230Rails } from '../../lib/fixtures/k230Rails.ts';
import { buildUniversalGraph } from '../../lib/universalGraph.ts';
import type { LocalLibrary } from '../../lib/boardModels.ts';
import { AutoLab } from './AutoLab.tsx';
import type { ModelConfig, ScanRecord } from '../../types/workbench.ts';
import { device, type Sheet } from '../../lib/schematic.ts';
import { EasyEdaViewerFrame, type ViewerDocumentItem } from './EasyEdaViewerFrame.tsx';
import { BoardEvidence } from './BoardEvidence.tsx';
import { BoardModels } from './BoardModels.tsx';
import { ExternalModelAdvice, ModelAdvisor } from './ModelAdvisor.tsx';
import { adviceBatches } from '../../lib/modelAdvice.ts';
import { PspiceRail } from './PspiceRail.tsx';
import { PdnLab } from './PdnLab.tsx';

import { originalDeck, originalModel, type PortSetting } from '../../lib/originalCircuit.ts';
import { Scope, useSpice, fmt } from './CircuitScope.tsx';
import type { Analysis } from '../../lib/spice.ts';
import type { ViewerMarkerItem } from './EasyEdaViewerFrame.tsx';

const cls = 'rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-1.5';
export function EdaImport({
  modelConfig,
  scan,
  theme,
  load,
  models,
  saveModels,
}: {
  modelConfig: ModelConfig;
  scan: ScanRecord;
  theme: 'light' | 'dark';
  load: (s: Sheet) => void;
  models: string;
  saveModels: (v: string) => void;
}) {
  const { locale, t } = useI18n();
  const boards = scan.snapshot?.boards;
  const [boardId, setBoard] = useState('');
  const board = boards?.find((b) => b.boardId === boardId) ?? boards?.[0] ?? scan.snapshot;
  const [docs, setDocs] = useState<ViewerDocumentItem[]>([]);
  const [page, setPage] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [rail, setRail] = useState('');
  const [scenario, setScenario] = useState('nominal');
  const [drive, setDrive] = useState('');
  const [volts, setVolts] = useState('5');
  const [focus, setFocus] = useState('');
  const parts = useMemo(() => mergeSymbols(board?.components ?? []), [board]);
  const graph = useMemo(() => buildUniversalGraph(board?.components ?? [],board?.pcbPads), [board]);
  const [library, setLibrary] = useState<LocalLibrary>({});
  const [auto, setAuto] = useState(true);
  const [legacy, setLegacy] = useState(false);
  const [overlay, setOverlay] = useState<ViewerMarkerItem[]>([]);
  const [scopeHost, setScopeHost] = useState<HTMLDivElement | null>(null);
  const rails = useMemo(() => (!legacy || boards?.length ? [] : k230Rails(parts)), [parts, boards, legacy]);
  const active = rails.find((r) => r.net === rail);
  const lib = useMemo(() => parseModels(models), [models]);
  const [ground, setGround] = useState('');
  const [settings, setSettings] = useState<Record<string, PortSetting>>({});
  const [mode, setMode] = useState<Analysis>('op');
  const [params, setParams] = useState({ op: '', tran: '10u 15m', ac: '40 10 1Meg', dc: 'Vdrive1 0 5 0.1' });
  const [bias, setBias] = useState('');
  const [biasValue, setBiasValue] = useState('1.8');
  const [probe, setProbe] = useState<Record<string, string>>({});
  const [pdnReading, setPdnReading] = useState('');
  const { run, plot, busy, error: runError, cursor, setCursor } = useSpice();
  const [last, setLast] = useState<{ key: string; nodes: Map<string, string> }>();
  const mapped = useMemo(
    () => parts.flatMap((p) => (settings[p.designator]?.binding ? [] : (matchPart(p, lib) ?? []))),
    [parts, lib, settings],
  );
  const available = useMemo(() => {
    return parts.flatMap((p) => originalModel(p, lib, settings[p.designator]) ?? []);
  }, [parts, lib, settings]);
  const batches = useMemo(() => adviceBatches(graph, new Set([
    ...available.map(m => m.id), ...rails.map(r => r.reg),
    ...Object.keys(settings).filter(id => settings[id].binding),
  ]), board?.uncertainDesignators, board?.uncertainPinKeys), [graph, available, rails, settings, board]);
  const key = JSON.stringify([
    boardId,
    ground,
    models,
    settings,
    selected,
    drive,
    volts,
    bias,
    biasValue,
    mode,
    params[mode],
  ]);
  const current = last?.key === key ? plot : undefined;
  const subset = available.filter((d) => selected.includes(d.id));
  const nets = Array.from(new Set(subset.flatMap((d) => d.labels))).sort();
  const fixedGround = nets.some((n) => /^(gnd|0)$/i.test(n));
  const reference = !fixedGround && nets.includes(ground) ? ground : '';
  const refs = auto ? JSON.stringify(overlay.map((m) => m.designator)) : '';
  const highlights = useMemo<string[]>(() => (refs ? JSON.parse(refs) : focus ? [focus] : []), [focus, refs]);
  const labels = new Map(Array.from(last?.nodes ?? [], ([net, n]) => ['v(' + n + ')', 'v(' + net + ')']));
  const display = current && {
    ...current,
    traces: current.traces.map((s) => ({
      ...s,
      name:
        labels.get(s.name) ??
        (s.name.startsWith('∠') && labels.has(s.name.slice(1)) ? '∠' + labels.get(s.name.slice(1)) : s.name),
    })),
  };
  const markers: ViewerMarkerItem[] = [];
  const channels: string[] = [];
  for (const d of subset) {
    const net =
      (d.labels.includes(probe[d.id]) ? probe[d.id] : undefined) ??
      (d.regulator ? d.labels[3] : undefined) ??
      d.labels.find((n) => n !== reference && !/^(0|gnd)$/i.test(n));
    if (!net || !d.labels.includes(net)) continue;
    const trace = current?.traces.find((s) => s.name === 'v(' + last?.nodes.get(net) + ')');
    if (trace && probe[d.id]) channels.push(labels.get(trace.name) ?? trace.name);
    const reading = trace ? d.id + ' · ' + net + ' ' + fmt(trace.y[cursor]) + ' ' + trace.unit : d.id;
    markers.push({
      designator: d.id,
      title: d.detail,
      ruleId: 'SPICE',
      count: 1,
      severity: 'unknown',
      reading,
    });
  }
  function solve() {
    setError('');
    run(() => {
      setLast({ key, nodes: new Map() });
      const sources = [{ net: drive, value: volts }];
      if (bias && signals.includes(bias) && bias !== drive) sources.push({ net: bias, value: biasValue });
      const result = originalDeck(subset, sources, mode, params[mode], reference);
      setLast({ key, nodes: result.nodes });
      return result.input;
    });
  }
  const signals = nets.filter((n) => n !== reference && !/^(gnd|0)$/i.test(n));
  const ids = new Set(available.map((d) => d.id));
  const visible = parts.filter((p) =>
    [p.designator, p.partNumber, p.lcscId, ...(p.pins ?? []).map((q) => q.net)].some((s) =>
      s?.toLowerCase().includes(query.trim().toLowerCase()),
    ),
  );
  function importSelected() {
    try {
      const subset = mapped.filter((d) => selected.includes(d.id));
      if (subset.length !== selected.length) throw Error('Missing model');
      if (drive && signals.includes(drive)) {
        if (!Number.isFinite(Number(volts)) || !volts.trim()) throw Error('Invalid voltage');
        subset.unshift({
          ...device('V', 'V1', 0, 0),
          value: 'DC ' + Number(volts) + ' 1',
          labels: [drive, '0'],
        });
      }
      const next = extract(
        subset,
        (board?.boardName || board?.projectName || scan.projectPath) + ' · ' + subset.length,
      );
      if (drive && signals.includes(drive)) next.probes[0] = 'V1.1';
      load(next);
    } catch (e) {
      setError(String(e));
    }
  }
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {boards?.length ? (
          <select
            className={cls}
            value={boards.find((b) => b === board)?.boardId}
            onChange={(e) => {
              setBoard(e.target.value);
              setLibrary({});
              setOverlay([]);
              setRail('');
              setGround('');
              setSettings({});
              setSelected([]);
              setBias('');
              setProbe({});
              setDrive('');
              setFocus('');
              setQuery('');
            }}
          >
            {boards.map((b) => (
              <option value={b.boardId} key={b.boardId}>
                {b.boardName || b.boardId}
              </option>
            ))}
          </select>
        ) : (
          <b>{board?.projectName}</b>
        )}
        <span>
          {t('基础 / 本地', 'Basic / local')} {mapped.length} · {t('等效 / 端口', 'Equivalent / port')}{' '}
          {available.filter((m) => !settings[m.id]?.binding).length - mapped.length} · {t('手动', 'Manual')}{' '}
          {available.filter((m) => settings[m.id]?.binding).length} · COT {rails.length} ·{' '}
          {t('未匹配', 'Unmatched')}{' '}
          {parts.filter((p) => !ids.has(p.designator) && !rails.some((r) => r.reg === p.designator)).length}
        </span>
        <button
          className={cls + (auto ? ' text-[var(--accent)] ring-1' : '')}
          onClick={() => {
            setAuto(true);
            setRail('');
            setFocus('');
          }}
        >
          {t('整板自动分析', 'Auto analysis')}
        </button>
        <button
          className={cls}
          onClick={() => {
            setRail('');
            setAuto(false);
          }}
        >
          {t('原图与模型', 'Schematic and models')}
        </button>
        {!boards?.length && (
          <label>
            <input
              type="checkbox"
              checked={legacy}
              onChange={(e) => {
                setLegacy(e.target.checked);
                setRail('');
              }}
            />{' '}
            PDN-C {t('历史夹具', 'Legacy fixture')}
            {legacy && !rails.length ? ' · N/A' : ''}
          </label>
        )}
        {rails.map((r) => (
          <button
            className={cls + (r === active ? ' ring-1 text-[var(--accent)]' : '')}
            key={r.net}
            onClick={() => {
              setAuto(false);
              setRail(r.net);
              setFocus(r.reg);
              setPdnReading('');
            }}
          >
            {r.reg} · {r.net} · TPS62867
          </button>
        ))}
      </div>
      <ExternalModelAdvice
        key={JSON.stringify([scan.scanId, scan.sourceHash, boardId, models])}
        {...batches}
        lib={lib}
        apply={items => {
          const next = { ...settings };
          for (const { ref, binding } of items) next[ref] = { binding };
          setSettings(next);
          setSelected([...new Set([...selected, ...items.map(item => item.ref)])]);
          setRail('');
          setAuto(false);
          setFocus(items[0].ref);
          setQuery('');
          setError('');
        }}
      />
      <BoardEvidence key={JSON.stringify([scan.scanId, scan.sourceHash, boardId])} graph={graph}
        uncertain={board?.uncertainDesignators} pins={board?.uncertainPinKeys} />
      <BoardModels
        key={boardId}
        graph={graph}
        library={library}
        setLibrary={setLibrary}
        parts={parts}
        config={modelConfig}
        useModel={(ids, result) => {
          try {
            if (result.definition && !Array.from(lib.values()).some((m) => m.body === result.definition)) {
              const combined = (models + '\n' + result.definition).trim();
              parseModels(combined);
              saveModels(combined);
            }
            const next = { ...settings };
            for (const id of ids) next[id] = { binding: result.binding };
            setAuto(false);
            setSettings(next);
            setSelected(selected.filter((id) => !ids.includes(id)));
            setFocus(ids[0]);
            setQuery(ids[0]);
            setRail('');
            setError('');
          } catch (e) {
            setError(String(e));
          }
        }}
      />
      <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="min-w-0 self-start sticky top-0">
          <div className="flex gap-1 overflow-auto pb-2">
            {docs.map((d) => (
              <button
                key={d.nodeId}
                className={cls + ' whitespace-nowrap ' + (page === d.nodeId ? 'text-[var(--accent)]' : '')}
                onClick={() => setPage(d.nodeId)}
              >
                {d.title}
              </button>
            ))}
          </div>
          <div className={auto ? "h-[42vh] min-h-72" : "h-[59vh]"}>
            <EasyEdaViewerFrame
              sourceHash={scan.sourceHash}
              projectPath={scan.projectPath}
              stageMode="schematic"
              theme={theme}
              locale={locale}
              activeDocNodeId={page}
              highlightDesignators={highlights}
              markers={
                auto
                  ? overlay
                  : active
                    ? [
                        {
                          designator: active.reg,
                          reading: pdnReading || active.reg,
                          severity: 'unknown',
                          title: active.net,
                          ruleId: 'COT',
                          count: 1,
                        },
                      ]
                    : markers
              }
              onMarkerClick={(id) => {
                setFocus(id);
                setQuery(id);
              }}
              onDocumentsChange={(list, id) => {
                setDocs(list);
                setPage(id);
              }}
              onCanvasSelectDesignator={(id) => {
                if (id) {
                  if (auto) {
                    if (!overlay.some((m) => m.designator === id)) setFocus(id);
                    return;
                  }
                  if (!active && rails.some((r) => r.reg === id)) {
                    setRail(rails.find((r) => r.reg === id)!.net);
                    setPdnReading('');
                  }
                  setFocus(id);
                  if (!active && ids.has(id))
                    setSelected((prev) => (prev.includes(id) ? prev : [...prev, id]));
                  setQuery(id);
                }
              }}
            />
          </div>
          <div ref={setScopeHost} />
          {!auto && !active && display && (
            <div className={cls + ' mt-2 max-h-[45vh] overflow-auto'}>
              <Scope
                plot={display}
                key={channels.join('|')}
                mode={mode}
                params={params[mode]}
                channels={channels.slice(0, 4)}
                cursor={cursor}
                setCursor={setCursor}
              />
            </div>
          )}
        </div>
        {auto ? (
          <AutoLab
            key={boardId}
            graph={graph}
            library={library}
            focus={focus}
            setOverlay={setOverlay}
            host={scopeHost}
            manual={(ids) => {
              setAuto(false);
              setSelected(ids);
              setQuery(ids[0] ?? '');
              setFocus(ids[0] ?? '');
            }}
          />
        ) : active ? (
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <b>
                {active.ind} · 220 nH · {active.caps} C
              </b>
              <select
                aria-label={t('负载工况', 'Load scenario')}
                value={scenario}
                className={cls}
                onChange={(e) => {
                  setScenario(e.target.value);
                  setPdnReading('');
                }}
              >
                <option value="nominal">{t('标称', 'Nominal')} 50 ↔ 100%</option>
                <option value="stress">{t('不利', 'Stress')} 0 ↔ 100%</option>
                <option value="single">{t('不利单步', 'Stress, one step')} 20 ↔ 100%</option>
                <option value="staged">{t('不利四段', 'Stress, four steps')} 20 ↔ 100%</option>
              </select>
              <span>
                {t(
                  'K230-S6 PDN-C 假设 · COT 行为模型，非 TI 官方模型。请核对叠层、负载和控制参数。',
                  'K230-S6 PDN-C assumptions · COT approximation, not a TI model. Verify stackup, load and control inputs.',
                )}
              </span>
            </div>
            <PspiceRail key={'pspice-' + active.net + scenario} rail={active} scenario={scenario} />
            <PdnLab
              key={active.net + scenario}
              scan={scan}
              projectPath={scan.projectPath}
              t={t}
              rails={[]}
              initialConditions={active.conditions(scenario)}
              onReading={setPdnReading}
            />
          </div>
        ) : (
          <>
            <div>
              <div className="space-y-2">
                <input
                  className={cls + ' w-full'}
                  placeholder={t('筛选位号、料号或网络', 'Reference, MPN or net')}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                <div className="flex gap-2">
                  <button
                    className={cls}
                    onClick={() =>
                      setSelected(visible.filter((p) => ids.has(p.designator)).map((p) => p.designator))
                    }
                  >
                    {t('选择匹配项', 'Select matched')}
                  </button>
                  <button
                    className={cls}
                    onClick={() => {
                      setSelected([]);
                      setBias('');
                      setProbe({});
                      setDrive('');
                    }}
                  >
                    {t('清空', 'Clear')}
                  </button>
                  <button
                    disabled={
                      !selected.length ||
                      !!reference ||
                      subset.some((d) => !mapped.some((m) => m.id === d.id)) ||
                      !Number.isFinite(Number(volts)) ||
                      !!bias
                    }
                    className={cls + ' text-[var(--accent)] disabled:opacity-40'}
                    onClick={importSelected}
                  >
                    {t('另建副本', 'Copy to canvas')} ({selected.length})
                  </button>
                </div>
                {!!nets.length && !fixedGround && (
                  <select
                    className={cls + ' w-full'}
                    aria-label={t('参考地', 'Reference ground')}
                    value={reference}
                    onChange={(e) => {
                      setGround(e.target.value);
                      setProbe({});
                      setDrive('');
                      setBias('');
                    }}
                  >
                    <option value="">{t('无 GND，请指定参考地', 'Choose a reference ground')}</option>
                    {nets.map((n) => (
                      <option key={n}>{n}</option>
                    ))}
                  </select>
                )}
                {!!selected.length && (
                  <div className="flex gap-1 items-center">
                    <select
                      className={cls + ' min-w-0 flex-1'}
                      aria-label={t('直流激励网络', 'DC drive')}
                      value={signals.includes(drive) ? drive : ''}
                      onChange={(e) => {
                        setDrive(e.target.value);
                        if (bias === e.target.value) setBias('');
                      }}
                    >
                      <option value="">{t('选择激励网络', 'Choose driven net')}</option>
                      {signals.map((n) => (
                        <option key={n}>{n}</option>
                      ))}
                    </select>
                    {signals.includes(drive) && (
                      <>
                        <input
                          className={cls + ' w-20'}
                          aria-label="V1 DC"
                          value={volts}
                          onChange={(e) => setVolts(e.target.value)}
                        />{' '}
                        V
                      </>
                    )}
                  </div>
                )}
                <fieldset disabled={busy} className="space-y-2">
                  <div className="flex flex-wrap gap-1">
                    <select
                      className={cls}
                      aria-label={t('分析类型', 'Analysis')}
                      value={mode}
                      onChange={(e) => setMode(e.target.value as Analysis)}
                    >
                      <option value="op">{t('工作点', 'DC point')}</option>
                      <option value="tran">{t('瞬态', 'Transient')}</option>
                      <option value="ac">{t('交流', 'AC')}</option>
                      <option value="dc">{t('扫描', 'Sweep')}</option>
                    </select>
                    {mode !== 'op' && (
                      <input
                        aria-label={t('分析参数', 'Parameters')}
                        className={cls + ' w-32'}
                        value={params[mode]}
                        onChange={(e) => setParams({ ...params, [mode]: e.target.value })}
                      />
                    )}
                    <button
                      className="rounded bg-[var(--accent)] text-white px-3 py-1 disabled:opacity-50"
                      disabled={!signals.includes(drive) || (!fixedGround && !reference)}
                      onClick={solve}
                    >
                      {busy ? t('计算中…', 'Running…') : t('原图仿真', 'Run in place')}
                    </button>
                  </div>
                  {!!signals.length && (
                    <>
                      <div className="flex gap-1">
                        <select
                          aria-label={t('偏置网络', 'Bias net')}
                          className={cls + ' min-w-0 flex-1'}
                          value={signals.includes(bias) ? bias : ''}
                          onChange={(e) => setBias(e.target.value)}
                        >
                          <option value="">{t('无辅助偏置', 'No bias')}</option>
                          {signals
                            .filter((n) => n !== drive)
                            .map((n) => (
                              <option key={n}>{n}</option>
                            ))}
                        </select>
                        {bias && (
                          <input
                            className={cls + ' w-24'}
                            aria-label="V2 DC"
                            value={biasValue}
                            onChange={(e) => setBiasValue(e.target.value)}
                          />
                        )}
                      </div>
                      <div className="flex gap-1">
                        {['5', 'AC 1', 'PULSE(0 5 0 1u 1u 5m 10m)'].map((v, i) => (
                          <button key={v} onClick={() => setVolts(v)} className={cls}>
                            {['DC', 'AC', 'PULSE'][i]}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                </fieldset>
                <p>
                  {t(
                    '点击原图元件加入选区，展开位号映射模型、选测点。只计算所选模型，需补齐激励与负载。',
                    'Click symbols to select, then choose a probe. Only selected models are solved.',
                  )}
                </p>
                {last?.key === key && runError && (
                  <pre role="alert" className="whitespace-pre-wrap text-red-500">
                    {runError}
                  </pre>
                )}
                {subset
                  .filter((m) => !mapped.some((d) => d.id === m.id))
                  .map((m) => (
                    <div className={cls} key={m.id}>
                      <b>
                        {m.id} · {m.category}
                      </b>{' '}
                      {m.detail}
                      {m.ports && (
                        <div className="flex gap-1">
                          <select
                            className={cls + ' max-w-40'}
                            aria-label={m.id + ' port'}
                            value={m.labels[0]}
                            onChange={(e) => setSettings({ ...settings, [m.id]: { port: e.target.value } })}
                          >
                            {m.ports.map((n) => (
                              <option key={n}>{n}</option>
                            ))}
                          </select>
                          <input
                            className={cls + ' w-24'}
                            aria-label={m.id + ' Ω'}
                            placeholder="Ω"
                            value={settings[m.id]?.resistance ?? ''}
                            onChange={(e) =>
                              setSettings({
                                ...settings,
                                [m.id]: { ...settings[m.id], resistance: e.target.value },
                              })
                            }
                          />
                        </div>
                      )}
                      {m.category === '按键' && (
                        <label>
                          <input
                            type="checkbox"
                            checked={!!settings[m.id]?.pressed}
                            onChange={(e) =>
                              setSettings({ ...settings, [m.id]: { pressed: e.target.checked } })
                            }
                          />
                          按下
                        </label>
                      )}
                    </div>
                  ))}
                {error && <p role="alert">{error}</p>}
                <div className="max-h-[47vh] overflow-auto">
                  {visible.map((p) => {
                    const id = p.designator,
                      d = available.find((m) => m.id === id);
                    const binding = settings[id]?.binding;
                    const ports = binding?.kind.startsWith('X:')
                      ? lib.get(binding.kind.slice(2))?.pins
                      : undefined;
                    function bind(next?: PortSetting['binding']) {
                      setSettings({ ...settings, [id]: { binding: next } });
                      setProbe({ ...probe, [id]: '' });
                      if (!originalModel(p, lib, { binding: next }))
                        setSelected(selected.filter((x) => x !== id));
                    }
                    return (
                      <div key={id} className="border-b border-[var(--border-subtle)] py-1">
                        <div className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            aria-label={id}
                            disabled={!d}
                            checked={selected.includes(id)}
                            onChange={(e) =>
                              setSelected(
                                e.target.checked ? [...selected, id] : selected.filter((x) => x !== id),
                              )
                            }
                          />
                          <button
                            className="flex-1 text-left"
                            onClick={() => setFocus(focus === id ? '' : id)}
                          >
                            {id} · {p.partNumber || p.value}
                          </button>
                          <span className={d ? 'text-teal-600' : 'text-amber-600'}>
                            {d
                              ? d.category
                              : rails.some((r) => r.reg === id)
                                ? 'COT'
                                : t('未匹配', 'Unmatched')}
                          </span>
                        </div>
                        {focus === id && (
                          <div className="max-h-80 overflow-auto pl-5 font-mono">
                            <ModelAdvisor key={models} part={p} lib={lib} config={modelConfig} apply={bind} />
                            <select
                              aria-label={id + ' model'}
                              className={cls + ' w-full'}
                              value={binding?.kind ?? ''}
                              onChange={(e) =>
                                bind(e.target.value ? { kind: e.target.value, pins: [] } : undefined)
                              }
                            >
                              <option value="">{t('自动匹配 · 可手动指定', 'Auto · choose override')}</option>
                              <option value="R">{t('电阻 / 等效负载', 'Resistance / load')} (Ω)</option>
                              <option value="I">{t('恒流负载', 'Current sink')} (A)</option>
                              <option value="C">C (F)</option>
                              <option value="L">L (H)</option>
                              {Array.from(lib.keys(), (name) => (
                                <option key={name} value={'X:' + name}>
                                  .SUBCKT {name}
                                </option>
                              ))}
                            </select>
                            {binding && (
                              <>
                                {(ports ?? ['+', '−']).map((port, index) => (
                                  <label key={port} className="flex items-center gap-1">
                                    {port}
                                    <select
                                      className={cls + ' min-w-0 flex-1'}
                                      aria-label={id + ' pin ' + port}
                                      value={binding.pins[index] ?? ''}
                                      onChange={(e) => {
                                        const pins = [...binding.pins];
                                        pins[index] = e.target.value;
                                        bind({ ...binding, pins });
                                      }}
                                    >
                                      <option value="">{t('选择物理脚', 'Physical pin')}</option>
                                      {p.pins?.map(
                                        (q, i) =>
                                          q.net &&
                                          q.number && (
                                            <option key={i} value={q.number}>
                                              {q.number} {q.name} · {q.net}
                                            </option>
                                          ),
                                      )}
                                    </select>
                                  </label>
                                ))}
                                {!ports && (
                                  <input
                                    className={cls + ' w-full'}
                                    aria-label={id + ' SI'}
                                    placeholder={t('基本单位正数，如 1e-3', 'Positive SI value, e.g. 1e-3')}
                                    value={binding.value ?? ''}
                                    onChange={(e) => bind({ ...binding, value: e.target.value })}
                                  />
                                )}
                                <p>
                                  {d
                                    ? t('仅模拟所选引脚，本次导入有效', 'Mapped pins only, this import only')
                                    : t('请检查脚号、网络和数值', 'Check pins, nets and value')}
                                </p>
                              </>
                            )}
                            {p.pins?.map((q, i) => (
                              <button
                                className="block text-left enabled:text-[var(--accent)]"
                                key={i}
                                disabled={
                                  q.net === reference ||
                                  !d?.labels.includes(q.net) ||
                                  /^(GND|0)$/i.test(q.net)
                                }
                                onClick={() => {
                                  setProbe({ ...probe, [id]: q.net });
                                  if (!selected.includes(id)) setSelected([...selected, id]);
                                }}
                              >
                                {probe[id] === q.net ? '● ' : ''}
                                {q.number} {q.name} → {q.net || 'NC'}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </>
        )}
      </div>
      <label className={cls + ' inline-block cursor-pointer'}>
        {t('载入本地模型库', 'Load local models')}
        <input
          type="file"
          accept=".lib,.cir,.sub,.sp,.mod,.model,.txt,.ibs,.ibis,.ts,.s1p,.s2p,.s4p"
          className="sr-only"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (!f) return;
            try {
              const data = normalizeLocalModel(f.name, await f.slice(0, 12001).text());
              if (f.size > 12000) throw Error('Max 12 KB');
              if (!parseModels(data).size) throw Error('Missing .SUBCKT');
              setSettings({});
              saveModels(data);
              setSelected([]);
              setBias('');
              setProbe({});
              setError('');
            } catch (err) {
              setError(String(err));
            }
          }}
        />
      </label>
      {models && (
        <button
          className={cls}
          onClick={() => {
            setSettings({});
            saveModels('');
            setSelected([]);
            setBias('');
            setProbe({});
          }}
        >
          {t('移除模型库', 'Remove library')}
        </button>
      )}
      <span className="ml-2">
        {t(
          '明文 .SUBCKT（2–16 端口）或数值 .MODEL（D、BJT、MOS，按角色映射）。IBIS / Touchstone 仅识别，需外部求解。料号和脚号完全一致时自动匹配，否则展开位号手动映射。更换库会清空设置。',
          'Plain .SUBCKT or numeric .MODEL. IBIS / Touchstone require external solvers. Match MPN and pins or map manually. Changing libraries resets settings.',
        )}
      </span>
    </div>
  );
}
