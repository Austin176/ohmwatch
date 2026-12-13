// SPDX-License-Identifier: AGPL-3.0-only

export function getArgValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  const next = args[idx + 1];
  if (next === undefined || next.startsWith('-')) throw new Error(`参数错误：${flag} 缺少有效参数值（收到 "${next ?? ''}"）。`);
  return next;
}

export function getBoundedIntegerArg(
  args: string[], flag: string, envName: string, fallback: number, min: number, max: number,
): number {
  const raw = getArgValue(args, flag) ?? process.env[envName];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`参数错误：${flag} 必须是 ${min}–${max} 范围内的整数。`);
  return value;
}

export function assertKnownFlags(args: string[], valueFlags: string[], boolFlags: string[]): void {
  const valSet = new Set(valueFlags), boolSet = new Set(boolFlags);
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (!tok.startsWith('-')) throw new Error(`参数错误：未识别的位置参数 "${tok}"。请使用 --help 查看用法。`);
    if (valSet.has(tok)) {
      const next = args[++i];
      if (next === undefined || next.startsWith('-')) throw new Error(`参数错误：${tok} 缺少参数值。`);
    } else if (!boolSet.has(tok)) {
      throw new Error(`参数错误：未知选项 "${tok}"（为防止误触发有副作用的 live-session 模式，已拒绝执行）。`);
    }
  }
}
