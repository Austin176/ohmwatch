// SPDX-License-Identifier: AGPL-3.0-only
import { toolFailure } from '../mcp/toolFailure.ts';
import { getTrustedProjectRoots } from '../security/pathGuard.ts';
import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { buildPdfPageIndex, type PdfPageIndex } from '../datasheet/datasheetExtractor.ts';
import { CursorExpired, MAX_FRAME, readFrames, ToolPages, validFields, writeFrame } from './frames.ts';
import { dispatchMcpTool } from '../agent/toolRegistry.ts';
import type { ToolExecutionContext } from '../agent/types.ts';
import { WorkflowStore } from '../security/approval.ts';
import { registerDefaultBatch2ReadonlyAdapters } from './batch2Adapters.ts';
import { getBatch2ReadonlyAdapters, type Batch2ReadonlyAdapters } from './contracts.ts';
import { ALL_MCP_TOOL_DEFINITIONS, dispatchBatch2McpTool, isBatch2McpTool } from './ext.ts';

registerDefaultBatch2ReadonlyAdapters();

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface McpPromptDefinition {
  name: string;
  description: string;
  arguments: Array<{ name: string; description: string; required: boolean }>;
}

export const MCP_PROMPT_DEFINITIONS: readonly McpPromptDefinition[] = Object.freeze([
  {
    name: 'ohmwatch_audit_board',
    description:
      'Run a 6-step evidence-grounded hardware audit (SCH/PCB/Gerber/SYNC + unknown rail derivation + PDF datasheet gap check + lie-detector verification) on an EasyEDA Pro project.',
    arguments: [
      { name: 'projectPath', description: 'Path to the .eprj3, .epro, or .epro2 project.', required: true },
      { name: 'gerberPath', description: 'Optional path to a Gerber ZIP or directory.', required: false },
    ],
  },
  {
    name: 'ohmwatch_debug_symptom',
    description:
      'Interactive hardware bring-up & fault-tree diagnosis using OhmWatch netlist, power-tree, subcircuit, and math tools.',
    arguments: [
      { name: 'projectPath', description: 'Path to the .eprj3, .epro, or .epro2 project.', required: true },
      { name: 'symptom', description: 'Observed bench symptom (e.g. "3V3 drops to 1.8V and U2 gets hot").', required: true },
    ],
  },
  {
    name: 'ohmwatch_compile_datasheet',
    description:
      'Discover uncovered active ICs and compile a quote-grounded DatasheetConstraintProfile JSON draft from an official PDF datasheet.',
    arguments: [
      { name: 'projectPath', description: 'Path to the .eprj3, .epro, or .epro2 project.', required: true },
      { name: 'partNumber', description: 'Optional specific IC part number to prioritize.', required: false },
    ],
  },
]);

function renderMcpPrompt(name: string, rawArgs: Record<string, unknown>): { description: string; text: string } | { error: string } {
  const def = MCP_PROMPT_DEFINITIONS.find((p) => p.name === name);
  if (!def) return { error: 'Unknown prompt' };

  const args: Record<string, string> = {};
  for (const spec of def.arguments) {
    const val = typeof rawArgs[spec.name] === 'string' ? (rawArgs[spec.name] as string).trim() : '';
    if (spec.required && !val) return { error: `Missing required prompt argument "${spec.name}" for ${name}` };
    if (val) args[spec.name] = val;
  }

  switch (name) {
    case 'ohmwatch_audit_board': {
      const gerberLine = args.gerberPath ? ` and gerberPath: "${args.gerberPath}"` : '';
      return {
        description: def.description,
        text: [
          `Use OhmWatch MCP tools in strictly read-only mode to audit "${args.projectPath}"${gerberLine}. Do NOT modify source files.`,
          'Follow the 6-step SOP:',
          '1. Call `ohmwatch_scan` to capture baseline findings, `reviewStatus`, `stageSummaries`, `coverage.unknownRailNets`, `uncoveredIcs`, and `investigationSummary`.',
          '2. Immediately call `ohmwatch_investigation_brief(scanId)` to retrieve the structured board-level leads (feedback dividers to calculate, uncovered ICs to look up, connection anomalies, and deterministic cross-review targets).',
          '3. For unknown power rails and dividers, trace circuits via `ohmwatch_query_circuit(queryType="subcircuit"|"power_tree")`, compute voltages via `ohmwatch_compute_math`, and optionally propose policy via `ohmwatch_policy_tool`.',
          '4. Call `ohmwatch_datasheet_gaps` (and use web/PDF tools on uncovered ICs); never fabricate specs from memory—read official PDFs and dry-run drafts via `ohmwatch_validate_datasheet_draft(strictQuotes=true)`.',
          '5. Deep-dive key subsystems via `ohmwatch_query_circuit` and (when helpful) `ohmwatch_export_visual`.',
          '6. Run an adversarial counter-check (0Ω star ground, internal crystal caps, push-pull unused outputs, DNP parts) and pass EVERY new candidate through `ohmwatch_verify_candidates` (supports both `U1.VSENSE` and `U1:VSENSE`; drop `REJECTED`, separate `SUPPORTED_RISK` from `HYPOTHESIS`).',
          '7. Highlight key parts in EasyEDA Pro via `ohmwatch_locate` and propose Tier-1 repairs only via `ohmwatch_plan_fix` for human approval.',
        ].join('\n'),
      };
    }
    case 'ohmwatch_debug_symptom':
      return {
        description: def.description,
        text: [
          `Diagnose the hardware bring-up symptom "${args.symptom}" on "${args.projectPath}" using OhmWatch MCP tools (read-only).`,
          '1. Call `ohmwatch_scan` on the project to gather confirmed defects and `scanId`.',
          '2. Inspect power rails and suspect modules with `ohmwatch_query_circuit` (`power_tree`, `subcircuit`, `component`, `net`).',
          '3. Use `ohmwatch_compute_math` to verify divider voltages, LDO thermal rise, MOSFET conduction loss, and capacitor derating.',
          '4. Rank hypotheses strictly by evidence and propose the highest-information-gain multimeter/oscilloscope test points first.',
        ].join('\n'),
      };
    case 'ohmwatch_compile_datasheet': {
      const targetPart = args.partNumber ? ` prioritizing "${args.partNumber}"` : '';
      return {
        description: def.description,
        text: [
          `Find uncovered active ICs on "${args.projectPath}"${targetPart} and compile a grounded OhmWatch DatasheetConstraintProfile JSON draft.`,
          '1. Call `ohmwatch_scan` then `ohmwatch_datasheet_gaps(scanId)`.',
          '2. Read the real official manufacturer PDF datasheet (never invent voltage limits, capacitor minimums, or pin directions from memory).',
          '3. Compile JSON with exact `sectionRef` and verbatim `sourceQuote` aligned to real board pins.',
          '4. Validate with `ohmwatch_validate_datasheet_draft(draftJson, scanId, strictQuotes=true)`.',
          '5. Present the dry-run summary and the exact interactive `node src/index.ts datasheet approve ...` command for the human to run.',
        ].join('\n'),
      };
    }
    default:
      return { error: 'Unknown prompt' };
  }
}

const SUPPORTED_MCP_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
const IGNORED_NOTIFICATIONS = new Set(['notifications/initialized', 'notifications/cancelled']);

export type McpContextOverrides = Partial<Omit<ToolExecutionContext, 'channel' | 'store'>> & {
  batch2Adapters?: Partial<Batch2ReadonlyAdapters>;
};

const ok = (id: JsonRpcRequest['id'], result: unknown) => ({ jsonrpc: '2.0', id, result });
const toolErr = (id: JsonRpcRequest['id'], error = toolFailure()) =>
  ok(id, { isError: true, structuredContent: { error },
    content: [{ type: 'text', text: error.code + ' ' + error.message + ' [' + error.correlationId + ']' }] });

export async function handleMcpRequest(
  req: JsonRpcRequest,
  toolVersion: string,
  store?: WorkflowStore,
  ctxOverrides?: McpContextOverrides,
  pages = new ToolPages(),
): Promise<Record<string, unknown> | null> {
  if (IGNORED_NOTIFICATIONS.has(req.method) || req.id === undefined) return null;
  if (!validFields(req) || Buffer.byteLength(JSON.stringify(req)) > MAX_FRAME) {
    return { jsonrpc: '2.0', id: null, error: { code: -32602, message: 'Request exceeds field or frame limit' } };
  }
  const wfStore = store ?? new WorkflowStore();

  try {
    if (req.method === 'initialize') {
      const requested = typeof req.params?.protocolVersion === 'string' ? req.params.protocolVersion.trim() : '';
      return ok(req.id, {
        protocolVersion: SUPPORTED_MCP_PROTOCOLS.has(requested) ? requested : '2024-11-05',
        capabilities: { tools: {}, prompts: {} },
        serverInfo: { name: 'ohmwatch', version: toolVersion },
      });
    }
    if (req.method === 'ping') return ok(req.id, {});
    if (req.method === 'tools/list') return ok(req.id, { tools: ALL_MCP_TOOL_DEFINITIONS });
    if (req.method === 'tools/call') {
      const name = String(req.params?.name || '');
      const continuation = (req.params?._meta as Record<string, unknown> | undefined)?.continuation;
      if (typeof continuation === 'string') {
        try {
          return ok(req.id, { content: [{ type: 'text', text: pages.next(name, continuation) }] });
        } catch (error) {
          return toolErr(req.id, toolFailure(error instanceof CursorExpired ? 'CURSOR_EXPIRED' : 'INVALID_ARGUMENTS'));
        }
      }
      const allowedRoots = getTrustedProjectRoots(ctxOverrides?.allowedRoots);
    const outcome = isBatch2McpTool(name)
        ? await dispatchBatch2McpTool(name, req.params?.arguments, {
            store: wfStore,
            toolVersion,
            allowedRoots,
            authorizedProjectId: ctxOverrides?.authorizedProjectId,
            authorizedProjectPath: ctxOverrides?.authorizedProjectPath,
            batch2Adapters: ctxOverrides?.batch2Adapters,
          })
        : await dispatchMcpTool(name, req.params?.arguments, { store: wfStore, ...ctxOverrides, allowedRoots });
      if (!outcome.ok) return toolErr(req.id, toolFailure(outcome.error?.code, outcome.error?.correlationId, outcome.error?.message));
      return ok(req.id, { content: [{ type: 'text', text: pages.start(name, outcome.output) }] });
    }
    if (req.method === 'prompts/list') return ok(req.id, { prompts: MCP_PROMPT_DEFINITIONS });
    if (req.method === 'prompts/get') {
      const name = typeof req.params?.name === 'string' ? req.params.name.trim() : '';
      const rawArgs =
        req.params?.arguments && typeof req.params.arguments === 'object' && !Array.isArray(req.params.arguments)
          ? (req.params.arguments as Record<string, unknown>)
          : {};
      const rendered = renderMcpPrompt(name, rawArgs);
      if ('error' in rendered) {
        return { jsonrpc: '2.0', id: req.id, error: { code: -32602, message: rendered.error } };
      }
      return ok(req.id, {
        description: rendered.description,
        messages: [{ role: 'user', content: { type: 'text', text: rendered.text } }],
      });
    }
    return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } };
  } catch {
    return toolErr(req.id);
  }
}

async function readHostFile(root: string, path: string, limit: number): Promise<Buffer> {
  const parts = path.split('/');
  if (parts.length > 8 || parts.some(p => !/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u.test(p)
      || /[. ]$/.test(p) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p))) throw new Error('Invalid path');
  let file = root;
  for (const part of parts) {
    file = join(file, part);
    if ((await lstat(file)).isSymbolicLink()) throw new Error('Link rejected');
  }
  const canonical = await realpath(file);
  const rel = relative(root, canonical);
  // path.relative compares Windows paths case-insensitively and preserves POSIX case.
  if (isAbsolute(rel) || rel.startsWith('..') || relative(file, canonical) !== '') throw new Error('Outside root');
  const before = await lstat(file);
  if (!before.isFile() || before.nlink !== 1 || before.size > limit) throw new Error('Invalid file');
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    if (stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size ||
        await realpath(file) !== canonical) throw new Error('File changed');
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw new Error('Short read');
      offset += bytesRead;
    }
    return data;
  } finally {
    await handle.close();
  }
}

// Host-only OHMWATCH_PDF_ROOT/manifest.json is an array of { pdfIndexId, path, sha256 }.
// Invalid or unavailable entries stay absent so the registry reports UNKNOWN.
export async function loadTrustedPdfIndexes(root = process.env.OHMWATCH_PDF_ROOT): Promise<ReadonlyMap<string, PdfPageIndex>> {
  const indexes = new Map<string, PdfPageIndex>();
  if (!root || !isAbsolute(root)) return indexes;
  try {
    const supplied = resolve(root);
    const volume = parse(supplied).root;
    if (supplied === volume) return indexes;
    // Windows realpath expands 8.3 names. Reject links before using the expanded root.
    for (let part = supplied; part !== volume; part = dirname(part)) {
      if ((await lstat(part)).isSymbolicLink()) return indexes;
    }
    const dir = await realpath(supplied);
    if (dir === parse(dir).root || (process.platform !== 'win32' && dir !== supplied)) return indexes;
    const entries: unknown = JSON.parse((await readHostFile(dir, 'manifest.json', 65536)).toString('utf8'));
    if (!Array.isArray(entries) || entries.length > 16 ||
        new Set(entries.map(entry => entry?.pdfIndexId)).size !== entries.length) return indexes;
    let remaining = 64 * 1024 * 1024;
    for (const entry of entries) {
      const { pdfIndexId, path, sha256 } = entry ?? {};
      if (typeof pdfIndexId !== 'string' || !/^[\w-]{1,80}$/.test(pdfIndexId) ||
          typeof path !== 'string' || !/\.pdf$/i.test(path) ||
          typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) continue;
      try {
        const bytes = await readHostFile(dir, path, Math.min(remaining, 16 * 1024 * 1024));
        remaining -= bytes.length;
        if (bytes.subarray(0, 5).toString() !== '%PDF-' || createHash('sha256').update(bytes).digest('hex') !== sha256) continue;
        const index = await buildPdfPageIndex(bytes);
        if (index.documentSha256 === sha256) indexes.set(pdfIndexId, index);
      } catch { /* One unavailable document does not invalidate other entries. */ }
    }
  } catch { /* Missing or invalid host manifest disables citation trust. */ }
  return indexes;
}

export async function startMcpStdioServer(toolVersion: string): Promise<void> {
  const currentAdapters = getBatch2ReadonlyAdapters();
  if (!currentAdapters.bomCostdown && !currentAdapters.whatIfPreview && !currentAdapters.bringupPlan) {
    registerDefaultBatch2ReadonlyAdapters();
  }
  const trustedPdfIndexes = await loadTrustedPdfIndexes();
  const pages = new ToolPages();
  for await (const line of readFrames(process.stdin)) {
    if (line !== null && !line.trim()) continue;
    let resp;
    try {
      if (line === null) throw new Error();
      resp = await handleMcpRequest(JSON.parse(line) as JsonRpcRequest, toolVersion, undefined, { trustedPdfIndexes }, pages);
    } catch {
      resp = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid or oversized JSON frame' } };
    }
    if (resp) await writeFrame(process.stdout, resp);
  }
}
