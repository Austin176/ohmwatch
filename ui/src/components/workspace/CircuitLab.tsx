// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useMemo, useState } from 'react';
import { Activity, Play } from 'lucide-react';
import { useI18n } from '../../lib/i18n.tsx';
import { deck, passive, type Analysis } from '../../lib/spice.ts';
import type { ModelConfig, ScanRecord } from '../../types/workbench.ts';

import { SchematicCanvas } from './SchematicCanvas.tsx';
import { compile, networks, sample, type Sheet } from '../../lib/schematic.ts';

import { Scope, useSpice, fmt } from './CircuitScope.tsx';
import { EdaImport } from './EdaImport.tsx';
import { parseModels, restoreSheet } from '../../lib/edaCircuit.ts';

const draftKey = 'ohmwatch.circuit.v1';
function readDraft() {
  try {
    const raw = localStorage.getItem(draftKey);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (
      typeof data.text !== 'string' ||
      typeof data.models !== 'string' ||
      !Object.hasOwn(defaults, data.mode) ||
      !Object.keys(defaults).every((k) => typeof data.params?.[k] === 'string')
    )
      throw Error('Invalid draft');
    parseModels(data.models);
    return {
      sheet: restoreSheet(data.sheet),
      text: String(data.text),
      models: String(data.models),
      mode: data.mode as Analysis,
      params: data.params as typeof defaults,
    };
  } catch {
    return false as const;
  }
}
const field = 'rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-1.5';
const examples: Array<[string, string, Analysis, string]> = [
  ['RC 低通', 'RC low-pass', 'tran', 'V1 in 0 DC 0 AC 1 PULSE(0 5 0 1u 1u 5m 10m)\nR1 in out 1k\nC1 out 0 1u'],
  ['电阻分压', 'Divider', 'op', 'V1 in 0 DC 5\nR1 in out 1k\nR2 out 0 1k'],
  ['RLC 带通', 'RLC band-pass', 'ac', 'V1 in 0 AC 1\nL1 in a 10m\nC1 a out 1u\nR1 out 0 47'],
  ['二极管限幅', 'Diode clamp', 'dc', 'V1 in 0 DC 0\nR1 in out 330\nD1 out 0 Si\n.model Si D(IS=2n N=1.8)'],
  [
    '共射放大器',
    'Common emitter',
    'tran',
    'V1 in 0 DC 0.68 AC 1 SIN(0.68 5m 1k)\nV2 vcc 0 5\nR1 vcc out 2k\nQ1 out in 0 N\n.model N NPN(IS=5f BF=100)',
  ],
  [
    'MOS 反相器',
    'MOS inverter',
    'dc',
    'V1 in 0 0\nV2 vdd 0 5\nR1 vdd out 1k\nM1 out in 0 0 N W=100u L=1u\n.model N NMOS(VTO=1 KP=100u)',
  ],
  [
    '理想运放跟随器',
    'Ideal op-amp follower',
    'tran',
    'V1 in 0 SIN(0 1 500) AC 1\nE1 out 0 in out 100000\nR1 out 0 10k',
  ],
];
const defaults = { op: '', tran: '10u 15m', ac: '60 10 1Meg', dc: 'V1 0 5 0.01' };
export function CircuitLab({
  modelConfig,
  scan,
  theme,
  scanning,
  scanError,
  browse,
  onImport,
}: {
  modelConfig: ModelConfig;
  scan: ScanRecord | null;
  theme: 'dark' | 'light';
  scanning: boolean;
  scanError: string;
  browse?: () => void;
  onImport: (path: string) => void;
}) {
  const { t } = useI18n();
  const { run: simulate, plot, error, busy, cursor, setCursor, clear } = useSpice();
  const [saved] = useState(readDraft);
  const draft = saved || null;
  const [failed, setFailed] = useState(saved === false);
  const [models, setModels] = useState(draft?.models ?? '');
  const [eda, setEda] = useState(false);
  const [path, setPath] = useState('');
  const [revision, setRevision] = useState(0);
  const [graphic, setGraphic] = useState(true);
  const [sheet, setSheet] = useState(draft?.sheet ?? sample);
  const [text, setText] = useState(draft?.text ?? examples[0][3]);
  const [mode, setMode] = useState<Analysis>(draft?.mode ?? 'tran');
  const [params, setParams] = useState(draft?.params ?? defaults);
  useEffect(() => {
    if (saved === false) return;
    try {
      localStorage.setItem(draftKey, JSON.stringify({ sheet, models, text, params, mode }));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [sheet, models, text, params, mode, saved]);
  const [boardId, setBoard] = useState('');
  const [filter, setFilter] = useState('');
  const boards = scan?.snapshot?.boards;
  const board = boards?.find((b) => b.boardId === boardId) ?? boards?.[0] ?? scan?.snapshot;
  const parts = useMemo(
    () =>
      board?.components
        ?.map(passive)
        .filter((p): p is string => !!p && p.toLowerCase().includes(filter.toLowerCase())),
    [board, filter],
  );
  const modes = {
    op: t('直流工作点', 'Operating point'),
    tran: t('瞬态', 'Transient'),
    ac: t('交流', 'AC'),
    dc: t('直流扫描', 'DC sweep'),
  };
  const hints = {
    op: '',
    tran: t('步长 / 终止时间 (s)', 'Step / stop (s)'),
    ac: t('每十倍频点数 / 起止频率 (Hz)', 'Points per decade / start / stop (Hz)'),
    dc: t('源或电阻 / 起点 / 终点 / 步长', 'Source or resistor / start / stop / step'),
  };
  const connections = networks(sheet);
  const channels = graphic
    ? sheet.probes.map((id) => (id && connections.get(id) !== '0' ? 'v(' + connections.get(id) + ')' : ''))
    : [];
  const readings = channels.map((name) => {
    const s = plot?.traces.find((v) => v.name === name);
    return s ? fmt(s.y[cursor]) + ' ' + s.unit : '';
  });
  function changeSheet(next: Sheet) {
    if (busy) return;
    if (
      next.wires !== sheet.wires ||
      next.parts.length !== sheet.parts.length ||
      next.parts.some((p, i) => p.id !== sheet.parts[i].id || p.value !== sheet.parts[i].value)
    )
      clear();
    setSheet(next);
  }
  function run() {
    simulate(() => deck(graphic ? compile(sheet, t('zh', 'en') === 'en') : text, mode, params[mode]));
  }
  return (
    <div className="flex-1 overflow-auto p-4 text-xs text-[var(--text-primary)]">
      <div className="mb-4 flex items-center gap-2">
        <Activity className="size-5 text-[var(--accent)]" />
        <h2 className="text-base font-semibold">{t('电路仿真', 'Circuit')}</h2>
        <button
          disabled={busy}
          className={field + (eda ? ' ring-1 text-[var(--accent)]' : '')}
          onClick={() => setEda(true)}
        >
          {t('嘉立创原理图', 'EasyEDA Pro')}
        </button>
        {[true, false].map((view) => (
          <button
            key={String(view)}
            disabled={busy}
            aria-pressed={!eda && graphic === view}
            className={field + (!eda && graphic === view ? ' ring-1 text-[var(--accent)]' : '')}
            onClick={() => {
              clear();
              setEda(false);
              setGraphic(view);
            }}
          >
            {view ? t('原理图仿真', 'Schematic lab') : t('网表仿真', 'Netlist')}
          </button>
        ))}
        <a href="/ngspice-licenses.txt" target="_blank" rel="noreferrer" className="text-[var(--text-secondary)]">
          ngspice 46 · WASM
        </a>
        {!eda && (
          <button
            className="ml-auto flex items-center gap-2 rounded bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-50"
            disabled={busy}
            onClick={run}
          >
            <Play className="size-3" />
            {busy ? t('计算中…', 'Running…') : t('运行仿真', 'Run simulation')}
          </button>
        )}
      </div>
      {failed && (
        <p role="alert">
          {t(
            '无法恢复或保存本地草稿，请在刷新前保留网表。',
            'Local draft unavailable. Copy the netlist before refreshing.',
          )}
        </p>
      )}
      {eda ? (
        <div className="space-y-3">
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (path.trim() && !scanning) onImport(path.trim());
            }}
          >
            {browse && (
              <button disabled={scanning} className={field} type="button" onClick={browse}>
                {t('选择工程文件', 'Choose project')}
              </button>
            )}
            <input
              className={field + ' flex-1'}
              placeholder={t('粘贴嘉立创工程路径 · .eprj3 / .epro2', 'EasyEDA project path · .eprj3 / .epro2')}
              value={path}
              onChange={(e) => setPath(e.target.value)}
            />
            <button disabled={scanning || !path.trim()} className={field}>
              {scanning ? t('导入中…', 'Loading…') : t('导入原理图', 'Import schematic')}
            </button>
          </form>
          {scanError && <p role="alert">{scanError}</p>}
          {!scanning && scan?.snapshot && (
            <EdaImport
              modelConfig={modelConfig}
              key={scan.scanId}
              scan={scan}
              theme={theme}
              models={models}
              saveModels={setModels}
              load={(s) => {
                if (
                  sheet.parts.length &&
                  sheet !== sample &&
                  !confirm(t('替换当前画布和本地草稿？', 'Replace canvas and local draft?'))
                )
                  return;
                setSheet(s);
                setRevision((r) => r + 1);
                clear();
                setGraphic(true);
                setEda(false);
              }}
            />
          )}
        </div>
      ) : (
        <div
          className={
            graphic
              ? 'grid gap-4 xl:grid-cols-[minmax(0,1.7fr)_minmax(350px,1fr)]'
              : 'grid gap-4 lg:grid-cols-[minmax(300px,36%)_1fr]'
          }
        >
          <fieldset disabled={busy} className="min-w-0 space-y-3">
            {graphic ? (
              <SchematicCanvas key={revision} sheet={sheet} onChange={changeSheet} readings={readings} />
            ) : (
              <>
                <select
                  className={field + ' w-full'}
                  aria-label={t('示例', 'Examples')}
                  value=""
                  onChange={(e) => {
                    const ex = examples[+e.target.value];
                    if (
                      !examples.some((x) => x[3] === text) &&
                      text &&
                      !confirm(t('用示例替换当前网表？', 'Replace the current netlist?'))
                    )
                      return;
                    clear();
                    setMode(ex[2]);
                    setText(ex[3]);
                    setParams(defaults);
                  }}
                >
                  <option value="" disabled>
                    {t('加载示例电路…', 'Load example…')}
                  </option>
                  {examples.map(([cn, en], i) => (
                    <option key={i} value={i}>
                      {t(cn, en)}
                    </option>
                  ))}
                </select>
                <label className="block">
                  SPICE · {t('元件与模型', 'Components and models')}
                  <textarea
                    spellCheck={false}
                    className={field + ' mt-2 block h-52 w-full font-mono leading-6'}
                    value={text}
                    onChange={(e) => {
                      clear();
                      setText(e.target.value);
                    }}
                  />
                </label>
                <p className="text-[var(--text-secondary)]">
                  {t(
                    '每行一个元件，0 为地。m 表示毫，Meg 表示兆。分析指令由下方设置生成。',
                    'One part per line. Ground = 0, m = milli, Meg = mega. Analysis is configured below.',
                  )}
                </p>
                <div className="flex flex-wrap gap-1">
                  {['R', 'C', 'L'].map((kind, i) => (
                    <button
                      key={kind}
                      className={field}
                      onClick={() => {
                        let n = 1;
                        while (new RegExp('^' + kind + n + '\\s', 'im').test(text)) n++;
                        clear();
                        setText((text.trim() + '\n' + kind + n + ' out 0 ' + ['1k', '1u', '1m'][i]).trim());
                      }}
                    >
                      + {kind}
                    </button>
                  ))}
                  {['V1 in 0 DC 5 AC 1', 'V1 in 0 AC 1 SIN(0 1 1k)', 'V1 in 0 AC 1 PULSE(0 5 0 1u 1u 5m 10m)'].map(
                    (v, i) => (
                      <button
                        key={v}
                        className={field}
                        onClick={() => {
                          clear();
                          setText(
                            /^V1\s/im.test(text)
                              ? text.replace(/^V1\s+(\S+)\s+(\S+).*$/im, (_, a, b) =>
                                  v.replace('in 0', a + ' ' + b),
                                )
                              : v + '\n' + text,
                          );
                        }}
                      >
                        {['V1 DC', 'V1 SIN', 'V1 PULSE'][i]}
                      </button>
                    ),
                  )}
                </div>
              </>
            )}
            <div className="flex flex-wrap gap-1">
              {(Object.keys(modes) as Analysis[]).map((k) => (
                <button
                  className={field + (mode === k ? ' text-[var(--accent)] ring-1' : '')}
                  key={k}
                  onClick={() => {
                    clear();
                    setMode(k);
                  }}
                >
                  {modes[k]}
                </button>
              ))}
            </div>
            {mode !== 'op' && (
              <label className="block">
                {hints[mode]}
                <input
                  className={field + ' mt-1 w-full font-mono'}
                  value={params[mode]}
                  onChange={(e) => {
                    clear();
                    setParams({ ...params, [mode]: e.target.value });
                  }}
                />
              </label>
            )}
            {graphic && (
              <details className={field}>
                <summary className="cursor-pointer">{t('查看生成的网表', 'Generated netlist')}</summary>
                <pre className="overflow-auto py-2">
                  {(() => {
                    try {
                      return compile(sheet, t('zh', 'en') === 'en');
                    } catch (e) {
                      return String(e);
                    }
                  })()}
                </pre>
              </details>
            )}
            {!graphic && board && (
              <details className={field}>
                <summary className="cursor-pointer">
                  {t('从工程加入 R / L / C', 'Add R / L / C from project')} ·{' '}
                  {board.boardName || board.projectName}
                </summary>
                <p className="my-2">
                  {t(
                    '按原网络名追加，GND 转为 0。请核对同名节点并补齐激励与负载。',
                    'Appends by net name, GND → 0. Check shared nodes, sources and loads.',
                  )}
                </p>
                {!!boards?.length && (
                  <select
                    aria-label={t('电路板', 'Board')}
                    className={field}
                    value={boards.find((b) => b === board)?.boardId}
                    onChange={(e) => setBoard(e.target.value)}
                  >
                    {boards.map((b) => (
                      <option key={b.boardId} value={b.boardId}>
                        {b.boardName || b.boardId}
                      </option>
                    ))}
                  </select>
                )}
                <input
                  className={field + ' my-2 w-full'}
                  placeholder={t('搜索位号 / 网络', 'Reference / net')}
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                />
                <div className="max-h-44 overflow-auto">
                  {parts?.map((p) => (
                    <button
                      key={p}
                      className="block py-1 text-left font-mono hover:text-[var(--accent)]"
                      onClick={() => {
                        clear();
                        setText((text.trim() + '\n' + p).trim());
                      }}
                    >
                      + {p}
                    </button>
                  ))}
                  {!parts?.length && t('没有匹配项', 'No matches')}
                </div>
              </details>
            )}
          </fieldset>
          <section className={field + ' min-w-0 self-start p-4'}>
            {error ? (
              <pre role="alert" className="whitespace-pre-wrap break-words text-red-500">
                {error}
              </pre>
            ) : plot ? (
              <Scope
                key={channels.join('|')}
                channels={channels}
                cursor={cursor}
                setCursor={setCursor}
                plot={plot}
                mode={mode}
                params={params[mode]}
              />
            ) : (
              <div className="flex h-72 flex-col items-center justify-center gap-3 text-[var(--text-secondary)]">
                <Activity className="size-10" />
                {busy
                  ? t('正在求解电路…', 'Solving…')
                  : t('运行仿真后，在这里查看波形和读数', 'Run to see waveforms and measurements')}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
