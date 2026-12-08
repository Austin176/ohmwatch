// SPDX-License-Identifier: AGPL-3.0-only
import {
  HARD_MAX_LLM_OUTPUT_TOKENS,
  HARD_MAX_LLM_TIMEOUT_MS,
  resolveLlmConfigFromEnv,
  type OpenAiCompatibleProviderConfig,
} from './providerConfig.ts';
import {
  OpenAiCompatibleLlmProvider,
  type OpenAiCompatibleProviderDeps,
} from './providers/openaiCompatibleProvider.ts';
import type { LLMProvider } from './providerResponse.ts';

export interface LlmProviderRuntimeOverrides {
  readonly timeoutMs?: number;
  readonly maxOutputTokens?: number;
  readonly maxOutputBytes?: number;
}

export function createOpenAiCompatibleProvider(
  config: OpenAiCompatibleProviderConfig,
  deps?: OpenAiCompatibleProviderDeps,
): LLMProvider {
  return new OpenAiCompatibleLlmProvider(config, deps);
}

/**
 * Instantiates the configured read-only OpenAI-compatible LLM provider from runtime env vars.
 * Must ONLY be called when AI review has been explicitly enabled by the user.
 */
export function createLlmProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  deps?: OpenAiCompatibleProviderDeps,
  overrides?: LlmProviderRuntimeOverrides,
): LLMProvider {
  const baseConfig = resolveLlmConfigFromEnv(env);
  const config: OpenAiCompatibleProviderConfig = {
    ...baseConfig,
    ...(typeof overrides?.timeoutMs === 'number'
      ? { timeoutMs: Math.min(Math.max(100, Math.floor(overrides.timeoutMs)), HARD_MAX_LLM_TIMEOUT_MS) }
      : {}),
    ...(typeof overrides?.maxOutputTokens === 'number'
      ? {
          maxOutputTokens: Math.min(
            Math.max(16, Math.floor(overrides.maxOutputTokens)),
            HARD_MAX_LLM_OUTPUT_TOKENS,
          ),
        }
      : {}),
    ...(typeof overrides?.maxOutputBytes === 'number'
      ? { maxOutputBytes: Math.min(Math.max(128, Math.floor(overrides.maxOutputBytes)), 256 * 1024) }
      : {}),
  };
  return new OpenAiCompatibleLlmProvider(config, deps);
}
