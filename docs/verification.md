# VimalShare verification

Test host: Linux x64, Node.js 24.16.0. Last checked December 10, 2026.

## Automated checks

| Check | Result |
|---|---|
| TypeScript and production build | `npm run typecheck` and `npm run desktop:build` passed. The build exported the UI and produced the two portable archives. |
| Nearby transfers | Verified guest to host, host to guest, and guest to guest via the host. Checked approval before upload, one-use and expired invites, credential scope, per-file download cookies and HTTP byte ranges. Held back the sender's checksum in a controller test and confirmed the offer, acceptance and upload all proceeded. Checked that only the verified bytes reached the final destination. |
| File integrity and recovery | Compared the browser SHA-256 implementation with Node crypto across padding and read boundaries. Verified interrupted writes, duplicate offsets, restart, pause, resume, cancellation, digest mismatch, zero-length files and destination name collisions. |
| Wi-Fi interruption | Simulated losing the acknowledgement after the host saved a chunk, then returning online and reopening the tab. Verified that the sender resumed at the committed offset and the final file matched. Used a stalled request stream to check that Pause, Cancel and idle timeout release the file lock and roll back incomplete writes. |
| Remote transfer protocol | Exercised the shipped sender, receiver and disk worker in both directions using an ordered in-process channel and a storage test double. Interrupted the second block, reconnected, resumed and compared the reconstructed bytes. |
| Signaling API | Created and claimed 100 isolated rooms concurrently with an in-memory room store. Checked single-use and expired links, origin checks and TURN credential generation. |
| Packaging | Extracted each archive into its own temporary directory. Requested the HTML, its JS/CSS assets, font and workers from the packaged service. Created a guest from a QR invite, accepted its file, uploaded it and compared the saved bytes. Linux used its bundled Node. The Windows ZIP contents ran under Linux Node in this check. |
| Remote deployment configuration | Docker Compose validated the stack using placeholder domain, IP and secret values. |

The Nearby checks here delivered requests directly to the Node HTTP handlers and wrote real files. The runner restricted TCP listeners, Chromium subprocess sockets and Docker access. Browser UI automation, Redis-backed signaling and TURN traffic still need execution on a network-enabled system.

## Local disk measurements

The benchmark generates a binary file from a repeated random block, streams it through the receiving handler, flushes every accepted request and verifies the saved file with SHA-256. Upload speed counts bytes acknowledged before the final verification. Verified time includes the receiver's final disk read and hash. Both timings begin after the source digest has been calculated. Memory is the highest sampled resident size of the Node process after a chunk acknowledgement.

| Payload | Request size | Upload MB/s | Seconds through verification | Sampled peak MiB |
|---:|---:|---:|---:|---:|
| 100 MB | 256 KiB | 20.8 | 5.27 | 85 |
| 100 MB | 1 MiB | 79.4 | 1.69 | 86 |
| 1 GB | 1 MiB | 65.5 | 21.45 | 116 |
| 2 GB | 1 MiB | 48.7 | 50.18 | 101 |
| 5 GB | 1 MiB | 46.2 | 141.47 | 131 |
| 10 GB | 1 MiB | 44.1 | 278.11 | 85 |
| 20 GB | 4 MiB | 62.8 | 449.64 | 103 |

GB and MB use decimal units. Request sizes and process memory use binary units. These single-run results characterize the local disk and application handlers. Wi-Fi bandwidth, browser hashing time, cellular usage and cross-city throughput require measurements on the devices.

Run the benchmark over loopback HTTP on a machine with enough free space in its temporary directory. For example, on Linux:

```sh
BENCH_SIZES=100000000 CHUNK_BYTES=262144 npm run bench
BENCH_SIZES=1000000000,2000000000,5000000000,10000000000,20000000000 CHUNK_BYTES=4194304 npm run bench
```

Set `VIMALSHARE_TEST_TRANSPORT=memory` to reproduce the in-process transport. On Windows PowerShell, set each variable with `$env:CHUNK_BYTES = '262144'` or the corresponding name before running `npm run bench`.

Run `node tests/large-digest.mjs` to compare the shipped browser checksum function against Node crypto on a 5,000,000,003-byte sparse file. The fixture places data around the 32-bit boundaries. It supplies disk-backed slices up to 1 MiB each and removes the file after the check.

## Device and network acceptance tests

On December 11, 2026, an Android phone received a 2.8 GB file over Nearby from a PC connected by Ethernet to the same router. VimalShare confirmed the saved copy's SHA-256 checksum at 11:44:33 AM IST. The time from acceptance through verification was 8 min 21 sec, including staging on the PC, downloading to the phone and verifying the saved copy.

On December 11, 2026, the PC received 2,767,989,821 bytes (2.8 GB) from the phone and verified the matching SHA-256 checksum at 11:57:46 AM IST. Acceptance through verification took 8 min 57 sec. The completion record shows the final byte count and checksum. Confirming the Wi-Fi resume test also requires observing the same transfer continue from its saved offset after reconnecting.

The received file's write timestamp put the last write about 8 min 48 sec after acceptance, or about 5.25 MB/s over that interval. Finalization took roughly 10 more seconds. The PC's Gigabit-capable Ethernet adapter reported a negotiated link of 100 Mbps full duplex when inspected. That link can carry up to 12.5 MB/s before protocol overhead. The 16 MiB batch limit reduces the number of requests and durable checkpoints on links that can sustain larger batches. Its effect on this phone and router still requires a timed transfer.

| Setup | Procedure and evidence to record |
|---|---|
| Android Jio hotspot and Windows laptop | Join the hotspot, start the laptop launcher and scan its QR. With cellular data off, send each required size in both directions. Verify the saved copy and record the hashes, elapsed time and displayed speed. Repeat with mobile data enabled. Record Wi-Fi and cellular byte counters before and after each transfer, alongside an idle control of equal duration. |
| Device interruptions | Disconnect Wi-Fi mid-file, reconnect to the same hotspot and resume. Repeat after a page reload and after a laptop service restart. Verify the digest and confirm only one final file exists. Try multiple queued files, an invalid invite and a scanned invite older than ten minutes. |
| Native launchers and mobile browsers | Exercise initial Windows runtime installation and pre-supplied offline runtime, Linux desktop browser launch, folder picking and browser downloads. Check camera scanning and system-camera fallback. Record OS/browser version, disk space and maximum successful file size. |
| Remote across two cities | Deploy the HTTPS stack. Use two independent internet connections. Exchange files in both directions and record the route displayed, file digest, throughput and elapsed time. Repeat on the relay route with `FORCE_RELAY=1`. |
| 100 simultaneous live pairs | Use the browser harness against an authorized staging deployment. Measure successful joins, completed transfers, throughput distribution, relay bandwidth, disconnect rate and memory. The current 100-room check measures the signaling API only. |

The browser harness and staging parameters are described in the [project README](../README.md#verification-and-benchmarks).
