import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startLocal } from "../server/local.mjs";
import { inject } from "./inject.mjs";
export async function harness(opts = {}) {
  const memory = opts.listen === false || process.env.VIMALSHARE_TEST_TRANSPORT === "memory";
  const root = await mkdtemp(path.join(os.tmpdir(), "vimalshare-test-"));
  const destination = path.join(root, "downloads"),
    data = path.join(root, "metadata");
  const service = await startLocal({
    port: 0,
    listen: !memory,
    bind: "127.0.0.1",
    adapters: [{ address: "127.0.0.1", label: "Test network" }],
    destination,
    data,
    ...opts,
  });
  const base = "http://127.0.0.1:" + service.port;
  const send =
    memory
      ? (url, opts) => inject(service.web, url, opts)
      : fetch;
  const call = async (p, token, body, options = {}) => {
    const headers = { ...options.headers };
    if (token) headers.authorization = "Bearer " + token;
    if (body !== undefined) headers["content-type"] = "application/json";
    const r = await send(base + p, {
      ...options,
      method: options.method || (body === undefined ? "GET" : "POST"),
      headers,
      body: body === undefined ? options.body : JSON.stringify(body),
    });
    return { r, body: await r.json() };
  };
  async function join() {
    const invite = (await call("/api/invite", service.hostToken, {})).body;
    const [group, token] = new URL(invite.url).hash.slice(6).split(".");
    const result = await call("/api/join", "", {
      group,
      token,
      name: "Test phone",
    });
    return { ...result.body, invite, group, joinToken: token };
  }
  return {
    ...service,
    send,
    base,
    destination,
    data,
    root,
    call,
    join,
    cleanup: async () => {
      await service.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}
