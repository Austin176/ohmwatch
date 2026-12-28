// SPDX-License-Identifier: AGPL-3.0-only
import { useI18n } from '../../lib/i18n.tsx';
import { scanRequest, scanConflict } from '../../lib/scanRequest.ts';
import { useEffect, useRef, useState } from 'react';
import type { PowerOnRailNode, ScanRecord } from '../../types/workbench.ts';
import { apiUrl } from '../../lib/api.ts';

type Translator = (zh: string, en: string) => string;
type Trace = {
  peakA?: number;
  recoveryUs?: number | null;
  minMarginMv?: number;
  maxMarginMv?: number;
  pin: string;
  extremeMv: number;
  limitMv: number;
  marginMv: number;
  timeUs: number;
  samples: number[][];
};
type Field = {
  peakC: number;
  riseC: number;
  layer: number;
  xMm: number;
  yMm: number;
  grid: number[][][];
  bounds: number[];
};
type Stage<T> = { status: 'UNKNOWN'; reason: string } | (T & { status: 'SIM_RISK' | 'SIM_PASS' });
type Report = {
  scanId: string;
  reason?: string;
  evidence?: { model: string; inputHash: string };
  dc?: {
    status: string;
    currentA: number;
    lossMw: number;
    viaPeakA: number | null;
    marginMv: number;
    pins: Array<{
      pin: string;
      currentA: number;
      dropMv: number;
      lowMv: number;
      highMv: number;
      minMv: number;
      maxMv: number;
    }>;
  };
  dynamic?: Stage<{ model?: string; currentLimit?: boolean; preErrorMv?: number; up: Trace; down: Trace }>;
  thermal?: Stage<Field>;
};
const style = 'rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-1';
const fmt = (n: number) => n.toFixed(2);

function Wave({ label, r }: { label: string; r: Trace }) {
  const volts = r.samples.map((p) => p[1]);
  const max = Math.max(...volts, r.limitMv) + 3,
    min = Math.min(...volts, r.limitMv) - 3;
  const y = (v: number) => 98 - (94 * (v - min)) / (max - min);
  const end = r.samples[r.samples.length - 1][0];
  return (
    <div className="min-w-0">
      <div>
        {label} · {r.pin} · {fmt(r.extremeMv)} mV @ {r.timeUs.toFixed(3)} µs
      </div>
      <svg className="w-full" viewBox="0 0 360 120" role="img" aria-label={label + ' ' + fmt(r.extremeMv) + ' mV'}>
        <line x2="314" y1={y(r.limitMv)} y2={y(r.limitMv)} stroke="#e46d53" strokeDasharray="4 3" />
        <text x="316" y={y(r.limitMv) + 3} fontSize="10" fill="#e46d53">
          {r.limitMv}
        </text>
        <polyline
          fill="none"
          stroke="var(--accent)"
          strokeWidth="1.7"
          points={r.samples.map(([a, b]) => [(314 * a) / end, y(b)].join(',')).join(' ')}
        />
        <text x="0" y="114" fill="currentColor">
          0 µs
        </text>
        <text x="312" textAnchor="end" y="114" fill="currentColor">
          {fmt(end)} µs
        </text>
      </svg>
      <span className={r.marginMv < 0 ? 'text-red-500' : ''}>Δ {fmt(r.marginMv)} mV</span>
    </div>
  );
}

function Heat({ field, t }: { field: Field; t: Translator }) {
  const [layer, setLayer] = useState(field.layer - 1);
  const grid = field.grid[layer],
    min = Math.min(...grid.flat()),
    max = Math.max(...grid.flat());
  const [x, y, u, v] = field.bounds;
  const [point, setPoint] = useState('');
  return (
    <>
      <div className="flex items-center gap-2 flex-wrap">
        <select
          aria-label={t('铜层', 'Layer')}
          className={style}
          value={layer}
          onChange={(e) => {
            setLayer(+e.target.value);
            setPoint('');
          }}
        >
          {field.grid.map((_, i) => (
            <option key={i} value={i}>
              L{i + 1}
            </option>
          ))}
        </select>
        <span>{fmt(min)} °C</span>
        <span
          className="h-2 w-20 rounded"
          style={{ background: 'linear-gradient(to right,hsl(225,80%,50%),hsl(113,80%,50%),hsl(0,80%,50%))' }}
        />
        <span>{fmt(max)} °C</span>
      </div>
      <svg
        className="my-2 w-full max-h-72"
        viewBox={'0 0 ' + grid[0].length + ' ' + grid.length}
        role="img"
        aria-label={t('所选层温度分布', 'Layer temperature')}
        shapeRendering="crispEdges"
      >
        {grid.map((row, j) =>
          row.map((c, i) => {
            const label =
              fmt(x + ((i + 0.5) * (u - x)) / row.length) +
              ', ' +
              fmt(y + ((j + 0.5) * (v - y)) / grid.length) +
              ' mm · ' +
              fmt(c) +
              ' °C';
            return (
              <rect
                key={j + '-' + i}
                x={i}
                y={grid.length - j - 1}
                width={1}
                height={1}
                onPointerEnter={() => setPoint(label)}
                fill={'hsl(' + (225 - (225 * (c - min)) / Math.max(0.01, max - min)) + ',80%,50%)'}
              >
                <title>{label}</title>
              </rect>
            );
          }),
        )}
      </svg>
      <div>{point || t('悬停查看坐标和温度', 'Hover to inspect coordinates and temperature')}</div>
      <div>
        {t('全板模型峰值', 'Model peak')} L{field.layer} · {fmt(field.xMm)}, {fmt(field.yMm)} mm · {fmt(field.peakC)} °C
        · Δ {fmt(field.riseC)} °C
      </div>
    </>
  );
}

export function PdnLab({
  projectPath,
  scan,
  rails,
  initialConditions,
  onReading,
  t,
}: {
  projectPath: string;
  scan: ScanRecord;
  rails: PowerOnRailNode[];
  initialConditions?:object;
  onReading?:(text:string)=>void;
  t: Translator;
}) {
  const { locale } = useI18n();
  const snap = scan.snapshot;
  const options = [...new Set(snap?.pcbPads?.map((p) => p.net).filter(Boolean))].sort();
  const layers = snap?.pcbStackup?.layerCount ?? snap?.pcbRouting?.copperLayerCount ?? 0;
  const template = (net: string) => {
    const v = rails.find((a) => a.net === net)?.voltageV;
    return JSON.stringify(
      {
        net,
        sources: [],
        sense: null,
        platedPads: [],
        loadsA: {},
        limitsMv: {},
        supplyMv: v ? Math.round(v * 1000) : null,
        accuracyPct: null,
        returnMohm: null,
        copperC: 70,
        zMm: Array.from({ length: layers }, (_, i) => (i ? null : 0)),
        copperUm: Array(layers).fill(null),
        platingUm: null,
        meshMm: 0.1,
        dynamic: {
          fraction: 0.5,
          slewAUs: 10,
          delayUs: 0.5,
          sourceUf: null,
          loadUf: null,
          pathNh: null,
          localNh: null,
          sourceEsrMohm: null,
          loadEsrMohm: null,
          inductorNh: null,
          vinMv: null,
        },
        thermal: { ambientC: 40, h: 10, limitC: null, heatSources: [] },
      },
      null,
      2,
    );
  };
  const [draft, setDraft] = useState(() =>
    initialConditions?JSON.stringify(initialConditions,null,2):template(rails.find((r) => options.includes(r.net))?.net ?? options[0] ?? ''),
  );
  const [report, setReport] = useState<Report>();
  const [error, setError] = useState('');
  const [waiting, setWaiting] = useState(false);
  const task = useRef<AbortController | null>(null);
  useEffect(() => () => task.current?.abort(), []);
  let settings: Record<string, Record<string, unknown>> | undefined;
  let net = '';
  try {
    const obj = JSON.parse(draft);
    if (typeof obj?.net === 'string') {
      settings = obj;
      net = obj.net;
    }
  } catch {
    /* Allow incomplete edits. */
  }
  useEffect(()=>{
    const d=report?.dynamic;
    onReading?.(d&&d.status!=='UNKNOWN'?d.up.pin+' '+fmt(d.up.extremeMv)+' mV':'');
  },[report,onReading]);
  const closed = !!settings?.dynamic && Object.hasOwn(settings.dynamic, 'controller');
  const pins = snap?.pcbPads?.filter((p) => p.net === net).map((p) => p.designator + '.' + p.pinNumber) ?? [];
  function change(value: string) {
    task.current?.abort();
    setReport(undefined);
    setError('');
    setDraft(value);
  }
  async function run() {
    const ctrl = new AbortController();
    task.current = ctrl;
    setWaiting(true);
    setError('');
    setReport(undefined);
    try {
      const conditions = JSON.parse(draft);
      const resp = await fetch(apiUrl('/api/power-on/pdn'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: ctrl.signal,
        body: JSON.stringify({ ...scanRequest(projectPath, scan), conditions }),
      });
      const r = await resp.json();
      if (!resp.ok || r.scanId !== scan.scanId || r.sourceHash !== scan.sourceHash) {
        throw Error(scanConflict(locale, resp.status, r.errorCode) || r.error || t('扫描已更新', 'Scan changed'));
      }
      if (!ctrl.signal.aborted) setReport(r);
    } catch (e) {
      if (!ctrl.signal.aborted) setError(String(e));
    } finally {
      if (task.current === ctrl) setWaiting(false);
    }
  }
  const dc = report?.dc,
    dyn = report?.dynamic,
    heat = report?.thermal;
  return (
    <section className="flex-1 min-w-0 overflow-auto p-4 text-xs leading-5 text-[var(--text-primary)]">
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <strong className="text-sm">{t('电源完整性 · 工况筛查', 'Power integrity · scenario screening')}</strong>
        <select
          className={style}
          aria-label={t('选择电源网络', 'Rail')}
          disabled={waiting}
          value={net ?? ''}
          onChange={(e) => change(template(e.target.value))}
        >
          {options.map((n) => (
            <option key={n}>{n}</option>
          ))}
        </select>
        <button
          className="rounded bg-[var(--accent)] px-3 py-1 text-white"
          onClick={waiting ? () => task.current?.abort() : run}
        >
          {waiting ? t('取消计算', 'Cancel') : t('运行仿真', 'Simulate')}
        </button>
        <label className={style}>
          {t('导入工况', 'Import JSON')}
          <input
            type="file"
            className="sr-only"
            disabled={waiting}
            accept=".json"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file && file.size <= 65536) change(await file.text());
              else if (file) setError('Max 64 KB');
            }}
          />
        </label>
        {report && (
          <a
            className={style}
            download="pdn-review.json"
            href={
              'data:application/json;charset=utf-8,' +
              encodeURIComponent(JSON.stringify({ conditions: JSON.parse(draft), report }))
            }
          >
            {t('导出结果', 'Export')}
          </a>
        )}
      </div>
      <div className="grid gap-4" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,340px),1fr))' }}>
        <div>
          <p>
            {t(
              '选择网络会重置工况。圆形金属化通孔焊盘需列入 platedPads。每个负载填电流 A 和允许电压 [下限, 上限] mV。层中心深度用 mm，铜厚用 µm。',
              'Changing rails resets inputs. Confirm round PTHs in platedPads. Use A per load, [min,max] mV per pin, layer depths in mm and copper in µm.',
            )}
          </p>
          <details className="my-2">
            <summary className="cursor-pointer">
              {t('焊盘与填写示例', 'Pads & example')} · {pins.length}
            </summary>
            <p className="break-words font-mono">{pins.join(' · ')}</p>
            <pre className="whitespace-pre-wrap">
              {JSON.stringify(
                {
                  sources: ['L1.2'],
                  loadsA: { 'U1.1': 1 },
                  limitsMv: { 'U1.1': [720, 880] },
                  heatSources: [{ ref: 'U1', watts: 2, sideMm: 10 }],
                },
                null,
                1,
              )}
            </pre>
          </details>
          {settings?.dynamic && typeof settings.dynamic === 'object' && !Array.isArray(settings.dynamic) && (
            <>
              <label className="mb-2 flex flex-wrap items-center gap-2">
                {t('稳压模型', 'Regulator model')}
                <select
                  className={style}
                  disabled={waiting}
                  value={closed ? 'closed' : 'delay'}
                  onChange={(e) => {
                    const dynamic = { ...settings.dynamic };
                    if (e.target.value === 'closed') {
                      delete dynamic.delayUs;
                      dynamic.controller = {
                        type: 'cot-psm',
                        kpAPerMv: 0.1,
                        kiAPerMvUs: 0.024,
                        peakA: 7.7,
                        valleyA: 6.5,
                        highMohm: 11,
                        lowMohm: 10.5,
                        dcrMohm: 5.8,
                        frequencyMHz: 2.4,
                        latencyNs: 30,
                        stepNs: 2,
                        bandMv: 8,
                        recoverUs: 20,
                        phase: 0,
                        steps: 1,
                        pauseUs: 8,
                      };
                    } else {
                      delete dynamic.controller;
                      dynamic.delayUs = 0.5;
                    }
                    change(JSON.stringify({ ...settings, dynamic }, null, 2));
                  }}
                >
                  <option value="delay">{t('延迟电流', 'Delayed current')}</option>
                  <option value="closed">{t('闭环开关 · 恒导通时间', 'Closed loop · constant on-time')}</option>
                </select>
              </label>
              {closed && (
                <p className="mb-2">
                  {t(
                    '行为模型，默认控制参数为假设。请填写 sense 采样焊盘，按实际器件核对 controller 参数。切换模型会重置控制参数。',
                    'Behavioral model with assumed parameters. Set sense and check controller values. Switching modes resets them.',
                  )}
                </p>
              )}
            </>
          )}
          <fieldset disabled={waiting} className="mb-3 grid grid-cols-2 gap-2">
            {[
              ['dynamic', 'fraction', t('负载变化比例', 'Step fraction')],
              ...(closed
                ? [
                    ['controller', 'steps', t('加载和卸载段数', 'Load and unload steps')],
                    ['controller', 'pauseUs', t('段间停留 µs', 'Hold µs')],
                    ['controller', 'latencyNs', t('比较器延迟 ns', 'Comparator delay ns')],
                    ['controller', 'kpAPerMv', t('比例增益 A/mV', 'Kp A/mV')],
                    ['controller', 'kiAPerMvUs', t('积分增益 A/(mV·µs)', 'Ki A/(mV·µs)')],
                  ]
                : [['dynamic', 'delayUs', t('响应延迟 µs', 'Delay µs')]]),
              ['dynamic', 'slewAUs', t('负载斜率 A/µs', 'Slew A/µs')],
              ['dynamic', 'loadUf', t('负载侧有效电容 µF', 'Load bank µF')],
              ['thermal', 'ambientC', t('环境温度 °C', 'Ambient °C')],
              ['thermal', 'h', t('双面散热系数 W/(m²·K)', 'Surface h W/(m²·K)')],
            ].map(([section, k, label]) => {
              const nested = section === 'controller';
              const group = (nested ? settings?.dynamic?.controller : settings?.[section]) as
                | Record<string, unknown>
                | undefined;
              if (!group || typeof group !== 'object' || Array.isArray(group)) return null;
              const value = group[k];
              return (
                <label key={k}>
                  {label}
                  <input
                    className={style + ' block w-full font-mono'}
                    type="number"
                    step="any"
                    value={typeof value === 'number' ? value : ''}
                    onChange={(e) =>
                      change(
                        JSON.stringify(
                          {
                            ...settings,
                            ...(nested
                              ? {
                                  dynamic: {
                                    ...settings?.dynamic,
                                    controller: {
                                      ...group,
                                      [k]: e.target.value === '' ? null : e.target.valueAsNumber,
                                    },
                                  },
                                }
                              : {
                                  [section]: { ...group, [k]: e.target.value === '' ? null : e.target.valueAsNumber },
                                }),
                          },
                          null,
                          2,
                        ),
                      )
                    }
                  />
                </label>
              );
            })}
          </fieldset>
          <textarea
            spellCheck={false}
            disabled={waiting}
            aria-label={t('独立仿真工况 JSON', 'Simulation conditions JSON')}
            className={style + ' w-full font-mono'}
            style={{ height: '48vh' }}
            value={draft}
            onChange={(e) => change(e.target.value)}
          />
        </div>
        <div className="space-y-3 min-w-0">
          <p>
            {t(
              '独立工况，仅使用本次扫描的 PCB 几何。回流用输入电阻近似，动态采用所选稳压模型，温升只计所选网络铜损与手填热源，矩形板忽略圆角。结果不改变审核或实测状态。',
              'Independent scenario using scanned PCB geometry, a lumped return, selected regulator response and selected rail losses plus entered heat sources. Rounded corners ignored. No change to audit or measurement status.',
            )}
          </p>
          <p role="status">
            {waiting
              ? t('正在求解多层铜箔和工况…', 'Solving…')
              : error || report?.reason
                ? 'UNKNOWN · ' + (error || report?.reason)
                : (report?.evidence?.model ??
                  t('请导入工况，或填写下方 JSON 的空值。', 'Import conditions or complete the JSON fields.'))}
          </p>
          {dc && (
            <div className={style}>
              <strong>
                {t('直流压降', 'DC drop')} · {dc.status}
              </strong>
              <p>
                {fmt(dc.currentA)} A · {fmt(dc.lossMw)} mW · {t('最小余量', 'Margin')} {fmt(dc.marginMv)} mV
              </p>
              <div className="max-h-44 overflow-auto">
                <table className="w-full text-right font-mono">
                  <thead>
                    <tr>
                      <th>{t('焊盘', 'Pin')}</th>
                      <th>A</th>
                      <th>Δ mV</th>
                      <th>min mV</th>
                      <th>max mV</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dc.pins.map((p) => (
                      <tr key={p.pin} className={p.lowMv < p.minMv || p.highMv > p.maxMv ? 'text-red-500' : ''}>
                        <td>{p.pin}</td>
                        <td>{p.currentA.toFixed(3)}</td>
                        <td>{fmt(p.dropMv)}</td>
                        <td>{fmt(p.lowMv)}</td>
                        <td>{fmt(p.highMv)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
          {dyn && (
            <div className={style}>
              <strong>
                {t('负载阶跃', 'Load step')} · {dyn.status}
              </strong>
              {dyn.status === 'UNKNOWN' ? (
                <p>{dyn.reason}</p>
              ) : (
                <>
                  {dyn.model && (
                    <div>
                      <p>
                        {t('闭环行为模型 · 初稳最大偏差', 'Behavioral loop · pre-step error')} {fmt(dyn.preErrorMv!)} mV
                        · {dyn.currentLimit ? t('触发限流', 'Current limit hit') : t('未触发限流', 'No current limit')}
                      </p>
                      {[dyn.up, dyn.down].map((r, i) => (
                        <p key={i}>
                          {i ? t('卸载', 'Unload') : t('加载', 'Load')} · {t('峰值', 'Peak')} {fmt(r.peakA!)} A ·{' '}
                          {t('恢复', 'Settled')}{' '}
                          {r.recoveryUs == null ? t('观察窗内未恢复', 'Not settled') : fmt(r.recoveryUs) + ' µs'} ·{' '}
                          {t('下/上限余量', 'Low/high headroom')} {fmt(r.minMarginMv!)} / {fmt(r.maxMarginMv!)} mV
                        </p>
                      ))}
                    </div>
                  )}
                  <div className="grid grid-cols-2 gap-2">
                    <Wave label={t('加载', 'Rise')} r={dyn.up} />
                    <Wave label={t('卸载', 'Fall')} r={dyn.down} />
                  </div>
                </>
              )}
            </div>
          )}
          {heat && (
            <div className={style}>
              <strong>
                {t('板温估算', 'Board temperature')} · {heat.status}
              </strong>
              {heat.status === 'UNKNOWN' ? <p>{heat.reason}</p> : <Heat field={heat} t={t} />}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
