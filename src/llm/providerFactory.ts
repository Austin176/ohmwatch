import {
  resolveLlmConfigFromEnv,
  type OpenAiCompatibleProviderConfig,
} from './providerConfig.ts';
import {
  OpenAiCompatibleLlmProvider,
  type OpenAiCompatibleProviderDeps,
} from './providers/openaiCompatibleProvider.ts';
import type { LLMProvider } from './providerResponse.ts';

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
): LLMProvider {
  const config = resolveLlmConfigFromEnv(env);
  return new OpenAiCompatibleLlmProvider(config, deps);
}
