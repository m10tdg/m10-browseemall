// Locator generation (methodology A1–A5) and evaluation. Runs inside the page.
import type { Locator, LocatorKind } from "../types.js";
import {
  accessibleName,
  cssAttr,
  cssEscape,
  getRole,
  getTestId,
  isOverlay,
  labelText,
  looksGenerated,
  norm,
  stableClasses,
  textOf,
  xpathLiteral,
} from "./dom.js";

type Root = Document | Element;

function allElements(root: Root): Element[] {
  return Array.from(root.querySelectorAll("*")).filter((e) => !isOverlay(e));
}

function safeQueryAll(root: Root, css: string): Element[] {
  try {
    return Array.from(root.querySelectorAll(css)).filter((e) => !isOverlay(e));
  } catch {
    return [];
  }
}

function xpathAll(root: Root, xpath: string): Element[] {
  const doc = root instanceof Document ? root : root.ownerDocument;
  const out: Element[] = [];
  try {
    const expr = root instanceof Document ? xpath : xpath.startsWith("/") ? "." + xpath : xpath;
    const res = doc.evaluate(expr, root, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    for (let i = 0; i < res.snapshotLength; i++) {
      const n = res.snapshotItem(i);
      if (n && n.nodeType === 1 && !isOverlay(n as Element)) out.push(n as Element);
    }
  } catch {
    /* invalid xpath */
  }
  return out;
}

/** Innermost elements whose normalized text equals `value`. */
function byText(root: Root, value: string): Element[] {
  const target = norm(value);
  const hits = allElements(root).filter((e) => {
    if (["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HTML", "HEAD", "BODY"].includes(e.tagName)) return false;
    return textOf(e, 500) === target;
  });
  return hits.filter((e) => !hits.some((o) => o !== e && e.contains(o)));
}

export function queryAll(locator: Locator, doc: Document = document): Element[] {
  let root: Root = doc;
  if (locator.scope) {
    const scopes = safeQueryAll(doc, locator.scope);
    if (scopes.length !== 1) return [];
    root = scopes[0];
  }
  const v = locator.value;
  switch (locator.kind) {
    case "testid": {
      const i = v.indexOf("=");
      if (i < 1) return [];
      return safeQueryAll(root, `[${v.slice(0, i)}=${cssAttr(v.slice(i + 1))}]`);
    }
    case "role": {
      const i = v.indexOf("|");
      const role = i >= 0 ? v.slice(0, i) : v;
      const name = i >= 0 ? norm(v.slice(i + 1)) : "";
      return allElements(root).filter((e) => getRole(e) === role && (!name || accessibleName(e) === name));
    }
    case "label":
      return allElements(root).filter(
        (e) =>
          ["INPUT", "TEXTAREA", "SELECT"].includes(e.tagName) &&
          (labelText(e) === norm(v) || norm(e.getAttribute("aria-label")) === norm(v)),
      );
    case "placeholder":
      return safeQueryAll(root, `[placeholder=${cssAttr(v)}]`);
    case "id":
      return safeQueryAll(root, `[id=${cssAttr(v)}]`);
    case "name":
      return safeQueryAll(root, `[name=${cssAttr(v)}]`);
    case "css":
      return safeQueryAll(root, v);
    case "text":
      return byText(root, v);
    case "xpath":
      return xpathAll(root, v);
    default:
      return [];
  }
}

function isUniqueCss(sel: string, el: Element, root: Root = el.ownerDocument): boolean {
  const found = safeQueryAll(root, sel);
  return found.length === 1 && found[0] === el;
}

// ── CSS generation ──────────────────────────────────────────────────────────

const CSS_ATTRS = ["name", "type", "role", "aria-label", "title", "alt", "for"];

function cssSegment(el: Element, testIdAttrs: string[]): string {
  const tag = el.tagName.toLowerCase();
  const tid = getTestId(el, testIdAttrs);
  if (tid) return `${tag}[${tid.attr}=${cssAttr(tid.value)}]`;
  if (el.id && !looksGenerated(el.id)) return `#${cssEscape(el.id)}`;
  let seg = tag;
  for (const attr of CSS_ATTRS) {
    const v = el.getAttribute(attr);
    if (v && v.length < 50 && !looksGenerated(v)) {
      seg += `[${attr}=${cssAttr(v)}]`;
      break;
    }
  }
  const classes = stableClasses(el);
  if (classes.length) seg += classes.slice(0, 2).map((c) => "." + cssEscape(c)).join("");
  return seg;
}

function withNth(el: Element, seg: string): string {
  const parent = el.parentElement;
  if (!parent) return seg;
  const same = Array.from(parent.children).filter((c) => c.tagName === el.tagName);
  if (same.length <= 1) return seg;
  return `${seg}:nth-of-type(${same.indexOf(el) + 1})`;
}

export function cssFor(el: Element, testIdAttrs: string[]): string {
  const doc = el.ownerDocument;
  const seg = cssSegment(el, testIdAttrs);
  if (isUniqueCss(seg, el)) return seg;
  const parts: string[] = [seg];
  let cur: Element | null = el;
  for (let depth = 0; depth < 6 && cur; depth++) {
    // Try with nth-of-type on the current innermost part.
    const nthParts = [...parts];
    nthParts[0] = withNth(el, parts[0]);
    const candidate = nthParts.join(" > ");
    if (isUniqueCss(candidate, el)) return candidate;
    const parent: Element | null = cur.parentElement;
    if (!parent || parent === doc.documentElement) break;
    const pseg = cssSegment(parent, testIdAttrs);
    parts.unshift(pseg.startsWith("#") || pseg.includes("[") ? pseg : withNth(parent, pseg));
    const joined = parts.join(" > ");
    if (isUniqueCss(joined, el)) return joined;
    cur = parent;
  }
  // Absolute fallback
  const path: string[] = [];
  let node: Element | null = el;
  while (node && node !== doc.documentElement) {
    path.unshift(withNth(node, node.tagName.toLowerCase()));
    node = node.parentElement;
  }
  return "html > " + path.join(" > ");
}

/** CSS that matches the element *and its siblings of the same kind* — used for count assertions. */
export function groupCssFor(el: Element, testIdAttrs: string[]): string {
  const tag = el.tagName.toLowerCase();
  const classes = stableClasses(el);
  const tid = getTestId(el, testIdAttrs);
  if (tid) return `${tag}[${tid.attr}=${cssAttr(tid.value)}]`;
  const own = classes.length ? tag + classes.map((c) => "." + cssEscape(c)).join("") : tag;
  const parent = el.parentElement;
  if (!parent || parent === el.ownerDocument.body) return own;
  return `${cssFor(parent, testIdAttrs)} > ${own}`;
}

// ── XPath generation (ROBULA+-style, methodology A4) ─────────────────────────

const XPATH_ATTRS = ["name", "aria-label", "title", "alt", "placeholder", "type", "for", "href", "value"];

function xpathPredicates(el: Element, testIdAttrs: string[]): string[] {
  const preds: string[] = [];
  const tid = getTestId(el, testIdAttrs);
  if (tid) preds.push(`[@${tid.attr}=${xpathLiteral(tid.value)}]`);
  if (el.id && !looksGenerated(el.id)) preds.push(`[@id=${xpathLiteral(el.id)}]`);
  for (const attr of XPATH_ATTRS) {
    const v = el.getAttribute(attr);
    if (v && v.length < 80 && !looksGenerated(v)) preds.push(`[@${attr}=${xpathLiteral(v)}]`);
  }
  const t = textOf(el, 60);
  if (t && t.length <= 50 && el.children.length === 0) preds.push(`[normalize-space(.)=${xpathLiteral(t)}]`);
  for (const c of stableClasses(el).slice(0, 1)) preds.push(`[contains(concat(' ',normalize-space(@class),' '),' ${c} ')]`);
  return preds;
}

function xpathPosition(el: Element): string {
  const parent = el.parentElement;
  if (!parent) return "";
  const same = Array.from(parent.children).filter((c) => c.tagName === el.tagName);
  return same.length > 1 ? `[${same.indexOf(el) + 1}]` : "";
}

function isUniqueXpath(xp: string, el: Element): boolean {
  const found = xpathAll(el.ownerDocument, xp);
  return found.length === 1 && found[0] === el;
}

export function xpathFor(el: Element, testIdAttrs: string[]): string {
  const tag = el.tagName.toLowerCase();
  // Top-down specialisation: tag → tag+attribute → +position → +ancestors.
  if (isUniqueXpath(`//${tag}`, el)) return `//${tag}`;
  const preds = xpathPredicates(el, testIdAttrs);
  for (const p of preds) {
    if (isUniqueXpath(`//${tag}${p}`, el)) return `//${tag}${p}`;
  }
  const segOf = (node: Element): string => {
    const t = node.tagName.toLowerCase();
    const p = xpathPredicates(node, testIdAttrs)[0] ?? "";
    return p ? `${t}${p}` : `${t}${xpathPosition(node)}`;
  };
  const chain: string[] = [segOf(el)];
  let cur: Element | null = el;
  for (let depth = 0; depth < 6 && cur; depth++) {
    const xp1 = "//" + chain.join("/");
    if (isUniqueXpath(xp1, el)) return xp1;
    const parent: Element | null = cur.parentElement;
    if (!parent || parent === el.ownerDocument.documentElement) break;
    chain.unshift(segOf(parent));
    cur = parent;
  }
  // Absolute
  const abs: string[] = [];
  let node: Element | null = el;
  while (node && node.nodeType === 1) {
    abs.unshift(node.tagName.toLowerCase() + xpathPosition(node));
    node = node.parentElement;
  }
  return "/" + abs.join("/");
}

// ── Candidate generation (A1) with anchor scoping (A5) ───────────────────────

const ANCHOR_SELECTOR =
  "li, tr, article, section, form, fieldset, dialog, [role=row], [role=listitem], [role=dialog], [role=group], [class*=card], [class*=item], [class*=product], [class*=row]";

/** Nearest container with a unique locator and some identifying text (A5). */
function findAnchor(el: Element, testIdAttrs: string[]): { css: string; text: string } | null {
  let cur = el.parentElement?.closest(ANCHOR_SELECTOR) ?? null;
  for (let i = 0; cur && i < 4; i++) {
    const heading = cur.querySelector("h1,h2,h3,h4,h5,h6,[class*=title],[class*=name],strong,b,td,th");
    const text = heading ? textOf(heading, 60) : "";
    const css = cssFor(cur, testIdAttrs);
    if (!css.startsWith("html >")) return { css, text };
    cur = cur.parentElement?.closest(ANCHOR_SELECTOR) ?? null;
  }
  return null;
}

const KIND_RANK: Record<LocatorKind, number> = {
  testid: 0,
  role: 1,
  label: 2,
  placeholder: 3,
  id: 4,
  name: 5,
  css: 6,
  text: 7,
  xpath: 8,
};

export function generateLocators(el: Element, testIdAttrs: string[]): Locator[] {
  const raw: Locator[] = [];
  const tid = getTestId(el, testIdAttrs);
  if (tid) raw.push({ kind: "testid", value: `${tid.attr}=${tid.value}` });

  const role = getRole(el);
  const name = accessibleName(el);
  if (role && role !== "presentation" && role !== "none" && name && name.length <= 80) {
    raw.push({ kind: "role", value: `${role}|${name}` });
  }
  const tag = el.tagName;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(tag)) {
    const lbl = labelText(el);
    if (lbl) raw.push({ kind: "label", value: lbl });
    const ph = el.getAttribute("placeholder");
    if (ph && norm(ph)) raw.push({ kind: "placeholder", value: ph });
  }
  if (el.id && !looksGenerated(el.id)) raw.push({ kind: "id", value: el.id });
  const nm = el.getAttribute("name");
  if (nm && !looksGenerated(nm)) raw.push({ kind: "name", value: nm });
  raw.push({ kind: "css", value: cssFor(el, testIdAttrs) });
  const text = textOf(el, 60);
  if (text && text.length <= 50 && !["INPUT", "TEXTAREA", "SELECT"].includes(tag)) raw.push({ kind: "text", value: text });
  raw.push({ kind: "xpath", value: xpathFor(el, testIdAttrs) });

  const out: Locator[] = [];
  const seen = new Set<string>();
  let anchor: { css: string; text: string } | null | undefined;
  for (const loc of raw) {
    const hits = queryAll(loc, el.ownerDocument);
    if (hits.length === 1 && hits[0] === el) {
      const key = loc.kind + "\u0000" + loc.value;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ ...loc, matches: 1 });
      }
      continue;
    }
    // Not unique: try to scope with a stable anchor (A5) for the high-value kinds.
    if (hits.length > 1 && hits.includes(el) && ["testid", "role", "label", "placeholder", "text"].includes(loc.kind)) {
      if (anchor === undefined) anchor = findAnchor(el, testIdAttrs);
      if (anchor) {
        const scoped: Locator = { ...loc, scope: anchor.css };
        const scopedHits = queryAll(scoped, el.ownerDocument);
        if (scopedHits.length === 1 && scopedHits[0] === el) {
          const key = loc.kind + "\u0000" + loc.value + "\u0000" + anchor.css;
          if (!seen.has(key)) {
            seen.add(key);
            out.push({ ...scoped, matches: 1 });
          }
        }
      }
    }
  }
  out.sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] + (a.scope ? 0.5 : 0) - (b.scope ? 0.5 : 0));
  return out.slice(0, 8);
}

export function anchorTextFor(el: Element, testIdAttrs: string[]): string | undefined {
  return findAnchor(el, testIdAttrs)?.text || undefined;
}
