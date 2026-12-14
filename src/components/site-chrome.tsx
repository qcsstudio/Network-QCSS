"use client";

import type { ReactNode } from "react";
import { usePathname } from "next/navigation";
import { isWorkspacePath } from "@/lib/site-navigation";

export function OutsideTopologyStudio({ children }: { children: ReactNode }) {
  return usePathname() === "/network-tools/network-topology-mapper" ? null : children;
}

export function PublicSiteChrome({ children }: { children: ReactNode }) {
  return isWorkspacePath(usePathname()) ? null : children;
}
