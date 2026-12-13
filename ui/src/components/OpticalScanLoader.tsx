import { useI18n } from '../lib/i18n.tsx';
import { LiquidGlass } from './LiquidGlass.tsx';

interface OpticalScanLoaderProps {
  boardName?: string;
}

export function OpticalScanLoader({ boardName }: OpticalScanLoaderProps) {
  const { t } = useI18n();

  return (
    <div className="animate-view-enter flex h-full flex-col items-center justify-center p-6">
      <LiquidGlass
        radius={28}
        bezel={24}
        refraction={22}
        chromatic={3.5}
        blur={22}
        variant="floating"
        className="flex w-full max-w-xl flex-col items-center p-8 text-center"
      >
        {/* Live Optical PCB Scanner Aperture */}
        <div className="pcb-holo-card relative mb-6 flex h-36 w-full max-w-sm items-center justify-center overflow-hidden rounded-2xl border border-sky-500/20 dark:border-sky-400/25">
          <svg viewBox="0 0 320 140" className="h-full w-full opacity-90">
            <g fill="none" style={{ stroke: 'var(--pcb-trace-a)' }} strokeOpacity="0.55" strokeWidth="1.2">
              <path d="M 24 38 H 84 L 106 60 H 134" />
              <path d="M 24 98 H 88 L 110 76 H 134" />
              <path d="M 186 56 H 222 L 244 34 H 296" />
              <path d="M 186 84 H 226 L 248 106 H 296" />
              <rect
                x="134"
                y="42"
                width="52"
                height="56"
                rx="6"
                style={{ fill: 'var(--pcb-chip-start)', stroke: 'var(--pcb-trace-a)' }}
              />
              <circle cx="24" cy="38" r="3" fill="#D97706" />
              <circle cx="24" cy="98" r="3" fill="#D97706" />
              <circle cx="296" cy="34" r="3" fill="#10B981" />
              <circle cx="296" cy="106" r="3" fill="#10B981" />
            </g>
            {/* Pulsing oscilloscope trace */}
            <path
              d="M 10 70 L 70 70 L 82 46 L 94 94 L 106 70 L 214 70 L 226 42 L 238 96 L 250 70 L 310 70"
              fill="none"
              style={{ stroke: 'var(--pcb-trace-a)' }}
              strokeWidth="1.8"
              strokeDasharray="60 320"
              className="pcb-signal-pulse"
            />
          </svg>
          <div className="holo-laser-line pointer-events-none absolute inset-x-0 top-0 h-14" />
          <div className="absolute right-2.5 bottom-2 rounded-md border border-sky-500/30 bg-white/85 px-2 py-0.5 font-mono text-[9.5px] font-medium text-sky-700 shadow-xs backdrop-blur-md dark:border-sky-400/30 dark:bg-slate-950/80 dark:text-sky-300">
            SCANNING NETLIST V2
          </div>
        </div>

        <h2 className="text-base font-semibold tracking-tight text-[var(--text-primary)]">
          {boardName
            ? t(`正在对 ${boardName} 执行只读硬件体检...`, `Auditing ${boardName} in Read-Only Sandbox...`)
            : t('正在启动本地引擎执行只读硬件体检...', 'Running Local Read-Only Hardware Audit...')}
        </h2>
        <p className="mt-1.5 max-w-md text-xs text-[var(--text-secondary)]">
          {t(
            '正在通过嘉立创 EDA 专业版提取完整原理图网表、器件参数、原生 ERC/DRC 并比对内置芯片手册库',
            'Extracting schematic netlist, component metadata, and native EasyEDA Pro ERC/DRC against verified datasheet rules',
          )}
        </p>

        <div className="mt-5 flex flex-wrap items-center justify-center gap-2 font-mono text-[10px] text-[var(--text-tertiary)]">
          <span className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1">
            01 · SHA-256 ISOLATION
          </span>
          <span className="rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-[var(--accent)]">
            02 · LCEDA-PRO NETLIST
          </span>
          <span className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1">
            03 · DETERMINISTIC RULES
          </span>
        </div>
      </LiquidGlass>
    </div>
  );
}
