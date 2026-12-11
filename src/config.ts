// Central runtime configuration. All services must import from here
// (never read process.env / import.meta.env directly elsewhere).
//
// WORKAROUND — LAN collaboration testing and sharing through a tunnel.
//
// The backends are addressed as ABSOLUTE URLs on their own published ports, with
// the HOST derived from the page's own host at runtime. `.env` names localhost
// because that is where the servers run, but `localhost` is resolved by the
// BROWSER — so on a second device opening http://192.168.1.42:8085 every call
// would go to THAT device. Swapping in `location.hostname` makes the app work
// from any device on the network with no per-network configuration.
//
// HTTPS PAGES GO THROUGH THE DEV SERVER'S PROXY.
// Swapping only the hostname cannot work on an https:// page: http:// and ws://
// calls from it are hard-blocked as mixed content, and neither mmar-server nor
// mmar-sync-server terminates TLS, so https://<host>:8000 would fail the
// handshake. An https page is what a Cloudflare tunnel in front of the dev server
// serves (https://<random>.trycloudflare.com), and the tunnel terminates TLS but
// carries only the one port. So on an https page the backends are reached on the
// page's own origin, under API_PROXY_PATH / SYNC_PROXY_PATH, which the dev server
// forwards to them (`server.proxy` in vite.config.ts).
//
// Vite inlines VITE_API_URL / VITE_SYNC_URL when the dev server starts (or at
// build time), so a change to .env needs a restart, not just a reload. The dev
// server already listens on all interfaces (`server.host: true` in
// vite.config.ts) and Vite accepts any IP address as a Host header, so no extra
// host allow-listing is needed to open it from another device by IP. A tunnel
// hostname does need it (`server.allowedHosts`).

/**
 * Hosts that can only ever mean "the machine running the browser". A backend URL
 * pointing at one of these is unreachable from any OTHER device on the network.
 */
const LOCAL_ONLY_HOSTS = ["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"];

/**
 * Where the dev server forwards each backend on the page's own origin. Keep these
 * in step with `backendProxy` in vite.config.ts.
 */
export const API_PROXY_PATH = "/api";
export const SYNC_PROXY_PATH = "/sync";

/** The parts of `window.location` the resolution needs. */
export interface PageLocation {
  protocol: string;
  host: string;
  hostname: string;
}

/**
 * Point a configured backend URL at the host the page was actually served from.
 *
 * Over plain HTTP only the hostname changes; scheme, port and path are preserved.
 * On an https page the URL becomes `proxyPath` on the page's own origin, with
 * https: for REST and wss: for a WebSocket. A value naming a real host is honoured
 * verbatim, so pointing at a remote backend still works.
 */
export function resolveBackendUrl(
  configured: string,
  page: PageLocation | undefined,
  proxyPath: string,
): string {
  if (page === undefined) return configured;

  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    return configured;
  }

  if (!LOCAL_ONLY_HOSTS.includes(url.hostname) || LOCAL_ONLY_HOSTS.includes(page.hostname)) {
    return configured;
  }

  if (page.protocol === "https:") {
    const isSocket = url.protocol === "ws:" || url.protocol === "wss:";
    return `${isSocket ? "wss:" : "https:"}//${page.host}${proxyPath}`;
  }

  url.hostname = page.hostname;
  // URL.toString() appends a root "/" that callers concatenate onto
  // (`${API_URL}/login/signin`), which would produce a "//" path.
  return url.toString().replace(/\/$/, "");
}

/** `window.location` in the browser; undefined outside one. */
const PAGE = typeof window === "undefined" ? undefined : window.location;

// REST API (mmar-server).
// No trailing slash: callers build URLs as `${API_URL}/metamodel/...`.
export const API_URL: string = resolveBackendUrl(
  import.meta.env.VITE_API_URL ?? "http://localhost:8000",
  PAGE,
  API_PROXY_PATH,
);

// WebSocket sync server (mmar-sync-server) for real-time collaboration (yjs).
export const SYNC_URL: string = resolveBackendUrl(
  import.meta.env.VITE_SYNC_URL ?? "ws://localhost:8060",
  PAGE,
  SYNC_PROXY_PATH,
);

// Optional dev-only sign-in autofill: when set, the sign-in dialog seeds its fields
// from these so a developer can skip typing the credentials. Unset in production.
export const DEV_USERNAME: string | undefined = import.meta.env.VITE_USERNAME;
export const DEV_PASSWORD: string | undefined = import.meta.env.VITE_PASSWORD;
