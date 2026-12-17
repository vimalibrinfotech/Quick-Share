# Velora

*Scan a QR, send a file. Offline over your hotspot or by private link at [vimalshare.online](https://vimalshare.online). Every file is SHA-256 verified.*

Velora shares files in both directions between a laptop and a phone, between laptops, or between two browser guests in a laptop-hosted group. **Nearby** uses a trusted personal hotspot or private Wi-Fi. **Send by link** uses a separate HTTPS service for people on different networks. Both modes require the receiver to accept a file offer. Each offer carries the original file’s SHA-256 digest.

## Start Nearby

Download the desktop app from the [Releases](../../releases) page, or from **Nearby** on the website. It bundles everything it needs, so after installation Nearby works with no internet. The app runs in the system tray and opens its host dashboard in your default browser. The default receive directory is `~/Downloads/Velora`.

**Windows 10 or 11 (x64):** Run `Velora-Setup-x64.exe`. The installer is not code-signed yet, so if SmartScreen warns, choose **More info → Run anyway**. When Windows Firewall asks, allow Velora on **private networks**. Velora was earlier called VimalShare: if that app is installed, uninstall it first. Paired devices and settings carry over.

**Linux (x64):** Make `Velora-x86_64.AppImage` executable (`chmod +x Velora-x86_64.AppImage`) and open it. AppImages need FUSE 2. If it does not start, install it first. The AppImage starts Chromium without its sandbox (`--no-sandbox`), because Ubuntu 24.04 blocks the user namespaces it needs; the app shows no web pages of its own, its UI runs in your browser. On Ubuntu 24.04, run `sudo apt install libfuse2t64`, and on Ubuntu 22.04, run `sudo apt install libfuse2`.

To publish a release, set the version in `package.json` and push a matching tag, for example `git tag v0.1.0 && git push origin v0.1.0`. The **Desktop packages** workflow tests the code, builds both apps, and publishes them with a `SHA256SUMS` file. The website links always point to the latest release.

1. Enable the Android hotspot and connect the laptop to it. Open the launcher on the laptop. Keep its window open while sharing. The private host dashboard opens in the default browser. If the browser does not open, use the loopback URL printed in the launcher window.
2. Scan the QR with the phone’s system camera. On a supported secure browser origin the **Scan QR code** action also uses the camera. For a plain HTTP hotspot page, use the system camera or paste the invite link. On a laptop without a camera, open the address shown under the QR (for example `192.168.43.12:4242`), type the 6-digit code in **Join with code**, and click **Allow** on the host.
3. Choose one or more files and a receiving device. Click **Send files**, then **Accept** on the receiver. The offer appears before the phone reads the file for its checksum. After acceptance, the phone uploads while a background worker calculates the source checksum.
4. Files addressed to the laptop are saved automatically after verification. For a guest receiver, **Save file** uses the browser download manager. Once the download finishes, select the saved copy with **Verify saved file**. Velora shows the percentage checked as it reads the file and compares its SHA-256 checksum. This extra step is necessary on browsers where an HTTP page cannot read the Downloads directory.
5. The host can rotate an invite or choose another adapter in **Settings**. Each QR and its code admit one guest. The QR expires after ten minutes and the code after five. New invites do not interrupt paired transfers. Close the launcher to stop sharing.

The **Transfers** history shows when a file was verified and the elapsed time from acceptance through verification, including pauses. For a phone download, the ready time describes when the host finished staging the verified file. The final verification time appears after the phone checks its saved copy. Earlier Nearby transfers show the recorded time from offer to verification, which includes any wait for acceptance.

The public web address can be configured with `PUBLIC_ORIGIN`. Local mode stays on the LAN if connectivity drops. The user explicitly chooses remote sharing.

Both phones can join the same nearby group while the laptop hosts it. Two phones on separate networks can use the deployed HTTPS service without a laptop. Starting an offline nearby group directly from a phone would require a host service on that phone.

## Run from source on Windows or Linux

Use Node.js 22.12+ (tested with 24.16) and npm. Dependency installation requires network access or a populated npm cache.

```sh
npm ci
npm run build
npm start
```

The default port is 4242. Open the **full private host URL printed in the terminal**, including its fragment. Share only the QR or invite link with guests.

Copy `.env.example` to `.env` for overrides. Use an absolute path for `VELORA_DOWNLOADS` and `VELORA_DATA`. `VELORA_NAME` controls the host display name. `CHUNK_BYTES` sets the initial request size (default 262144, allowed 16384–16777216). The browser can batch up to 16 MiB per request and adjusts the size based on acknowledgement times. `PORT` changes the local listening port. The portable launchers also accept a sibling `.env` file.

On Linux, `npm run desktop:build` builds both portable archives. `node scripts/package-desktop.mjs --electron` packages the current web build as a native Windows NSIS installer or Linux AppImage on the matching OS. That step downloads Electron and its build tools. The **Desktop packages** workflow supports both runner platforms. Signing a public release requires the publisher’s signing credentials.

## Send by link

Deploy the included Compose stack on a public Linux host. Docker, Compose, a publicly routed IPv4 address and a domain with DNS pointing at the host are required. Configure these values in `.env`:

```dotenv
DROP_DOMAIN=vimalshare.online
TURN_HOST=turn.vimalshare.online
TURN_EXTERNAL_IP=203.0.113.10
TURN_SECRET=replace-with-a-random-32-byte-secret
```

Generate the secret with `openssl rand -hex 32`. Set real DNS and IP values. Allow TCP 80/443 for HTTPS, TCP/UDP 3478 for TURN, and UDP 49160–49459 for relay allocations. The supplied coturn container uses Linux host networking. Keep Redis and the raw signaling service inside the Compose network.

```sh
docker compose config -q
docker compose up -d --build
```

Open the HTTPS address and click **Create link**. Send the private link to the other device, keep both browsers open, and accept the file. A link can be claimed once. If it expires before anyone joins, click **New invite**. Once a device has joined, leave the session in Settings to invite another. Guest browsers and the owner can both send files. The public service has no file upload endpoint.

**Join with a code.** A laptop without a camera can open the same address and type the 6-digit code shown under the QR into **Join with code**, instead of using the link. In Nearby mode, it opens the host address shown with the code. Because a short code can be guessed, the device that created the invite must click **Allow** before the other device joins. A code works once, expires after five minutes, and each network address gets 20 attempts per ten minutes.

## Architecture and storage

| Component | Behavior |
|---|---|
| Web app | Next.js static export, React, TypeScript, Tailwind CSS and Lucide. Assets are served by the laptop or the public service. There are no runtime CDN dependencies. |
| Nearby host | Node streams binary HTTP requests to private partial files. The acknowledgement records committed bytes after the disk write. Offset conflicts trigger state refresh. Socket.IO sends progress and presence updates. HTTP state polling supports browsers that lose the socket. |
| Local recovery | Private metadata and hashed device credentials live under `~/.velora` (moved from `~/.vimalshare` on first start). Resume uses the receiver's committed offset. If the sender reloads the page, reselect the original file. When the source digest was saved before the interruption, the selected file must match it before sending resumes. Verification covers the entire file, including any bytes received before an interruption. |
| Guest downloads | A laptop-hosted group stages accepted guest-bound files on its disk. Only the recipient gets a scoped download ticket. Downloads support HTTP Range. Verification, cancellation or idle expiry removes staging data. Allow space for the entire file on the laptop and receiver. |
| Remote connections | Socket.IO exchanges connection descriptions and ICE candidates. WebRTC DataChannels carry file data directly when possible. A self-hosted TURN server can relay encrypted traffic when the direct route fails. Both peers need internet access. |
| Fast relay | When WebRTC connects only through TURN, file blocks move over a WebSocket pipe (`/api/pipe`) through the service instead. Over long, lossy routes this is several times faster than the relayed DataChannel. Each block is encrypted with AES-256-GCM using a key the owner sends over the DataChannel, so the service carries blocks it cannot read and stores nothing. The DataChannel still carries offers, receipts and pauses. If the pipe breaks or a block fails to decrypt, sending continues over the DataChannel. Set `localStorage["velora-pipe"]` to `always` or `never` to force or disable the pipe while testing. |
| Messages | After pairing, the **Messages** tab sends notes, links, one-time codes and `.env` text (up to 32,000 characters) in both directions. Codes get a one-tap **Copy code** card, links an **Open** button, and multi-line text a monospace block. **Secret** texts stay blurred until tapped. Send by link carries texts over the end-to-end encrypted DataChannel and queues them while the other device reconnects. Nearby texts go through the laptop app, which keeps them in memory for an hour and never writes them to disk. Ticks show sent and delivered. |
| Previews | **Preview** opens a file inside the app: images (tap to zoom), video and audio, PDF (pdf.js, pages drawn as you scroll), text and code, Markdown, JSON, CSV and Excel tables (with sheet tabs), Word `.docx` (mammoth, sanitised HTML) and ZIP contents. Chosen files show as cards with thumbnails before sending. Previews run entirely in the browser; HTML and scripts are shown as text and never run, and the laptop serves Nearby previews inline with a sandbox policy. Other types (PowerPoint, `.doc`, RAR) show their details and a Save button. A request for photos shows a small thumbnail of each of the first six before it is accepted: the sender draws a 128-pixel JPEG (about 5–10 KB) and sends it with the request, only JPEG, PNG and WebP data URLs are accepted on arrival, and the laptop keeps them in memory only, never on disk. |
| Many files | Files chosen together travel as one request: the receiver sees one card ("12 photos · 650 KB") with **Accept all** or **Decline all**, and files still on their way start by themselves once accepted. The card shows thumbnails, one progress bar and **Show files** for each file's own controls. **Save all** writes every file into one folder the person picks (Chrome and Edge on computers) or downloads them one after another; Send by link also offers **Download ZIP** (up to 4 GB). On a Nearby phone, **Verify saved files** checks all downloads at once by checksum, and a sender that reloaded can **Select original files** in one go. Up to 1,000 files per batch. |
| Send to everyone | In a Nearby group of three or more devices, **Send to → Everyone** sends files to every other device with a **single upload**: the laptop keeps one copy and each device takes it from there with its own **Accept all**. The upload starts when the first device accepts; a device that answers later gets the files at once. The sender sees one card with the upload progress and each device's status (awaiting approval, percent, ready, ✓ verified). The laptop deletes its copy once every device has taken it or declined, or after a day. |
| Remote disk writes | A worker writes to the browser’s origin-private file system (OPFS). The receiver acknowledges flushed blocks. A secure browser with enough disk quota is required. Verified files can be exported to a user-selected file or downloaded from a disk-backed File. IndexedDB tracks temporary-file expiry. |
| Speed and memory | The UI measures acknowledged bytes and elapsed time. HTTP batching, a one-file sending queue and DataChannel buffer limits bound memory usage. WebRTC divides larger blocks into frames of at most 16 KiB and respects the negotiated maximum. The remote sender keeps up to three 1 MiB blocks in flight, so a long relay route is not idle while it waits for receipts. |
| Online scale | Redis holds short-lived room capabilities, rate limits and cross-node Socket.IO routing. WebSocket-only signaling permits multiple service replicas. The fast-relay pipe pairs two devices only within one service instance; on other replicas, transfers fall back to the DataChannel. TURN has allocation and bandwidth limits and can be deployed separately. Actual capacity depends on relay usage and available bandwidth. |

**Why two transports?** On a hotspot, the laptop already serves the web page and can write directly to disk. Streaming HTTP chunks to that same address gives the sender a durable resume offset and works on plain local HTTP. For a cross-city transfer, each browser is usually behind its own router. WebRTC negotiates a route between those browsers and can use TURN when a direct route fails. The signaling service handles small connection messages while the peers handle file contents.

Nearby throughput depends on the Wi-Fi link and the receiving disk. Its source checksum runs during upload, then the receiving service checks the complete file on disk. Remote throughput also depends on sender upload, receiver download, round-trip latency and any TURN bandwidth limit. The remote sender hashes the file before making its offer. Use the per-transfer speed and ETA to compare routes.

The public service uses TLS, expiring invitations and scoped TURN credentials. Local HTTP is intended for a **trusted personal hotspot**. The privileged host credential is restricted to loopback requests. Device and transfer IDs alone do not authorize file access. Incoming files are treated as opaque bytes, served as attachments, size-limited and sanitized for Windows/Linux filenames. A completed file never silently replaces an existing one.

Local partial transfers expire after 24 hours of inactivity while the service is running. Completed local history expires after seven days. On the remote site, keep the tab open or reload the same tab for reconnection. Closing a tab can lose its session credentials. Export verified files before leaving a remote session. Temporary OPFS content is cleaned on subsequent visits. Background suspension, quota limits, mobile download managers and destination file system limits affect large transfers.

## Verification and benchmarks

```sh
npm run typecheck
npm test
npm run build
npx playwright install chromium
npm run test:browser
npm run bench
```

The browser suite starts isolated local services, opens separate browser contexts and checks files in both directions for Nearby and WebRTC. `CHROME_PATH` selects an installed Chromium binary. To test your own deployed remote service, set `PUBLIC_TEST_ORIGIN`. `BROWSER_PAIRS` and `BROWSER_BYTES` control the number of simultaneous browser pairs and payload size. Run the 100-pair exercise against an authorized staging service, using distributed generators or a staging-specific room creation limit. Configure `FORCE_RELAY=1` on the staging web service to isolate relay capacity.

The default Nearby API tests use in-process streams and real files. Set `VELORA_TEST_TRANSPORT=tcp` to exercise those tests over a loopback socket. The disk benchmark defaults to loopback HTTP, accepts comma-separated byte sizes in `BENCH_SIZES`, and removes its temporary files after completion. Set `VELORA_TEST_TRANSPORT=memory` to benchmark the handlers on a machine that restricts TCP listeners. Hardware acceptance steps and measured results are in the [verification report](docs/verification.md).

## Troubleshooting

- **Phone cannot open the invite.** Check that the laptop really joined the phone's hotspot. In Settings, select the hotspot adapter rather than a VPN or virtual adapter. Velora detects private IPv4 addresses. If none appears, connect to Wi-Fi and refresh the dashboard.
- **Connection times out.** Allow the configured TCP port on the Windows private-network firewall or the Linux private LAN zone. Some hotspots isolate clients. Try another trusted hotspot or router and scan a new QR.
- **Invalid or expired link.** Generate another invite and scan it with the intended device. Host dashboard links work only on the laptop that started the service.
- **Storage or verification error.** Check free space on both devices and the destination file system's individual-file limit. Keep the sender's original unchanged. SHA-256 mismatch prevents promotion to a verified file.
- **Phone upload stops after switching apps or losing Wi-Fi.** Reconnect to the same network and reopen the same Velora tab. The sender checks the host's saved offset and retries. Android can suspend a background browser tab, so keep the sending tab visible for uninterrupted uploads. After a page reload, use **Transfers → Select original file** on the sender to restore access to the file. Use **Resume** if the row is paused. The receiver can pause an interrupted upload, preserving committed bytes, or cancel it to discard the partial file. For a system download, use the browser download manager, then verify the saved file in Velora.
- **Phone locked during a Send by link transfer.** While a file moves, the page keeps the screen on, but the power button still locks the phone and the browser pauses the page. Unlock the phone and return to the same tab: both devices reconnect within a few seconds and the transfer continues from the last confirmed byte. Transfers that continue with the screen off need a native app, planned for Android.
- **Online peers cannot connect.** Check HTTPS, WebSocket proxying, TURN DNS, credentials, the public relay address and both port ranges. A network that blocks all configured TURN transports may require a separately provisioned TURN-over-TLS endpoint.
- **Mobile data check.** Turn cellular data off, keep the hotspot on and transfer a known file in both directions. Repeat with cellular data enabled and compare cellular counters against an idle baseline. Record file size, elapsed seconds, digests and adapter counters on the actual devices.

## License

[MIT](LICENSE) © 2026 Vimal Bhoutekar
