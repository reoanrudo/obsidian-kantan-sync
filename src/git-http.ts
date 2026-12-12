import type { HttpClient } from "isomorphic-git";

/** One HTTP exchange, small enough for either `requestUrl` or `fetch` to serve. */
export interface HttpCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: ArrayBuffer;
}

export interface HttpResult {
  status: number;
  headers: Record<string, string>;
  body: ArrayBuffer;
}

export type HttpCaller = (call: HttpCall) => Promise<HttpResult>;

async function collect(body: unknown): Promise<ArrayBuffer | undefined> {
  if (!body) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const source = body as AsyncIterable<Uint8Array>;
  for await (const chunk of source) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk as ArrayBuffer);
    chunks.push(bytes);
    size += bytes.byteLength;
  }
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined.buffer as ArrayBuffer;
}

/** An async iterable that yields one chunk, as isomorphic-git expects. */
function oneChunk(bytes: Uint8Array): AsyncIterableIterator<Uint8Array> {
  return (async function* () {
    yield bytes;
  })();
}

/**
 * An isomorphic-git HTTP client. Requests and responses are buffered because
 * Obsidian's `requestUrl` (which bypasses CORS on mobile) has no streaming API.
 */
export function createGitHttp(call: HttpCaller): HttpClient {
  return {
    async request(request) {
      const url = request.url;
      const method = request.method ?? "GET";
      const headers: Record<string, string> = { ...(request.headers ?? {}) };
      const body = await collect(request.body);
      const result = await call({ url, method, headers, body });
      return {
        url,
        method,
        headers: result.headers,
        statusCode: result.status,
        statusMessage: "",
        body: oneChunk(new Uint8Array(result.body)),
      };
    },
  };
}
