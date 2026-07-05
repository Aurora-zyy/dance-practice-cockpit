import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Dance Practice Cockpit",
  description: "A local-first choreography practice cockpit for dancers."
};

export default function RootLayout({
  children
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
