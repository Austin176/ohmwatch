// SPDX-License-Identifier: AGPL-3.0-only
import { validFocusField } from '../focusFields.ts';
import { request } from 'node:http';

export async function focusDesktop(args: Record<string, unknown>) {
  const { port } = args;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error('Invalid argument: port');
  const token = args.token ?? process.env.OHMWATCH_DESKTOP_TOKEN;
  if (token !== undefined && (typeof token !== 'string' || !/^[!-~]{1,512}$/.test(token)))
    throw new Error('Invalid argument: token');
  if (args.project !== undefined && args.projectHint !== undefined && args.project !== args.projectHint)
    throw new Error('Invalid argument: conflicting project names');
  const payload: Record<string, string> = {};
  for (const key of ['project', 'projectUuid', 'projectProof', 'boardDigest', 'ref', 'pin', 'net', 'ruleId', 'summary']) {
    const value = key === 'project' && args.project === undefined ? args.projectHint : args[key];
    if (value === undefined) continue;
    if (!validFocusField(key, value))
      throw new Error('Invalid argument: plain anchors only');
    payload[key] = key === 'summary' ? value : value.trim();
  }
  const body = JSON.stringify(payload);
  if ((!payload.ref && !payload.net) || (payload.pin && !payload.ref) || Buffer.byteLength(body) > 4096)
    throw new Error('Invalid argument: missing or oversized anchor');

  const unavailable = { delivered: false, reason: 'desktop_not_running', fallbackHint: '打开 OhmWatch 桌面端，核对端口后重试，或手动搜索位号和网络。' };
  return new Promise<typeof unavailable | { delivered: true }>(resolve => {
    // No proxy, redirects, DNS or caller-controlled URL components.
    const req = request({
      hostname: '127.0.0.1', port, path: '/api/handoff/focus', method: 'POST', agent: false,
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        ...(token && { 'X-OhmWatch-Token': token }),
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, res => {
      clearTimeout(timer);
      const status = res.statusCode ?? 0;
      resolve(status >= 200 && status < 300 ? { delivered: true } :
        status === 401 ? { delivered: false, reason: 'desktop_unauthorized',
          fallbackHint: '在桌面端模型设置中复制本地接力凭证。 In desktop Model settings, copy local handoff credentials and retry with the current port and token or OHMWATCH_DESKTOP_TOKEN.' } :
        { delivered: false, reason: 'desktop_rejected', fallbackHint: '请核对桌面端版本与端口。' });
      res.destroy();
    });
    const timer = setTimeout(() => { req.destroy(); resolve(unavailable); }, 1400);
    req.on('error', () => { clearTimeout(timer); resolve(unavailable); });
    req.end(body);
  });
}
