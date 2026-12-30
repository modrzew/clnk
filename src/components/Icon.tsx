import { createElement, type ReactElement } from "react";
import {
  isLucide,
  lucideName,
  useLucideIcons,
  type LucideNode,
} from "../lib/icons";

/** Renders a stored icon: an emoji as text, a Lucide icon as its SVG. Null for none or an unknown name. */
export function Icon({
  icon,
  size = 16,
}: {
  icon: string | null | undefined;
  size?: number;
}) {
  if (!icon) return null;
  if (!isLucide(icon)) return <span aria-hidden>{icon}</span>;
  return <LucideIcon name={lucideName(icon)} size={size} />;
}

function LucideIcon({ name, size }: { name: string; size: number }) {
  const icons = useLucideIcons();
  const node = icons?.[`Lu${name}`];
  if (!node) return null;
  const { tag, attr, child } = node;
  return createElement(
    tag,
    { ...attr, width: size, height: size, "aria-hidden": true },
    child.map((childNode, index) => element(childNode, index)),
  );
}

function element(node: LucideNode, key: number): ReactElement {
  return createElement(
    node.tag,
    { ...node.attr, key },
    node.child.map((childNode, index) => element(childNode, index)),
  );
}
