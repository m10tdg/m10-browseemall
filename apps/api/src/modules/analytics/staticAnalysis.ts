// Static page analysis: HTML/CSS parse errors, browser compatibility against target versions
// (MDN browser-compat-data), deprecated elements, and SEO / accessibility basics.
import bcdModule from "@mdn/browser-compat-data/forLegacyNode";
import * as csstree from "css-tree";
import { parse as parseHtml } from "parse5";
import type { AnalyticsIssue } from "../../db/schema.js";

interface SupportStatement {
  version_added: string | boolean | null;
  version_removed?: string | boolean | null;
  prefix?: string;
  alternative_name?: string;
  flags?: unknown[];
  partial_implementation?: boolean;
}
interface CompatBlock {
  support: Record<string, SupportStatement | SupportStatement[]>;
  status?: { deprecated?: boolean; experimental?: boolean; standard_track?: boolean };
}
type Node = { __compat?: CompatBlock } & Record<string, unknown>;

const bcd = bcdModule as unknown as { css: Record<string, Record<string, Node>>; html: Record<string, Record<string, Node>> };

const BCD_BROWSER: Record<string, string> = { chrome: "chrome", edge: "edge", firefox: "firefox", safari: "safari" };

function cmpVersion(a: string, b: string): number {
  const pa = a.split(".").map((x) => parseInt(x, 10) || 0);
  const pb = b.split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

type SupportVerdict = "supported" | "prefixed" | "partial" | "unsupported" | "unknown";

function verdict(stmts: SupportStatement | SupportStatement[] | undefined, target: string): { v: SupportVerdict; since?: string } {
  if (!stmts) return { v: "unknown" };
  const list = Array.isArray(stmts) ? stmts : [stmts];
  let best: { v: SupportVerdict; since?: string } = { v: "unsupported" };
  for (const s of list) {
    if (s.flags || s.alternative_name) continue;
    const added = s.version_added;
    if (added === null || added === undefined) {
      if (best.v === "unsupported") best = { v: "unknown" };
      continue;
    }
    if (added === false) continue;
    if (typeof s.version_removed === "string" && cmpVersion(target, s.version_removed.replace("≤", "")) >= 0) continue;
    const since = added === true ? "0" : String(added).replace("≤", "");
    if (since === "preview") continue;
    if (cmpVersion(target, since) < 0) {
      if (best.v === "unsupported") best = { v: "unsupported", since };
      continue;
    }
    const v: SupportVerdict = s.prefix ? "prefixed" : s.partial_implementation ? "partial" : "supported";
    const rank = { supported: 3, partial: 2, prefixed: 1, unknown: 0, unsupported: -1 };
    if (rank[v] > rank[best.v]) best = { v, since };
  }
  return best;
}

export type Targets = Record<string, string>;

/** Browsers (with target version) for which a feature is missing / partial / needs a prefix. */
export function compatProblems(compat: CompatBlock | undefined, targets: Targets): { browsers: string[]; partial: string[]; prefixed: string[] } {
  const res = { browsers: [] as string[], partial: [] as string[], prefixed: [] as string[] };
  if (!compat) return res;
  for (const [browser, version] of Object.entries(targets)) {
    const key = BCD_BROWSER[browser];
    if (!key) continue;
    const { v, since } = verdict(compat.support[key], version);
    const label = `${browser} ${version}${since && since !== "0" ? ` (since ${since})` : ""}`;
    if (v === "unsupported") res.browsers.push(label);
    else if (v === "partial") res.partial.push(`${browser} ${version}`);
    else if (v === "prefixed") res.prefixed.push(`${browser} ${version}`);
  }
  return res;
}

function pushCompat(out: Map<string, AnalyticsIssue>, feature: string, kind: string, compat: CompatBlock | undefined, targets: Targets, resource: string, line?: number) {
  if (!compat) return;
  const key = `${kind}:${feature}`;
  const existing = out.get(key);
  if (existing) {
    existing.count = (existing.count ?? 1) + 1;
    return;
  }
  const p = compatProblems(compat, targets);
  if (compat.status?.deprecated) {
    out.set(key, { category: "compatibility", severity: "warning", feature, message: `${kind} "${feature}" is deprecated`, resource, line, count: 1 });
    return;
  }
  if (p.browsers.length) {
    out.set(key, { category: "compatibility", severity: "error", feature, message: `${kind} "${feature}" is not supported`, browsers: p.browsers, resource, line, count: 1 });
  } else if (p.prefixed.length) {
    out.set(key, { category: "compatibility", severity: "warning", feature, message: `${kind} "${feature}" needs a vendor prefix`, browsers: p.prefixed, resource, line, count: 1 });
  } else if (p.partial.length) {
    out.set(key, { category: "compatibility", severity: "info", feature, message: `${kind} "${feature}" is only partially supported`, browsers: p.partial, resource, line, count: 1 });
  }
}

// ── HTML ────────────────────────────────────────────────────────────────────

interface P5Node {
  nodeName: string;
  tagName?: string;
  attrs?: { name: string; value: string }[];
  childNodes?: P5Node[];
  content?: P5Node;
  value?: string;
  sourceCodeLocation?: { startLine: number };
}

function attr(n: P5Node, name: string): string | undefined {
  return n.attrs?.find((a) => a.name === name)?.value;
}

function textContent(n: P5Node): string {
  if (n.nodeName === "#text") return n.value ?? "";
  return (n.childNodes ?? []).map(textContent).join("");
}

// parse5 nodes hold a parentNode back-reference, so never JSON.stringify them — walk instead.
function hasDescendantAttr(n: P5Node, name: string): boolean {
  return (n.childNodes ?? []).some((c) => attr(c, name) !== undefined || hasDescendantAttr(c, name));
}

export function analyzeHtml(html: string, url: string, targets: Targets): AnalyticsIssue[] {
  const issues: AnalyticsIssue[] = [];
  const parseErrors = new Map<string, AnalyticsIssue>();
  const doc = parseHtml(html, {
    sourceCodeLocationInfo: true,
    onParseError: (err: { code: string; startLine: number; startCol: number }) => {
      const e = parseErrors.get(err.code);
      if (e) e.count = (e.count ?? 1) + 1;
      else parseErrors.set(err.code, { category: "html", severity: "warning", message: `HTML parse error: ${err.code}`, resource: url, line: err.startLine, column: err.startCol, count: 1 });
    },
  }) as unknown as P5Node;
  issues.push(...parseErrors.values());

  const compat = new Map<string, AnalyticsIssue>();
  let title = "";
  let hasDescription = false;
  let hasViewport = false;
  let lang: string | undefined;
  let h1 = 0;
  let imgNoAlt = 0;
  let emptyLinks = 0;
  let unlabeled = 0;
  const labelFor = new Set<string>();
  const inputs: P5Node[] = [];

  const walk = (n: P5Node, insideLabel = false) => {
    const tag = n.tagName;
    if (tag) {
      const el = bcd.html.elements[tag] as Node | undefined;
      pushCompat(compat, `<${tag}>`, "Element", el?.__compat, targets, url, n.sourceCodeLocation?.startLine);
      switch (tag) {
        case "html":
          lang = attr(n, "lang");
          break;
        case "title":
          title = textContent(n).trim();
          break;
        case "meta":
          if (attr(n, "name")?.toLowerCase() === "description" && attr(n, "content")?.trim()) hasDescription = true;
          if (attr(n, "name")?.toLowerCase() === "viewport") hasViewport = true;
          break;
        case "h1":
          h1++;
          break;
        case "img":
          if (attr(n, "alt") === undefined) imgNoAlt++;
          break;
        case "a":
          if (attr(n, "href") !== undefined && !textContent(n).trim() && !attr(n, "aria-label") && !attr(n, "title") && !hasDescendantAttr(n, "alt")) emptyLinks++;
          break;
        case "label": {
          const f = attr(n, "for");
          if (f) labelFor.add(f);
          break;
        }
        case "input":
        case "select":
        case "textarea": {
          const type = (attr(n, "type") ?? "text").toLowerCase();
          if (!["hidden", "submit", "button", "reset", "image"].includes(type) && !insideLabel) inputs.push(n);
          break;
        }
      }
    }
    for (const c of n.childNodes ?? []) walk(c, insideLabel || tag === "label");
    if (n.content) walk(n.content, insideLabel);
  };
  walk(doc);
  for (const i of inputs) {
    const id = attr(i, "id");
    if (!(id && labelFor.has(id)) && !attr(i, "aria-label") && !attr(i, "aria-labelledby") && !attr(i, "title")) unlabeled++;
  }
  issues.push(...compat.values());

  if (!title) issues.push({ category: "seo", severity: "error", message: "Page has no <title>", resource: url });
  else if (title.length > 65) issues.push({ category: "seo", severity: "info", message: `Title is long (${title.length} characters)`, resource: url });
  if (!hasDescription) issues.push({ category: "seo", severity: "warning", message: "Missing meta description", resource: url });
  if (!hasViewport) issues.push({ category: "seo", severity: "warning", message: 'Missing <meta name="viewport"> (page is not mobile friendly)', resource: url });
  if (!lang) issues.push({ category: "accessibility", severity: "warning", message: "<html> has no lang attribute", resource: url });
  if (h1 === 0) issues.push({ category: "seo", severity: "info", message: "Page has no <h1> heading", resource: url });
  if (h1 > 1) issues.push({ category: "seo", severity: "info", message: `Page has ${h1} <h1> headings`, resource: url });
  if (imgNoAlt) issues.push({ category: "accessibility", severity: "warning", message: `${imgNoAlt} image(s) without alt text`, resource: url, count: imgNoAlt });
  if (emptyLinks) issues.push({ category: "accessibility", severity: "warning", message: `${emptyLinks} link(s) without an accessible name`, resource: url, count: emptyLinks });
  if (unlabeled) issues.push({ category: "accessibility", severity: "warning", message: `${unlabeled} form field(s) without a label`, resource: url, count: unlabeled });
  return issues;
}

// ── CSS ─────────────────────────────────────────────────────────────────────

export function analyzeCss(css: string, resource: string, targets: Targets): AnalyticsIssue[] {
  const issues: AnalyticsIssue[] = [];
  const parseErrors: AnalyticsIssue[] = [];
  let ast: csstree.CssNode;
  try {
    ast = csstree.parse(css, {
      positions: true,
      parseValue: false,
      onParseError: (e: { message: string; line?: number; column?: number }) => {
        if (parseErrors.length < 20) parseErrors.push({ category: "css", severity: "warning", message: `CSS parse error: ${e.message}`, resource, line: e.line, column: e.column });
      },
    });
  } catch (err) {
    return [{ category: "css", severity: "error", message: `Stylesheet could not be parsed: ${(err as Error).message}`, resource }];
  }
  issues.push(...parseErrors);
  const compat = new Map<string, AnalyticsIssue>();
  csstree.walk(ast, (node) => {
    const line = node.loc?.start.line;
    if (node.type === "Declaration") {
      const prop = node.property.toLowerCase();
      if (prop.startsWith("--") || prop.startsWith("-")) return;
      const entry = bcd.css.properties[prop] as Node | undefined;
      if (entry) pushCompat(compat, prop, "CSS property", entry.__compat, targets, resource, line);
    } else if (node.type === "Atrule") {
      const name = node.name.toLowerCase();
      if (name.startsWith("-")) return;
      const entry = bcd.css["at-rules"]?.[name] as Node | undefined;
      if (entry) pushCompat(compat, `@${name}`, "At-rule", entry.__compat, targets, resource, line);
    } else if (node.type === "PseudoClassSelector" || node.type === "PseudoElementSelector") {
      const name = node.name.toLowerCase();
      if (name.startsWith("-")) return;
      const entry = bcd.css.selectors?.[name] as Node | undefined;
      const label = node.type === "PseudoClassSelector" ? `:${name}` : `::${name}`;
      if (entry) pushCompat(compat, label, "Selector", entry.__compat, targets, resource, line);
    }
  });
  issues.push(...compat.values());
  return issues;
}
