const api = typeof chrome !== "undefined" ? chrome : browser;

api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== "allow-cors") return;
  // Do not touch declarativeNetRequest. Asking Chrome to evaluate header
  // rules makes it wait for this worker before every request, so a stalled
  // worker leaves the tab spinner on forever. Header rewriting also breaks
  // CheerpX (COEP treats the modified wasm/script as a failed worker init).
  sendResponse({ ok: true });
});

function keepPortAlive(port) {
  const timer = setInterval(() => {
    try {
      const pending = api.runtime.getPlatformInfo(() => void api.runtime.lastError);
      if (pending && typeof pending.catch === "function") pending.catch(() => {});
    } catch {
      // Ignore keepalive errors.
    }
    try {
      port.postMessage({ type: "ping" });
    } catch {
      clearInterval(timer);
    }
  }, 10_000);
  const stop = () => clearInterval(timer);
  port.onDisconnect.addListener(stop);
  return stop;
}

function postChunk(port, bytes) {
  const size = 32 * 1024;
  for (let offset = 0; offset < bytes.length; offset += size) {
    port.postMessage({
      type: "chunk",
      bytes: Array.from(bytes.subarray(offset, offset + size)),
    });
  }
}

function requestBody(method, body) {
  if (body == null || method === "GET" || method === "HEAD") return undefined;
  if (body instanceof Uint8Array) return body;
  if (Array.isArray(body)) return new Uint8Array(body);
  return body;
}

async function missingHostPermissionHint(url) {
  try {
    if (!api.permissions || typeof api.permissions.contains !== "function") return "";
    const origin = `${new URL(url).origin}/*`;
    const granted = await new Promise((resolve) => {
      try {
        const res = api.permissions.contains({ origins: [origin] }, (ok) => {
          void api.runtime.lastError;
          resolve(Boolean(ok));
        });
        if (res && typeof res.then === "function") {
          res.then((ok) => resolve(Boolean(ok)), () => resolve(true));
        }
      } catch {
        resolve(true);
      }
    });
    if (!granted) {
      return "（Firefox MV3 需要手动授权：请打开 about:addons → BrowserHarness → 权限，开启「访问您所有网站的数据」后再试。）";
    }
  } catch {
    // Ignore permission lookup errors.
  }
  return "";
}

async function forward(port, msg) {
  const stop = keepPortAlive(port);
  try {
    const method = msg.method || "GET";
    const response = await fetch(msg.url, {
      method,
      headers: msg.headers || {},
      body: requestBody(method, msg.body),
    });
    const headers = [];
    response.headers.forEach((value, key) => headers.push([key, value]));
    port.postMessage({
      type: "head",
      status: response.status,
      statusText: response.statusText,
      headers,
      finalUrl: response.url,
    });
    if (!response.body) {
      port.postMessage({ type: "done" });
      return;
    }
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      postChunk(port, value);
    }
    port.postMessage({ type: "done" });
  } catch (error) {
    const base = error instanceof Error ? error.message : String(error);
    const hint = await missingHostPermissionHint(msg?.url);
    try {
      port.postMessage({
        type: "error",
        message: hint ? `${base} ${hint}` : base,
      });
    } catch {
      // The page sees the port close when this post fails.
    }
  } finally {
    stop();
  }
}

api.runtime.onConnect.addListener((port) => {
  if (port.name !== "browserharness-fetch") return;

  port.onMessage.addListener((msg) => {
    if (!msg || msg.type === "ping") return;
    void forward(port, msg);
  });
});
