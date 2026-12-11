import { expireTemps } from "./storage";
import { deviceName, request, type Config, describe } from "./client";
import type { Remote } from "./remote";
export type Room = ConstructorParameters<typeof Remote>[0];
export type Boot = { cfg: Config; token: string; room?: Room; error?: string };
let task: Promise<Boot> | undefined;
export function boot() {
  return (task ??= initialize());
}
async function initialize(): Promise<Boot> {
  const cfg = await request<Config>("/api/config"),
    frag = new URLSearchParams(location.hash.slice(1));
  if (cfg.mode === "remote") void expireTemps().catch(() => {});
  let token = sessionStorage.getItem("vimalshare-local") || "",
    room: Room | undefined;
  const clear = () =>
    history.replaceState(null, "", location.pathname + location.search);
  try {
    if (cfg.mode === "nearby") {
      if (frag.has("host")) {
        token = frag.get("host")!;
        sessionStorage.setItem("vimalshare-local", token);
        clear();
      }
      if (frag.has("join")) {
        const [group, invite] = frag.get("join")!.split(".");
        const d = await request<{ token: string }>("/api/join", "", {
          group,
          token: invite,
          name: deviceName(),
        });
        token = d.token;
        sessionStorage.setItem("vimalshare-local", token);
        clear();
      }
    } else if (frag.has("remote")) {
      room = await request<Room>("/api/rooms/join", "", {
        invite: frag.get("remote"),
      });
      sessionStorage.setItem("vimalshare-room", JSON.stringify(room));
      clear();
    } else
      room =
        JSON.parse(sessionStorage.getItem("vimalshare-room") || "null") ||
        undefined;
    return { cfg, token, room };
  } catch (e) {
    return { cfg, token: "", error: describe(e) };
  }
}
