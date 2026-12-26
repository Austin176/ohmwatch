// SPDX-License-Identifier: AGPL-3.0-only
import { LlmGatewayError } from '../providerErrors.ts';

export function streamDeadline(timeoutMs: number, remainingReviewMs?: number, abortSignal?: AbortSignal) {
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = (): void => controller.abort('EXTERNAL_ABORT');
  if (abortSignal?.aborted) onExternalAbort();
  abortSignal?.addEventListener('abort', onExternalAbort, { once: true });
  let phase: 'HEADERS' | 'IDLE' | 'TOTAL' = 'HEADERS';
  const expire = (stage: typeof phase) => {
    if (controller.signal.aborted) return;
    timedOut = true;
    phase = stage;
    controller.abort('REQUEST_TIMEOUT');
  };
  let timer = setTimeout(() => expire('HEADERS'), timeoutMs);
  const absolute = setTimeout(() => expire('TOTAL'), Math.min(remainingReviewMs ?? timeoutMs, 600_000));
  const progress = () => {
    if (controller.signal.aborted) return;
    clearTimeout(timer);
    timer = setTimeout(() => expire('IDLE'), timeoutMs);
  };
  return { controller, progress, get phase() { return phase; }, get timedOut() { return timedOut; },
    close() {
      clearTimeout(timer);
      clearTimeout(absolute);
      abortSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

export async function readEvents(response: Response, maxBytes: number,
  errOpts: { providerId: string; requestId: string; knownSecrets: ReadonlyArray<string> },
  consumeData: (data: string) => boolean, chars: () => number) {
  if (!response.body) throw new LlmGatewayError('LLM_RESPONSE_INVALID', 'Missing stream.', errOpts);
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let buffer = '';
  let eventData: string[] = [];
  const consumeLine = (line: string): boolean => {
    if (line === '') {
      if (!eventData.length) return false;
      const done = consumeData(eventData.join('\n'));
      eventData = [];
      return done;
    }
    if (line.startsWith('data:')) eventData.push(line.slice(5).replace(/^ /, ''));
    return false;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new LlmGatewayError('LLM_OUTPUT_TOO_LARGE', 'Provider SSE body exceeded the configured byte budget.', {
        providerId: errOpts.providerId, requestId: errOpts.requestId, knownSecrets: errOpts.knownSecrets, streamed: true, outputChars: chars(),
      });
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (consumeLine(line)) {
          try { await reader.cancel('SSE_DONE'); } catch { /* ignore */ }
          return;
        }
      }
    }
    buffer += decoder.decode();
    if (buffer) consumeLine(buffer.replace(/\r$/, ''));
    if (eventData.length) consumeData(eventData.join('\n'));
  } catch (err) {
    void reader.cancel().catch(() => {});
    if (err instanceof TypeError && 'code' in err && err.code === 'ERR_ENCODING_INVALID_ENCODED_DATA')
      throw new LlmGatewayError('LLM_RESPONSE_INVALID', 'Invalid SSE encoding.', errOpts);
    throw err;
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}
