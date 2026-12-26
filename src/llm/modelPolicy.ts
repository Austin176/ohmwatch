// SPDX-License-Identifier: AGPL-3.0-only
import { LlmGatewayError } from './providerErrors.ts';
import { HARD_MAX_LLM_TIMEOUT_MS, type OpenAiCompatibleProviderConfig } from './providerConfig.ts';

const openAiReasoning = /^(?:openai\/)?(?:gpt-[5-9](?:[.-]|$)|o[134](?:-|$))/i;
const otherReasoning = /reasoner|thinking|\br1\b|qwen(?:3|4)|qwq|deepseek-(?:v4|flash)|glm-[45]|gemini-(?:2\.5|[34])|claude-(?:sonnet|opus|fable)-[45]|kimi-k[23]|grok-[45]|doubao-seed|minimax-m|xing4/i;

export function reasoningBudgetFor(modelId: string | undefined) {
  const model = modelId?.trim() ?? '';
  if (openAiReasoning.test(model) || otherReasoning.test(model)) {
    return { timeoutMs: HARD_MAX_LLM_TIMEOUT_MS, totalReviewMs: 540_000, maxOutputTokens: 12288,
      maxRetryOutputTokens: 16384, maxOutputBytes: 256 * 1024 };
  }
}

export function resolveAdaptiveAiReviewBudget({ providerId, modelId }: { providerId: string; modelId: string }) {
  return reasoningBudgetFor(modelId) ?? (providerId.trim().toLowerCase() === 'ollama'
    ? { timeoutMs: 120_000, totalReviewMs: 360_000, maxOutputTokens: 6144, maxRetryOutputTokens: 12288 }
    : { timeoutMs: 60_000, totalReviewMs: 180_000, maxOutputTokens: 6144, maxRetryOutputTokens: 12288 });
}

// Chat Completions counts reasoning against the completion limit. Never send both limits.
export function chatTokenLimit(model: string, limit: number) {
  return openAiReasoning.test(model) ? { max_completion_tokens: limit } : { max_tokens: limit };
}

// K3.1 Pro can emit the inner task fields at the top level in plain JSON mode.
export function chatStructuredOutputMode(model: string): 'json_schema' | 'json_object' {
  return /^kimi-k3\.1-pro(?:-highspeed)?$/i.test(model) ? 'json_schema' : 'json_object';
}

export function chatModelOptions(host: string, model: string, limit: number, search: boolean) {
  const dashscope = host === 'dashscope.aliyuncs.com' || host === 'dashscope-intl.aliyuncs.com';
  const budgeted = dashscope && /^(?:qwen3\.[5-9]|qwen4-max)/i.test(model);
  return {
    ...chatTokenLimit(model, limit),
    ...(!openAiReasoning.test(model) && !otherReasoning.test(model) && { temperature: 0 }),
    ...(host === 'api.deepseek.com' && /^(?:deepseek-flash|deepseek-v4(?:\.1)?-flash)(?:-|$)/i.test(model)
      && { thinking: { type: 'disabled' } }),
    ...(dashscope && /^deepseek-r1/i.test(model) && { enable_thinking: false }),
    ...(budgeted && limit > 16 && { thinking_budget: Math.min(2048, limit - 16) }),
    ...(dashscope && search && { enable_search: true }),
  };
}

const effortPolicies = [
  { protocols: ['openai-compatible', 'openai-responses', 'azure'], family: openAiReasoning, levels: ['minimal','low','medium','high','xhigh'] },
  { protocols: ['gemini'], family: /^gemini-4-carbon$/i, levels: ['low','medium','high'] },
  { protocols: ['gemini'], family: /^gemini-4-(?:helium|neon)$/i, levels: ['low','medium','high','xhigh'] },
  { protocols: ['openai-compatible'], family: /^(?:deepseek-v4|minimax-m[4-9]|glm-5|kimi-k3|qwen4|claude-(?:opus|fable)-5|gemini-4)(?:[.-]|$)/i,
    levels: ['minimal','low','medium','high'], customOnly: true },
];

export function validateReasoning(config: OpenAiCompatibleProviderConfig) {
  const model = config.deploymentModel ?? config.model;
  const { native, reasoningEffort: effort, thinkingBudget: budget, includeThoughts } = config;
  const invalid = () => { throw new LlmGatewayError('LLM_CONFIG_INVALID', 'Unsupported reasoning configuration for protocol or model.'); };
  if (budget !== undefined && (native !== 'anthropic' || !Number.isSafeInteger(budget) || budget < 1024 || budget > 64000 || (config.maxOutputTokens !== undefined && budget + 16 > config.maxOutputTokens))) invalid();
  if (includeThoughts !== undefined && (native !== 'gemini' || !effort || typeof includeThoughts !== 'boolean')) invalid();
  if (effort === undefined) return;
  const policy = effortPolicies.find(p => p.protocols.includes(native ?? 'openai-compatible') &&
    (!p.customOnly || config.allowCustomEndpoint) && p.family.test(model));
  if (!policy?.levels.includes(effort)) invalid();
}
