// Page Analytics job: loads each page in every selected browser, collects Core Web Vitals,
// network / JavaScript errors and runs static HTML/CSS/compatibility/SEO checks.
import { PAGE_BUNDLE } from "@m10/bea-core/page-bundle";
import { eq } from "drizzle-orm";
import type { Response } from "playwright";
import { db, schema } from "../../db/client.js";
import type { AnalyticsIssue } from "../../db/schema.js";
import { newContext, type BrowserName } from "../../lib/browsers.js";
import { errorMessage } from "../../lib/errors.js";
import { getSettings } from "../../lib/settings.js";
import { analyzeCss, analyzeHtml } from "./staticAnalysis.js";

interface Vitals {
  ttfb?: number;
  fcp?: number;
  lcp?: number;
  cls?: number;
  tbt?: number;
  domContentLoaded?: number;
  load?: number;
  domNodes?: number;
  transferBytes?: number;
  requestCount?: number;
  jsErrors?: string[];
  error?: string;
}

interface Capture {
  vitals: Vitals;
  status?: number;
  issues: AnalyticsIssue[];
  html?: string;
  css: { url: string; text: string }[];
  links: string[];
}

const SKIP_EXT = /\.(pdf|zip|png|jpe?g|gif|svg|webp|mp4|mp3|docx?|xlsx?|pptx?|exe|dmg)$/i;

async function capturePage(browser: BrowserName, url: string, primary: boolean): Promise<Capture> {
  const context = await newContext(browser, { width: 1366, height: 768 });
  const out: Capture = { vitals: {}, issues: [], css: [], links: [] };
  const network = new Map<string, AnalyticsIssue>();
  const cssResponses: Promise<void>[] = [];
  try {
    await context.addInitScript({ content: `${PAGE_BUNDLE};try{window.__m10.startVitals()}catch(e){}` });
    const page = await context.newPage();
    const isHttps = url.startsWith("https:");
    page.on("response", (res: Response) => {
      const status = res.status();
      const rurl = res.url();
      if (status >= 400) {
        const key = `${status}:${rurl}`;
        if (!network.has(key)) network.set(key, { category: "network", severity: status >= 500 || res.request().resourceType() !== "image" ? "error" : "warning", message: `HTTP ${status} for ${res.request().resourceType()}`, resource: rurl });
      }
      if (isHttps && rurl.startsWith("http:")) {
        network.set(`mixed:${rurl}`, { category: "security", severity: "warning", message: "Mixed content: resource loaded over HTTP on an HTTPS page", resource: rurl });
      }
      if (primary && res.request().resourceType() === "stylesheet" && status < 400 && out.css.length < 30) {
        cssResponses.push(
          res
            .text()
            .then((text) => {
              if (text.length < 2_000_000) out.css.push({ url: rurl, text });
            })
            .catch(() => undefined),
        );
      }
    });
    page.on("requestfailed", (req) => {
      const failure = req.failure()?.errorText ?? "failed";
      if (/ERR_ABORTED|NS_BINDING_ABORTED|cancelled/i.test(failure)) return;
      network.set(`fail:${req.url()}`, { category: "network", severity: "error", message: `Request failed (${failure})`, resource: req.url() });
    });
    const consoleErrors = new Map<string, AnalyticsIssue>();
    page.on("console", (m) => {
      if (m.type() !== "error" && m.type() !== "warning") return;
      const text = m.text().slice(0, 300);
      const e = consoleErrors.get(text);
      if (e) e.count = (e.count ?? 1) + 1;
      else consoleErrors.set(text, { category: "javascript", severity: m.type() === "error" ? "error" : "warning", message: `Console ${m.type()}: ${text}`, browsers: [browser], count: 1 });
    });
    page.on("pageerror", (err) => {
      const text = err.message.slice(0, 300);
      consoleErrors.set(`pe:${text}`, { category: "javascript", severity: "error", message: `Uncaught exception: ${text}`, browsers: [browser] });
    });

    const response = await page.goto(url, { waitUntil: "load", timeout: 45_000 });
    out.status = response?.status();
    if (primary && response) out.html = await response.text().catch(() => undefined);
    await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
    await page.waitForTimeout(1_500);
    out.vitals = (await page.evaluate(() => (window as unknown as { __m10?: { collectVitals(): unknown } }).__m10?.collectVitals() ?? {}).catch(() => ({}))) as Vitals;
    if (primary) {
      const inline = await page.evaluate(() => Array.from(document.querySelectorAll("style")).map((s) => s.textContent ?? "")).catch(() => [] as string[]);
      inline.forEach((text, i) => text.trim() && out.css.push({ url: `${url} <style #${i + 1}>`, text }));
      out.links = await page
        .evaluate(() => Array.from(document.querySelectorAll("a[href]")).map((a) => (a as HTMLAnchorElement).href))
        .catch(() => [] as string[]);
    }
    await Promise.all(cssResponses);
    out.issues.push(...network.values(), ...consoleErrors.values());
  } catch (err) {
    out.vitals.error = errorMessage(err).split("\n")[0];
    out.issues.push({ category: "network", severity: "error", message: `Page could not be loaded in ${browser}: ${out.vitals.error}`, resource: url, browsers: [browser] });
  } finally {
    await context.close().catch(() => undefined);
  }
  return out;
}

function performanceIssues(v: Vitals, browser: string, url: string): AnalyticsIssue[] {
  const out: AnalyticsIssue[] = [];
  const check = (value: number | undefined, warn: number, err: number, label: string, unit: string) => {
    if (value === undefined) return;
    if (value > err) out.push({ category: "performance", severity: "error", message: `${label} is poor: ${value}${unit} (> ${err}${unit})`, resource: url, browsers: [browser] });
    else if (value > warn) out.push({ category: "performance", severity: "warning", message: `${label} needs improvement: ${value}${unit} (> ${warn}${unit})`, resource: url, browsers: [browser] });
  };
  check(v.lcp, 2500, 4000, "Largest Contentful Paint", "ms");
  check(v.fcp, 1800, 3000, "First Contentful Paint", "ms");
  check(v.cls, 0.1, 0.25, "Cumulative Layout Shift", "");
  check(v.tbt, 200, 600, "Total Blocking Time", "ms");
  check(v.ttfb, 800, 1800, "Time to First Byte", "ms");
  if (v.transferBytes && v.transferBytes > 3_000_000) out.push({ category: "performance", severity: "warning", message: `Page weight is ${(v.transferBytes / 1e6).toFixed(1)} MB`, resource: url, browsers: [browser] });
  if (v.requestCount && v.requestCount > 120) out.push({ category: "performance", severity: "info", message: `${v.requestCount} network requests`, resource: url, browsers: [browser] });
  if (v.domNodes && v.domNodes > 1500) out.push({ category: "performance", severity: "info", message: `Large DOM: ${v.domNodes} elements`, resource: url, browsers: [browser] });
  return out;
}

/** Merges identical issues found in several browsers. */
function mergeIssues(list: AnalyticsIssue[]): AnalyticsIssue[] {
  const map = new Map<string, AnalyticsIssue>();
  for (const i of list) {
    const key = `${i.category}|${i.severity}|${i.message}|${i.resource ?? ""}`;
    const e = map.get(key);
    if (e) {
      e.browsers = Array.from(new Set([...(e.browsers ?? []), ...(i.browsers ?? [])]));
      e.count = Math.max(e.count ?? 1, i.count ?? 1);
    } else map.set(key, { ...i });
  }
  return Array.from(map.values());
}

function score(issues: AnalyticsIssue[]): number {
  const penalty = issues.reduce((s, i) => s + (i.severity === "error" ? 6 : i.severity === "warning" ? 2 : 0), 0);
  return Math.max(0, Math.min(100, 100 - penalty));
}

export async function runAnalyticsJob(reportId: string): Promise<void> {
  const [report] = await db.select().from(schema.analyticsReports).where(eq(schema.analyticsReports.id, reportId));
  if (!report || report.status !== "queued") return;
  const started = Date.now();
  await db.update(schema.analyticsReports).set({ status: "running" }).where(eq(schema.analyticsReports.id, reportId));
  const settings = await getSettings(report.tenantId);
  const browsers = report.browsers as BrowserName[];
  const primary = browsers[0];
  const origin = new URL(report.url).origin;
  const queue = [report.url];
  const seen = new Set([report.url.split("#")[0]]);
  const pageSummaries: { url: string; score: number; vitals: Record<string, Vitals>; status?: number }[] = [];

  try {
    while (queue.length && pageSummaries.length < report.maxPages) {
      const url = queue.shift()!;
      const vitals: Record<string, Vitals> = {};
      const issues: AnalyticsIssue[] = [];
      let status: number | undefined;
      for (const browser of browsers) {
        const cap = await capturePage(browser, url, browser === primary);
        vitals[browser] = cap.vitals;
        issues.push(...cap.issues, ...performanceIssues(cap.vitals, browser, url));
        if (browser === primary) {
          status = cap.status;
          if (cap.html) issues.push(...analyzeHtml(cap.html, url, settings.compatTargets));
          for (const css of cap.css) issues.push(...analyzeCss(css.text, css.url, settings.compatTargets));
          for (const link of cap.links) {
            try {
              const u = new URL(link);
              u.hash = "";
              const clean = u.toString();
              if (u.origin === origin && !seen.has(clean) && !SKIP_EXT.test(u.pathname) && seen.size < 200) {
                seen.add(clean);
                queue.push(clean);
              }
            } catch {
              /* ignore invalid link */
            }
          }
        }
      }
      if (status && status >= 400) issues.unshift({ category: "network", severity: "error", message: `Page returned HTTP ${status}`, resource: url });
      const merged = mergeIssues(issues);
      const pageScore = score(merged);
      await db.insert(schema.analyticsPages).values({ reportId, url, httpStatus: status, vitals, issues: merged, score: pageScore });
      pageSummaries.push({ url, score: pageScore, vitals, status });
    }

    const pages = await db.select().from(schema.analyticsPages).where(eq(schema.analyticsPages.reportId, reportId));
    const counts: Record<string, { error: number; warning: number; info: number }> = {};
    for (const p of pages)
      for (const i of p.issues) {
        counts[i.category] ??= { error: 0, warning: 0, info: 0 };
        counts[i.category][i.severity]++;
      }
    const main = pageSummaries[0];
    const mainVitals = main?.vitals[primary] ?? {};
    const avgScore = pages.length ? Math.round(pages.reduce((s, p) => s + (p.score ?? 0), 0) / pages.length) : 0;
    const totalErrors = Object.values(counts).reduce((s, c) => s + c.error, 0);
    const mainFailed = !main || (main.status !== undefined && main.status >= 400) || !!mainVitals.error;
    const status = mainFailed ? "failed" : totalErrors > 0 ? "warning" : "passed";
    await db
      .update(schema.analyticsReports)
      .set({
        status,
        finishedAt: new Date(),
        durationMs: Date.now() - started,
        summary: { pages: pages.length, score: avgScore, counts, mainVitals: main?.vitals ?? {}, primaryBrowser: primary, compatTargets: settings.compatTargets },
      })
      .where(eq(schema.analyticsReports.id, reportId));
  } catch (err) {
    await db
      .update(schema.analyticsReports)
      .set({ status: "error", error: errorMessage(err).slice(0, 1000), finishedAt: new Date(), durationMs: Date.now() - started })
      .where(eq(schema.analyticsReports.id, reportId));
  }
}
