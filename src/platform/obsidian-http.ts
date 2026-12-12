import { requestUrl } from "obsidian";
import type { HttpCaller } from "../git-http.ts";

/**
 * Performs git HTTP requests with Obsidian's `requestUrl`, which is not subject
 * to CORS. That is what lets a phone talk to GitHub, which sends no CORS headers.
 */
export const requestUrlCaller: HttpCaller = async ({ url, method, headers, body }) => {
  try {
    const response = await requestUrl({ url, method, headers, body, throw: false });
    return { status: response.status, headers: response.headers, body: response.arrayBuffer };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw Object.assign(new Error(`ERR_NETWORK: ${message}`), { code: "ERR_NETWORK" });
  }
};
