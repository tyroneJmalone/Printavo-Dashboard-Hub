// Test-only stand-ins: the real AppShell (navigation, notifications) and the
// Browserbase pilot panel call unrelated APIs, so they are replaced here.
import type { ReactNode } from "react";
export function AppShell({ children }: { children: ReactNode }) { return <main className="min-h-screen bg-[#020617]">{children}</main>; }
export const SettingsEmbed = ({ children }: { children: ReactNode; value?: unknown }) => <>{children}</>;
export function ReportBrowserPanel() { return null; }
