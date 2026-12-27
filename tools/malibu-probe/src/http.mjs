import { SseParser } from "./sse.mjs";

/** Normalize a base URL to the OpenAI-compatible API root ending in `/v1`. */
export function apiRoot(baseUrl) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`invalid --base-url: ${baseUrl}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("--base-url must use http:// or https://");
  }
  let path = url.pathname.replace(/\/+$/, "");
  if (!path.endsWith("/v1")) {
    path = `${path}/v1`;
  }
  url.pathname = path;
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

export function timeoutSignal(timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  return {
    signal: controller.signal,
    cancel: () => clearTimeout(timer),
    timedOut: () => controller.signal.aborted,
  };
}

export function describeError(error, signal, timeoutMs) {
  if (signal?.aborted) {
    return `timeout after ${timeoutMs} ms`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/**
 * Fetch a JSON endpoint and measure total latency.
 * Returns `{ status, ok, headers, text, json, jsonError, ms }`.
 */
export async function requestJson({ url, method = "GET", headers = {}, body, timeoutMs }) {
  const { signal, cancel, timedOut } = timeoutSignal(timeoutMs);
  const started = performance.now();
  try {
    const response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    const text = await response.text();
    const ms = performance.now() - started;
    let json;
    let jsonError;
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch (error) {
        jsonError = error.message;
      }
    }
    return {
      status: response.status,
      ok: response.ok,
      headers: response.headers,
      text,
      json,
      jsonError,
      ms,
    };
  } catch (error) {
    throw new Error(`request failed: ${describeError(error, timedOut() ? signal : undefined, timeoutMs)}`);
  } finally {
    cancel();
  }
}

/** Iterate Server-Sent Events from a fetch response body. */
export async function* readSse(body) {
  if (body === null) {
    return;
  }
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  const parser = new SseParser();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      const text = decoder.decode(value, { stream: true });
      for (const event of parser.push(text)) {
        yield event;
      }
    }
    for (const event of parser.push(decoder.decode())) {
      yield event;
    }
    for (const event of parser.finish()) {
      yield event;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The stream may already be closed.
    }
    reader.releaseLock();
  }
}
