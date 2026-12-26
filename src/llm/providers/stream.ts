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
  consumeData: (data: string) => boolean, chars: () => number, tailDone?: () => boolean) {
  if (!response.body) throw new LlmGatewayError('LLM_RESPONSE_INVALID', 'Missing stream.', errOpts);
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let buffer = '';
  let eventData: string[] = [];
  let previousCR = false;
  const dispatch = () => {
    const data = eventData.join('\n').trim();
    eventData = [];
    return consumeData(data);
  };
  const consumeLine = (line: string): boolean => {
    if (line === '') {
      if (!eventData.length) return false;
      return dispatch();
    }
    if (/^event:\s*error\s*$/i.test(line)) throw new LlmGatewayError('LLM_RESPONSE_INVALID', 'Provider SSE error event.', errOpts);
    if (line.startsWith('data:')) {
      const next = line.slice(5).replace(/^ /, '');
      // Some relays omit the blank separator between complete JSON events.
      if (eventData.length === 1 && /^\s*(?:\{|\[DONE\])/.test(next) &&
          /(?:\}|\[DONE\])\s*$/.test(eventData[0]) && dispatch()) return true;
      eventData.push(next);
    }
    return false;
  };
  let tailTimer: ReturnType<typeof setTimeout> | undefined;
  let tail: Promise<void> | undefined;
  try {
    for (;;) {
      if (tailDone?.()) tail ??= new Promise<void>(resolve => { tailTimer = setTimeout(resolve, 50); });
      const next = tail ? await Promise.race([reader.read(), tail]) : await reader.read();
      if (!next) {
        void reader.cancel().catch(() => {});
        if (buffer.trim() || eventData.length) throw new LlmGatewayError('LLM_RESPONSE_INVALID', 'Incomplete SSE tail.', errOpts);
        return;
      }
      const { done, value } = next;
      if (done) break;
      if (!value) continue;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new LlmGatewayError('LLM_OUTPUT_TOO_LARGE', 'Provider SSE body exceeded the configured byte budget.', {
        providerId: errOpts.providerId, requestId: errOpts.requestId, knownSecrets: errOpts.knownSecrets, streamed: true, outputChars: chars(),
      });
      const chunk = decoder.decode(value, { stream: true });
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        const ch = chunk[i];
        const skip = previousCR && ch === '\n';
        previousCR = ch === '\r';
        if (ch !== '\n' && !previousCR) continue;
        const line = buffer + chunk.slice(start, i);
        start = i + 1;
        buffer = '';
        if (!skip && consumeLine(line)) {
          void reader.cancel('SSE_DONE').catch(() => {});
          return;
        }
      }
      buffer += chunk.slice(start);
    }
    buffer += decoder.decode();
    if (buffer && consumeLine(buffer)) return;
    if (eventData.length) dispatch();
  } catch (err) {
    void reader.cancel().catch(() => {});
    if (err instanceof TypeError && 'code' in err && err.code === 'ERR_ENCODING_INVALID_ENCODED_DATA')
      throw new LlmGatewayError('LLM_RESPONSE_INVALID', 'Invalid SSE encoding.', errOpts);
    throw err;
  } finally {
    clearTimeout(tailTimer);
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}
