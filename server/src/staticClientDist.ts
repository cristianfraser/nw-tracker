import fs from "node:fs";
import path from "node:path";
import express from "express";
import { repoRootFromSrc } from "./rootDotenv.js";
import { liveEnvFlag } from "./config.js";

/**
 * `SERVE_CLIENT_DIST=1` — serve the built client (`client/dist`) from the API server so
 * a single web service hosts everything same-origin (hosted demo; no CORS involved).
 * Local mode leaves it unset: the Vite dev server owns the client and proxies `/api`.
 */
export function serveClientDistEnabled(): boolean {
  return liveEnvFlag("SERVE_CLIENT_DIST");
}

type PinnedClientDist = { dir: string; siblingAssetDirs: string[] };
let pinned: PinnedClientDist | null = null;

/**
 * Resolve the client directory ONCE, at boot (index.ts calls it; never at import: test files
 * share module graphs). `client/dist` is a real directory (hosted demo, dev, the older home
 * layout) or a symlink to `client/builds/<sha>` (the home server's deploy repoints it, see
 * scripts/server-deploy.sh); its real path is pinned, so this process keeps serving the build it
 * booted with while a deploy builds and activates the next one. The `assets/` of the other builds
 * under `client/builds/*` are remembered too: an open tab on an older build still lazy-loads its
 * content-hashed chunks. Throws without an index.html.
 */
export function pinClientDist(): string {
  const clientDir = path.join(repoRootFromSrc(), "client");
  const link = path.join(clientDir, "dist");
  if (!fs.existsSync(path.join(link, "index.html"))) {
    throw new Error(
      `SERVE_CLIENT_DIST=1 but ${path.join(link, "index.html")} does not exist — run \`npm run build -w nw-tracker-client\` first.`
    );
  }
  const dir = fs.realpathSync(link);
  const siblingAssetDirs: string[] = [];
  const buildsDir = path.join(clientDir, "builds");
  if (fs.existsSync(buildsDir)) {
    for (const entry of fs.readdirSync(buildsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.endsWith(".next")) continue;
      const build = fs.realpathSync(path.join(buildsDir, entry.name));
      const assets = path.join(build, "assets");
      if (build !== dir && fs.existsSync(assets)) siblingAssetDirs.push(assets);
    }
  }
  pinned = { dir, siblingAssetDirs };
  return dir;
}

/** The client directory this process serves (its resolved real path); throws before `pinClientDist()`. */
export function pinnedClientDistDir(): string {
  if (!pinned) throw new Error("the client directory is not pinned: pinClientDist() runs at boot");
  return pinned.dir;
}

/**
 * Static client + SPA fallback. Register AFTER the API routes so `/api/*` is never
 * shadowed. The shared-password auth middleware lets non-`/api` paths through, so the SPA
 * shell + `/assets` load unauthenticated (they ship no personal data) and the client can
 * render the in-app `/login` page; data requests to `/api/*` stay gated by the session cookie.
 */
export function registerClientDistStatic(app: express.Express): void {
  if (!pinned) throw new Error("the client directory is not pinned: pinClientDist() runs at boot");
  const { dir: distDir, siblingAssetDirs } = pinned;
  // Vite content-hashes everything under /assets — cache immutable. The pinned build first, then
  // the other builds' assets (names are content hashes, so they cannot collide); a file in none 404s.
  for (const assetsDir of [path.join(distDir, "assets"), ...siblingAssetDirs]) {
    app.use("/assets", express.static(assetsDir, { immutable: true, maxAge: "1y" }));
  }
  app.use(express.static(distDir, { index: false }));
  // SPA fallback: any other non-API GET navigates to the client router. Missing /assets
  // files (stale HTML referencing an old hash) and missing /pdfjs data files (fonts, decoders an
  // older tab's pdf.js asks for) must 404, never return index.html.
  app.use((req, res, next) => {
    if (
      (req.method !== "GET" && req.method !== "HEAD") ||
      req.path === "/api" ||
      req.path.startsWith("/api/") ||
      req.path.startsWith("/assets/") ||
      req.path.startsWith("/pdfjs/")
    ) {
      next();
      return;
    }
    res.setHeader("Cache-Control", "no-cache");
    // `root` keeps send's dotfile check relative to distDir (an absolute path with a
    // dotted directory segment anywhere above it would otherwise 404).
    res.sendFile("index.html", { root: distDir });
  });
}
