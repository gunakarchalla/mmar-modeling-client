import { describe, expect, it } from "vitest";
import { API_PROXY_PATH, SYNC_PROXY_PATH, resolveBackendUrl, type PageLocation } from "./config";

function page(href: string): PageLocation {
  const { protocol, host, hostname } = new URL(href);
  return { protocol, host, hostname };
}

describe("resolveBackendUrl", () => {
  it("keeps the configured URL outside a browser", () => {
    expect(resolveBackendUrl("http://localhost:8000", undefined, API_PROXY_PATH)).toBe(
      "http://localhost:8000",
    );
  });

  it("keeps the configured URL on the machine running the servers", () => {
    const local = page("http://localhost:8085/");
    expect(resolveBackendUrl("http://localhost:8000", local, API_PROXY_PATH)).toBe(
      "http://localhost:8000",
    );
    expect(resolveBackendUrl("ws://localhost:8060", local, SYNC_PROXY_PATH)).toBe(
      "ws://localhost:8060",
    );
  });

  it("swaps in the page's host on a plain-HTTP LAN page", () => {
    const lan = page("http://192.168.1.42:8085/");
    expect(resolveBackendUrl("http://localhost:8000", lan, API_PROXY_PATH)).toBe(
      "http://192.168.1.42:8000",
    );
    expect(resolveBackendUrl("ws://localhost:8060", lan, SYNC_PROXY_PATH)).toBe(
      "ws://192.168.1.42:8060",
    );
  });

  it("goes through the dev server's proxy on an https page", () => {
    const tunnel = page("https://quiet-river-1234.trycloudflare.com/");
    expect(resolveBackendUrl("http://localhost:8000", tunnel, API_PROXY_PATH)).toBe(
      "https://quiet-river-1234.trycloudflare.com/api",
    );
    expect(resolveBackendUrl("ws://localhost:8060", tunnel, SYNC_PROXY_PATH)).toBe(
      "wss://quiet-river-1234.trycloudflare.com/sync",
    );
  });

  it("keeps a URL naming a real host, on any page", () => {
    const tunnel = page("https://quiet-river-1234.trycloudflare.com/");
    expect(resolveBackendUrl("https://api.example.org", tunnel, API_PROXY_PATH)).toBe(
      "https://api.example.org",
    );
  });
});
