import type { Metadata, Viewport } from "next";
import "./style.css";

export const metadata: Metadata = {
  title: "VimalShare — File sharing",
  description: "Share files over your personal hotspot or by private link.",
  referrer: "no-referrer",
};
// viewportFit "cover" exposes env(safe-area-inset-*) for the phone tab bar.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};
export default function Layout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body>{children}</body>
    </html>
  );
}
