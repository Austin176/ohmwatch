// SPDX-License-Identifier: AGPL-3.0-only
// Pure browser-safe sanitization, allowlist projection, and XSS/CSP helpers for offline HTML reports.
// Zero `node:*` dependencies so it works identically in Node CLI, UI server, and Vite browser bundles.

export const OFFLINE_REPORT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none';";

const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /Authorization\s*[:=]\s*(?:(?:Basic|Bearer|Digest|Token)\s+)?[^\s,;'"}\]]+/gi,
  /(?:x-api-key|x-goog-api-key|x-ohmwatch-token|api-key)\s*[:=]\s*[^\s,;'"}\]]+/gi,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bAIza[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|session[_-]?token|client[_-]?secret|secret|token)\s*[:=]\s*['"]?[A-Za-z0-9._~+/-]{6,}['"]?/gi,
];

const URL_SECRET_QUERY_RE =
  /([?&](?:token|key|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|secret|sig|signature)=)[^&#\s"'<>]+/gi;

const FORBIDDEN_OBJECT_KEYS = new Set<string>([
  'projectPath',
  'sourcePath',
  'sourceDir',
  'packageData',
  'apiKey',
  'crossReviewApiKey',
  'baseUrl',
  'crossReviewBaseUrl',
  'envKey',
  'X-OhmWatch-Token',
  'x-ohmwatch-token',
  'sessionToken',
  'isolatedContainerDir',
  'publishedOutputDir',
  'exportedEpro2Path',
  'openablePath',
  'toolCalls',
  'rawProfile',
  'bundle',
  'sourceBundle',
]);

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function escapeHtml(raw: string): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function safeExternalLink(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function safeJsonForHtmlScript(value: unknown): string {
  const json = JSON.stringify(value) ?? 'null';
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function redactReportSecrets(
  input: string,
  knownSecrets?: ReadonlyArray<string | undefined>,
): string {
  if (!input) return '';
  let out = input;
  if (knownSecrets) {
    for (const secret of knownSecrets) {
      if (typeof secret !== 'string') continue;
      const trimmed = secret.trim();
      if (trimmed.length >= 4) {
        out = out.replace(new RegExp(escapeRegExp(trimmed), 'g'), '[REDACTED_SECRET]');
      }
    }
  }
  out = out.replace(URL_SECRET_QUERY_RE, '$1[REDACTED_SECRET]');
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, '[REDACTED_SECRET]');
  }
  return out;
}

const PATH_TOKEN = String.raw`(?:[^\s"'<>|,\]{});，。；：\\/:]+|\([A-Za-z0-9._-]+\))`;
const PATH_DIR_SEG = String.raw`(?:(?![^\s\\/]+\.[A-Za-z0-9]{1,8} )${PATH_TOKEN}(?: ${PATH_TOKEN}){0,4})`;
const PATH_LEAF = String.raw`(?:[^\s"'<>|,\]{});，。；：\\/:]+(?: [^\s"'<>|,\]{});，。；：\\/:]+){0,4}\.[A-Za-z][A-Za-z0-9]{0,7}|[^\s"'<>|,\]{});，。；：\\/:]+)`;
const POSIX_ROOTS = String.raw`Users|home|root|etc|var|tmp|opt|mnt|srv|app|private|workspace|workspaces|project|projects|data`;

const QUOTED_PATH_RE = new RegExp(
  String.raw`(["'\x60])(file:\/\/\/[^"'\x60\r\n<>]+|[A-Za-z]:[\\/][^"'\x60\r\n<>|]+|\\\\[A-Za-z0-9._-]+\\[^"'\x60\r\n<>|]+|\/(?:${POSIX_ROOTS})\/[^"'\x60\r\n<>|]+)\1`,
  'gi',
);
const FILE_URI_RE = new RegExp(
  String.raw`file:\/\/\/(?:[A-Za-z]:[\\/])?(?:${PATH_DIR_SEG}[\\/])*${PATH_LEAF}`,
  'gi',
);
const WIN_DRIVE_PATH_RE = new RegExp(
  String.raw`(?:^|[\s"'(=:,\[{（【])([A-Za-z]:[\\/](?:${PATH_DIR_SEG}[\\/])*${PATH_LEAF})`,
  'g',
);
const WIN_UNC_PATH_RE = new RegExp(
  String.raw`(?:^|[\s"'(=:,\[{（【])(\\\\[A-Za-z0-9._-]+\\(?:${PATH_DIR_SEG}\\)*${PATH_LEAF})`,
  'g',
);
const POSIX_PATH_RE = new RegExp(
  String.raw`(?:^|[\s"'(=:,\[{（【])(\/(?:${POSIX_ROOTS})\/(?:${PATH_DIR_SEG}\/)*${PATH_LEAF})`,
  'g',
);
const PATH_TAIL_RE_SRC = String.raw`(?:[\\/](?:${PATH_DIR_SEG}[\\/])*${PATH_LEAF}|[\\/])?`;

export function redactLocalPaths(
  input: string,
  knownPaths?: ReadonlyArray<string | undefined>,
): string {
  if (!input) return '';
  let out = input;
  if (knownPaths && knownPaths.length > 0) {
    const variants = new Set<string>();
    for (const raw of knownPaths) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim().replace(/[\\/]+$/, '');
      if (trimmed.length < 3) continue;
      variants.add(trimmed);
      if (trimmed.includes('\\')) variants.add(trimmed.replace(/\\/g, '/'));
      if (trimmed.includes('/')) variants.add(trimmed.replace(/\//g, '\\'));
    }
    const sorted = Array.from(variants).sort((a, b) => b.length - a.length);
    for (const prefix of sorted) {
      const flags = /^[A-Za-z]:|^\\\\/.test(prefix) ? 'gi' : 'g';
      const re = new RegExp(`${escapeRegExp(prefix)}${PATH_TAIL_RE_SRC}`, flags);
      out = out.replace(re, '[REDACTED_PATH]');
    }
  }
  const replaceCaptured = (match: string, captured: string) => match.replace(captured, '[REDACTED_PATH]');
  return out
    .replace(QUOTED_PATH_RE, '$1[REDACTED_PATH]$1')
    .replace(FILE_URI_RE, '[REDACTED_PATH]')
    .replace(WIN_DRIVE_PATH_RE, replaceCaptured)
    .replace(WIN_UNC_PATH_RE, replaceCaptured)
    .replace(POSIX_PATH_RE, replaceCaptured);
}

export function sanitizeText(
  input: unknown,
  knownSecrets?: ReadonlyArray<string | undefined>,
  knownPaths?: ReadonlyArray<string | undefined>,
): string {
  if (input === null || input === undefined) return '';
  const raw = typeof input === 'string' ? input : String(input);
  if (!raw) return '';
  return redactLocalPaths(redactReportSecrets(raw, knownSecrets), knownPaths);
}

export function extractSafeBasename(
  raw: string | undefined | null,
  fallback = '',
  knownSecrets?: ReadonlyArray<string | undefined>,
): string {
  if (!raw || typeof raw !== 'string') return fallback;
  let cleaned = raw.trim();
  if (!cleaned) return fallback;
  if (/^file:\/\//i.test(cleaned)) {
    cleaned = cleaned.replace(/^file:\/+/i, '');
  }
  const looksLikePath =
    cleaned.includes('/') ||
    cleaned.includes('\\') ||
    /^[A-Za-z]:/.test(cleaned);
  if (!looksLikePath) {
    return sanitizeText(cleaned, knownSecrets) || fallback;
  }
  const normalized = cleaned.replace(/[\\/]+$/, '');
  const parts = normalized.split(/[\\/]+/).filter(Boolean);
  const last = parts.length > 0 ? parts[parts.length - 1] : '';
  const safe = redactReportSecrets(last, knownSecrets);
  if (!safe || /^[A-Za-z]:$/.test(safe)) return fallback;
  return safe;
}

export function sanitizeStringArray(
  items: ReadonlyArray<unknown> | undefined | null,
  knownSecrets?: ReadonlyArray<string | undefined>,
  knownPaths?: ReadonlyArray<string | undefined>,
): string[] {
  if (!Array.isArray(items)) return [];
  const out: string[] = [];
  for (const item of items) {
    const s = sanitizeText(item, knownSecrets, knownPaths).trim();
    if (s) out.push(s);
  }
  return out;
}

export function sanitizeUrlForReport(
  raw: string | undefined | null,
  knownSecrets?: ReadonlyArray<string | undefined>,
): string | null {
  const safe = safeExternalLink(raw);
  if (!safe) return null;
  const redacted = redactReportSecrets(safe, knownSecrets);
  return safeExternalLink(redacted);
}

export function sanitizeRecordRecursive<T>(
  value: T,
  knownSecrets?: ReadonlyArray<string | undefined>,
  maxDepth = 8,
  knownPaths?: ReadonlyArray<string | undefined>,
): T {
  const seen = new WeakSet<object>();
  const walk = (node: unknown, depth: number): unknown => {
    if (node === null || node === undefined) return node;
    if (typeof node === 'string') return sanitizeText(node, knownSecrets, knownPaths);
    if (typeof node === 'number' || typeof node === 'boolean') return node;
    if (depth >= maxDepth) return undefined;
    if (Array.isArray(node)) {
      return node.map((item) => walk(item, depth + 1));
    }
    if (typeof node === 'object') {
      if (seen.has(node)) return undefined;
      seen.add(node);
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (FORBIDDEN_OBJECT_KEYS.has(k)) continue;
        if (k === 'policyPath') {
          if (typeof v === 'string' && v.trim()) {
            out[k] = extractSafeBasename(v, 'policy.json', knownSecrets);
          }
          continue;
        }
        const next = walk(v, depth + 1);
        if (next !== undefined) out[k] = next;
      }
      return out;
    }
    return undefined;
  };
  return walk(value, 0) as T;
}
