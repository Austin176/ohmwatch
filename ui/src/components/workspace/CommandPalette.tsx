import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Cpu,
  FileCode2,
  FolderOpen,
  GitBranch,
  History,
  Layers,
  LayoutDashboard,
  Monitor,
  Moon,
  Play,
  Search,
  Settings,
  SlidersHorizontal,
  Square,
  Sun,
  Upload,
  Zap,
} from 'lucide-react';
import type { ThemePreference } from '../../lib/workbenchStorage.ts';
import type { NavTab } from '../../types/workbench.ts';
import { useI18n } from '../../lib/i18n.tsx';

export interface CommandItem {
  id: string;
  group: string;
  label: string;
  subtitle?: string;
  shortcut?: string;
  icon: React.ReactNode;
  onSelect: () => void;
}

interface Props {
  open: boolean;
  onClose: () => void;
  scanning: boolean;
  recentProjects: string[];
  components: Array<{ designator: string; partNumber?: string; value?: string }>;
  onNavigate: (tab: NavTab) => void;
  onStartScan: () => void;
  onStopScan: () => void;
  onImportProject: () => void;
  onImportGerber: () => void;
  onSelectProject: (path: string) => void;
  onLocateComponent: (designator: string) => void;
  onSetTheme: (pref: ThemePreference) => void;
  onOpenSettings: () => void;
}

export function CommandPalette({
  open,
  onClose,
  scanning,
  recentProjects,
  components,
  onNavigate,
  onStartScan,
  onStopScan,
  onImportProject,
  onImportGerber,
  onSelectProject,
  onLocateComponent,
  onSetTheme,
  onOpenSettings,
}: Props) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const closeDialog = () => {
    dialogRef.current?.close();
    triggerRef.current?.focus({ preventScroll: true });
    triggerRef.current = null;
  };

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) return;
    setQuery('');
    setActiveIndex(0);
    triggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.showModal();
    inputRef.current?.focus();
    return () => {
      dialog.close();
      triggerRef.current?.focus({ preventScroll: true });
      triggerRef.current = null;
    };
  }, [open]);

  const commands = useMemo<CommandItem[]>(() => {
    const base: CommandItem[] = [
      { id: 'nav-dashboard', group: '工作区导航', label: '工程总览', shortcut: 'G D', icon: <LayoutDashboard className="h-4 w-4" />, onSelect: () => onNavigate('dashboard') },
      { id: 'nav-projects', group: '工作区导航', label: '工程库与最近打开', shortcut: 'G P', icon: <FolderOpen className="h-4 w-4" />, onSelect: () => onNavigate('projects') },
      { id: 'nav-sch', group: '审查工作台', label: '原理图工作台', shortcut: '1', icon: <Cpu className="h-4 w-4" />, onSelect: () => onNavigate('schematic') },
      { id: 'nav-pcb', group: '审查工作台', label: 'PCB 物理审查', shortcut: '2', icon: <Layers className="h-4 w-4" />, onSelect: () => onNavigate('pcb') },
      { id: 'nav-gbr', group: '审查工作台', label: 'Gerber 制造查看器', shortcut: '3', icon: <FileCode2 className="h-4 w-4" />, onSelect: () => onNavigate('gerber') },
      { id: 'nav-fullflow', group: '审查工作台', label: '一致性与全链路审查', shortcut: '4', icon: <GitBranch className="h-4 w-4" />, onSelect: () => onNavigate('fullflow') },
      { id: 'nav-poweron', group: '审查工作台', label: '虚拟上电与热成像实验台', shortcut: '5', icon: <Zap className="h-4 w-4 text-[var(--warn)]" />, onSelect: () => onNavigate('poweron') },
      { id: 'nav-findings', group: '审查工作台', label: '全部问题报告', shortcut: '6', icon: <Activity className="h-4 w-4" />, onSelect: () => onNavigate('findings') },
      { id: 'nav-history', group: '工作区导航', label: '历史修复记录', icon: <History className="h-4 w-4" />, onSelect: () => onNavigate('history') },
      { id: 'nav-policy', group: '工作区导航', label: '板级策略与规则配置', icon: <SlidersHorizontal className="h-4 w-4" />, onSelect: () => onNavigate('policy') },
      scanning
        ? { id: 'act-stop', group: '快捷操作', label: '停止当前审查', shortcut: 'Esc', icon: <Square className="h-4 w-4 text-[var(--danger)]" />, onSelect: onStopScan }
        : { id: 'act-scan', group: '快捷操作', label: '开始全流程审查', shortcut: 'Ctrl+R', icon: <Play className="h-4 w-4 text-[var(--accent)]" />, onSelect: onStartScan },
      { id: 'act-import-proj', group: '快捷操作', label: '导入工程 (.epro2 / .eprj3)', shortcut: 'Ctrl+O', icon: <FolderOpen className="h-4 w-4" />, onSelect: onImportProject },
      { id: 'act-import-gbr', group: '快捷操作', label: '导入 Gerber / CAM 压缩包或目录', icon: <Upload className="h-4 w-4" />, onSelect: onImportGerber },
      { id: 'act-settings', group: '系统与主题', label: '打开模型与系统设置', shortcut: 'Ctrl+,', icon: <Settings className="h-4 w-4" />, onSelect: onOpenSettings },
      { id: 'theme-light', group: '系统与主题', label: '切换为浅色主题 (Light)', icon: <Sun className="h-4 w-4" />, onSelect: () => onSetTheme('light') },
      { id: 'theme-dark', group: '系统与主题', label: '切换为深色主题 (Dark)', icon: <Moon className="h-4 w-4" />, onSelect: () => onSetTheme('dark') },
      { id: 'theme-system', group: '系统与主题', label: '主题跟随操作系统 (System)', icon: <Monitor className="h-4 w-4" />, onSelect: () => onSetTheme('system') },
    ];

    for (const p of recentProjects.slice(0, 5)) {
      const name = p.split(/[/\\]/).filter(Boolean).pop() || p;
      base.push({
        id: `proj-${p}`,
        group: '最近工程',
        label: name,
        subtitle: p,
        icon: <FolderOpen className="h-4 w-4 text-[var(--accent-secondary)]" />,
        onSelect: () => onSelectProject(p),
      });
    }

    for (const c of components.slice(0, 40)) {
      base.push({
        id: `comp-${c.designator}`,
        group: '定位器件',
        label: `定位器件 ${c.designator}`,
        subtitle: [c.partNumber, c.value].filter(Boolean).join(' · '),
        icon: <Cpu className="h-4 w-4 text-[var(--accent)]" />,
        onSelect: () => onLocateComponent(c.designator),
      });
    }
    return base;
  }, [scanning, recentProjects, components, onNavigate, onStartScan, onStopScan, onImportProject, onImportGerber, onSelectProject, onLocateComponent, onSetTheme, onOpenSettings]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands.slice(0, 18);
    return commands
      .filter((c) => c.label.toLowerCase().includes(q) || c.group.toLowerCase().includes(q) || (c.subtitle && c.subtitle.toLowerCase().includes(q)))
      .slice(0, 24);
  }, [commands, query]);

  useEffect(() => { setActiveIndex(0); }, [query]);

  if (!open) return null;

  const selectCommand = (item: CommandItem) => {
    closeDialog();
    onClose();
    item.onSelect();
  };

  const handleSearchKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || !filtered.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      const next = (activeIndex + step + filtered.length) % filtered.length;
      setActiveIndex(next);
      listRef.current?.children[next]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && filtered[activeIndex]) {
      e.preventDefault();
      selectCommand(filtered[activeIndex]);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      data-command-palette
      aria-label={t('命令面板', 'Command palette')}
      className="mx-auto mt-[12vh] w-[calc(100%_-_2rem)] max-w-[580px] overflow-hidden rounded-xl bg-transparent p-0 backdrop:bg-black/45 backdrop:backdrop-blur-[3px]"
      onCancel={(e) => { e.preventDefault(); closeDialog(); onClose(); }}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.nativeEvent.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        closeDialog();
        onClose();
      }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="liquid-glass-floating flex max-h-[min(430px,80vh)] flex-col overflow-hidden rounded-xl">
        <div className="flex items-center gap-2.5 border-b border-[var(--border-subtle)] px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleSearchKey}
            aria-label={t('搜索命令', 'Search commands')}
            placeholder="搜索工程、切换审查阶段、定位器件或执行命令..."
            className="w-full bg-transparent text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none"
          />
          <kbd className="rounded border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">ESC</kbd>
        </div>

        <div ref={listRef} className="min-h-0 overflow-y-auto p-1.5">
          {filtered.length === 0 ? (
            <div className="py-10 text-center text-[12px] text-[var(--text-secondary)]">未匹配到相关命令、工程或器件</div>
          ) : (
            filtered.map((item, idx) => {
              const selected = idx === activeIndex;
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onFocus={() => setActiveIndex(idx)}
                  onClick={() => selectCommand(item)}
                  className={`flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left transition-colors ${
                    selected ? 'bg-[var(--accent-soft)] text-[var(--text-primary)]' : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]'
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className={selected ? 'text-[var(--accent)]' : 'text-[var(--text-tertiary)]'}>{item.icon}</span>
                    <div className="min-w-0">
                      <div className="truncate text-[13px] font-medium text-[var(--text-primary)]">{item.label}</div>
                      {item.subtitle && <div className="truncate font-mono text-[11px] text-[var(--text-tertiary)]">{item.subtitle}</div>}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="text-[10px] text-[var(--text-tertiary)]">{item.group}</span>
                    {item.shortcut && (
                      <kbd className="rounded border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">{item.shortcut}</kbd>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
    </dialog>
  );
}
