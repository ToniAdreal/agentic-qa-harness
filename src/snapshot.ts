import type { PageSnapshot, SnapshotElement } from "./generate.js";

/** Minimal accessibility-tree node shape (e.g. from a CDP snapshot). */
export interface AriaNode {
  role?: string;
  name?: string;
  children?: AriaNode[];
}

const KEPT_ROLES: ReadonlySet<string> = new Set(["button", "link", "textbox", "searchbox", "heading"]);

/**
 * Flatten an accessibility tree into the PageSnapshot the generator
 * consumes. Only roles the template generator knows how to turn into
 * cases are kept; unnamed nodes are dropped because a case cannot
 * target an element it cannot name.
 */
export function snapshotFromAriaTree(root: AriaNode, url: string, title: string): PageSnapshot {
  const elements: SnapshotElement[] = [];
  const walk = (node: AriaNode): void => {
    const role = node.role?.trim().toLowerCase() ?? "";
    const name = node.name?.trim() ?? "";
    if (KEPT_ROLES.has(role) && name.length > 0) elements.push({ role, name });
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);
  return { url, title, elements };
}
