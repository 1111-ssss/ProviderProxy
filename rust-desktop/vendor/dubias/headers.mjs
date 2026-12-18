const originalFetch = globalThis.fetch;

const custom = JSON.parse(process.env.PP_DUBIAS_HEADERS || '{}');
const base = process.env.PP_DUBIAS_BASE_URL || '';
const MARK = '\u001fPP ';
let nextId = 0;
const report = (event, extra = {}) => process.stderr.write(`${MARK}${JSON.stringify({ event, ...extra })}\n`);
const keyOf = (body) => {
  const text = typeof body === 'string' ? body : '';
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  return (hash >>> 0).toString(36);
};

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
  const target = new URL(url);
  let allowed;
  try { allowed = new URL(base); } catch { return originalFetch(input, init); }
  if (target.origin !== allowed.origin || !target.pathname.startsWith(allowed.pathname.replace(/\/$/, '') + '/')) {
    return originalFetch(input, init);
  }
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  for (const [key, value] of Object.entries(custom)) headers.set(key, value);
  const id = ++nextId;
  const key = keyOf(init.body);
  report('start', { id, key });
  let response;
  try {
    response = await originalFetch(input, { ...init, headers });
  } catch (error) {
    report('error', { id });
    throw error;
  }
  // Dubias treats an empty completion as a finished sample, so it never
  // retries it. Turn it into a 502 here: Dubias retries failed samples itself,
  // and the live status tells the user what happened instead of counting it
  // as an answer.
  if (response.ok && (response.headers.get('content-type') || '').toLowerCase().includes('application/json')) {
    try {
      const data = await response.clone().json();
      const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
      const message = choice && typeof choice === 'object' ? choice.message : null;
      const content = message?.content;
      const empty = message && !message.refusal && (content == null || (typeof content === 'string' && !content.trim()));
      if (empty) {
        try { await response.body?.cancel(); } catch {}
        report('headers', { id, status: 502, empty: true });
        report('end', { id });
        return new Response(JSON.stringify({ error: { message: 'Модель ответила пусто' } }), { status: 502, headers: { 'content-type': 'application/json' } });
      }
    } catch {}
  }
  report('headers', { id, status: response.status });
  if (!response.body) {
    report('end', { id });
    return response;
  }
  // Wrap the body so the UI can tell "request sent" from "response arrived"
  // and from a stalled connection, while the original bytes reach Dubias
  // untouched.
  const reader = response.body.getReader();
  let first = true;
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          report('end', { id });
          controller.close();
          return;
        }
        if (first) {
          first = false;
          report('first', { id });
        }
        controller.enqueue(value);
      } catch (error) {
        report('error', { id });
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
};
