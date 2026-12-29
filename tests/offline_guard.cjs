const { appendFileSync } = require('node:fs');
const original = globalThis.fetch;
globalThis.fetch = async (input, ...args) => {
  const url = new URL(input.url ?? input);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    appendFileSync(process.env.OHMWATCH_GUARD_LOG, url.origin + url.pathname + '\n');
    throw new Error('Unexpected external fetch');
  }
  return original(input, ...args);
};
