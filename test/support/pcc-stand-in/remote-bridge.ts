// ============================================================================
// remote-bridge.ts — Unix-socket -> HTTP proxy for a remote `fm serve`.
//
// fm-serve-anywhere speaks only Unix sockets, while a remote host can expose
// `fm serve` over HTTP (e.g. `fm serve --port 1976` on a second Mac, reached
// through an SSH local forward). This proxy listens on a local Unix socket and
// forwards every request to that HTTP endpoint, streaming bodies both ways
// (SSE virtualize streams included).
//
// Typical setup (the SSH forward is separate and lives as long as its process):
//   ssh -fN -L 127.0.0.1:1976:127.0.0.1:1976 homeserver
//   bun run pcc:bridge            # /tmp/fm-serve-remote.sock -> 127.0.0.1:1976
//   FM_SERVE_ANYWHERE_SERVE_SOCK=/tmp/fm-serve-remote.sock \
//   FM_SERVER_PCC_REMOTE=1 PCC_DEVICE=homeserver bun run ...
//
// Env:
//   FM_SERVE_ANYWHERE_REMOTE_SOCK  local Unix socket to listen on
//                                  (default /tmp/fm-serve-remote.sock)
//   FM_SERVE_ANYWHERE_REMOTE_URL   upstream HTTP base (default http://127.0.0.1:1976)
// ============================================================================

import { existsSync, unlinkSync } from "node:fs";

const sockPath =
  process.env.FM_SERVE_ANYWHERE_REMOTE_SOCK?.trim() || "/tmp/fm-serve-remote.sock";
const upstreamBase =
  process.env.FM_SERVE_ANYWHERE_REMOTE_URL?.trim() || "http://127.0.0.1:1976";
const upstream = new URL(upstreamBase);
if (upstream.protocol !== "http:" && upstream.protocol !== "https:") {
  throw new Error(`FM_SERVE_ANYWHERE_REMOTE_URL must be http(s), got '${upstreamBase}'`);
}
if (existsSync(sockPath)) unlinkSync(sockPath);

const HOP_BY_HOP = [
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "keep-alive",
  "accept-encoding",
  "upgrade",
];

const server = Bun.serve({
  unix: sockPath,
  async fetch(request) {
    const target = new URL(request.url);
    target.protocol = upstream.protocol;
    target.host = upstream.host;
    const headers = new Headers(request.headers);
    for (const name of HOP_BY_HOP) headers.delete(name);
    const init: RequestInit & { duplex?: "half" } = {
      method: request.method,
      headers,
      redirect: "manual",
      signal: request.signal,
    };
    if (request.method !== "GET" && request.method !== "HEAD") {
      // Buffer the body: the upstream (fm serve) rejects chunked request
      // bodies, and eval payloads are small enough to hold in memory.
      init.body = await request.arrayBuffer();
    }
    try {
      const upstreamResponse = await fetch(target, init);
      const out = new Headers(upstreamResponse.headers);
      for (const name of HOP_BY_HOP) out.delete(name);
      out.delete("content-encoding");
      return new Response(upstreamResponse.body, {
        status: upstreamResponse.status,
        statusText: upstreamResponse.statusText,
        headers: out,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return new Response(JSON.stringify({ error: { message: `remote bridge: ${message}` } }), {
        status: 502,
        headers: { "content-type": "application/json" },
      });
    }
  },
});

const cleanup = () => {
  try {
    server.stop(true);
  } catch {
    // already stopped
  }
  try {
    if (existsSync(sockPath)) unlinkSync(sockPath);
  } catch {
    // best effort
  }
};
process.on("SIGINT", () => {
  cleanup();
  process.exit(0);
});
process.on("SIGTERM", () => {
  cleanup();
  process.exit(0);
});

console.log(`pcc bridge: unix:${sockPath} -> ${upstream.origin}`);
