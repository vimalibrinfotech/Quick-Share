import http from "node:http";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { errorResponse, fail } from "./util.mjs";

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  // The PDF preview's worker is an ES module, which browsers only run with a script type.
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain",
};
export function createWebServer(root, allowed, api) {
  return http.createServer(async (req, res) => {
    try {
      if (!allowed(req)) fail(403, "Unexpected origin or network address.");
      res.setHeader("x-content-type-options", "nosniff");
      res.setHeader("referrer-policy", "no-referrer");
      res.setHeader("x-frame-options", "DENY");
      res.setHeader(
        "content-security-policy",
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; media-src blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      );
      const url = new URL(req.url, "http://localhost");
      if (url.pathname.startsWith("/api/")) return await api(req, res, url);
      if (!["HEAD", "GET"].includes(req.method))
        fail(405, "Method unavailable.");
      const resource = decodeURIComponent(url.pathname);
      const target = path.resolve(
        root,
        "." + (resource.endsWith("/") ? resource + "index.html" : resource),
      );
      if (!target.startsWith(path.resolve(root) + path.sep))
        fail(404, "Not found.");
      const info = await stat(target).catch(() => null);
      if (!info?.isFile())
        fail(404, "Not found. Build the web app with npm run build.");
      res.writeHead(200, {
        "content-type":
          types[path.extname(target)] || "application/octet-stream",
        "content-length": info.size,
        "cache-control": resource.startsWith("/_next/static/")
          ? "public,max-age=31536000,immutable"
          : "no-cache",
      });
      if (req.method === "HEAD") return res.end();
      const stream = createReadStream(target);
      res.on("close", () => stream.destroy());
      stream.on("error", () => res.destroy());
      stream.pipe(res);
    } catch (e) {
      errorResponse(res, e);
    }
  });
}
export function listen(server, port, bind) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bind, () => {
      server.off("error", reject);
      resolve(server.address().port);
    });
  });
}
