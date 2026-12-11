// Run the actual HTTP request listeners and disk code when the test runner cannot bind TCP.
import { Readable, Writable } from "node:stream";
export function inject(server, url, options = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url),
      req = Readable.from(
        options.body === undefined ? [] : [Buffer.from(options.body)],
      );
    req.url = u.pathname + u.search;
    req.method = options.method || "GET";
    req.headers = Object.fromEntries(new Headers(options.headers));
    req.headers.host = u.host;
    if (options.body !== undefined)
      req.headers["content-length"] = String(Buffer.byteLength(options.body));
    req.socket = req.connection = {
      remoteAddress: "127.0.0.1",
      localAddress: "127.0.0.1",
    };
    const chunks = [],
      headers = new Headers();
    const res = new Writable({
      write(chunk, encoding, cb) {
        chunks.push(Buffer.from(chunk));
        cb();
      },
    });
    res.statusCode = 200;
    res.setHeader = (k, v) => headers.set(k, v);
    res.getHeader = (k) => headers.get(k);
    res.writeHead = (s, h = {}) => {
      res.statusCode = s;
      res.headersSent = true;
      for (const [k, v] of Object.entries(h)) headers.set(k, v);
      return res;
    };
    res.once("error", reject);
    res.once("finish", () =>
      resolve(
        new Response(Buffer.concat(chunks), {
          status: res.statusCode,
          headers,
        }),
      ),
    );
    server.emit("request", req, res);
  });
}
