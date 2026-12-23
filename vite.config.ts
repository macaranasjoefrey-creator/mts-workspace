import { WebSocketServer } from "ws";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "vite";
import { defineConfig } from "vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { nitro } from "nitro/vite";
import { pendingMigrations } from "./scripts/migration-plan.mjs";
import { sharedEmailToken, verificationRedirect, verifySharedEmail } from "./src/lib/auth/shared-email-verification.ts";
import { MAX_LIVE_MESSAGE, liveOriginAllowed } from "./src/lib/portal/live-session.ts";
import { PUBLIC_REDIRECTS } from "./src/lib/portal/redirects.ts";

/** Top-level migration files in apply order — the same set the migrator reads. */
function migrationNames(root: string): string[] {
  return pendingMigrations(readdirSync(join(root, "migrations")), []).map(({ name }) => name);
}

/** Temporary redirects for the public entry addresses. Query strings are kept. */
function redirectRules() {
  return Object.fromEntries(
    Object.entries(PUBLIC_REDIRECTS).map(([from, to]) => [from, { redirect: { to, status: 307 } }]),
  );
}

/**
 * `/api/live` on the dev server. A release serves it from
 * `server/routes/api/live.ts`; both drive `src/lib/portal/live-session.ts`.
 */
function liveSocketPlugin(): Plugin {
  return {
    name: "mts-live-socket",
    apply: "serve",
    configureServer(server) {
      const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_LIVE_MESSAGE });
      server.httpServer?.on("upgrade", (req, socket, head) => {
        const pathOnly = (req.url ?? "").split("?", 1)[0] ?? "";
        if (pathOnly !== "/api/live") return;
        if (!liveOriginAllowed(req.headers.origin, req.headers.host)) {
          socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          const ready = server.ssrLoadModule("/src/lib/portal/live-auth.ts").then((mod) =>
            (mod as typeof import("./src/lib/portal/live-auth.ts")).openPortalLiveSession({
              send: (data) => ws.send(data),
              close: () => ws.close(),
            }),
          );
          ready.catch(() => ws.close());
          ws.on("error", () => ws.close());
          ws.on("message", (raw) => void ready.then((live) => live.message(String(raw)), () => undefined));
          ws.on("close", () => void ready.then((live) => live.end(), () => undefined));
        });
      });
    },
  };
}

/**
 * Finish PGLite bootstrap during dev-server setup (before traffic). Vite awaits
 * async `configureServer` hooks.
 */
function pgliteBootstrapPlugin(): Plugin {
  return {
    name: "mts-pglite-bootstrap",
    apply: "serve",
    async configureServer(server) {
      try {
        const mod = (await server.ssrLoadModule("/src/lib/db.ts")) as {
          ensureDbReady?: () => Promise<void>;
        };
        if (typeof mod.ensureDbReady === "function") {
          await mod.ensureDbReady();
        }
      } catch (err) {
        console.error("[db] bootstrap failed:", err);
        throw err;
      }
    },
  };
}

/** Dev-server half of `server/middleware/email-verification.ts`. */
function emailVerificationPlugin(): Plugin {
  return {
    name: "mts-email-verification",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const path = (req.url || "").split("?")[0];
        const token = req.method === "GET" ? sharedEmailToken(path) : "";
        if (!token) return next();
        try {
          const result = await verifySharedEmail(token);
          res.statusCode = 302;
          res.setHeader("location", verificationRedirect(result));
          res.end();
        } catch {
          res.statusCode = 302;
          res.setHeader("location", "/production/signin");
          res.end();
        }
      });
    },
  };
}

export default defineConfig(({ command }) => ({
  // Names only: `/readyz` compares them with the applied migrations.
  define: {
    __MTS_MIGRATIONS__: JSON.stringify(migrationNames(process.cwd())),
  },
  server: {
    host: "0.0.0.0",
    port: 8080,
    strictPort: true,
  },
  resolve: { tsconfigPaths: true },
  plugins: [
    pgliteBootstrapPlugin(),
    liveSocketPlugin(),
    emailVerificationPlugin(),
    tailwindcss(),
    tanstackStart(),
    ...(command === "build"
      ? [
          nitro({
            preset: "node-server",
            // Registers server/middleware, server/plugins and server/routes.
            // Nitro v3 defaults serverDir to false, which silently drops them.
            serverDir: "./server",
            features: { websocket: true },
            routeRules: redirectRules(),
          }),
        ]
      : []),
    viteReact(),
  ],
}));
