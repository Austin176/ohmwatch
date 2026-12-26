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
