// Core Web Vitals collection inside the page (Page Analytics).
// LCP / CLS / long tasks rely on PerformanceObserver entry types that are
// fully supported in Chromium; other engines report what they support.

interface VitalsState {
  lcp?: number;
  cls: number;
  tbt: number;
  longTasks: number;
  errors: string[];
}

const state: VitalsState = { cls: 0, tbt: 0, longTasks: 0, errors: [] };
let started = false;

function observe(type: string, cb: (entries: PerformanceEntry[]) => void): void {
  try {
    const po = new PerformanceObserver((list) => cb(list.getEntries()));
    po.observe({ type, buffered: true } as PerformanceObserverInit);
  } catch {
    /* entry type unsupported in this engine */
  }
}

export function startVitals(): void {
  if (started) return;
  started = true;
  observe("largest-contentful-paint", (entries) => {
    const last = entries[entries.length - 1] as PerformanceEntry & { renderTime?: number; loadTime?: number };
    if (last) state.lcp = last.startTime || last.renderTime || last.loadTime;
  });
  observe("layout-shift", (entries) => {
    for (const e of entries as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) {
      if (!e.hadRecentInput) state.cls += e.value;
    }
  });
  observe("longtask", (entries) => {
    for (const e of entries) {
      state.longTasks++;
      state.tbt += Math.max(0, e.duration - 50);
    }
  });
  window.addEventListener("error", (e) => {
    if (state.errors.length < 50) state.errors.push(String(e.message || e.error));
  });
  window.addEventListener("unhandledrejection", (e) => {
    if (state.errors.length < 50) state.errors.push("Unhandled rejection: " + String((e as PromiseRejectionEvent).reason));
  });
}

export interface VitalsReport {
  ttfb?: number;
  fcp?: number;
  lcp?: number;
  cls?: number;
  tbt?: number;
  domContentLoaded?: number;
  load?: number;
  domNodes: number;
  longTasks: number;
  transferBytes: number;
  requestCount: number;
  supports: { lcp: boolean; cls: boolean; longtask: boolean };
  jsErrors: string[];
}

export function collectVitals(): VitalsReport {
  const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  const fcp = performance.getEntriesByName("first-contentful-paint")[0];
  const resources = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
  const supported = (PerformanceObserver as unknown as { supportedEntryTypes?: string[] }).supportedEntryTypes ?? [];
  const round = (n?: number) => (typeof n === "number" && isFinite(n) ? Math.round(n) : undefined);
  return {
    ttfb: round(nav ? nav.responseStart - nav.startTime : undefined),
    fcp: round(fcp?.startTime),
    lcp: round(state.lcp),
    cls: supported.includes("layout-shift") ? Math.round(state.cls * 1000) / 1000 : undefined,
    tbt: supported.includes("longtask") ? Math.round(state.tbt) : undefined,
    domContentLoaded: round(nav ? nav.domContentLoadedEventEnd - nav.startTime : undefined),
    load: round(nav && nav.loadEventEnd > 0 ? nav.loadEventEnd - nav.startTime : undefined),
    domNodes: document.getElementsByTagName("*").length,
    longTasks: state.longTasks,
    transferBytes: resources.reduce((s, r) => s + (r.transferSize || 0), nav?.transferSize || 0),
    requestCount: resources.length + 1,
    supports: {
      lcp: supported.includes("largest-contentful-paint"),
      cls: supported.includes("layout-shift"),
      longtask: supported.includes("longtask"),
    },
    jsErrors: state.errors.slice(),
  };
}
