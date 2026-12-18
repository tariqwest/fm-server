#!/usr/bin/env node
import { startServer } from "../dist/server/index.js";

const port = Number(process.env.FM_SERVER_PORT ?? 11434);
const host = process.env.FM_SERVER_HOST ?? "127.0.0.1";
const token = process.env.FM_SERVER_TOKEN ?? null;

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  process.stderr.write(`fm-server: invalid FM_SERVER_PORT value: ${process.env.FM_SERVER_PORT}\n`);
  process.exit(2);
}

const server = await startServer({ port, host, token });
process.stdout.write(`fm-server API listening on http://${host}:${port}\n`);

let stopping = false;
const shutdown = async (signal) => {
  if (stopping) return;
  stopping = true;
  process.stderr.write(`fm-server: received ${signal}, shutting down\n`);
  await server.stop();
  process.exit(0);
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
