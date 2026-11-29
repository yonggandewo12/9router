import { NextResponse } from "next/server";
import { FILTERS } from "./filters.js";
import { listCliFreeModels } from "open-sse/executors/opencode-cli.js";
import { fetchPublic } from "@/shared/utils/ssrfGuard.js";

export const dynamic = "force-dynamic";

const FETCH_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;

async function readLimitedText(response) {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error("Catalog response too large");
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) throw new Error("Catalog response too large");
    return text;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error("Catalog response too large");
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const url = searchParams.get("url");
  const type = searchParams.get("type");

  if (!url || !type) {
    return NextResponse.json({ error: "Missing url or type" }, { status: 400 });
  }

  const filter = FILTERS[type];
  if (!filter) {
    return NextResponse.json({ error: "Unknown filter type" }, { status: 400 });
  }

  try {
    const target = new URL(url);
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      throw new Error("Only http(s) catalog URLs are allowed");
    }
    if (target.username || target.password) throw new Error("Catalog URL credentials are not allowed");

    // fetchPublic validates the initial host and every redirect hop (including
    // DNS answers), follows redirects manually, and bounds the redirect chain.
    const res = await fetchPublic(target.toString(), {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    }, { maxRedirects: MAX_REDIRECTS });
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      return NextResponse.json({ data: [] });
    }
    const json = JSON.parse(await readLimitedText(res));
    const raw = json.data ?? json.models ?? json;
    // Object-shaped catalogs (minimax-code's {providers:[…]}) ride in as a
    // single-element array so every filter keeps an array input contract.
    let data = filter(Array.isArray(raw) ? raw : typeof raw === "object" && raw !== null ? [raw] : []);
    // For OpenCode the "-free" suffix alone is not proof of servability — upstream
    // also lists ids the official CLI refuses. Keep only what the CLI itself
    // would serve; without a local CLI fall back to the suffix filter.
    if (type === "opencode-free") {
      const cliIds = await listCliFreeModels();
      if (cliIds) data = data.filter((m) => cliIds.has(m.id));
    }
    return NextResponse.json({ data });
  } catch {
    return NextResponse.json({ data: [] });
  }
}
