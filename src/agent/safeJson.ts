// SPDX-License-Identifier: AGPL-3.0-only

export const DANGEROUS_KEY_NAMES: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export interface ImmutableStringSetView {
  readonly size: number;
  has(value: string): boolean;
  values(): IterableIterator<string>;
  keys(): IterableIterator<string>;
  entries(): IterableIterator<[string, string]>;
  forEach(callbackfn: (value: string, value2: string) => void): void;
  [Symbol.iterator](): IterableIterator<string>;
}

export function createImmutableStringSetView(source: Set<string>): Readonly<ImmutableStringSetView> {
  return Object.freeze({
    get size(): number { return source.size; },
    has: (v: string) => source.has(v),
    values: () => source.values(),
    keys: () => source.keys(),
    entries: () => source.entries(),
    forEach(cb: (value: string, value2: string) => void): void {
      for (const v of source) cb(v, v);
    },
    [Symbol.iterator]: () => source[Symbol.iterator](),
  });
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isNonNegativeFiniteInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

export function trimString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function isStrictPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(
    value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype,
  );
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function hasInheritedPropertyDescriptor(obj: object, prop: string): boolean {
  let proto = Object.getPrototypeOf(obj);
  while (proto !== null) {
    if (Object.getOwnPropertyDescriptor(proto, prop) !== undefined) return true;
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}

export function isOwnDataDescriptor(desc: PropertyDescriptor | undefined): desc is PropertyDescriptor & { value: unknown } {
  return Boolean(desc && desc.get === undefined && desc.set === undefined && 'value' in desc);
}

export function inspectOwnDataProperty(
  obj: unknown,
  prop: string,
  required = false,
  label = 'Plan step',
): { readonly ok: true; readonly present: boolean; readonly value: unknown } | { readonly ok: false; readonly message: string } {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, message: `${label} must be a plain object.` };
  }
  const desc = Object.getOwnPropertyDescriptor(obj, prop);
  if (!desc) {
    if (hasInheritedPropertyDescriptor(obj, prop)) {
      return { ok: false, message: `${label} "${prop}" inherited from prototype chain is forbidden.` };
    }
    if (required) {
      return { ok: false, message: `${label} is missing own data property "${prop}".` };
    }
    return { ok: true, present: false, value: undefined };
  }
  if (!isOwnDataDescriptor(desc)) {
    return { ok: false, message: `${label} "${prop}" must be a plain own data property (accessor getter/setter forbidden).` };
  }
  return { ok: true, present: true, value: desc.value };
}

export function getOwnDataProperty(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  return isOwnDataDescriptor(desc) ? desc.value : undefined;
}

export function readOwnDataString(obj: Record<string, unknown>, key: string): string | undefined {
  const v = getOwnDataProperty(obj, key);
  return typeof v === 'string' && v.trim().length > 0 ? v : undefined;
}

export function readOwnDataNumber(obj: Record<string, unknown>, key: string): number | undefined {
  const v = getOwnDataProperty(obj, key);
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export function readOwnDataBoolean(obj: Record<string, unknown>, key: string): boolean | undefined {
  const v = getOwnDataProperty(obj, key);
  return typeof v === 'boolean' ? v : undefined;
}

export function readOwnDataArray(obj: Record<string, unknown>, key: string): readonly unknown[] | undefined {
  const v = getOwnDataProperty(obj, key);
  return Array.isArray(v) ? v : undefined;
}

export function deepFreezePlain<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return Object.freeze(value.map((item) => deepFreezePlain(item))) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) out[k] = deepFreezePlain(v);
  }
  return Object.freeze(out) as T;
}

export function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function truncateTextBounded(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(0, Math.max(0, maxChars - 3)) + '...', truncated: true };
}

export function truncateChars(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : text.slice(0, Math.max(0, maxChars - 3)) + '...';
}
