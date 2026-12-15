import { RESPONSES_JSON_IDLE_TIMEOUT_MS } from "../config/runtimeConfig.js";
import { makeAbortError } from "./streamRead.js";

export class ResponsesJsonIdleTimeoutError extends Error {
  constructor() {
    super("Upstream Responses stream stalled while preparing JSON");
    this.name = "ResponsesJsonIdleTimeoutError";
  }
}

export async function readResponsesJsonChunk(reader, signal = null) {
  if (signal?.aborted) throw makeAbortError(signal.reason);
  let timer;
  let abortHandler;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new ResponsesJsonIdleTimeoutError();
        reject(error);
        // Cancellation settles the pending read. Underlying cancellation may itself stall.
        reader.cancel(error).catch(() => {});
      }, RESPONSES_JSON_IDLE_TIMEOUT_MS);
    });
    // A buffered Responses read can sit in an upstream queue hold for minutes; a
    // client that hung up must not keep that read (and its account slot) alive.
    const aborted = new Promise((_, reject) => {
      if (!signal) return;
      abortHandler = () => {
        const error = makeAbortError(signal.reason);
        reject(error);
        reader.cancel(error).catch(() => {});
      };
      signal.addEventListener("abort", abortHandler, { once: true });
    });
    return await Promise.race(signal ? [reader.read(), deadline, aborted] : [reader.read(), deadline]);
  } finally {
    clearTimeout(timer);
    if (abortHandler) signal.removeEventListener("abort", abortHandler);
  }
}
