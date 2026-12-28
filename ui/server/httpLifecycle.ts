import type { IncomingMessage, Server, ServerResponse } from 'node:http';

export function configureTimeouts(server: Server) {
  server.requestTimeout = 660_000;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;
}

export function clientSignal(req: IncomingMessage, res: ServerResponse): AbortSignal {
  const controller = new AbortController();
  const cancel = () => {
    if (!res.writableEnded) controller.abort();
  };
  // A fully consumed request also emits close. The response tracks later disconnects.
  req.once('close', () => { if (!req.complete || req.socket.destroyed) cancel(); });
  res.once('close', cancel);
  if (res.destroyed || req.socket.destroyed) cancel();
  return controller.signal;
}

// Request-local state stays on the HTTP event loop. A disconnect after publication
// cannot revoke a result that was already persisted.
export function scanPublication(requestId: string, signal: AbortSignal, res: ServerResponse) {
  let state: 'pending' | 'cancelled' | 'committed' = 'pending';
  const cancel = () => { if (state === 'pending') state = 'cancelled'; };
  signal.addEventListener('abort', cancel, { once: true });
  function check() {
    if (state !== 'pending' || signal.aborted || res.destroyed || !res.socket || res.socket.destroyed || res.socket.readableEnded)
      throw new Error('SCAN_CANCELLED: ' + requestId);
  }
  async function checkpoint() {
    check();
    // The first immediate can run in the same turn as the request callback.
    // Cross a complete poll/close cycle before resuming synchronous work.
    await new Promise<void>(done => setImmediate(() => setImmediate(done)));
    check();
  }
  return {
    checkpoint,
    async commit(publish: () => void) {
      await checkpoint();
      check();
      publish();
      state = 'committed';
      signal.removeEventListener('abort', cancel);
    },
  };
}
