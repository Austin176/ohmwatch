// SPDX-License-Identifier: AGPL-3.0-only
import { HARD_MAX_LLM_TIMEOUT_MS } from './providerConfig.ts';

const openAiReasoning = /^(?:openai\/)?(?:gpt-[5-9](?:[.-]|$)|o[134](?:-|$))/i;
const otherReasoning = /reasoner|thinking|\br1\b|qwen(?:3|4)|qwq|deepseek-(?:v4|flash)|glm-[45]|gemini-(?:2\.5|[34])|claude-(?:sonnet|opus|fable)-[45]|kimi-k[23]|grok-[45]|doubao-seed|minimax-m|xing4/i;

export function reasoningBudgetFor(modelId: string | undefined) {
  const model = modelId?.trim() ?? '';
  if (openAiReasoning.test(model) || otherReasoning.test(model)) {
    return { timeoutMs: HARD_MAX_LLM_TIMEOUT_MS, totalReviewMs: 540_000, maxOutputTokens: 12288,
      maxRetryOutputTokens: 16384, maxOutputBytes: 128 * 1024 };
  }
}

export function resolveAdaptiveAiReviewBudget({ providerId, modelId }: { providerId: string; modelId: string }) {
  return reasoningBudgetFor(modelId) ?? (providerId.trim().toLowerCase() === 'ollama'
    ? { timeoutMs: 120_000, totalReviewMs: 360_000, maxOutputTokens: 6144 }
    : { timeoutMs: 60_000, totalReviewMs: 180_000, maxOutputTokens: 6144 });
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
    ...(budgeted && { thinking_budget: Math.min(2048, limit) }),
    ...(dashscope && search && { enable_search: true }),
  };
}
