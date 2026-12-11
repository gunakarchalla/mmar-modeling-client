import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";

// WORKAROUND — sharing this dev server through a Cloudflare quick tunnel
// (`cloudflared tunnel --url http://localhost:8085` on the Docker host).
//
// The tunnel publishes this ONE port as https://<random>.trycloudflare.com, so:
// - Vite has to accept that Host header (`allowedHosts`), or it answers 403.
// - The backends have to be reached through this same origin. An https page may
//   not call http://…:8000 or ws://…:8060 (mixed content), and the tunnel does not
//   carry those ports anyway. On an https page src/config.ts switches API_URL and
//   SYNC_URL to the /api and /sync prefixes below, and this server forwards them to
//   the backends over the compose network. Keep the prefixes in step with
//   API_PROXY_PATH / SYNC_PROXY_PATH there.
// `vite preview` inherits both settings from `server`.
const backendProxy = {
  "/api/": {
    target: "http://mmar-server:8000",
    changeOrigin: true,
    rewrite: (p: string) => p.slice("/api".length),
  },
  "/sync/": {
    target: "ws://mmar-sync-server:8060",
    ws: true,
    // The sync server takes the room name from the whole path.
    rewrite: (p: string) => p.slice("/sync".length),
  },
};

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    port: parseInt(process.env.PORT ?? "8085"),
    host: true,
    allowedHosts: [".trycloudflare.com"],
    proxy: backendProxy,
  },
  preview: {
    port: parseInt(process.env.PORT ?? "8085"),
    host: true,
  },
  resolve: {
    alias: {
      "@gds": path.resolve(import.meta.dirname, "../mmar-global-data-structure"),
      "@": path.resolve(import.meta.dirname, "src"),
    },
  },
});
