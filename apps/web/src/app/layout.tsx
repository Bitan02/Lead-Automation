import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Lead Automation",
  description: "Reply to every lead in under a minute and book them into your calendar.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}
