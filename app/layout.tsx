import type { Metadata } from "next";
import "./style.css";

export const metadata: Metadata = {
  title: "VimalShare — File sharing",
  description: "Share files over your personal hotspot or by private link.",
  referrer: "no-referrer",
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
