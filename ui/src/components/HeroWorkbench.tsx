import React, { useEffect, useState } from 'react';
import { ArrowRight, Bot, Copy, Cpu, FolderOpen, ShieldCheck, Sparkles, Upload, Zap } from 'lucide-react';
import { apiUrl, isTauriEnv } from '../lib/api.ts';
import { useI18n } from '../lib/i18n.tsx';
import type { ExampleItem } from '../types/workbench.ts';
import { LiquidGlass } from './LiquidGlass.tsx';
import { handleSpotlightMove } from './LiquidGlassFilters.tsx';

interface HeroWorkbenchProps {
  examples: ExampleItem[];
  recentProjects: string[];
  onNativeBrowse: (directory: boolean) => void;
  onOpenManualPath: () => void;
  onTryDemo: () => void;
  onSelectProjectPath: (path: string) => void;
  onNotify?: (msg: string) => void;
}

const FALLBACK_MCP_CONFIG = {
  mcpServers: {
    ohmwatch: {
      command: 'node',
      args: ['<path-to-ohmwatch>/src/index.ts', 'mcp'],
    },
  },
};

export function HeroWorkbench({
  examples,
  recentProjects,
  onNativeBrowse,
  onOpenManualPath,
  onTryDemo,
  onSelectProjectPath,
  onNotify,
}: HeroWorkbenchProps) {
  const { t } = useI18n();
  const [tilt, setTilt] = useState({ rx: 4, ry: -6 });
  const [mcpConfigJson, setMcpConfigJson] = useState<string>(() => JSON.stringify(FALLBACK_MCP_CONFIG, null, 2));
  const [mcpToolCount, setMcpToolCount] = useState<number>(18);
  const [appVersion, setAppVersion] = useState<string>('1.1.0');

  useEffect(() => {
    let active = true;
    fetch(apiUrl('/api/health'))
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!active || !data) return;
        if (data.mcpConfig) setMcpConfigJson(JSON.stringify(data.mcpConfig, null, 2));
        if (typeof data.mcpToolCount === 'number' && data.mcpToolCount > 0) setMcpToolCount(data.mcpToolCount);
        if (typeof data.version === 'string' && data.version.trim()) setAppVersion(data.version.trim());
      })
      .catch(() => {
        // Keep safe fallback config snippet when health probe is unavailable
      });
    return () => {
      active = false;
    };
  }, []);

  const copyText = async (text: string, msg: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    onNotify?.(msg);
  };

  const handleCopyMcpConfig = () => {
    void copyText(
      mcpConfigJson,
      t(
        '已复制 MCP 配置 JSON，粘贴到 Antigravity / Claude Code / Codex / Cursor 即可接入',
        'Copied MCP config JSON — paste into Antigravity / Claude Code / Codex / Cursor',
      ),
    );
  };

  const handleCopyAiStarterPrompt = () => {
    const prompt = t(
      '请用 OhmWatch MCP 工具以只读模式审查我的电路板（不要修改源工程）：先运行 ohmwatch_scan 拿到基线与盲区，用 ohmwatch_datasheet_gaps 检查未收录芯片并查阅真实原厂 PDF（严禁猜参数），最后所有新增结论必须过 ohmwatch_verify_candidates 测谎仪后输出整改清单。',
      'Use OhmWatch MCP tools in read-only mode to audit my EasyEDA Pro board (do NOT modify source files): start with ohmwatch_scan for baseline & blindspots, check ohmwatch_datasheet_gaps against official PDFs (never guess specs), and verify every new finding with ohmwatch_verify_candidates before reporting.',
    );
    void copyText(
      prompt,
      t(
        '已复制给强 AI 的开场审查指令，直接发给你的 AI 助手并附上工程路径即可',
        'Copied starter AI audit prompt — paste it to your AI agent with your project path',
      ),
    );
  };

  const handleStageMove = (e: React.MouseEvent<HTMLDivElement>) => {
    handleSpotlightMove(e);
    const rect = e.currentTarget.getBoundingClientRect();
    const nx = (e.clientX - rect.left) / rect.width - 0.5;
    const ny = (e.clientY - rect.top) / rect.height - 0.5;
    setTilt({ rx: -ny * 13, ry: nx * 15 });
  };

  const handleStageLeave = () => {
    setTilt({ rx: 4, ry: -6 });
  };

  return (
    <div className="animate-view-enter mx-auto flex min-h-full w-full max-w-5xl flex-col justify-center gap-6 py-4">
      {/* Main Studio Stage: Split Editorial + 3D Holographic PCB Artifact */}
      <LiquidGlass
        radius={28}
        bezel={28}
        refraction={24}
        chromatic={4}
        blur={22}
        variant="floating"
        onMouseMove={handleStageMove}
        onMouseLeave={handleStageLeave}
        className="spotlight-card relative overflow-hidden p-7 @xl:p-9"
      >
        <div className="relative z-10 grid grid-cols-1 items-center gap-8 @2xl:grid-cols-12">
          {/* Left Column: Editorial Headline + Glass Action Dock */}
          <div className="space-y-5 @2xl:col-span-7">
            <div className="inline-flex items-center gap-2 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-1 text-[11px] font-medium text-[var(--accent)]">
              <span className="relative flex h-2 w-2">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--accent)] opacity-60" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-[var(--accent)]" />
              </span>
              <span className="font-mono tracking-tight">
                {`OFFLINE HARDWARE VERIFICATION · v${appVersion}`}
              </span>
            </div>

            <div className="space-y-2.5">
              <h1 className="hero-metallic-title text-2xl leading-[1.15] font-bold tracking-[-0.03em] @lg:text-[32px]">
                {t(
                  '上电打样前，给电路板做一次光学级硬件体检',
                  'Optical-Grade Pre-Fabrication Audit for EasyEDA Pro',
                )}
              </h1>
              <p className="max-w-xl text-[13px] leading-relaxed text-[var(--text-secondary)]">
                {t(
                  '100% 本地离线、无需 API Key、零改动只读检查。直连嘉立创 EDA 专业版网表与原生 DRC，在投板前精准拦截跨压烧板、极性反接、电容耐压不足与 PCB 走线隐患。',
                  '100% local & offline, zero API key required, zero-mutation read-only audit. Inspects native EasyEDA Pro netlists & DRC to catch overvoltage, polarity faults, and PCB risks before fabrication.',
                )}
              </p>
            </div>

            {/* Precision Capability Chips */}
            <div className="flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-[var(--text-secondary)]">
              <span className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1">
                <ShieldCheck className="h-3.5 w-3.5 text-[var(--ok)]" />
                {t('零改动只读隔离', 'Zero-Mutation Isolation')}
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1">
                <Cpu className="h-3.5 w-3.5 text-[var(--accent)]" />
                .epro2 · .eprj3 · Gerber · .zip
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1">
                <Zap className="h-3.5 w-3.5 text-[var(--warn)]" />
                {t('器件级一键定位', '1-Click EDA Locate')}
              </span>
            </div>

            {/* Primary CTA Dock */}
            <div className="flex flex-wrap items-center gap-3 pt-1">
              {isTauriEnv() ? (
                <>
                  <button
                    onClick={() => onNativeBrowse(false)}
                    className="liquid-cta-primary fluent-press inline-flex items-center gap-2 rounded-2xl px-5 py-3 text-xs font-semibold text-white"
                  >
                    <Upload className="h-4 w-4" />
                    <span>{t('选择电路板文件 (.epro2)', 'Select Board File (.epro2)')}</span>
                  </button>
                  <button
                    onClick={() => onNativeBrowse(true)}
                    className="liquid-glass-pill fluent-press inline-flex items-center gap-2 rounded-2xl px-4 py-3 text-xs font-medium text-[var(--text-primary)] hover:text-[var(--accent)]"
                  >
                    <FolderOpen className="h-4 w-4 text-[var(--accent)]" />
                    <span>{t('选择工程文件夹', 'Open Project Folder')}</span>
                  </button>
                </>
              ) : (
                <button
                  onClick={onOpenManualPath}
                  className="liquid-cta-primary fluent-press inline-flex items-center gap-2 rounded-2xl px-5 py-3 text-xs font-semibold text-white"
                >
                  <FolderOpen className="h-4 w-4" />
                  <span>{t('选择或粘贴电路板路径', 'Select or Paste Board Path')}</span>
                </button>
              )}

              {examples.length > 0 && (
                <button
                  onClick={onTryDemo}
                  className="fluent-press group inline-flex items-center gap-1.5 rounded-xl px-2.5 py-2 text-xs font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  <span>{t('一键体验演示板', 'Try Demo Board')}</span>
                  <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
                </button>
              )}
            </div>

            <p className="text-[11px] text-[var(--text-tertiary)]">
              {t(
                '拖拽提示：在嘉立创 EDA 专业版「文件 → 导出 → 工程 (.epro2)」后，直接把文件拖入任意窗口区域即可开扫。',
                'Drag & Drop: Export Project (.epro2) from EasyEDA Pro and drop it anywhere on this window.',
              )}
            </p>
          </div>

          {/* Right Column: Interactive 3D Holographic PCB Inspection Artifact */}
          <div
            className="relative flex items-center justify-center @2xl:col-span-5"
            style={{ perspective: '1100px' }}
          >
            <div
              className="pcb-holo-card relative aspect-[4/3] w-full max-w-[360px] overflow-hidden rounded-2xl border border-slate-900/10 p-4 transition-transform duration-300 ease-out dark:border-white/15"
              style={{
                transform: `rotateX(${tilt.rx}deg) rotateY(${tilt.ry}deg)`,
                transformStyle: 'preserve-3d',
              }}
            >
              {/* Luminous internal PCB substrate */}
              <svg viewBox="0 0 360 270" className="h-full w-full">
                <defs>
                  <linearGradient id="holo-trace" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" style={{ stopColor: 'var(--pcb-trace-a)', stopOpacity: 0.95 }} />
                    <stop offset="50%" style={{ stopColor: 'var(--pcb-trace-b)', stopOpacity: 0.85 }} />
                    <stop offset="100%" style={{ stopColor: 'var(--pcb-trace-c)', stopOpacity: 0.95 }} />
                  </linearGradient>
                  <linearGradient id="chip-body" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" style={{ stopColor: 'var(--pcb-chip-start)' }} />
                    <stop offset="100%" style={{ stopColor: 'var(--pcb-chip-end)' }} />
                  </linearGradient>
                  <radialGradient id="pad-gold" cx="50%" cy="50%" r="50%">
                    <stop offset="0%" stopColor="#FDE68A" />
                    <stop offset="100%" stopColor="#D97706" />
                  </radialGradient>
                </defs>

                {/* PCB Corner Mounting Holes */}
                <g fill="none" stroke="url(#pad-gold)" strokeWidth="2.5" opacity="0.78">
                  <circle cx="20" cy="20" r="6" />
                  <circle cx="340" cy="20" r="6" />
                  <circle cx="20" cy="250" r="6" />
                  <circle cx="340" cy="250" r="6" />
                </g>

                {/* 45-degree Copper Signal Traces */}
                <g fill="none" stroke="url(#holo-trace)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" opacity="0.88">
                  <path d="M 48 64 H 104 L 128 88 H 144" />
                  <path d="M 48 78 H 96 L 122 104 H 144" />
                  <path d="M 48 192 H 102 L 128 166 H 144" />
                  <path d="M 216 96 H 256 L 284 68 H 316" />
                  <path d="M 216 114 H 264 L 292 86 H 316" />
                  <path d="M 216 168 H 254 L 286 200 H 316" />
                  <path d="M 164 176 V 214 L 146 232 H 84" />
                  <path d="M 196 176 V 214 L 214 232 H 276" />
                </g>

                {/* Animated signal pulse traveling into MCU */}
                <path
                  d="M 48 64 H 104 L 128 88 H 144"
                  fill="none"
                  style={{ stroke: 'var(--pcb-pulse-a)' }}
                  strokeWidth="2.5"
                  strokeDasharray="18 140"
                  className="pcb-signal-pulse"
                />
                <path
                  d="M 216 168 H 254 L 286 200 H 316"
                  fill="none"
                  style={{ stroke: 'var(--pcb-pulse-b)' }}
                  strokeWidth="2.5"
                  strokeDasharray="20 140"
                  className="pcb-signal-pulse-slow"
                />

                {/* Gold Vias & SMD Decoupling Capacitors */}
                <g fill="url(#pad-gold)">
                  <circle cx="48" cy="64" r="3.5" />
                  <circle cx="48" cy="78" r="3.5" />
                  <circle cx="48" cy="192" r="3.5" />
                  <circle cx="316" cy="68" r="3.5" />
                  <circle cx="316" cy="86" r="3.5" />
                  <circle cx="316" cy="200" r="3.5" />
                  <circle cx="84" cy="232" r="3.5" />
                  <circle cx="276" cy="232" r="3.5" />
                </g>

                {/* QFN-48 Center MCU Package */}
                <g transform="translate(140, 88)">
                  {/* Metallic QFN Pins */}
                  {[12, 24, 36, 48, 60, 72].map((offset) => (
                    <React.Fragment key={offset}>
                      <rect x="-7" y={offset} width="7" height="4" rx="1" fill="#D97706" opacity="0.88" />
                      <rect x="80" y={offset} width="7" height="4" rx="1" fill="#D97706" opacity="0.88" />
                      <rect x={offset} y="-7" width="4" height="7" rx="1" fill="#D97706" opacity="0.88" />
                      <rect x={offset} y="88" width="4" height="7" rx="1" fill="#D97706" opacity="0.88" />
                    </React.Fragment>
                  ))}
                  <rect
                    x="0"
                    y="0"
                    width="80"
                    height="88"
                    rx="7"
                    fill="url(#chip-body)"
                    style={{ stroke: 'var(--pcb-chip-stroke)' }}
                    strokeWidth="1.2"
                  />
                  {/* Pin-1 Laser Dot */}
                  <circle cx="11" cy="11" r="2.6" style={{ fill: 'var(--pcb-chip-sub)' }} />
                  <text
                    x="40"
                    y="42"
                    textAnchor="middle"
                    style={{ fill: 'var(--pcb-chip-text)' }}
                    fontSize="9"
                    fontWeight="700"
                    fontFamily="JetBrains Mono, Consolas, monospace"
                    letterSpacing="0.08em"
                  >
                    U1 · MCU
                  </text>
                  <text
                    x="40"
                    y="56"
                    textAnchor="middle"
                    style={{ fill: 'var(--pcb-chip-sub)' }}
                    fontSize="7"
                    fontFamily="JetBrains Mono, Consolas, monospace"
                  >
                    3.3V RAIL
                  </text>
                </g>
              </svg>

              {/* Sweeping Optical Laser Scan Beam inside the 3D PCB card */}
              <div className="holo-laser-line pointer-events-none absolute inset-x-0 top-0 h-16" />

              {/* Floating Optical Telemetry Badges (Porcelain Frost in Light / Obsidian in Dark) */}
              <div className="pointer-events-none absolute top-3 left-3 flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-white/85 px-2 py-0.5 font-mono text-[9.5px] font-semibold text-emerald-700 shadow-xs backdrop-blur-md dark:border-emerald-400/30 dark:bg-slate-950/75 dark:text-emerald-300">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400" />
                ERC / DRC GUARD
              </div>
              <div className="pointer-events-none absolute right-3 bottom-3 rounded-lg border border-sky-500/30 bg-white/85 px-2 py-0.5 font-mono text-[9.5px] font-medium text-sky-700 shadow-xs backdrop-blur-md dark:border-sky-400/30 dark:bg-slate-950/75 dark:text-sky-300">
                NETLIST V2 · LIVE
              </div>
            </div>
          </div>
        </div>
      </LiquidGlass>

      {/* Two Clear Workflows: Offline Desktop Scan vs Strong AI (MCP) */}
      <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2">
        <div
          onMouseMove={handleSpotlightMove}
          className="fluent-card spotlight-card flex flex-col justify-between gap-2.5 rounded-2xl px-4 py-3.5"
        >
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
              <ShieldCheck className="h-4 w-4 shrink-0 text-[var(--ok)]" />
              <span>{t('桌面离线直扫 · 零配置', 'Offline Desktop Scan · Zero Setup')}</span>
            </div>
            <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
              {t(
                '1. 拖入 .epro2 / .eprj3 / Gerber → 2. 10 秒检出跨压、反接、降额与 DRC 隐患 → 3. 点位号直达嘉立创高亮定位。',
                '1. Drop .epro2 / .eprj3 / Gerber → 2. Catch overvoltage, polarity, derating & DRC faults → 3. Click refs to locate in EasyEDA Pro.',
              )}
            </p>
          </div>
          <div className="font-mono text-[10px] text-[var(--text-tertiary)]">
            {t('100% 本地运行 · 无需 API Key · 源工程零改动', '100% Local · No API Key · Zero Source Mutation')}
          </div>
        </div>

        <div
          onMouseMove={handleSpotlightMove}
          className="fluent-card spotlight-card flex flex-col justify-between gap-2.5 rounded-2xl border border-indigo-500/20 px-4 py-3.5"
        >
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
                <Bot className="h-4 w-4 shrink-0 text-indigo-500 dark:text-indigo-400" />
                <span>{t(`用强 AI 对话审板 · MCP ${mcpToolCount} 工具`, `Drive via Strong AI · ${mcpToolCount} MCP Tools`)}</span>
              </div>
              <span className="rounded-md bg-indigo-500/10 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-indigo-600 dark:text-indigo-300">
                MCP
              </span>
            </div>
            <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
              {t(
                '把 OhmWatch 接入 Antigravity / Claude Code / Codex / Cursor（Neon / 6.3 Astra），直接一句话完成深审、查手册与反证过滤。',
                'Plug into Antigravity, Claude Code, Codex, or Cursor (Neon / 6.3 Astra) to audit, check datasheets, and filter hallucinations in one prompt.',
              )}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleCopyMcpConfig}
              className="fluent-press inline-flex items-center gap-1.5 rounded-xl border border-indigo-500/30 bg-indigo-500/10 px-2.5 py-1 text-[11px] font-semibold text-indigo-600 hover:bg-indigo-600 hover:text-white dark:text-indigo-300"
            >
              <Copy className="h-3 w-3" />
              <span>{t('复制 MCP 配置', 'Copy MCP Config')}</span>
            </button>
            <button
              type="button"
              onClick={handleCopyAiStarterPrompt}
              className="fluent-press inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card-solid)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
            >
              <Sparkles className="h-3 w-3 text-[var(--accent)]" />
              <span>{t('复制给 AI 的开场指令', 'Copy AI Starter Prompt')}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Interactive Built-in Demo Board Showcase Deck */}
      {examples.length > 0 && (
        <div className="grid grid-cols-1 gap-3 @lg:grid-cols-3">
          {examples.slice(0, 3).map((ex, idx) => {
            const accents = [
              { badge: 'POWER / 555', dot: 'bg-amber-400' },
              { badge: 'MCU / STM32', dot: 'bg-sky-400' },
              { badge: 'BUCK / DC-DC', dot: 'bg-emerald-400' },
            ];
            const meta = accents[idx % accents.length];
            return (
              <button
                key={ex.path}
                onMouseMove={handleSpotlightMove}
                onClick={() => onSelectProjectPath(ex.path)}
                className="fluent-card fluent-card-lift spotlight-card fluent-press group flex items-center justify-between gap-3 rounded-2xl px-4 py-3.5 text-left"
              >
                <div className="min-w-0">
                  <div className="mb-1 flex items-center gap-1.5 font-mono text-[10px] font-semibold text-[var(--text-tertiary)]">
                    <span className={`h-1.5 w-1.5 rounded-full ${meta.dot}`} />
                    <span>{meta.badge}</span>
                  </div>
                  <div className="truncate font-mono text-xs font-semibold text-[var(--text-primary)] group-hover:text-[var(--accent)]">
                    {ex.label}
                  </div>
                </div>
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--text-secondary)] transition-colors group-hover:border-[var(--accent-border)] group-hover:bg-[var(--accent-soft)] group-hover:text-[var(--accent)]">
                  <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* Recent Audited Boards Strip */}
      {recentProjects.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 px-1">
          <span className="text-[11px] font-medium text-[var(--text-tertiary)]">
            {t('最近体检：', 'Recent:')}
          </span>
          {recentProjects.map((rp) => {
            const label = rp.split(/[/\\]/).filter(Boolean).pop() || rp;
            return (
              <button
                key={rp}
                onClick={() => onSelectProjectPath(rp)}
                title={rp}
                className="liquid-glass-pill fluent-press inline-flex max-w-[220px] items-center gap-1.5 rounded-xl px-2.5 py-1 text-[11px] text-[var(--text-primary)] hover:text-[var(--accent)]"
              >
                <FolderOpen className="h-3 w-3 shrink-0 text-[var(--text-tertiary)]" />
                <span className="truncate font-mono">{label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
