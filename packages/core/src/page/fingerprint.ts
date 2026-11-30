// Element fingerprint capture (methodology A6). Runs inside the page.
import type { Fingerprint } from "../types.js";
import {
  accessibleName,
  docRect,
  getRole,
  getTestId,
  isOverlay,
  labelText,
  looksGenerated,
  norm,
  stableClasses,
  textOf,
} from "./dom.js";
import { anchorTextFor, xpathFor } from "./locators.js";

export function neighbourTexts(el: Element, max = 6): string[] {
  const out: string[] = [];
  const push = (t: string) => {
    const s = norm(t, 40);
    if (s && s.length > 1 && !out.includes(s) && out.length < max) out.push(s);
  };
  // Siblings first, then text inside the grandparent outside the element.
  const parent = el.parentElement;
  if (parent) {
    for (const sib of Array.from(parent.children)) {
      if (sib !== el && !isOverlay(sib)) push(sib.textContent || "");
    }
    const gp = parent.parentElement;
    if (gp && out.length < max) {
      const walker = el.ownerDocument.createTreeWalker(gp, NodeFilter.SHOW_TEXT);
      let n: Node | null;
      let guard = 0;
      while ((n = walker.nextNode()) && out.length < max && guard++ < 200) {
        if (!el.contains(n)) push(n.textContent || "");
      }
    }
  }
  return out;
}

function ancestorPath(el: Element): string[] {
  const out: string[] = [];
  let cur = el.parentElement;
  while (cur && out.length < 6 && cur !== el.ownerDocument.body) {
    const id = cur.id && !looksGenerated(cur.id) ? `#${cur.id}` : "";
    out.push(cur.tagName.toLowerCase() + id);
    cur = cur.parentElement;
  }
  return out;
}

export function captureFingerprint(el: Element, testIdAttrs: string[], withXpath = true): Fingerprint {
  const tid = getTestId(el, testIdAttrs);
  const fp: Fingerprint = {
    tag: el.tagName.toLowerCase(),
    id: el.id || undefined,
    name: el.getAttribute("name") || undefined,
    classes: stableClasses(el),
    type: el.getAttribute("type") || undefined,
    href: el.getAttribute("href") || undefined,
    alt: el.getAttribute("alt") || undefined,
    role: getRole(el) || undefined,
    accessibleName: accessibleName(el) || undefined,
    text: textOf(el, 100) || undefined,
    placeholder: el.getAttribute("placeholder") || undefined,
    label: labelText(el) || undefined,
    testId: tid ? `${tid.attr}=${tid.value}` : undefined,
    neighbourTexts: neighbourTexts(el),
    rect: docRect(el),
    ancestorPath: ancestorPath(el),
    anchorText: anchorTextFor(el, testIdAttrs),
  };
  if (withXpath) fp.xpath = xpathFor(el, testIdAttrs);
  return fp;
}
