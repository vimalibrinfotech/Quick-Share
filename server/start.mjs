import { startLocal } from "./local.mjs";
import { startRemote } from "./remote.mjs";
import { limit } from "./util.mjs";
const e = process.env;
const remote = e.VIMALSHARE_MODE === "remote";
const port = limit(e.PORT, remote ? 4243 : 4242, 1, 65535);
const service = remote
  ? await startRemote({
      port,
      origin: e.PUBLIC_ORIGIN,
      redisUrl: e.REDIS_URL,
      turnUrls: e.TURN_URLS?.split(","),
      turnSecret: e.TURN_SECRET,
      stunUrl: e.STUN_URL,
      trustProxy: e.TRUST_PROXY === "1",
      createLimit: limit(e.ROOM_CREATE_LIMIT, 30, 1, 10000),
      forceRelay: e.FORCE_RELAY === "1",
    })
  : await startLocal({
      port,
      data: e.VIMALSHARE_DATA,
      destination: e.VIMALSHARE_DOWNLOADS,
      name: e.VIMALSHARE_NAME,
      chunkSize: e.CHUNK_BYTES,
      remoteUrl: e.PUBLIC_ORIGIN,
    });
console.log(
  remote
    ? "VimalShare remote service listening on port " + port
    : "Open this private host dashboard on your laptop:\n" + service.hostUrl,
);
for (const sig of ["SIGINT", "SIGTERM"])
  process.once(sig, async () => {
    await service.close();
    process.exit(0);
  });
