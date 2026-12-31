// ============================================================================
// upstream.ts — Which host answered, as far as a gateway tells us.
//
// A gateway can send one model ID to several hosts that run it differently. The
// score then moves without any change in fm-server, so every reply's origin is
// recorded, and a run where it changed or stayed hidden is flagged.
// ============================================================================

export interface Upstream {
  model: string;
  provider?: string;
  fingerprint?: string;
  /** Gateway headers, for looking a request up in the gateway's own log. */
  headers: Record<string, string>;
}

const HOST_HEADER = /(^|-)(provider|upstream|backend|served-by)$/;
const KEPT_HEADER = /^(x-|via$|server$)/;
const DROPPED_HEADER =
  /key|token|cookie|auth|session|user|account|^x-(content-type-options|accel-buffering|frame-options)$/;

export function readUpstream(
  body: { model?: unknown; provider?: unknown; system_fingerprint?: unknown },
  headers: Headers,
  requestedModel: string,
): Upstream {
  const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  const kept = [...headers].filter(
    ([name]) => KEPT_HEADER.test(name) && !DROPPED_HEADER.test(name),
  );
  return {
    model: text(body.model) ?? requestedModel,
    provider: text(body.provider),
    fingerprint: text(body.system_fingerprint),
    headers: Object.fromEntries(kept.map(([name, value]) => [name, value.slice(0, 200)])),
  };
}

/**
 * What names the host, or undefined. A value that is already part of the model ID
 * names the gateway: it reads the same whichever host answered.
 */
function hostNames(upstream: Upstream): string[] {
  const headers = Object.entries(upstream.headers).filter(([name]) => HOST_HEADER.test(name));
  return [upstream.provider, upstream.fingerprint, ...headers.map(([, value]) => value)].filter(
    (value): value is string => value !== undefined && !upstream.model.includes(value),
  );
}

export function describeUpstream(upstream: Upstream): string {
  const names = hostNames(upstream);
  return `${upstream.model} on ${names.length > 0 ? names.join(", ") : "an unnamed host"}`;
}

export interface HostCheck {
  /** Each distinct origin and how many replies came from it. */
  seen: Record<string, number>;
  changed: boolean;
  /** Replies that did not say which host answered. */
  unknown: number;
}

export function checkHosts(upstreams: Upstream[]): HostCheck {
  const seen: Record<string, number> = {};
  for (const upstream of upstreams) {
    const name = describeUpstream(upstream);
    seen[name] = (seen[name] ?? 0) + 1;
  }
  return {
    seen,
    changed: Object.keys(seen).length > 1,
    unknown: upstreams.filter((upstream) => hostNames(upstream).length === 0).length,
  };
}
