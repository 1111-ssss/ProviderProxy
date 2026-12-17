const originalFetch = globalThis.fetch;

const custom = JSON.parse(process.env.PP_DUBIAS_HEADERS || '{}');
const base = process.env.PP_DUBIAS_BASE_URL || '';
globalThis.fetch = (input, init = {}) => {
  const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
  const target = new URL(url);
  const allowed = new URL(base);
  if (target.origin !== allowed.origin || !target.pathname.startsWith(allowed.pathname.replace(/\/$/, '') + '/')) {
    return originalFetch(input, init);
  }
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  for (const [key, value] of Object.entries(custom)) headers.set(key, value);
  return originalFetch(input, { ...init, headers });
};
