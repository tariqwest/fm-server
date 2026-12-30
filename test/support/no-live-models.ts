// ============================================================================
// no-live-models.ts — Preloaded by every `bun test` run (see bunfig.toml).
//
// `pcc` spends the signed-in Apple ID's quota, so a plain test run must not be
// able to reach a real model even when a test forgets to stub the backend.
// Unless a live run was asked for, `fm serve` resolves to a socket that does
// not exist and auto-start is off; spawned servers inherit both settings.
// ============================================================================

import { tmpdir } from "node:os";
import { join } from "node:path";

/** Env vars that opt a run in to live models. */
const LIVE_OPT_INS = ["FM_SERVER_EVAL", "FM_SERVER_E2E_MODEL"];

if (!LIVE_OPT_INS.some((name) => process.env[name])) {
  process.env.FM_SERVE_ANYWHERE_AUTO_SERVE = "0";
  process.env.FM_SERVE_ANYWHERE_SERVE_SOCK = join(
    tmpdir(),
    `fm-server-no-live-models-${process.pid}.sock`,
  );
}
