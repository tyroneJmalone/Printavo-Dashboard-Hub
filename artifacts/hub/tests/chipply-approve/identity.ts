// Test-only staff identity: no Clerk SDK, tokens or sign-in, so no OTP email is possible.
import type { ReactNode } from "react";
export function useStaff() {
  return {
    email: `${localStorage.getItem("test-admin") ?? "admin-a"}@example.invalid`,
    role: localStorage.getItem("test-role") ?? "admin",
    capabilities: [],
    enabledModules: ["finance", "sales"],
  };
}
export function StaffGate({ children }: { children: ReactNode }) { return children; }
