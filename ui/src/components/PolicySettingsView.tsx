import { useI18n } from '../lib/i18n.tsx';
import { useState } from 'react';
import { CheckCircle2, FolderOpen, Loader2, RefreshCw, AlertTriangle, Sparkles } from 'lucide-react';
import { isTauriEnv } from '../lib/api.ts';
import type { UpdateCheckInfo } from './UpdateModal.tsx';
import { LiquidGlass } from './LiquidGlass.tsx';
import { withWaiver } from '../lib/workbenchStorage.ts';
import { handleSpotlightMove } from './LiquidGlassFilters.tsx';
import {
  DEFAULT_CUSTOM_POLICY,
  type BoardPolicyModel,
  type BoardProfileData,
  type Finding,
  type LcedaStatus,
  type PresetItem,
} from '../types/workbench.ts';

export interface PolicySettingsViewProps {
  projectPath: string;
  findings: Finding[];
  scanning: boolean;
  policyMode: 'auto' | 'custom';
  customPolicy: BoardPolicyModel;
  activePolicy: BoardPolicyModel | null;
  boardProfile: BoardProfileData | null;
  appliedPolicySource: string;
  presets: PresetItem[];
  policySaveMsg: string;
  lcedaStatus: LcedaStatus;
  lcedaSaving: boolean;
  lcedaError: string;
  onPolicyModeChange: (mode: 'auto' | 'custom') => void;
  onCustomPolicyChange: (updater: (prev: BoardPolicyModel) => BoardPolicyModel) => void;
  onApplyTemplateToCustom: (presetId: string) => void;
  onSavePolicyToProject: () => void;
  onApplyAndRescan: () => void;
  onBrowseLcedaBinary: () => void;
  onSaveLcedaPath: (path: string) => void;
  onRefreshLcedaStatus: () => void;
  appVersion?: string;
  runtimeMode?: 'installed' | 'portable' | 'dev';
  autoCheckUpdates?: boolean;
  checkingUpdate?: boolean;
  updateInfo?: UpdateCheckInfo | null;
  updateStatusMsg?: string;
  onToggleAutoCheckUpdates?: (enabled: boolean) => void;
  onCheckForUpdates?: () => void;
  onOpenUpdateModal?: () => void;
}

export function PolicySettingsView(props: PolicySettingsViewProps) {
  const { t } = useI18n();
  const {
    projectPath,
    scanning,
    policyMode,
    customPolicy,
    activePolicy,
    boardProfile,
    appliedPolicySource,
    presets,
    policySaveMsg,
    lcedaStatus,
    lcedaSaving,
    lcedaError,
  } = props;

  const [waiverError, setWaiverError] = useState('');
  const [newWaiver, setNewWaiver] = useState({ ruleId: '', target: '', reason: '' });
  const [manualLcedaInput, setManualLcedaInput] = useState(lcedaStatus.binaryPath ?? '');

  return (
    <div className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
      {/* App Version & Update Check Card */}
      <div className="fluent-card flex flex-wrap items-center justify-between gap-3 rounded-2xl p-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Sparkles className="h-4 w-4 text-[var(--accent)]" />
            <span className="font-semibold text-[var(--text-primary)]">
              {t('软件版本与安全更新', 'Version and security updates')}
            </span>
            <span className="rounded-md bg-[var(--surface-subtle)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-secondary)]">
              v{props.appVersion || '1.3.0'} ·{' '}
              {props.runtimeMode === 'portable'
                ? t('便携版', 'Portable')
                : props.runtimeMode === 'installed'
                  ? t('安装版', 'Installed')
                  : t('开发版', 'Development')}
            </span>
          </div>
          <div className="text-[11px] text-[var(--text-tertiary)]">
            {props.updateStatusMsg ||
              t('仅检查 GitHub Release 版本号与 SHA-256，不上传任何工程或本机数据；升级不会丢失芯片库与修复历史。', 'Checks GitHub for stable releases without uploading project files.')}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {props.onToggleAutoCheckUpdates && (
            <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={props.autoCheckUpdates !== false}
                onChange={(e) => props.onToggleAutoCheckUpdates!(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
              {t('启动时静默检查', 'Check silently at startup')}
            </label>
          )}
          {props.updateInfo?.hasUpdate && props.onOpenUpdateModal && (
            <button
              type="button"
              onClick={props.onOpenUpdateModal}
              className="fluent-press inline-flex items-center gap-1 rounded-xl bg-[var(--accent)] px-3 py-1 text-[11px] font-semibold text-white hover:bg-[var(--accent-hover)]"
            >
              {t('升级到', 'Update to')} v{props.updateInfo.latestVersion}
            </button>
          )}
          {props.onCheckForUpdates && (
            <button
              type="button"
              disabled={props.checkingUpdate}
              onClick={props.onCheckForUpdates}
              className="fluent-press inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              {props.checkingUpdate ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <RefreshCw className="h-3 w-3" />
              )}
              {props.checkingUpdate ? t('检查中...', 'Checking...') : t('检查更新', 'Check for updates')}
            </button>
          )}
        </div>
      </div>

      {/* EasyEDA Pro CLI Path Management Card */}
      <div className="fluent-card space-y-2.5 rounded-2xl p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {lcedaStatus.detected ? (
              <CheckCircle2 className="h-4 w-4 text-[var(--ok)]" />
            ) : (
              <AlertTriangle className="h-4 w-4 text-[var(--warn)]" />
            )}
            <span className="font-semibold text-[var(--text-primary)]">
              嘉立创 EDA 专业版命令行（lceda-pro）
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            {isTauriEnv() && (
              <button
                onClick={props.onBrowseLcedaBinary}
                disabled={lcedaSaving}
                className="fluent-press inline-flex items-center gap-1 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--accent)] hover:bg-[var(--accent)] hover:text-white disabled:opacity-50"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                选择 lceda-pro.exe
              </button>
            )}
            <button
              onClick={props.onRefreshLcedaStatus}
              className="fluent-press inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              <RefreshCw className="h-3 w-3" />
              重新检测
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={manualLcedaInput}
            onChange={(e) => setManualLcedaInput(e.target.value)}
            placeholder={lcedaStatus.binaryPath || '例如：D:\\JLCEDA-Pro\\lceda-pro.exe 或安装目录'}
            className="glass-input min-w-[260px] flex-1 rounded-xl px-3 py-1.5 font-mono text-[11px] text-[var(--text-primary)] outline-none"
          />
          <button
            onClick={() => props.onSaveLcedaPath(manualLcedaInput.trim())}
            disabled={lcedaSaving}
            className="liquid-cta-primary fluent-press rounded-xl px-3.5 py-1.5 text-[11px] font-semibold text-white disabled:opacity-50"
          >
            {lcedaSaving ? '保存中...' : '保存路径'}
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-tertiary)]">
          <span>
            {lcedaStatus.detected && lcedaStatus.binaryPath
              ? `当前生效：${lcedaStatus.binaryPath}`
              : '尚未检测到 lceda-pro.exe（需安装嘉立创 EDA 专业版 V4.1.70+）'}
          </span>
          {lcedaError && <span className="font-medium text-[var(--danger)]">{lcedaError}</span>}
        </div>
      </div>

      {/* Board Policy Liquid Glass Header */}
      <LiquidGlass
        radius={22}
        bezel={20}
        refraction={18}
        chromatic={2.5}
        blur={20}
        variant="floating"
        onMouseMove={handleSpotlightMove}
        className="spotlight-card flex flex-wrap items-center justify-between gap-3 p-4"
      >
        <div>
          <span className="mb-1 inline-block rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent)]">
            POLICY CONSOLE · ADAPTIVE
          </span>
          <h2 className="hero-metallic-title text-lg font-bold tracking-tight">全板型审查策略与参数定制</h2>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
            不限制任何板型（电源、电机、音频、BMS、射频、工控、混合板全兼容）：默认根据电路特征自动适配，也可自由调节任意工程参数。
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={props.onSavePolicyToProject}
            disabled={!projectPath.trim()}
            className="liquid-glass-pill fluent-press rounded-xl px-3 py-1.5 font-medium text-[var(--text-secondary)] hover:text-[var(--accent)] disabled:opacity-45"
          >
            写入 ohmwatch.policy.json
          </button>
          <button
            onClick={props.onApplyAndRescan}
            disabled={!projectPath.trim() || scanning}
            className="liquid-cta-primary fluent-press rounded-xl px-4 py-1.5 font-semibold text-white disabled:opacity-45"
          >
            应用并重新扫描
          </button>
        </div>
      </LiquidGlass>

      {/* Mode Switcher */}
      <div className="inline-flex items-center gap-1 rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-1">
        <button
          onClick={() => props.onPolicyModeChange('auto')}
          className={`fluent-press rounded-xl px-3.5 py-1.5 text-xs font-medium ${
            policyMode === 'auto'
              ? 'liquid-glass-pill font-semibold text-[var(--text-primary)]'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          }`}
        >
          自动适配（推荐 · 兼容任意板卡）
        </button>
        <button
          onClick={() => {
            if (activePolicy && policyMode === 'auto') {
              props.onCustomPolicyChange(() => ({
                ...DEFAULT_CUSTOM_POLICY,
                ...activePolicy,
                waivers: Array.isArray(activePolicy.waivers) ? activePolicy.waivers : [],
              }));
            }
            props.onPolicyModeChange('custom');
          }}
          className={`fluent-press rounded-xl px-3.5 py-1.5 text-xs font-medium ${
            policyMode === 'custom'
              ? 'liquid-glass-pill font-semibold text-[var(--text-primary)]'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          }`}
        >
          自定义全部规则参数
        </button>
      </div>

      {policySaveMsg && (
        <div className="rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3.5 py-2 text-[var(--accent)]">
          {policySaveMsg}
        </div>
      )}

      {policyMode === 'auto' ? (
        <div className="space-y-3">
          <div className="fluent-card space-y-2.5 rounded-2xl p-4">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-[var(--text-primary)]">当前板卡自动画像结果</span>
              <span className="rounded-full bg-[var(--ok-soft)] px-2.5 py-0.5 font-mono text-[10px] text-[var(--ok)]">
                {appliedPolicySource === 'project-file'
                  ? '已加载工程内 ohmwatch.policy.json'
                  : '全自动电气特征适配'}
              </span>
            </div>

            {boardProfile ? (
              <>
                <div className="grid grid-cols-2 gap-2 pt-1 font-mono text-[11px] sm:grid-cols-4">
                  <div className="rounded-xl bg-[var(--surface-subtle)] p-2.5">
                    <div className="text-[10px] text-[var(--text-tertiary)]">最高电压轨</div>
                    <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                      {boardProfile.signals.maxVoltage !== null ? `${boardProfile.signals.maxVoltage}V` : '未知/低压'}
                    </div>
                  </div>
                  <div className="rounded-xl bg-[var(--surface-subtle)] p-2.5">
                    <div className="text-[10px] text-[var(--text-tertiary)]">主流贴片封装</div>
                    <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                      {boardProfile.signals.dominantPackage}
                    </div>
                  </div>
                  <div className="rounded-xl bg-[var(--surface-subtle)] p-2.5">
                    <div className="text-[10px] text-[var(--text-tertiary)]">主动 IC / 总器件</div>
                    <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                      {boardProfile.signals.activeIcCount} / {boardProfile.signals.componentCount}
                    </div>
                  </div>
                  <div className="rounded-xl bg-[var(--surface-subtle)] p-2.5">
                    <div className="text-[10px] text-[var(--text-tertiary)]">识别总线</div>
                    <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                      {[
                        boardProfile.signals.hasMcuOrDsp ? 'MCU/DSP' : '',
                        boardProfile.signals.hasI2c ? 'I2C' : '',
                        boardProfile.signals.hasUsbC ? 'USB-C' : '',
                      ]
                        .filter(Boolean)
                        .join(' · ') || '通用电路'}
                    </div>
                  </div>
                </div>

                <div className="space-y-1 pt-1 text-[var(--text-secondary)]">
                  {boardProfile.reasons.map((r, idx) => (
                    <div key={idx}>• {r}</div>
                  ))}
                </div>
              </>
            ) : (
              <p className="text-[var(--text-secondary)]">
                扫描任意工程后，这里会自动展示检测到的最高电压轨、主流封装与总线特征，并自动匹配降额与修复参数。
              </p>
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="fluent-card grid grid-cols-1 gap-4 rounded-2xl p-4 md:grid-cols-2">
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label className="font-medium text-[var(--text-primary)]">电容耐压降额倍数</label>
                <code className="rounded bg-[var(--accent-soft)] px-2 py-0.5 font-mono font-semibold text-[var(--accent)]">
                  {customPolicy.rules.capDeratingFactor.toFixed(1)}x
                </code>
              </div>
              <input
                type="range"
                min={1.2}
                max={3.0}
                step={0.1}
                value={customPolicy.rules.capDeratingFactor}
                onChange={(e) =>
                  props.onCustomPolicyChange((p) => ({
                    ...p,
                    rules: { ...p.rules, capDeratingFactor: Number(e.target.value) },
                  }))
                }
                className="w-full accent-[var(--accent)]"
              />
              <div className="mt-1 flex justify-between font-mono text-[10px] text-[var(--text-tertiary)]">
                <span>1.2x (紧凑低压)</span>
                <span>1.5x (通用)</span>
                <span>2.0x+ (高压/工业)</span>
              </div>
            </div>

            <div>
              <label className="mb-1.5 block font-medium text-[var(--text-primary)]">I2C 总线上拉策略</label>
              <select
                value={customPolicy.rules.i2cPullupPolicy}
                onChange={(e) =>
                  props.onCustomPolicyChange((p) => ({
                    ...p,
                    rules: {
                      ...p.rules,
                      i2cPullupPolicy: e.target.value as 'required' | 'external-on-host',
                    },
                  }))
                }
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              >
                <option value="required">本板必须具备上拉电阻（主控板 / 独立板）</option>
                <option value="external-on-host">由外部主板提供（传感器子板 / 扩展模块）</option>
              </select>
            </div>

            <div>
              <label className="mb-1.5 block font-medium text-[var(--text-primary)]">USB-C 供电角色</label>
              <select
                value={customPolicy.rules.usbcRoleOverride}
                onChange={(e) =>
                  props.onCustomPolicyChange((p) => ({
                    ...p,
                    rules: {
                      ...p.rules,
                      usbcRoleOverride: e.target.value as 'auto' | 'sink' | 'source' | 'drp',
                    },
                  }))
                }
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              >
                <option value="auto">自动推断（默认）</option>
                <option value="sink">受电端 Sink（强制检查 CC 5.1kΩ 下拉）</option>
                <option value="source">供电端 Source（跳过 Sink 下拉告警）</option>
                <option value="drp">双角色 DRP / PD 协议板</option>
              </select>
            </div>

            <div className="flex items-center justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3.5 py-2.5">
              <div>
                <div className="font-medium text-[var(--text-primary)]">立创 SMT 扩展库换料提示</div>
                <div className="text-[10px] text-[var(--text-tertiary)]">
                  手工焊接原型板可关闭以减少降本提示
                </div>
              </div>
              <input
                type="checkbox"
                checked={customPolicy.rules.smtExtendedCheck}
                onChange={(e) =>
                  props.onCustomPolicyChange((p) => ({
                    ...p,
                    rules: { ...p.rules, smtExtendedCheck: e.target.checked },
                  }))
                }
                className="h-4 w-4 accent-[var(--accent)]"
              />
            </div>

            <div>
              <label className="mb-1.5 block font-medium text-[var(--text-primary)]">自动修复阻容封装</label>
              <select
                value={customPolicy.autofix.preferredPackage}
                onChange={(e) =>
                  props.onCustomPolicyChange((p) => ({
                    ...p,
                    autofix: {
                      ...p.autofix,
                      preferredPackage: e.target.value as 'auto' | '0402' | '0603' | '0805',
                    },
                  }))
                }
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              >
                <option value="auto">自动跟随板上主流封装</option>
                <option value="0402">0402（高密度板）</option>
                <option value="0603">0603（通用/易手焊）</option>
                <option value="0805">0805（大功率/手焊）</option>
              </select>
            </div>

            <div>
              <label className="mb-1.5 block font-medium text-[var(--text-primary)]">修复器件放置区域</label>
              <select
                value={customPolicy.autofix.placementMode}
                onChange={(e) =>
                  props.onCustomPolicyChange((p) => ({
                    ...p,
                    autofix: {
                      ...p.autofix,
                      placementMode: e.target.value as 'hybrid' | 'safe-zone-only',
                    },
                  }))
                }
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              >
                <option value="hybrid">混合就近放置（默认）</option>
                <option value="safe-zone-only">统一排入原理图安全区（防干扰高密/功率区）</option>
              </select>
            </div>
          </div>

          <div className="fluent-card space-y-2.5 rounded-2xl p-4">
            <div className="font-semibold text-[var(--text-primary)]">
              定点工程豁免（针对特定位号/网络，致命底线仍受保护）
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
              <input
                type="text"
                placeholder="规则 ID（如 ELEC-CROSS-VOLTAGE-DOMAIN）"
                value={newWaiver.ruleId}
                onChange={(e) => setNewWaiver((w) => ({ ...w, ruleId: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1.5 font-mono text-[11px] outline-none focus:border-[var(--accent)] sm:col-span-4"
              />
              <input
                type="text"
                placeholder="目标位号或网络（如 U1 / UART_RX）"
                value={newWaiver.target}
                onChange={(e) => setNewWaiver((w) => ({ ...w, target: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1.5 font-mono text-[11px] outline-none focus:border-[var(--accent)] sm:col-span-3"
              />
              <input
                type="text"
                placeholder="忽略理由（可选，留空自动填默认说明）"
                value={newWaiver.reason}
                onChange={(e) => setNewWaiver((w) => ({ ...w, reason: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1.5 text-[11px] outline-none focus:border-[var(--accent)] sm:col-span-4"
              />
              <button
                onClick={() => {
                  if (!newWaiver.ruleId.trim() || !newWaiver.target.trim()) return;
                  const target = newWaiver.target.trim().toUpperCase();
                  const matches = props.findings.filter(f => f.ruleId.toUpperCase() === newWaiver.ruleId.trim().toUpperCase() &&
                    [...f.nets, ...f.designators].some(value => value.trim().toUpperCase() === target));
                  if (matches.length !== 1 || !matches[0].findingKey || !matches[0].evidenceHash) {
                    setWaiverError('请先扫描工程，并从告警列表选择唯一的位号和网络。');
                    return;
                  }
                  setWaiverError('');
                  const rawReason = newWaiver.reason.trim();
                  const finalReason =
                    rawReason.length >= 6
                      ? rawReason
                      : rawReason
                        ? `${rawReason}（工程师确认忽略）`
                        : '工程师手动确认忽略';
                  props.onCustomPolicyChange((p) => ({
                    ...p,
                    waivers: withWaiver(p.waivers, matches[0], finalReason),
                  }));
                  setNewWaiver({ ruleId: '', target: '', reason: '' });
                }}
                className="fluent-press rounded-xl bg-[var(--accent)] py-1.5 font-semibold text-white hover:bg-[var(--accent-hover)] sm:col-span-1"
              >
                添加
              </button>
            </div>

            {waiverError && <p role="alert" className="text-[11px] text-[var(--warn)]">{waiverError}</p>}
            {customPolicy.waivers.length > 0 && (
              <div className="space-y-1.5 pt-1">
                {customPolicy.waivers.map((w, i) => (
                  <div
                    key={`${w.ruleId}-${w.target}-${i}`}
                    className="flex items-center justify-between rounded-xl bg-[var(--surface-subtle)] px-3 py-2 text-[11px]"
                  >
                    <span>
                      <code className="font-mono font-semibold text-[var(--accent)]">{w.ruleId}</code> ·{' '}
                      <code className="font-mono">{w.target}</code> — {w.reason}
                    </span>
                    <button
                      onClick={() =>
                        props.onCustomPolicyChange((p) => ({
                          ...p,
                          waivers: p.waivers.filter((_, idx) => idx !== i),
                        }))
                      }
                      className="text-[var(--danger)] hover:underline"
                    >
                      移除
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div>
            <div className="mb-2 text-[11px] font-medium text-[var(--text-tertiary)]">
              常用场景快速填入模板（仅作起点，填入后可继续任意修改）：
            </div>
            <div className="flex flex-wrap gap-2">
              {presets.map((p) => (
                <button
                  key={p.id}
                  onClick={() => props.onApplyTemplateToCustom(p.id)}
                  title={p.desc}
                  className="fluent-press rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)] px-3 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                >
                  {p.name}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
