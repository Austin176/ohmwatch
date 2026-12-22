// SPDX-License-Identifier: AGPL-3.0-only
import { HARD_MAX_LLM_OUTPUT_TOKENS, HARD_MAX_LLM_TIMEOUT_MS, resolveLlmConfigFromEnv, type OpenAiCompatibleProviderConfig } from './providerConfig.ts';
import { OpenAiCompatibleLlmProvider, type OpenAiCompatibleProviderDeps } from './providers/openaiCompatibleProvider.ts';
import { createNativeProvider } from './providers/native.ts';
import type { LLMProvider } from './providerResponse.ts';

export interface LlmProviderRuntimeOverrides {
  readonly timeoutMs?: number;
  readonly maxOutputTokens?: number;
  readonly maxOutputBytes?: number;
  readonly enableWebSearch?: boolean;
  readonly model?: string;
}

export const createOpenAiCompatibleProvider = (
  config: OpenAiCompatibleProviderConfig,
  deps?: OpenAiCompatibleProviderDeps,
): LLMProvider => config.native ? createNativeProvider(config, config.native, deps) : new OpenAiCompatibleLlmProvider(config, deps);

const clampInt = (v: number, min: number, max: number) => Math.min(Math.max(min, Math.floor(v)), max);

export function createLlmProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  deps?: OpenAiCompatibleProviderDeps,
  overrides?: LlmProviderRuntimeOverrides,
): LLMProvider {
  const base = resolveLlmConfigFromEnv(env);
  return createOpenAiCompatibleProvider({
    ...base,
    ...(overrides?.model?.trim() ? { model: overrides.model.trim() } : {}),
    ...(typeof overrides?.timeoutMs === 'number' ? { timeoutMs: clampInt(overrides.timeoutMs, 100, HARD_MAX_LLM_TIMEOUT_MS) } : {}),
    ...(typeof overrides?.maxOutputTokens === 'number' ? { maxOutputTokens: clampInt(overrides.maxOutputTokens, 16, HARD_MAX_LLM_OUTPUT_TOKENS) } : {}),
    ...(typeof overrides?.maxOutputBytes === 'number' ? { maxOutputBytes: clampInt(overrides.maxOutputBytes, 128, 256 * 1024) } : {}),
    ...(typeof overrides?.enableWebSearch === 'boolean' ? { enableWebSearch: overrides.enableWebSearch } : {}),
  }, deps);
}
