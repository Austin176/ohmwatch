// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { runPlannedAgent } from '../src/agent/executor.ts';
import { runReadOnlyPlannedAgent } from '../src/agent/public.ts';
import * as providerModule from '../src/llm/provider.ts';
import {
  ControlledLLMGateway,
  ProviderError,
  createHttpProvider,
  defaultHttpTransport,
  validateProviderEndpoint,
  validateStrictLlmEndpoint,
  type LLMProvider,
  type LlmModelConfig,
  type LlmProtocol,
} from '../src/llm/provider.ts';
import { WorkflowStore } from '../src/security/approval.ts';
import { createLegacyHttpProviderForTest } from './support/legacy-http-provider-harness.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, out);
    } else if (entry.isFile() && /\.(ts|js|mjs|cjs)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function makeTempProject(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.eprj3`), JSON.stringify({ name }), 'utf-8');
  return dir;
}

function makeMinimalSnapshot(name: string): ProjectSnapshot {
  return {
    projectName: name,
    capturedAt: '2026-12-07T23:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components: [],
    nets: [],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'clean',
    pcbDrcItems: [],
  };
}

// ============================================================================
// P4312-01: Direct createHttpProvider() unconditionally fails closed
// ============================================================================

test('P4312-01: direct createHttpProvider() fails unconditionally across all protocols with 0 fetch calls and no env bypass', () => {
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls++;
    throw new Error('fetch must never be invoked by retired createHttpProvider');
  }) as typeof fetch;

  const configs: LlmModelConfig[] = [
    {
      id: 'openai-legacy',
      vendor: 'OpenAI',
      protocol: 'openai-compatible',
      model: 'gpt-4o-mini',
      baseUrl: 'https://api.openai.com/v1',
      apiKeyEnv: 'OPENAI_API_KEY',
    },
    {
      id: 'anthropic-legacy',
      vendor: 'Anthropic',
      protocol: 'anthropic',
      model: 'claude-3-5-sonnet-latest',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
    },
    {
      id: 'gemini-legacy',
      vendor: 'Google-Gemini',
      protocol: 'gemini',
      model: 'gemini-2.5-flash',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKeyEnv: 'GEMINI_API_KEY',
    },
    {
      id: 'ollama-legacy',
      vendor: 'Ollama-Local',
      protocol: 'openai-compatible',
      model: 'qwen2.5:7b',
      baseUrl: 'http://127.0.0.1:11434/v1',
      allowLocalhost: true,
    },
  ];

  const origNodeEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'test';
    for (const cfg of configs) {
      assert.throws(
        () => createHttpProvider(cfg),
        (err: unknown) => {
          assert.ok(err instanceof ProviderError);
          assert.equal(err.code, 'UNSUPPORTED');
          assert.equal(err.retryable, false);
          assert.match(err.message, /LEGACY_LLM_PATH_DISABLED/);
          return true;
        },
      );
    }
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
    if (origNodeEnv !== undefined) process.env.NODE_ENV = origNodeEnv;
    else delete process.env.NODE_ENV;
  }
});

// ============================================================================
// P4312-02: new Proxy() wrap attack cannot bypass retired createHttpProvider or public Agent API
// ============================================================================

test('P4312-02: Proxy wrapping cannot construct a production legacy HTTP provider or bypass read-only Agent API', async () => {
  // 1. WeakSet / isLegacyHttpProvider band-aid is completely retired; production cannot construct any legacy HTTP provider to wrap
  assert.equal('isLegacyHttpProvider' in providerModule, false);
  assert.throws(
    () =>
      new Proxy(
        createHttpProvider({
          id: 'p',
          vendor: 'DeepSeek',
          protocol: 'openai-compatible',
          model: 'deepseek-chat',
          baseUrl: 'https://api.deepseek.com/v1',
        }),
        {},
      ),
    /LEGACY_LLM_PATH_DISABLED/,
  );

  // 2. Even if an attacker wraps a test-harness provider in new Proxy(..., {}), public Agent API still fails closed
  const root = mkdtempSync(join(tmpdir(), 'ow-p4312-proxy-'));
  try {
    const proj = makeTempProject(root, 'proj-proxy');
    const store = new WorkflowStore(join(root, 'state'));
    const harnessProvider = createLegacyHttpProviderForTest({
      id: 'harness-ds',
      vendor: 'DeepSeek',
      protocol: 'openai-compatible',
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com/v1',
    });
    const proxied = new Proxy(harnessProvider, {});

    await assert.rejects(
      () =>
        runReadOnlyPlannedAgent({
          projectPath: proj,
          task: '代理绕过测试',
          store,
          allowedRoots: [root],
          snapshotProvider: async () => makeMinimalSnapshot('proj-proxy'),
          ...({ provider: proxied } as Record<string, unknown>),
        }),
      /READONLY_PUBLIC_API_VIOLATION/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// P4312-03: Object.create() wrap attack cannot bypass retired createHttpProvider or public Agent API
// ============================================================================

test('P4312-03: Object.create wrapping cannot construct a production legacy HTTP provider or bypass read-only Agent API', async () => {
  assert.throws(
    () =>
      Object.create(
        createHttpProvider({
          id: 'oc',
          vendor: 'Anthropic',
          protocol: 'anthropic',
          model: 'claude-3-5-sonnet-latest',
          baseUrl: 'https://api.anthropic.com/v1',
        }),
      ),
    /LEGACY_LLM_PATH_DISABLED/,
  );

  const root = mkdtempSync(join(tmpdir(), 'ow-p4312-objcreate-'));
  try {
    const proj = makeTempProject(root, 'proj-objcreate');
    const store = new WorkflowStore(join(root, 'state'));
    const harnessProvider = createLegacyHttpProviderForTest({
      id: 'harness-anth',
      vendor: 'Anthropic',
      protocol: 'anthropic',
      model: 'claude-3-5-sonnet-latest',
      baseUrl: 'https://api.anthropic.com/v1',
    });
    const derived = Object.create(harnessProvider);

    await assert.rejects(
      () =>
        runReadOnlyPlannedAgent({
          projectPath: proj,
          task: '原型派生绕过测试',
          store,
          allowedRoots: [root],
          snapshotProvider: async () => makeMinimalSnapshot('proj-objcreate'),
          ...({ enableAiReview: true, provider: derived } as Record<string, unknown>),
        }),
      /READONLY_PUBLIC_API_VIOLATION/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// P4312-04: defaultHttpTransport fails closed with 0 fetch calls
// ============================================================================

test('P4312-04: defaultHttpTransport fails closed with LEGACY_LLM_PATH_DISABLED and 0 network calls', async () => {
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls++;
    throw new Error('fetch must not be called');
  }) as typeof fetch;

  try {
    await assert.rejects(
      () =>
        defaultHttpTransport(
          {
            id: 'qwen',
            vendor: 'Alibaba-Qwen',
            protocol: 'openai-compatible',
            model: 'qwen-plus',
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            apiKeyEnv: 'DASHSCOPE_API_KEY',
          },
          { systemPrompt: 'sys', userPrompt: 'usr' },
        ),
      (err: unknown) => err instanceof ProviderError && err.code === 'UNSUPPORTED' && /LEGACY_LLM_PATH_DISABLED/.test(err.message),
    );
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ============================================================================
// P4312-05: scan --ai CLI fails closed
// ============================================================================

test('P4312-05: scan --ai CLI fails closed with LEGACY_LLM_PATH_DISABLED', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p4312-scan-ai-'));
  try {
    const cli = spawnSync(
      process.execPath,
      ['src/index.ts', 'scan', '--project', 'examples/case3-buck-power', '--ai'],
      { cwd: REPO_ROOT, encoding: 'utf-8', env: { ...process.env, OHMWATCH_STATE_DIR: join(root, 'state') } },
    );
    assert.notEqual(cli.status, 0);
    assert.match(cli.stderr, /LEGACY_LLM_PATH_DISABLED/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// P4312-06: bench CLI fails closed
// ============================================================================

test('P4312-06: bench CLI fails closed with LEGACY_LLM_PATH_DISABLED', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p4312-bench-'));
  try {
    const cli = spawnSync(
      process.execPath,
      ['src/index.ts', 'bench', '--config', 'models.example.json'],
      { cwd: REPO_ROOT, encoding: 'utf-8', env: { ...process.env, OHMWATCH_STATE_DIR: join(root, 'state') } },
    );
    assert.notEqual(cli.status, 0);
    assert.match(cli.stderr, /LEGACY_LLM_PATH_DISABLED/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// P4312-07: Arbitrary unconfigured non-builtin HTTPS domains rejected in BOTH validators
// ============================================================================

test('P4312-07: arbitrary unconfigured custom HTTPS domains are rejected by both validateProviderEndpoint and validateStrictLlmEndpoint', () => {
  const arbitraryDomains = [
    'https://evil.example.com/v1',
    'https://attacker-proxy.org/v1',
    'https://rebind-toctou.invalid/v1',
    'https://api.deepseek.com.evil.net/v1',
    'https://custom-llm.corp.example/v1',
  ];

  for (const url of arbitraryDomains) {
    assert.throws(
      () => validateProviderEndpoint(url),
      (err: unknown) => err instanceof ProviderError && /CUSTOM_ENDPOINT_DISABLED/.test(err.message),
      `validateProviderEndpoint must reject arbitrary domain: ${url}`,
    );
    assert.throws(
      () => validateStrictLlmEndpoint(url),
      /CUSTOM_ENDPOINT_DISABLED/,
      `validateStrictLlmEndpoint must reject unconfigured custom domain: ${url}`,
    );
    assert.throws(
      () =>
        validateStrictLlmEndpoint(url, {
          allowCustomEndpoint: true,
          trustedCustomHosts: ['some-other-host.example.com'],
        }),
      /CUSTOM_ENDPOINT_DISABLED/,
      `validateStrictLlmEndpoint must reject mismatched trustedCustomHosts for: ${url}`,
    );
  }

  // Built-in official HTTPS hosts remain valid
  for (const builtinUrl of [
    'https://api.deepseek.com/v1',
    'https://dashscope.aliyuncs.com/compatible-mode/v1',
    'https://api.openai.com/v1',
    'https://api.anthropic.com/v1',
    'https://generativelanguage.googleapis.com/v1beta',
    'https://api.moonshot.cn/v1',
    'https://open.bigmodel.cn/api/paas/v4',
  ]) {
    assert.doesNotThrow(() => validateProviderEndpoint(builtinUrl));
  }
});

// ============================================================================
// P4312-08: Old Agent CLI & public API cannot bypass ControlledLLMGateway
// ============================================================================

test('P4312-08: agent --enable-ai-review CLI and runReadOnlyPlannedAgent cannot bypass ControlledLLMGateway', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p4312-agent-cli-'));
  try {
    const cli = spawnSync(
      process.execPath,
      ['src/index.ts', 'agent', '--project', 'examples/case3-buck-power', '--task', '审查', '--enable-ai-review'],
      { cwd: REPO_ROOT, encoding: 'utf-8', env: { ...process.env, OHMWATCH_STATE_DIR: join(root, 'state') } },
    );
    assert.notEqual(cli.status, 0);
    assert.match(cli.stderr, /--enable-ai-review|禁用|disabled|ControlledLLMGateway|read-only/i);

    const proj = makeTempProject(root, 'proj-ro-api');
    await assert.rejects(
      () =>
        runReadOnlyPlannedAgent({
          projectPath: proj,
          task: '只读审查',
          allowedRoots: [root],
          snapshotProvider: async () => makeMinimalSnapshot('proj-ro-api'),
          ...({ enableAiReview: true } as Record<string, unknown>),
        }),
      /READONLY_PUBLIC_API_VIOLATION/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// P4312-09: npm pack --dry-run excludes tests/support and legacy harness
// ============================================================================

test('P4312-09: npm pack --dry-run excludes tests/ and tests/support/legacy-http-provider-harness.ts', () => {
  const pack =
    process.platform === 'win32'
      ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm pack --dry-run --json'], {
          cwd: REPO_ROOT,
          encoding: 'utf-8',
        })
      : spawnSync('npm', ['pack', '--dry-run', '--json'], {
          cwd: REPO_ROOT,
          encoding: 'utf-8',
        });
  assert.equal(pack.status, 0, `npm pack --dry-run failed: ${pack.stderr}`);
  const parsed = JSON.parse(pack.stdout) as Array<{ files: Array<{ path: string }> }>;
  assert.ok(Array.isArray(parsed) && parsed.length > 0);
  const paths = parsed[0].files.map((f) => f.path);

  const testFiles = paths.filter((p) => p.startsWith('tests/') || p.includes('legacy-http-provider-harness'));
  assert.deepEqual(testFiles, [], `npm pack must never include tests/ or test harness files: ${testFiles.join(', ')}`);
  const exampleFiles = paths.filter((p) => p.startsWith('examples/'));
  assert.deepEqual(exampleFiles, [], `npm pack must not include examples/: ${exampleFiles.join(', ')}`);
  assert.ok(paths.includes('src/llm/controlledGateway.ts'));
  assert.ok(paths.includes('src/llm/provider.ts'));
});

// ============================================================================
// P4312-10: Static source audit confirms zero legacy fetch() in src/llm/provider.ts
//           and ControlledLLMGateway's OpenAiCompatibleLlmProvider is the sole real LLM fetch
// ============================================================================

test('P4312-10: static source audit confirms zero legacy HTTP fetch in src/llm/provider.ts and approved LLM provider egress in src/', () => {
  const providerSrc = readFileSync(join(REPO_ROOT, 'src', 'llm', 'provider.ts'), 'utf-8');
  assert.doesNotMatch(providerSrc, /\bfetch\s*\(/, 'src/llm/provider.ts must contain ZERO fetch() calls');
  assert.doesNotMatch(providerSrc, /LEGACY_HTTP_PROVIDERS/, 'WeakSet LEGACY_HTTP_PROVIDERS must be removed');
  assert.doesNotMatch(providerSrc, /isLegacyHttpProvider/, 'isLegacyHttpProvider must be removed');
  assert.doesNotMatch(providerSrc, /\/chat\/completions|\/messages|:generateContent/, 'No legacy protocol URLs in provider.ts');
  assert.doesNotMatch(providerSrc, /NODE_ENV|execArgv/, 'No environment/runtime flag backdoor in provider.ts');

  const srcFiles = walkTsFiles(join(REPO_ROOT, 'src'));
  const fetchCallFiles: string[] = [];
  const pinnedClients: string[] = [];
  const supportImportFiles: string[] = [];

  for (const file of srcFiles) {
    const rel = relative(REPO_ROOT, file).replace(/\\/g, '/');
    const content = readFileSync(file, 'utf-8');
    // Strip comments before checking actual call expressions
    const codeOnly = content.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    if (/\b(?:globalThis\.)?fetch\s*\(|\bfetchFn\s*\(/.test(codeOnly)) {
      fetchCallFiles.push(rel);
    }
    if (/\bcheckedFetch\s*\(/.test(codeOnly)) pinnedClients.push(rel);
    if (/tests\/support|legacy-http-provider-harness/.test(codeOnly)) {
      supportImportFiles.push(rel);
    }
    assert.doesNotMatch(
      codeOnly,
      /\b(?:https?|net|tls)\.(?:request|get|connect)\s*\(|\bnew\s+WebSocket\s*\(/,
      `Unexpected raw network client in ${rel}`,
    );
  }

  assert.deepEqual(supportImportFiles, [], `Production src/ must NEVER import tests/support: ${supportImportFiles.join(', ')}`);
  assert.deepEqual(
    fetchCallFiles,
    ['src/datasheet/sourceAdapters.ts', 'src/llm/providers/transport.ts'],
    `Authorized HTTP fetch egress in src/ must be strictly limited to datasheet/sourceAdapters.ts and llm/providers/transport.ts (found: ${fetchCallFiles.join(', ')})`,
  );
  assert.deepEqual(pinnedClients, ['src/llm/providers/native.ts', 'src/llm/providers/openaiCompatibleProvider.ts', 'src/llm/providers/transport.ts']);
  const dsAdapterSrc = readFileSync(join(REPO_ROOT, 'src', 'datasheet', 'sourceAdapters.ts'), 'utf-8');
  assert.doesNotMatch(
    dsAdapterSrc,
    /\/chat\/completions|\/messages|:generateContent|Authorization/i,
    'src/datasheet/sourceAdapters.ts must never invoke LLM endpoints or send auth headers',
  );
});

// ============================================================================
// P4312-11: Default OFF triggers 0 provider calls
// ============================================================================

test('P4312-11: default OFF (enableAiReview=false) triggers 0 provider calls across Gateway and Planned Agent', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p4312-default-off-calls-'));
  try {
    const store = new WorkflowStore(join(root, 'state'));
    let gatewayProviderCalls = 0;
    const spyProvider: LLMProvider = {
      providerId: 'spy-provider',
      model: 'qwen-plus',
      validateConfig: () => ({ valid: true, errors: [] }),
      getCapabilities: () => ({
        providerType: 'mock',
        endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        model: 'qwen-plus',
        apiProtocolVersion: 'openai-chat-completions-v1',
        structuredOutputMode: 'json_object',
        supportsTools: false,
        timeoutMs: 30_000,
        maxOutputTokens: 1024,
      }),
      async generate() {
        gatewayProviderCalls++;
        throw new Error('Provider must never be called when enableAiReview=false');
      },
    };

    const gw = new ControlledLLMGateway({ store, provider: spyProvider });
    const res = await gw.invoke({ runId: 'run_off_1', untrustedData: 'should not invoke' });
    assert.equal(res.executed, false);
    assert.equal(res.skippedReason, 'AI_REVIEW_DISABLED');
    assert.equal(gatewayProviderCalls, 0);

    let legacyProviderCalls = 0;
    const proj = makeTempProject(root, 'proj-off-1');
    const agentRes = await runPlannedAgent({
      projectPath: proj,
      task: '默认只读审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeMinimalSnapshot('proj-off-1'),
      provider: {
        id: 'spy-legacy',
        vendor: 'Spy',
        capabilities: { toolCalling: false, jsonSchema: true, streaming: false },
        async chat() {
          legacyProviderCalls++;
          throw new Error('Legacy provider must never be called when enableAiReview is default false');
        },
      },
    });
    assert.ok(agentRes.state === 'SUCCEEDED' || agentRes.state === 'DEGRADED');
    assert.equal(agentRes.errorCode, undefined);
    assert.equal(legacyProviderCalls, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// P4312-12: Default OFF triggers 0 globalThis.fetch network requests
// ============================================================================

test('P4312-12: default OFF triggers 0 globalThis.fetch network requests across Gateway, ReadOnly API, and Planned Agent', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p4312-default-off-net-'));
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls++;
    throw new Error('Zero network requests permitted when AI review is disabled');
  }) as typeof fetch;

  try {
    const store = new WorkflowStore(join(root, 'state'));
    const proj = makeTempProject(root, 'proj-off-net');

    const gw = new ControlledLLMGateway({ store });
    const gwRes = await gw.invoke({ runId: 'run_net_0', untrustedData: 'offline check' });
    assert.equal(gwRes.executed, false);
    assert.equal(gwRes.skippedReason, 'AI_REVIEW_DISABLED');

    const roRes = await runReadOnlyPlannedAgent({
      projectPath: proj,
      task: '只读离线验证',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeMinimalSnapshot('proj-off-net'),
    });
    assert.ok(roRes.state === 'SUCCEEDED' || roRes.state === 'DEGRADED');
    assert.equal(roRes.errorCode, undefined);

    const plannedRes = await runPlannedAgent({
      projectPath: proj,
      task: '离线规划验证',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeMinimalSnapshot('proj-off-net'),
    });
    assert.ok(plannedRes.state === 'SUCCEEDED' || plannedRes.state === 'DEGRADED');
    assert.equal(plannedRes.errorCode, undefined);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
    rmSync(root, { recursive: true, force: true });
  }
});

// Keep LlmProtocol type imported cleanly for multi-protocol checks
const _PROTOCOL_LIST: readonly LlmProtocol[] = ['openai-compatible', 'anthropic', 'gemini'];
assert.equal(_PROTOCOL_LIST.length, 3);
