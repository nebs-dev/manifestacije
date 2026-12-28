import { defaultTreeAdapter, parse, type DefaultTreeAdapterMap, type TreeAdapter } from "parse5";

type Node = DefaultTreeAdapterMap["node"];
/** No page anybody made goes this deep or has as many elements; the parser takes minutes over one that was made to. */
const DEEPEST = 1_000;
const MOST_ELEMENTS = 300_000;
class Unreadable extends Error {}

/** The parser's own tree, which gives up while it is built: only the parser knows what really lies in what. */
function bounded(): TreeAdapter<DefaultTreeAdapterMap> {
  const depths = new WeakMap<Node, number>();
  let elements = 0;
  const hung = (parent: Node, node: Node) => {
    const depth = (depths.get(parent) ?? 0) + 1;
    if (depth > DEEPEST) throw new Unreadable();
    depths.set(node, depth);
    // What a template holds is a tree of its own, tied to it before the template is hung anywhere.
    if ("content" in node) depths.set(node.content, depth);
  };
  return {
    ...defaultTreeAdapter,
    createElement: (...args) => { if (++elements > MOST_ELEMENTS) throw new Unreadable(); return defaultTreeAdapter.createElement(...args); },
    appendChild: (parent, node) => { hung(parent, node); defaultTreeAdapter.appendChild(parent, node); },
    // What a table cannot hold is put before it, one after another: the place is looked for from the end.
    insertBefore: (parent, node, next) => { hung(parent, node); node.parentNode = parent; parent.childNodes.splice(parent.childNodes.lastIndexOf(next), 0, node); },
    insertTextBefore: (parent, text, next) => {
      const at = parent.childNodes.lastIndexOf(next), before = parent.childNodes[at - 1];
      if (before && defaultTreeAdapter.isTextNode(before)) { before.value += text; return; }
      const node = defaultTreeAdapter.createTextNode!(text);
      node.parentNode = parent;
      parent.childNodes.splice(at, 0, node);
    },
  };
}

/** A page as a tree. One nested beyond reason is read as empty, which every reader of it reports as unreadable. */
export function parsePage(html: string) {
  try {
    return parse(html, { treeAdapter: bounded() });
  } catch (error) {
    if (error instanceof Unreadable) return parse("");
    throw error;
  }
}
