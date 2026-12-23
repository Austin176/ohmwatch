// SPDX-License-Identifier: AGPL-3.0-only
import { useRef, useState } from 'react';
import { RotateCw, Trash2, Undo2 } from 'lucide-react';
import { useI18n } from '../../lib/i18n.tsx';
import {
  device,
  library,
  networks,
  removeDevice,
  sample,
  sources,
  terminals,
  type Device,
  type Kind,
  type Point,
  type Sheet,
} from '../../lib/schematic.ts';

const paths: Record<Kind, string> = {
  X: 'M-52 -80H52V80H-52Z',
  R: 'M-60 0H-30l5 -10 10 20 10 -20 10 20 10 -20 10 20 5 -10H60',
  C: 'M-60 0H-6M-6 -22V22M6 -22V22M6 0H60',
  L: 'M-60 0H-32a8 10 0 0 1 16 0 8 10 0 0 1 16 0 8 10 0 0 1 16 0 8 10 0 0 1 16 0H60',
  V: 'M-60 0H-23a23 23 0 1 0 46 0a23 23 0 1 0 -46 0M23 0H60M-11 -5V5M-16 0H-6M10 -5V5',
  I: 'M-60 0H-23a23 23 0 1 0 46 0a23 23 0 1 0 -46 0M23 0H60M-12 0H12l-8 -6m8 6 -8 6',
  D: 'M-60 0H-16V-18L16 0 -16 18V0 M16 -18V18M16 0H60',
  GND: 'M0 -20V0M-20 0H20M-13 7H13M-6 14H6',
  Q: 'M-60 0H-10M-10 -24V24M20 -60V-30L-10 -10M-10 10L20 30V60M8 29L20 30 14 19',
  M: 'M-60 0H-14M-14 -26V26M-6 -26V26M20 -60V-20H-6M20 60V20H-6M20 20V0H-6l8 -5M-6 0l8 5',
  E: 'M-60 -20H-32V-40L40 0 -32 40V-20M40 0H60M-60 20H-32M-24 -20H-14M-19 -25V-15M-24 20H-14',
};
const btn =
  'inline-flex items-center justify-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-1.5 hover:text-[var(--accent)] disabled:opacity-40';
const snap = (x: number) => Math.round(x / 20) * 20;
const clampPoint = (p: Point, height: number) => ({
  x: Math.max(80, Math.min(720, snap(p.x))),
  y: Math.max(80, Math.min(height - 80, snap(p.y))),
});
const tint = ['#14b8a6', '#f59e0b'];
function SourceControls({ part, save, change }: { part: Device; save: () => void; change: (v: string) => void }) {
  const { t } = useI18n();
  const v = part.kind === 'V';
  const unit = v ? 'V' : 'A';
  const values = part.value.split(' ');
  const wave = values[0];
  const labels =
    wave === 'SIN'
      ? [t('偏置', 'Offset'), t('幅值', 'Amplitude'), t('频率 Hz', 'Frequency Hz')]
      : wave === 'PULSE'
        ? [
            t('低电平', 'Low'),
            t('高电平', 'High'),
            t('延迟 s', 'Delay s'),
            t('上升 s', 'Rise s'),
            t('下降 s', 'Fall s'),
            t('脉宽 s', 'Width s'),
            t('周期 s', 'Period s'),
          ]
        : ['DC'];
  return (
    <div className="flex flex-wrap items-end gap-2">
      {['DC', 'SIN', 'PULSE'].map((name, i) => (
        <button
          key={name}
          className={btn + (name === wave ? ' ring-1 text-[var(--accent)]' : '')}
          onClick={() => {
            save();
            change((v ? sources : ['DC 1m 1m', 'SIN 0 1m 1k 1m', 'PULSE 0 1m 0 1u 1u 5m 10m 1m'])[i]);
          }}
        >
          {name}
        </button>
      ))}
      {[...labels, 'AC'].map((label, i) => (
        <label key={i} className="flex flex-col gap-1">
          {label} {i < 2 || label === 'AC' ? unit : ''}
          <input
            className={btn + ' w-20 font-mono'}
            aria-label={part.id + ' ' + label}
            value={values[i + 1] ?? ''}
            onFocus={save}
            onChange={(e) => {
              values[i + 1] = e.target.value.replace(/\s/g, '');
              change(values.join(' '));
            }}
          />
        </label>
      ))}
    </div>
  );
}
export function SchematicCanvas({
  sheet,
  onChange,
  readings,
}: {
  sheet: Sheet;
  onChange: (s: Sheet) => void;
  readings: string[];
}) {
  const { t } = useI18n();
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<{ part: Device; start: Point; before: Sheet } | null>(null);
  const [selected, select] = useState(sheet.parts.find((d) => d.kind === 'R')?.id ?? '');
  const [start, setStart] = useState('');
  const [mouse, setMouse] = useState<Point>();
  const [channel, setChannel] = useState(-1);
  const [history, setHistory] = useState<Sheet[]>([]);
  const [notice, setNotice] = useState('');
  const height = Math.max(420, ...sheet.parts.map((p) => p.y + 80));
  const bound = (p: Point) => clampPoint(p, height);
  const part = sheet.parts.find((d) => d.id === selected);
  const nets = networks(sheet);
  const pins = new Map(sheet.parts.flatMap(terminals).map((p) => [p.id, p]));
  function point(e: { clientX: number; clientY: number }) {
    return new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.current!.getScreenCTM()!.inverse());
  }
  function reset() {
    select('');
    setStart('');
    setChannel(-1);
    setNotice('');
    setMouse(undefined);
  }
  function remember(s: Sheet) {
    setHistory((h) => [...h.slice(-39), s]);
  }
  function commit(next: Sheet) {
    remember(sheet);
    onChange(next);
    reset();
  }
  function update(d: Device) {
    return { ...sheet, parts: sheet.parts.map((p) => (p.id === d.id ? d : p)) };
  }
  function add(k: Kind, position?: Point) {
    let n = 1;
    while (sheet.parts.some((p) => p.id === k + n)) n++;
    const options = Array.from({ length: 24 }, (_, i) => ({
      x: 100 + 120 * (i % 6),
      y: 80 + 80 * Math.floor(i / 6),
    }));
    const at = bound(
      position ??
        options.find((a) => sheet.parts.every((b) => Math.hypot(a.x - b.x, a.y - b.y) > 100)) ?? {
          x: 400,
          y: 200,
        },
    );
    const d = device(k, k + n, at.x, at.y);
    commit({ ...sheet, parts: [...sheet.parts, d] });
    select(d.id);
  }
  function terminal(id: string) {
    if (channel >= 0) {
      if (nets.get(id) === '0') {
        setNotice(t('接地为参考点，请选择信号节点', 'Ground is the reference. Pick a signal.'));
        return;
      }
      commit({ ...sheet, probes: sheet.probes.map((p, i) => (i === channel ? id : p)) });
      return;
    }
    if (!start) {
      select('');
      setStart(id);
      setMouse(pins.get(id));
      return;
    }
    if (start === id || nets.get(id) === nets.get(start)) {
      reset();
      return;
    }
    commit({ ...sheet, wires: [...sheet.wires, [start, id]] });
  }
  function remove() {
    if (part) commit(removeDevice(sheet, part.id));
    else if (selected.startsWith('#'))
      commit({ ...sheet, wires: sheet.wires.filter((_, i) => '#' + i !== selected) });
  }
  const first = pins.get(start);
  return (
    <div
      className="space-y-2"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Escape') reset();
        if (e.target instanceof HTMLInputElement) return;
        if (e.key === 'Delete') remove();
      }}
    >
      <div className="flex flex-wrap gap-1">
        {sheet.origin && (
          <span className="w-full">
            {sheet.origin} · {t('工程副本 · 补齐激励和负载后运行', 'Extract · add sources and loads')}
          </span>
        )}
        {(Object.keys(library) as Kind[])
          .filter((k) => k !== 'X')
          .map((k) => (
            <button
              key={k}
              draggable
              onDragStart={(e) => e.dataTransfer.setData('text/plain', k)}
              onClick={() => add(k)}
              className={btn}
            >
              <b className="text-[var(--accent)]">{k}</b>
              {t(library[k].name[0], library[k].name[1])}
            </button>
          ))}
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <button
          className={btn}
          disabled={!history.length}
          onClick={() => {
            reset();
            onChange(history[history.length - 1]);
            setHistory(history.slice(0, -1));
          }}
        >
          <Undo2 size={14} />
          {t('撤销', 'Undo')}
        </button>
        <button className={btn} onClick={() => commit({ parts: [], wires: [], probes: ['', ''] })}>
          {t('新建', 'New')}
        </button>
        <button className={btn} onClick={() => commit(sample)}>
          {t('RC 示例', 'RC example')}
        </button>
        <span className="ml-auto">{t('示波器 · 对地', 'Scope · GND')}</span>
        {sheet.probes.map((p, i) => (
          <div key={i} className="flex items-center">
            <button
              className={btn}
              aria-pressed={channel === i}
              style={{ borderColor: tint[i], boxShadow: channel === i ? 'inset 0 0 0 1px ' + tint[i] : '' }}
              onClick={() => {
                reset();
                setChannel(channel === i ? -1 : i);
              }}
            >
              <span style={{ color: tint[i] }}>●</span> CH{i + 1} · {nets.get(p) || '—'}
            </button>
            {p && (
              <button
                className="px-1"
                aria-label={t('断开', 'Remove') + ' CH' + (i + 1)}
                onClick={() => commit({ ...sheet, probes: sheet.probes.map((q, j) => (i === j ? '' : q)) })}
              >
                ×
              </button>
            )}
          </div>
        ))}
      </div>
      <div className="max-h-[62vh] overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel)]">
        <svg
          ref={svg}
          viewBox={'0 0 800 ' + height}
          className="block w-full min-w-[580px] touch-none select-none"
          aria-label={t('仿真原理图', 'Simulation schematic')}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            const k = e.dataTransfer.getData('text/plain') as Kind;
            if (k !== 'X' && Object.hasOwn(library, k)) add(k, point(e));
          }}
          onPointerDown={reset}
          onPointerMove={(e) => {
            const d = drag.current;
            if (d) {
              const pos = point(e);
              const next = bound({ x: d.part.x + pos.x - d.start.x, y: d.part.y + pos.y - d.start.y });
              if (next.x !== part?.x || next.y !== part?.y) onChange(update({ ...d.part, ...next }));
            } else if (start) setMouse(point(e));
          }}
          onPointerCancel={() => {
            drag.current = null;
            reset();
          }}
          onPointerUp={(e) => {
            const d = drag.current;
            if (d && d.before !== sheet) remember(d.before);
            drag.current = null;
            if (start) {
              const target = document.elementFromPoint(e.clientX, e.clientY)?.getAttribute('data-pin');
              if (target && target !== start) terminal(target);
            }
          }}
        >
          <defs>
            <pattern id="schDots" width="20" height="20" patternUnits="userSpaceOnUse">
              <circle cx="0" cy="0" r="1.8" fill="var(--text-tertiary)" opacity=".48" />
            </pattern>
          </defs>
          <rect width="800" height={height} fill="url(#schDots)" />
          {sheet.wires.map(([a, b], i) => {
            const u = pins.get(a)!,
              v = pins.get(b)!;
            const bend =
              u.vertical === v.vertical
                ? u.vertical
                  ? 'V' + (v.y + u.y) / 2 + 'H' + v.x + 'V' + v.y
                  : 'H' + (v.x + u.x) / 2 + 'V' + v.y + 'H' + v.x
                : u.vertical
                  ? 'V' + v.y + 'H' + v.x
                  : 'H' + v.x + 'V' + v.y;
            const path = 'M' + u.x + ' ' + u.y + bend;
            const ch = sheet.probes.findIndex((p) => nets.get(p) === nets.get(a));
            return (
              <g
                key={i}
                data-wire={i}
                className="cursor-pointer"
                onPointerDown={(e) => {
                  e.stopPropagation();
                  if (channel >= 0 || start) terminal(a);
                  else {
                    reset();
                    select('#' + i);
                  }
                }}
              >
                <path d={path} stroke="transparent" strokeWidth="16" fill="none" />
                <path
                  d={path}
                  stroke={selected === '#' + i ? 'var(--accent)' : (tint[ch] ?? '#6486a1')}
                  strokeWidth={selected === '#' + i ? 4 : 2.5}
                  fill="none"
                />
              </g>
            );
          })}
          {first && mouse && (
            <path
              d={'M' + first.x + ' ' + first.y + 'H' + mouse.x + 'V' + mouse.y}
              stroke="var(--accent)"
              strokeWidth="2"
              strokeDasharray="6 5"
              fill="none"
              pointerEvents="none"
            />
          )}
          {sheet.parts.map((d) => {
            const vertical = d.turn % 2 === 1;
            const val = ['V', 'I'].includes(d.kind)
              ? d.value
                  .split(' ')
                  .slice(0, d.value.startsWith('DC') ? 2 : 1)
                  .join(' ')
              : d.value;
            return (
              <g
                key={d.id}
                data-device={d.id}
                transform={'translate(' + d.x + ' ' + d.y + ')'}
                className="cursor-grab"
                onPointerDown={(e) => {
                  e.stopPropagation();
                  reset();
                  select(d.id);
                  svg.current!.setPointerCapture(e.pointerId);
                  drag.current = { part: d, start: point(e), before: sheet };
                }}
              >
                <g transform={'rotate(' + 90 * d.turn + ')'}>
                  <rect
                    x="-51"
                    y={['Q', 'M', 'E'].includes(d.kind) ? -44 : -26}
                    width="102"
                    height={['Q', 'M', 'E'].includes(d.kind) ? 88 : 52}
                    rx="9"
                    fill={selected === d.id ? 'var(--accent-soft)' : 'transparent'}
                    stroke={selected === d.id ? 'var(--accent)' : 'none'}
                    strokeDasharray="4 4"
                  />
                  {d.kind === 'X' &&
                    d.labels?.map((_, i) => {
                      const p = terminals({ ...d, turn: 0 })[i];
                      return (
                        <path
                          key={i}
                          d={'M' + (p.x - d.x) + ' ' + (p.y - d.y) + 'H' + (i % 2 ? 52 : -52)}
                          stroke="currentColor"
                        />
                      );
                    })}
                  <path
                    d={paths[d.kind]}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.6"
                    strokeLinejoin="round"
                  />
                </g>
                <text
                  textAnchor="middle"
                  x={vertical ? -54 : 0}
                  y={vertical ? -6 : d.kind === 'GND' ? 34 : -47}
                  fontWeight="600"
                  fontSize="15"
                  fill="currentColor"
                >
                  {d.id}
                </text>
                <text
                  textAnchor="middle"
                  x={vertical ? -54 : 0}
                  y={vertical ? 13 : 46}
                  fontSize="14"
                  fill="var(--text-secondary)"
                >
                  {val.slice(0, 12)}
                </text>
              </g>
            );
          })}
          {[...pins.values()].map((p) => {
            const connected = sheet.wires.some((w) => w.includes(p.id));
            return (
              <circle
                key={p.id}
                data-pin={p.id}
                cx={p.x}
                cy={p.y}
                r={start === p.id ? 9 : 6}
                className="cursor-crosshair hover:stroke-[5]"
                stroke="var(--accent)"
                strokeWidth="2"
                fill={connected ? 'var(--accent)' : 'var(--bg-panel)'}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  e.currentTarget.setPointerCapture(e.pointerId);
                  terminal(p.id);
                }}
              >
                <title>{p.id + ' · ' + nets.get(p.id)}</title>
              </circle>
            );
          })}
          {sheet.probes.map((id, i) => {
            const p = pins.get(id);
            if (!p) return null;
            const same = i === 1 && sheet.probes[0] === id;
            const shift = (p.y < 45 ? 36 : -25) + (same ? (p.y < 65 ? 22 : -22) : 0);
            return (
              <g key={i} pointerEvents="none" transform={'translate(' + p.x + ' ' + p.y + ')'}>
                <path
                  d={'M0 0l' + (p.x > 650 ? -12 : 12) + ' ' + (shift > 0 ? shift - 14 : shift + 5)}
                  fill="none"
                  stroke={tint[i]}
                  strokeWidth="2"
                />
                <text
                  x={p.x > 650 ? -8 : 16}
                  textAnchor={p.x > 650 ? 'end' : 'start'}
                  y={shift}
                  fill={tint[i]}
                  fontSize="15"
                  fontWeight="bold"
                >
                  CH{i + 1} {readings[i]}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {selected && <b>{part?.id ?? t('导线', 'Wire')}</b>}
        {part && (
          <>
            {part.labels && (
              <span className="font-mono">
                {part.labels.map((n, i) => (part.model?.split(/\s+/)[i + 2] ?? i + 1) + ' → ' + n).join(' · ')}
              </span>
            )}
            {(part.kind === 'V' || part.kind === 'I') && (
              <SourceControls
                part={part}
                save={() => remember(sheet)}
                change={(value) => onChange(update({ ...part, value }))}
              />
            )}
            {!['GND', 'D', 'M', 'Q', 'V', 'I', 'X'].includes(part.kind) && (
              <input
                className={btn + ' min-w-24 flex-1 font-mono'}
                aria-label={part.id + ' ' + t('参数', 'value')}
                value={part.value}
                onFocus={() => remember(sheet)}
                onChange={(e) => onChange(update({ ...part, value: e.target.value }))}
              />
            )}
            {part.kind === 'Q' && 'NPN · 1 C / 2 B / 3 E'}
            {part.kind === 'M' && 'NMOS · 1 D / 2 G / 3 S'}
            <button
              className={btn}
              onClick={() => {
                remember(sheet);
                onChange(update({ ...part, turn: (part.turn + 1) % 4 }));
              }}
            >
              <RotateCw size={14} />
              {t('旋转', 'Rotate')}
            </button>
          </>
        )}
        {selected && (
          <button className={btn} onClick={remove}>
            <Trash2 size={14} />
            {t('删除', 'Delete')}
          </button>
        )}
        <span className="text-[var(--text-secondary)]">
          {notice ||
            (channel >= 0
              ? t('点击引脚或导线接入通道', 'Select a pin or wire')
              : start
                ? start + ' → ' + t('选择另一引脚，Esc 取消', 'Pick a pin, Esc cancels')
                : t(
                    '拖入元件，点选两个引脚连线。交叉不相连。',
                    'Drop parts and click two pins. Crossings are not connected.',
                  ))}
        </span>
      </div>
    </div>
  );
}
