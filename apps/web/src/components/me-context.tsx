"use client";
import { createContext, useContext } from "react";
import type { Me } from "@/lib/types";

export const MeContext = createContext<{ me: Me; reloadMe: () => Promise<void> } | null>(null);

/** The signed-in user, organization and role (provided by the dashboard shell). */
export function useMe() {
  const v = useContext(MeContext);
  if (!v) throw new Error("useMe must be used inside the dashboard shell");
  return v;
}

/** Whether the role may do something (mirrors the API's role permissions). */
export function can(role: string, _action: "write_settings" | "reply" | "admin") {
  if (role === "owner" || role === "admin") return true;
  return false;
}
