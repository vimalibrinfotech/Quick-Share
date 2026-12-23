"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeftRight,
  Check,
  ChevronRight,
  CircleHelp,
  Copy,
  Download,
  FolderOpen,
  History,
  Laptop,
  Link2,
  MessagesSquare,
  Monitor,
  Moon,
  Plus,
  QrCode,
  Radio,
  RefreshCw,
  ScanLine,
  Send,
  Settings,
  ShieldCheck,
  Smartphone,
  Sun,
  Upload,
  Wifi,
  X,
} from "lucide-react";
import {
  checksum,
  request,
  describe,
  deviceName,
  size,
  uuid,
  EVERYONE,
  RELEASES,
  DOWNLOAD_WINDOWS,
  DOWNLOAD_LINUX,
  type Config,
  type Snapshot,
  type Transfer,
  type Invite,
  type JoinRequest,
} from "../lib/client";
import { boot, type Room } from "../lib/boot";
import { migrateKeys } from "../lib/storage";
import { Nearby } from "../lib/nearby";
import { Remote } from "../lib/remote";
import { Scanner } from "./scanner";
import TransferRow, { type Verification } from "./transfer-row";
import TransferGroup from "./transfer-group";
import FanoutCard from "./fanout-card";
import { groupTransfers } from "../lib/batches";
import { makeThumb, THUMBS_PER_REQUEST } from "../lib/thumb";
import { kindOf } from "../lib/preview";
import Messages from "./messages";
import Viewer, { type PreviewSource } from "./viewer";
import { FileChip } from "./file-kind";
import { preview as messagePreview, type Message } from "../lib/messages";

export default function Page() {
  const [cfg, setCfg] = useState<Config>(),
    [token, setToken] = useState(""),
    [room, setRoom] = useState<Room>();
  // The device that hosts Nearby: a laptop with the desktop app, or a phone with the Android app.
  const hostWord = cfg?.hostKind === "phone" ? "phone" : "laptop";
  const [snap, setSnap] = useState<Snapshot>(),
    [items, setItems] = useState<Transfer[]>([]),
    [online, setOnline] = useState(false),
    [route, setRoute] = useState("Internet");
  const [invite, setInvite] = useState<Invite>(),
    [address, setAddress] = useState(""),
    [recipient, setRecipient] = useState("");
  const [tab, setTab] = useState("Workspace"),
    [error, setError] = useState(""),
    [note, setNote] = useState(""),
    [working, setWorking] = useState("");
  const [files, setFiles] = useState<File[]>([]),
    [drag, setDrag] = useState(false),
    [dark, setDark] = useState(false),
    [scan, setScan] = useState(false),
    [clock, setClock] = useState(Date.now());
  const [verifications, setVerifications] = useState<Record<string, Verification>>({});
  const [joinRequest, setJoinRequest] = useState<JoinRequest>(),
    [joinCode, setJoinCode] = useState(""),
    [codeWaiting, setCodeWaiting] = useState(false),
    // On the website, Nearby shows how to get the offline laptop app.
    [nearbyHelp, setNearbyHelp] = useState(false),
    // Send by link: the other device has connected at least once, so the invite is used up.
    [joined, setJoined] = useState(false);
  // The file open in the preview viewer.
  const [preview, setPreview] = useState<PreviewSource>();
  const closePreview = useCallback(() => setPreview(undefined), []);
  const [messages, setMessages] = useState<Message[]>([]),
    [unread, setUnread] = useState(0),
    [toast, setToast] = useState<Message>();
  // The open tab, for message callbacks created before it changed.
  const tabNow = useRef("Workspace");
  const joinTask = useRef<{ cancelled: boolean } | null>(null);
  const checking = useRef(new Set<string>());
  const local = useRef<Nearby | null>(null),
    remote = useRef<Remote | null>(null),
    pick = useRef<HTMLInputElement>(null),
    fresh = useRef(false),
    busy = useRef(false);
  const isRemote = cfg?.mode === "remote",
    me = isRemote ? room?.role : snap?.device,
    host = me === "host";
  const peers = snap?.devices.filter((x) => x.id !== me) || [],
    firstPeer = peers.find((x) => x.online)?.id || peers[0]?.id || "",
    // Nearby can send one upload to every other device once the group has two or more.
    everyone = !isRemote && peers.length >= 2,
    target = recipient === EVERYONE && !everyone ? firstPeer : recipient || firstPeer,
    // Texts go to one device: with "Everyone" picked for files, the first one.
    textTarget = target === EVERYONE ? firstPeer : target;
  const list = isRemote ? items : snap?.transfers || [];
  const transferring = list.some((t) => t.state === "active");
  const run = async (fn: () => Promise<unknown>) => {
    try {
      setError("");
      await fn();
    } catch (e) {
      setError(describe(e));
    }
  };
  // A text arrived: count it and show a toast unless Messages is already open.
  function receive(list: Message[], incoming?: Message) {
    setMessages(list);
    if (!incoming || tabNow.current === "Messages") return;
    setUnread((n) => n + 1);
    setToast(incoming);
  }
  async function newQr(ip?: string) {
    setInvite(
      await request<Invite>("/api/invite", token, { address: ip || undefined }),
    );
  }
  useEffect(() => {
    let alive = true;
    migrateKeys();
    const pref = localStorage.getItem("velora-theme");
    setDark(
      pref
        ? pref === "dark"
        : matchMedia("(prefers-color-scheme: dark)").matches,
    );
    void boot()
      .then((b) => {
        if (alive) {
          setCfg(b.cfg);
          setToken(b.token);
          setRoom(b.room);
          if (b.error) setError(b.error);
        }
      })
      .catch((e) => setError(describe(e)));
    const timer = setInterval(() => setClock(Date.now()), 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
  }, [dark]);
  useEffect(() => {
    if (!cfg || cfg.mode !== "nearby" || !token) return;
    const client = new Nearby(
      token,
      cfg.chunkSize,
      cfg.maxChunkSize ?? Math.min(4194304, cfg.chunkSize * 8),
      setSnap,
      setError,
      setOnline,
      () => setInvite(undefined),
      setJoinRequest,
      receive,
    );
    local.current = client;
    setMessages([...client.messages]);
    void client.refresh().catch((e) => setError(describe(e)));
    return () => {
      client.dispose();
      local.current = null;
    };
  }, [cfg, token]);
  useEffect(() => {
    if (host && snap?.address && !fresh.current) {
      fresh.current = true;
      setAddress(snap.address);
      void run(() => newQr(snap.address));
    }
  }, [host, snap?.address]);
  // The address the QR code was made for can go away: Wi-Fi is left, a hotspot is switched off.
  // Make it again for the address the server offers now. An address the user picked that is still
  // in the list is left alone.
  const addressList = snap?.adapters?.map((a) => a.address).join(",") ?? "";
  useEffect(() => {
    if (!host || !fresh.current || !snap?.address || !snap.adapters) return;
    if (!address || address === snap.address) return;
    if (snap.adapters.some((a) => a.address === address)) return;
    setAddress(snap.address);
    void run(() => newQr(snap.address));
  }, [host, snap?.address, addressList]);
  useEffect(() => {
    if (!room || !isRemote) return;
    const client = new Remote(
      room,
      (t, on, path) => {
        setItems(t);
        setOnline(on);
        setRoute(path);
      },
      setError,
      setJoinRequest,
      receive,
    );
    remote.current = client;
    setMessages([...client.messages]);
    setJoined(!!room.joined);
    if (!room.joined && room.url && room.qr && room.expires)
      setInvite({
        url: room.url,
        qr: room.qr,
        expires: room.expires,
        code: room.code,
        codeExpires: room.codeExpires,
      });
    return () => {
      client.dispose();
      remote.current = null;
    };
  }, [room, isRemote]);
  // Once the devices connect, the invite's single guest slot is taken. Drop the invite, so a
  // dropped connection shows "Reconnecting" instead of a QR and code that no longer work.
  useEffect(() => {
    if (!room || !isRemote || !online) return;
    setJoined(true);
    setInvite(undefined);
    // Update storage without replacing `room`: a new room object would rebuild the connection.
    sessionStorage.setItem(
      "velora-room",
      JSON.stringify({ token: room.token, role: room.role, joined: true }),
    );
  }, [room, isRemote, online]);
  // Keep the screen on while a file moves: a phone that locks itself pauses the page.
  // The browser drops the lock whenever the page is hidden, so take it again on return.
  useEffect(() => {
    if (!transferring || !("wakeLock" in navigator)) return;
    let lock: WakeLockSentinel | undefined,
      alive = true;
    const take = () => {
      if (document.visibilityState !== "visible" || (lock && !lock.released))
        return;
      navigator.wakeLock.request("screen").then(
        (l) => {
          if (alive) lock = l;
          else void l.release();
        },
        () => {},
      );
    };
    take();
    document.addEventListener("visibilitychange", take);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", take);
      void lock?.release().catch(() => {});
    };
  }, [transferring]);
  // Opening Messages marks everything read.
  useEffect(() => {
    tabNow.current = tab;
    if (tab === "Messages") {
      setUnread(0);
      setToast(undefined);
    }
  }, [tab]);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(undefined), 6000);
    return () => clearTimeout(t);
  }, [toast]);
  // Show unread texts in the browser tab title too.
  useEffect(() => {
    document.title = (unread ? "(" + unread + ") " : "") + "Velora — File sharing";
  }, [unread]);
  async function sendText(text: string, secret: boolean) {
    if (isRemote) remote.current!.sendMessage(text, secret);
    else await local.current!.sendMessage(textTarget, text, secret);
  }
  // An unanswered request expires on the server after 60 s.
  useEffect(() => {
    if (!joinRequest) return;
    const timer = setTimeout(() => setJoinRequest(undefined), 60000);
    return () => clearTimeout(timer);
  }, [joinRequest]);
  useEffect(
    () => () => {
      if (joinTask.current) joinTask.current.cancelled = true;
    },
    [],
  );
  async function createRoom() {
    const r = await request<Room>("/api/rooms", "", {});
    sessionStorage.setItem("velora-room", JSON.stringify(r));
    setRoom(r);
  }
  async function endRoom() {
    remote.current?.dispose();
    await remote.current?.clear();
    setMessages([]);
    setUnread(0);
    setToast(undefined);
    sessionStorage.removeItem("velora-room");
    setRoom(undefined);
    setItems([]);
    setInvite(undefined);
    setJoinRequest(undefined);
    setOnline(false);
    setJoined(false);
  }
  async function renewInvite() {
    if (!room) return;
    const next = await request<Invite>("/api/rooms/renew", room.token, {});
    // Update storage without replacing `room`: a new room object would rebuild the connection.
    sessionStorage.setItem(
      "velora-room",
      JSON.stringify({ ...room, ...next }),
    );
    setInvite(next);
  }
  async function joinWithCode() {
    const code = joinCode.replace(/\s/g, "");
    if (!/^\d{6}$/.test(code)) throw Error("Enter the 6-digit code.");
    const task = { cancelled: false };
    joinTask.current = task;
    setCodeWaiting(true);
    // Send by link asks the public service; Nearby asks the host laptop serving this page.
    const endpoint = isRemote ? "/api/rooms/code" : "/api/join-code";
    try {
      const asked = await request<{ request: string; ticket: string }>(
        endpoint,
        "",
        { code, name: deviceName() },
      );
      const end = Date.now() + 65000;
      while (!task.cancelled) {
        await new Promise((r) => setTimeout(r, 1000));
        if (task.cancelled) return;
        const s = await request<{ state: string; token?: string }>(
          endpoint + "/status",
          "",
          asked,
        );
        if (s.state === "approved" && s.token) {
          setJoinCode("");
          if (isRemote) {
            const joined: Room = { token: s.token, role: "guest" };
            sessionStorage.setItem("velora-room", JSON.stringify(joined));
            setRoom(joined);
          } else {
            sessionStorage.setItem("velora-local", s.token);
            setToken(s.token);
          }
          return;
        }
        if (s.state === "denied")
          throw Error("The other device declined. Ask for a new code.");
        if (s.state === "expired" || Date.now() > end)
          throw Error("No answer from the other device. Ask for a new code.");
      }
    } finally {
      if (joinTask.current === task) joinTask.current = null;
      setCodeWaiting(false);
    }
  }
  function answerJoin(allow: boolean) {
    if (joinRequest) {
      if (isRemote) remote.current?.decide(joinRequest.id, allow);
      else
        void local.current
          ?.decide(joinRequest.id, allow)
          .catch((e) => setError(describe(e)));
    }
    setJoinRequest(undefined);
  }
  function select(fs: FileList | null) {
    if (!fs) return;
    const chosen = Array.from(fs);
    if (chosen.some((f) => f.size > (cfg?.maxSize || 20 * 1024 ** 3))) {
      setError("A file exceeds the size limit.");
      return;
    }
    setFiles((prev) => [...prev, ...chosen]);
  }
  async function send() {
    if (busy.current) return;
    busy.current = true;
    try {
      // Files sent together reach the other device as one request.
      const batch =
        files.length > 1
          ? { id: uuid(), count: files.length, bytes: files.reduce((n, f) => n + f.size, 0) }
          : undefined;
      // The first few photos go with a tiny picture of themselves, so the other device sees
      // what is coming before it accepts.
      let pictured = 0;
      for (const file of files) {
        setWorking(isRemote ? "Checking " + file.name : "Sending request…");
        const thumb =
          pictured < THUMBS_PER_REQUEST && kindOf(file.name, file.type) === "image"
            ? await makeThumb(file)
            : undefined;
        if (thumb) pictured++;
        if (isRemote) await remote.current!.send(file, batch, thumb);
        else await local.current!.send(file, target, batch, thumb);
        setFiles((prev) => prev.filter((f) => f !== file));
      }
      setNote("Request sent. Waiting for receiver approval.");
    } finally {
      busy.current = false;
      setWorking("");
    }
  }
  async function copy() {
    if (!invite) return;
    try {
      await navigator.clipboard.writeText(invite.url);
      setNote("Private invite copied.");
    } catch {
      window.prompt("Copy this private invite", invite.url);
    }
  }
  async function chooseTransferFile(t: Transfer, file: File) {
    if (t.sender === me) {
      if (isRemote) await remote.current!.reselect(t, file);
      else await local.current!.reselect(t, file);
      return;
    }
    const client = local.current;
    if (!client || checking.current.has(t.id)) return;
    checking.current.add(t.id);
    const update = (verification: Verification) =>
      setVerifications((current) => ({ ...current, [t.id]: verification }));
    update({ bytes: 0 });
    try {
      await client.verify(t, file, (bytes) => update({ bytes }));
      setVerifications((current) => {
        const next = { ...current };
        delete next[t.id];
        return next;
      });
    } catch (error) {
      update({ error: describe(error) });
    } finally {
      checking.current.delete(t.id);
    }
  }
  // What this device can show of a transfer: its own sent file, a received file in browser
  // storage, or the laptop's copy (Nearby). Nothing once a phone has saved its copy away.
  function previewOf(t: Transfer): PreviewSource | undefined {
    const base = { name: t.name, size: t.size, type: t.type };
    if (isRemote) {
      const r = remote.current;
      if (!r) return;
      if (t.recipient === me && t.state === "verified")
        return { ...base, load: () => r.file(t), save: () => void run(() => r.save(t)) };
      const file = r.sent.get(t.id);
      return file && { ...base, load: async () => file };
    }
    const l = local.current;
    if (!l) return;
    const file = l.sent.get(t.id);
    if (file && t.sender === me) return { ...base, load: async () => file };
    if (t.recipient === me && (t.state === "ready" || (me === "host" && t.state === "verified")))
      return { ...base, load: () => l.previewUrl(t) };
  }
  // A phone's download of the laptop's copy (Nearby): a cookie ticket, then the file link.
  async function saveNearby(t: Transfer) {
    const { path } = await request<{ path: string }>(
      "/api/files/" + t.id + "/ticket",
      token,
      {},
    );
    const a = document.createElement("a");
    a.href = path;
    a.download = t.name;
    a.click();
  }
  function rowFor(t: Transfer) {
    return (
      <TransferRow
        key={t.id}
        t={t}
        me={me || ""}
        remote={!!isRemote}
        connected={online}
        source={
          (isRemote ? remote.current : local.current)?.sources.has(t.id) ||
          false
        }
        action={(op) => (isRemote ? remote.current! : local.current!).action(t, op)}
        verification={verifications[t.id]}
        choose={(file) => chooseTransferFile(t, file)}
        preview={(() => {
          const source = previewOf(t);
          return source ? () => setPreview(source) : undefined;
        })()}
        save={() =>
          void run(async () => {
            if (isRemote) await remote.current!.save(t);
            else await saveNearby(t);
          })
        }
      />
    );
  }
  // The bytes of a file already on this device: one it sent, or one received by link.
  function localBytes(t: Transfer): (() => Promise<Blob>) | undefined {
    if (isRemote) {
      const r = remote.current;
      if (!r) return;
      if (t.recipient === me) return t.state === "verified" ? () => r.file(t) : undefined;
      const file = r.sent.get(t.id);
      return file && (async () => file);
    }
    const file = t.sender === me ? local.current?.sent.get(t.id) : undefined;
    return file && (async () => file);
  }
  // Checks the copies a phone saved: each chosen file is matched by its checksum, so a
  // download the phone renamed ("photo (1).jpg") still counts.
  async function verifySaved(items: Transfer[], files: File[], progress: (n: number) => void) {
    const client = local.current!;
    // Several files may share content (the same photo under two names): each copy counts once.
    const waiting = new Map<string, Transfer[]>();
    for (const t of items)
      if (t.state === "ready" && t.sha256)
        waiting.set(t.sha256, [...(waiting.get(t.sha256) || []), t]);
    const total = [...waiting.values()].reduce((n, list) => n + list.length, 0);
    let verified = 0;
    for (const [i, file] of files.entries()) {
      progress(i + 1);
      const digest = await checksum(file);
      const t = waiting.get(digest)?.shift();
      if (!t) continue;
      await client.verifyDigest(t, digest);
      verified++;
    }
    const left = files.length - verified;
    return "Verified " + verified + " of " + total + (left ? " · " + left + " didn't match" : "");
  }
  // After a reload the sender picks the originals again, all at once: matched by name and size.
  async function reselectAll(items: Transfer[], files: File[]) {
    const client = isRemote ? remote.current! : local.current!;
    const pool = [...files];
    const missing = items.filter(
      (t) => ["offered", "active", "paused"].includes(t.state) && !client.sources.has(t.id),
    );
    let matched = 0;
    for (const t of missing) {
      const at = pool.findIndex((f) => f.name === t.name && f.size === t.size);
      if (at < 0) continue;
      const [file] = pool.splice(at, 1);
      try {
        if (isRemote) await remote.current!.reselect(t, file);
        else await local.current!.reselect(t, file);
        matched++;
      } catch {}
    }
    return "Matched " + matched + " of " + missing.length + " files";
  }
  const activeInvite =
    invite && invite.expires > clock && (!isRemote || (!online && !joined));
  // Each device's copy of a file sent to everyone is not another file of this device.
  const fileCount = list.filter((t) => !(t.via && t.sender === me)).length;
  const names = Object.fromEntries((snap?.devices || []).map((d) => [d.id, d.name]));
  const transfers = (
    <section className="history">
      <div className="section-head">
        <div>
          <h2>Transfers</h2>
          <p className="subtitle">Requests and recent files on this device.</p>
        </div>
        <span className="pill">
          {fileCount} {fileCount === 1 ? "file" : "files"}
        </span>
      </div>
      {list.length ? (
        groupTransfers(list, me || "").map((entry) => {
          if (entry.kind === "one") return rowFor(entry.t);
          if (entry.kind === "fanout")
            return (
              <FanoutCard
                key={entry.key}
                entry={entry}
                me={me || ""}
                names={names}
                hasSource={(t) => local.current?.sources.has(t.id) || false}
                local={localBytes}
                preview={(t) => {
                  const source = previewOf(t);
                  return source ? () => setPreview(source) : undefined;
                }}
                cancelAll={async () => {
                  const l = local.current!;
                  if (entry.batch) await l.batchAction(entry.batch.id, "cancel");
                  else for (const c of entry.carriers) await l.action(c, "cancel");
                }}
                reselectAll={(files) => reselectAll(entry.carriers, files)}
              />
            );
          const { batch, items } = entry;
          const incoming = items[0].recipient === me;
          return (
            <TransferGroup
              key={entry.key}
              batch={batch}
              items={items}
              me={me || ""}
              hasSource={(t) =>
                (isRemote ? remote.current : local.current)?.sources.has(t.id) || false
              }
              local={localBytes}
              preview={(t) => {
                const source = previewOf(t);
                return source ? () => setPreview(source) : undefined;
              }}
              row={rowFor}
              acceptAll={() =>
                isRemote
                  ? remote.current!.acceptBatch(batch.id)
                  : local.current!.batchAction(batch.id, "accept")
              }
              cancelAll={() =>
                isRemote
                  ? remote.current!.cancelBatch(batch.id)
                  : local.current!.batchAction(batch.id, "cancel")
              }
              saveAll={
                !incoming || (!isRemote && host)
                  ? undefined
                  : isRemote
                    ? (chosen, progress) => remote.current!.saveAll(chosen, progress)
                    : async (chosen, progress) => {
                        for (const [i, t] of chosen.entries()) {
                          if (i) await new Promise((ok) => setTimeout(ok, 400));
                          await saveNearby(t);
                          progress(i + 1);
                        }
                      }
              }
              zip={
                isRemote && incoming
                  ? (chosen, progress) => remote.current!.zip(chosen, progress)
                  : undefined
              }
              verifyAll={
                !isRemote && incoming && !host
                  ? (files, progress) => verifySaved(items, files, progress)
                  : undefined
              }
              reselectAll={(files) => reselectAll(items, files)}
              acceptHint={
                !isRemote && !host
                  ? `Accepting temporarily stores a copy on the group ${hostWord} until verification, cancellation or expiry.`
                  : undefined
              }
            />
          );
        })
      ) : (
        <div className="empty-state">
          <ArrowLeftRight />
          <div>
            <strong>No transfers yet</strong>
            <p>Files you send and receive will appear here.</p>
          </div>
        </div>
      )}
    </section>
  );
  return (
    <div className="shell">
      <aside className="sidebar">
        <a className="brand" href="/" aria-label="Velora home">
          <span className="brand-mark">
            <ScanLine />
          </span>
          Velora
        </a>
        <nav aria-label="Main navigation">
          {[
            { label: "Workspace", icon: Radio },
            { label: "Transfers", icon: History },
            { label: "Messages", icon: MessagesSquare },
            { label: "Devices", icon: Laptop },
            { label: "Settings", icon: Settings },
          ].map(({ label, icon: Icon }) => (
            <button
              key={label}
              className={"nav-item " + (tab === label ? "active" : "")}
              onClick={() => setTab(label)}
              aria-current={tab === label ? "page" : undefined}
            >
              <Icon />
              {label}
              {label === "Messages" && unread > 0 && (
                <span className="nav-badge" aria-label={unread + " unread"}>
                  {unread > 9 ? "9+" : unread}
                </span>
              )}
            </button>
          ))}
        </nav>
        <div className="profile">
          <Monitor />
          <div>
            <strong>
              {host ? `Host ${hostWord}` : isRemote ? "Web client" : "This device"}
            </strong>
            <small>{isRemote ? "Internet sharing" : "Nearby sharing"}</small>
          </div>
        </div>
      </aside>
      <main className="main">
        <header className="topbar">
          <a className="brand topbar-brand" href="/" aria-label="Velora home">
            <span className="brand-mark">
              <ScanLine />
            </span>
            <span className="brand-name">Velora</span>
          </a>
          <span className="row crumb">
            <Radio size={16} />
            Velora <ChevronRight size={14} />
            {tab}
          </span>
          <div className="row topbar-actions">
            <span className={"pill " + (online ? "good" : "")}>
              ●{" "}
              {online
                ? isRemote
                  ? "Peer connected"
                  : host ? "Host ready" : (
                      <>
                        Connected
                        {/* Dropped on narrow phones so the header stays on one line. */}
                        <span className="pill-extra"> to host</span>
                      </>
                    )
                : cfg
                  ? "Standby"
                  : "Starting"}
            </span>
            <button
              className="icon-button"
              aria-label="Toggle theme"
              onClick={() => {
                setDark(!dark);
                localStorage.setItem("velora-theme", dark ? "light" : "dark");
              }}
            >
              {dark ? <Sun /> : <Moon />}
            </button>
          </div>
        </header>
        <div className="content stack">
          <header className="intro">
            <h1>
              {tab === "Workspace"
                ? isRemote && !nearbyHelp
                  ? "Send by link"
                  : "Nearby sharing"
                : tab}
            </h1>
            <p>
              {tab === "Workspace"
                ? isRemote
                  ? nearbyHelp
                    ? "Share offline at full Wi-Fi speed with the Velora laptop app."
                    : "Share a private link to send files across networks."
                  : "Pair your devices and share files over local Wi-Fi."
                : tab === "Transfers"
                  ? "Track incoming requests and file progress."
                  : tab === "Messages"
                    ? isRemote
                      ? "Send notes, links, codes and .env text to the other device."
                      : "Send notes, links, codes and .env text over your Wi-Fi."
                  : tab === "Devices"
                    ? "Devices in your sharing session."
                    : "Manage this device and your transfer preferences."}
            </p>
          </header>
          {error && (
            <div role="alert" className="alert row dismissible">
              <CircleHelp size={17} />
              {error}
              <button
                className="ghost"
                aria-label="Dismiss error"
                onClick={() => setError("")}
              >
                <X />
              </button>
            </div>
          )}
          {note && (
            <div role="status" className="alert row dismissible">
              <Check size={16} />
              {note}
              <button
                className="ghost"
                aria-label="Dismiss notification"
                onClick={() => setNote("")}
              >
                <X />
              </button>
            </div>
          )}
          {joinRequest && (
            <div role="alert" className="alert row join-request">
              <ShieldCheck size={17} />
              <span>
                <strong>{joinRequest.name}</strong> wants to join with your
                code.
              </span>
              <span className="row">
                <button className="primary" onClick={() => answerJoin(true)}>
                  <Check />
                  Allow
                </button>
                <button className="secondary" onClick={() => answerJoin(false)}>
                  <X />
                  Deny
                </button>
              </span>
            </div>
          )}
          {tab === "Workspace" && (
            <>
              <div className="mode-switch">
                <button
                  aria-pressed={!isRemote || nearbyHelp}
                  onClick={() => isRemote && setNearbyHelp(true)}
                >
                  <Wifi />
                  Nearby
                </button>
                <button
                  aria-pressed={!!isRemote && !nearbyHelp}
                  onClick={() => {
                    if (isRemote) setNearbyHelp(false);
                    else {
                      if (cfg?.remoteUrl) location.assign(cfg.remoteUrl);
                      else
                        setNote(
                          "Open your deployed Velora HTTPS site to send across cities. Set PUBLIC_ORIGIN on the laptop to link it here.",
                        );
                    }
                  }}
                >
                  <Link2 />
                  Send by link
                </button>
              </div>
              {isRemote && nearbyHelp ? (
                <section className="panel nearby-help stack">
                  <div className="card-head">
                    <div>
                      <h2>Share offline at full Wi-Fi speed</h2>
                      <p>
                        Nearby runs on your laptop. Files go straight over your
                        hotspot or Wi-Fi, with no internet and no mobile data.
                      </p>
                    </div>
                    <span className="card-icon">
                      <Wifi />
                    </span>
                  </div>
                  <div className="row">
                    <a className="primary" href={DOWNLOAD_WINDOWS}>
                      <Download />
                      Download for Windows
                    </a>
                    <a className="secondary" href={DOWNLOAD_LINUX}>
                      <Download />
                      Download for Linux
                    </a>
                  </div>
                  <small className="muted">
                    Windows 10 or 11 installer · Linux AppImage (x64) ·{" "}
                    <a href={RELEASES} target="_blank" rel="noreferrer">
                      All downloads and checksums
                    </a>
                  </small>
                  <ol className="nearby-steps">
                    <li>
                      <strong>Install and open Velora on the laptop.</strong>{" "}
                      If Windows SmartScreen warns, choose More info → Run
                      anyway, and allow private networks when the firewall
                      asks. On Linux, make the AppImage executable and open
                      it. If it doesn&apos;t start, install libfuse2 (Ubuntu
                      24.04: sudo apt install libfuse2t64).
                    </li>
                    <li>
                      <strong>Turn on your phone hotspot and connect the laptop.</strong>{" "}
                      Use the 5 GHz band for the best speed. Mobile data can
                      stay off.
                    </li>
                    <li>
                      <strong>Pair.</strong> Scan the QR on the laptop with
                      your phone camera. On another laptop, open the address
                      shown under the QR and type the 6-digit code.
                    </li>
                    <li>
                      <strong>Send.</strong> Choose files, click Send files and
                      accept on the other device.
                    </li>
                  </ol>
                  <small className="muted">
                    Mac, and phone-to-phone sharing without a laptop, are
                    coming later. Until then, use Send by link.
                  </small>
                </section>
              ) : (
              <div className="workspace-grid">
                <section className="pair-card">
                  <div className="card-head">
                    <div>
                      <h2>
                        {isRemote
                          ? "Private invite"
                          : host
                            ? "Pair a device"
                            : me
                              ? "Paired device"
                              : "Join a group"}
                      </h2>
                      <p>
                        {isRemote
                          ? "Both devices stay online during transfer."
                          : host
                            ? "Scan this code with your phone camera."
                            : me
                              ? "Files travel over your local network."
                              : `Scan the code shown on the host ${hostWord}, or type its 6-digit code.`}
                      </p>
                    </div>
                    <span className="card-icon">
                      <QrCode />
                    </span>
                  </div>
                  <div className="radar">
                    {activeInvite ? (
                      <div className="qr-tile">
                        <img
                          src={
                            "data:image/svg+xml;charset=utf-8," +
                            encodeURIComponent(invite!.qr)
                          }
                          alt="Single-use pairing QR code"
                        />
                      </div>
                    ) : (
                      <div className="stack radar-status">
                        <span className="brand-mark">
                          {online ? <Wifi /> : <ScanLine />}
                        </span>
                        <strong>
                          {isRemote
                            ? online
                              ? "Peer connected"
                              : joined
                                ? "Reconnecting to the other device…"
                                : "Ready to connect"
                            : host
                              ? "Invite another device"
                              : me
                                ? snap?.devices[0]?.name
                                : "Waiting for an invite"}
                        </strong>
                      </div>
                    )}
                  </div>
                  {activeInvite && invite?.code && (
                    <div className="join-code">
                      {isRemote ? (
                        <small>Or type this code on the other device</small>
                      ) : (
                        <small>
                          Or open{" "}
                          <span className="join-address">
                            {new URL(invite.url).host}
                          </span>{" "}
                          on the other device and type this code
                        </small>
                      )}
                      {(invite.codeExpires ?? 0) > clock ? (
                        <>
                          <strong aria-label="Join code">
                            {invite.code.slice(0, 3)} {invite.code.slice(3)}
                          </strong>
                          <small>
                            Valid for{" "}
                            {Math.max(
                              1,
                              Math.ceil((invite.codeExpires! - clock) / 60000),
                            )}{" "}
                            min · you approve each device
                          </small>
                        </>
                      ) : (
                        <strong className="muted">Code expired</strong>
                      )}
                    </div>
                  )}
                  <div className="card-footer">
                    {activeInvite ? (
                      <>
                        <span>
                          <ShieldCheck
                            size={14}
                            style={{ display: "inline" }}
                          />{" "}
                          Expires in{" "}
                          {Math.max(
                            1,
                            Math.ceil((invite!.expires - clock) / 60000),
                          )}{" "}
                          min
                        </span>
                        <button
                          className="secondary"
                          onClick={() => void copy()}
                        >
                          <Copy />
                          Copy link
                        </button>
                      </>
                    ) : (
                      <span>
                        {isRemote
                          ? route
                          : host
                            ? "Single-use invite"
                            : "Private local session"}
                      </span>
                    )}
                    {host && (
                      <button
                        className="ghost"
                        onClick={() => void run(() => newQr(address))}
                      >
                        <RefreshCw />
                        {activeInvite ? "Refresh" : "Generate QR"}
                      </button>
                    )}
                    {isRemote && !room && (
                      <button
                        className="primary"
                        onClick={() => void run(createRoom)}
                      >
                        <Plus />
                        Create link
                      </button>
                    )}
                    {isRemote &&
                      room?.role === "owner" &&
                      !online &&
                      !joined &&
                      (!activeInvite ||
                        (invite?.codeExpires ?? 0) <= clock) && (
                        <button
                          className="secondary"
                          onClick={() => void run(renewInvite)}
                        >
                          <RefreshCw />
                          New invite
                        </button>
                      )}
                    {!host && !isRemote && !me && (
                      <button
                        className="secondary"
                        onClick={() => setScan(true)}
                      >
                        <ScanLine />
                        Scan QR code
                      </button>
                    )}
                  </div>
                  {((isRemote && !room) ||
                    (cfg?.mode === "nearby" && !host && !token)) && (
                    <form
                      className="code-join"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void run(joinWithCode);
                      }}
                    >
                      <label htmlFor="join-code">Join with code</label>
                      <div className="row">
                        <input
                          id="join-code"
                          inputMode="numeric"
                          autoComplete="one-time-code"
                          placeholder="6-digit code"
                          maxLength={7}
                          value={joinCode}
                          disabled={codeWaiting}
                          onChange={(e) =>
                            setJoinCode(e.target.value.replace(/[^\d ]/g, ""))
                          }
                        />
                        {codeWaiting ? (
                          <button
                            type="button"
                            className="secondary"
                            onClick={() => {
                              if (joinTask.current)
                                joinTask.current.cancelled = true;
                            }}
                          >
                            Cancel
                          </button>
                        ) : (
                          <button
                            type="submit"
                            className="secondary"
                            disabled={joinCode.replace(/\s/g, "").length !== 6}
                          >
                            <ChevronRight />
                            Join
                          </button>
                        )}
                      </div>
                      {codeWaiting && (
                        <small className="muted">
                          Waiting for the other device to allow…
                        </small>
                      )}
                    </form>
                  )}
                </section>
                <section className="send-card">
                  <div className="card-head">
                    <div>
                      <h2>Send files</h2>
                      <p>Choose files and select a receiving device.</p>
                    </div>
                    <span className="card-icon">
                      <Send />
                    </span>
                  </div>
                  <button
                    className={"dropzone " + (drag ? "dragging" : "")}
                    disabled={!!working}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDrag(true);
                    }}
                    onDragLeave={() => setDrag(false)}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDrag(false);
                      select(e.dataTransfer.files);
                    }}
                    onClick={() => pick.current?.click()}
                  >
                    <Upload />
                    <strong>
                      {files.length
                        ? files.length + " selected"
                        : "Choose files"}
                    </strong>
                    <small>
                      {files.length
                        ? size(files.reduce((n, f) => n + f.size, 0)) +
                          " · Add more files"
                        : "or drag and drop them here"}
                    </small>
                  </button>
                  <input
                    ref={pick}
                    aria-label="Choose files to send"
                    type="file"
                    multiple
                    hidden
                    onChange={(e) => {
                      select(e.target.files);
                      e.target.value = "";
                    }}
                  />
                  {files.length > 0 && (
                    <div className="file-chips">
                      <div className="file-chips-list">
                      {files.map((f, i) => (
                        <FileChip
                          key={i + ":" + f.name + ":" + f.size + ":" + f.lastModified}
                          file={f}
                          disabled={!!working}
                          onPreview={() =>
                            setPreview({ name: f.name, size: f.size, type: f.type, load: async () => f })
                          }
                          onRemove={() => setFiles((prev) => prev.filter((x) => x !== f))}
                        />
                      ))}
                      </div>
                      <div className="file-chips-foot">
                        <small>
                          {files.length} {files.length === 1 ? "file" : "files"} ·{" "}
                          {size(files.reduce((n, f) => n + f.size, 0))}
                        </small>
                        <button
                          className="ghost"
                          disabled={!!working}
                          onClick={() => setFiles([])}
                        >
                          Clear all
                        </button>
                      </div>
                    </div>
                  )}
                  <label>
                    Send to
                    <select
                      aria-label="Receiving device"
                      value={isRemote ? "peer" : target}
                      onChange={(e) => setRecipient(e.target.value)}
                    >
                      {isRemote ? (
                        <option value="peer">
                          {online
                            ? "Connected peer"
                            : joined
                              ? "Reconnecting to peer…"
                              : "Waiting for peer"}
                        </option>
                      ) : (
                        <>
                          {!peers.length && (
                            <option value="">Waiting for a device</option>
                          )}
                          {everyone && (
                            <option value={EVERYONE}>
                              Everyone ({peers.length} devices)
                            </option>
                          )}
                          {peers.map((d) => (
                            <option key={d.id} value={d.id}>
                              {d.name}
                              {d.online ? "" : " · offline"}
                            </option>
                          ))}
                        </>
                      )}
                    </select>
                  </label>
                  {!isRemote && target === EVERYONE ? (
                    <small>
                      Uploads once: the {hostWord} keeps one copy and every device takes it from there.
                    </small>
                  ) : (
                    !isRemote && !host && target && target !== "host" && (
                      <small>The host {hostWord} stores a temporary copy until the receiver verifies the file.</small>
                    )
                  )}
                  <button
                    className="primary"
                    disabled={
                      !!working ||
                      !files.length ||
                      !online ||
                      (!isRemote && !target)
                    }
                    onClick={() => void run(send)}
                  >
                    <Send />
                    {working || "Send files"}
                  </button>
                  <button
                    className="ghost send-text"
                    onClick={() => setTab("Messages")}
                  >
                    <MessagesSquare />
                    Send text instead
                  </button>
                </section>
              </div>
              )}
              {transfers}
            </>
          )}
          {tab === "Transfers" && transfers}
          {tab === "Messages" && (
            <Messages
              messages={messages}
              me={(isRemote ? room?.role : snap?.device) || ""}
              isRemote={isRemote}
              canSend={isRemote ? !!room && (online || joined) : online && !!textTarget}
              peerOnline={isRemote ? online : !!peers.find((d) => d.id === textTarget)?.online}
              recipients={peers}
              to={textTarget}
              setTo={setRecipient}
              names={names}
              onSend={sendText}
              onRetry={(id) =>
                isRemote
                  ? remote.current?.retryMessage(id)
                  : void local.current?.retryMessage(id).catch((e) => setError(describe(e)))
              }
              onClear={() =>
                isRemote
                  ? remote.current?.clearMessages()
                  : void local.current?.clearMessages().catch((e) => setError(describe(e)))
              }
              onWorkspace={() => setTab("Workspace")}
            />
          )}
          {tab === "Devices" && (
            <section className="panel stack">
              <h2>Session devices</h2>
              {(isRemote
                ? online
                  ? [{ id: "peer", name: "Remote peer", online: true }]
                  : []
                : snap?.devices || []
              ).map((d) => (
                <div className="history-row row" key={d.id}>
                  <span className="card-icon">
                    {d.id === "host" ? <Laptop /> : <Smartphone />}
                  </span>
                  <strong>{d.name}</strong>
                  <span className={"pill " + (d.online ? "good" : "")}>
                    {d.id === me
                      ? "This device"
                      : d.online
                        ? "Online"
                        : "Offline"}
                  </span>
                </div>
              ))}
              {!me && <p>Join a session to see connected devices.</p>}
            </section>
          )}
          {tab === "Settings" && (
            <section className="panel stack">
              <h2>Sharing settings</h2>
              {host && (
                <>
                  <label>
                    Hotspot interface
                    <select
                      value={address}
                      onChange={(e) => {
                        setAddress(e.target.value);
                        void run(() => newQr(e.target.value));
                      }}
                    >
                      {!snap?.adapters?.length && (
                        <option value="">
                          Connect to a private Wi-Fi network
                        </option>
                      )}
                      {snap?.adapters?.map((a) => (
                        <option key={a.address} value={a.address}>
                          {a.label} · {a.address}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div>
                    <strong>Receive folder</strong>
                    <p>{snap?.destination}</p>
                    {snap?.canPick && (
                      <button
                        className="secondary"
                        onClick={() =>
                          void run(async () => {
                            await request("/api/folder", token, {});
                            await local.current?.refresh();
                          })
                        }
                      >
                        <FolderOpen />
                        Choose folder
                      </button>
                    )}
                  </div>
                </>
              )}
              <div>
                <strong>
                  {isRemote ? "Internet connection" : "Personal hotspot"}
                </strong>
                <p>
                  {isRemote
                    ? "Both peers must stay online. Relay traffic uses internet data."
                    : hostWord === "phone"
                      ? "Use a trusted Wi-Fi network. Connect both devices to the same hotspot."
                      : "Use a trusted Wi-Fi network. Connect both devices to the same hotspot and allow Velora through the laptop firewall on the private network."}
                </p>
              </div>
              {!isRemote && (
                <button className="secondary" onClick={() => setScan(true)}>
                  <ScanLine />
                  Scan pairing code
                </button>
              )}
              {room && (
                <button
                  className="secondary"
                  onClick={() => {
                    if (
                      confirm(
                        "Leave this session and remove its received files from browser storage?",
                      )
                    )
                      void run(endRoom);
                  }}
                >
                  Leave session
                </button>
              )}
            </section>
          )}
        </div>
      </main>
      {scan && <Scanner close={() => setScan(false)} />}
      {preview && <Viewer source={preview} close={closePreview} />}
      {toast && (
        <div className="message-toast" role="status">
          <span className="message-toast-icon">
            <MessagesSquare />
          </span>
          <div>
            <strong>
              New message
              {!isRemote && toast.fromName ? " from " + toast.fromName : ""}
            </strong>
            <p>{messagePreview(toast)}</p>
          </div>
          <button
            className="primary"
            onClick={() => {
              // Close the toast in the same render that opens Messages, so the text never
              // shows twice.
              setToast(undefined);
              setTab("Messages");
            }}
          >
            View
          </button>
          <button
            className="ghost"
            aria-label="Dismiss message notification"
            onClick={() => setToast(undefined)}
          >
            <X />
          </button>
        </div>
      )}
    </div>
  );
}
