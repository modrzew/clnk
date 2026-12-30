import { useEffect, useState } from "react";

/**
 * Chat and project icons are stored as an emoji, or a Lucide icon as `lucide:<IconName>`
 * (see `ChatSummary.icon` in shared/protocol.ts). The Lucide icons come from a module of their
 * own, generated from react-icons/lu by the `clnk:lucide-icons` Vite plugin, and load the first
 * time a Lucide icon or the icon picker is shown.
 */

const LUCIDE_PREFIX = "lucide:";

/** One Lucide icon: an SVG element and its children, as react-icons stores them. */
export interface LucideNode {
  tag: string;
  attr: Record<string, string | number>;
  child: LucideNode[];
}

export type LucideModule = Record<string, LucideNode>;

let lucide: Promise<LucideModule> | null = null;
function loadLucide(): Promise<LucideModule> {
  return (lucide ??= import("virtual:lucide-icons").then((m) => m.default));
}

export function isLucide(icon: string): boolean {
  return icon.startsWith(LUCIDE_PREFIX);
}

export function lucideName(icon: string): string {
  return icon.slice(LUCIDE_PREFIX.length);
}

/** The Lucide icons, by component name (`LuRocket`, …). Null until loaded, then cached. */
export function useLucideIcons(): LucideModule | null {
  const [icons, setIcons] = useState<LucideModule | null>(null);
  useEffect(() => {
    let active = true;
    loadLucide()
      .then((module) => {
        if (active) setIcons(module);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  return icons;
}
