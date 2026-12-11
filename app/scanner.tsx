"use client";
import { useEffect, useRef, useState } from "react";
interface Detector {
  detect(video: HTMLVideoElement): Promise<{ rawValue: string }[]>;
}
export function Scanner({ close }: { close: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [message, set] = useState("Point the camera at a VimalShare pairing code.");
  const [link, setLink] = useState("");
  // Hides the empty video box when no camera can be used.
  const [noCamera, setNoCamera] = useState(false);
  function open(value: string) {
    try {
      const u = new URL(value);
      if (
        !["https:", "http:"].includes(u.protocol) ||
        u.username ||
        u.password ||
        !/^#(?:join=[a-f0-9]{32}\.|remote=)[a-zA-Z0-9_-]{43}$/.test(u.hash)
      )
        throw Error();
      location.assign(u.href);
      if (u.origin === location.origin) location.reload();
    } catch {
      set("Use a complete VimalShare pairing link.");
    }
  }
  useEffect(() => {
    let stopped = false,
      stream: MediaStream | undefined,
      timer: ReturnType<typeof setTimeout>;
    const api = window as unknown as {
      BarcodeDetector?: new (o: { formats: string[] }) => Detector;
    };
    if (!api.BarcodeDetector || !navigator.mediaDevices) {
      setNoCamera(true);
      set(
        "Use your phone camera to scan the code, or paste the pairing link below.",
      );
      return;
    }
    const detector = new api.BarcodeDetector({ formats: ["qr_code"] });
    async function scan() {
      if (stopped || !video.current) return;
      try {
        const result = await detector.detect(video.current);
        if (result.length && !stopped) {
          setLink(result[0].rawValue);
          set("Code found. Review the address and open the invite.");
          return;
        }
      } catch {}
      if (!stopped) timer = setTimeout(scan, 200);
    }
    void navigator.mediaDevices
      .getUserMedia({ video: { facingMode: "environment" } })
      .then((s) => {
        stream = s;
        if (stopped) {
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        if (video.current) {
          video.current.srcObject = s;
          void video.current
            .play()
            .then(scan)
            .catch(() => {
              setNoCamera(true);
              set("Camera unavailable. Paste the link below.");
            });
        }
      })
      .catch(() => {
        setNoCamera(true);
        set("Allow camera access or paste the link below.");
      });
    return () => {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);
  return (
    <div className="overlay">
      <section
        role="dialog"
        aria-modal="true"
        aria-label="Scan QR code"
        className="modal stack"
      >
        <h2>Scan QR code</h2>
        <p>{message}</p>
        <video
          ref={video}
          playsInline
          muted
          hidden={noCamera}
          style={{ maxWidth: "100%", maxHeight: 180 }}
        />
        <label>
          Pairing link
          <input
            value={link}
            onChange={(e) => setLink(e.target.value)}
            placeholder="Paste the link from the sender"
          />
        </label>
        <div className="row">
          <button className="secondary" onClick={close}>
            Close
          </button>
          <button
            className="primary"
            disabled={!link}
            onClick={() => open(link)}
          >
            Open invite
          </button>
        </div>
      </section>
    </div>
  );
}
