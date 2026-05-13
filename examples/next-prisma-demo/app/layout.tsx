import type { Metadata } from "next";
import "./styles.css";

export const metadata: Metadata = {
  title: "DeployAgent Prisma Demo",
  description: "Tiny Next.js app for proving deploy-agent can provision and deploy a database-backed app."
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
