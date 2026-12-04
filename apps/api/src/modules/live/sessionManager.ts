// Remote, interactive browser sessions (Live Testing, Compare, Test Recorder).
// Frames are streamed to the client over a WebSocket (binary JPEG), input events come back as JSON.
import { createHash } from "node:crypto";
import type { BrowserContext, BrowserContextOptions, CDPSession, Frame, Page } from "playwright";
import type { WebSocket } from "ws";
import type { Locator, Step } from "@m10/bea-core";
import { PAGE_BUNDLE } from "@m10/bea-core/page-bundle";
import { and, eq } from "drizzle-orm";
import { config } from "../../config.js";
import { db, schema } from "../../db/client.js";
import { newContext, type BrowserName, type Viewport } from "../../lib/browsers.js";
import { encrypt } from "../../lib/crypto.js";
import { putArtifact, signedUrl } from "../../lib/storage.js";
import { assertAllowedUrl } from "../../lib/urlGuard.js";
import { errorMessage } from "../../lib/errors.js";

export type SessionKind = "live" | "compare" | "record";

export interface CreateSessionOptions {
  tenantId: string;
  userId: string;
  kind: SessionKind;
  browser: BrowserName;
  url: string;
  viewport: Viewport;
  compareGroupId?: string;
  testId?: string;
  /** Recording starts paused (step editor / pick mode) when false. */
  recordImmediately?: boolean;
  testIdAttributes?: string[];
  /** Steps already in the test (append mode). */
  existingSteps?: Step[];
  storageState?: Exclude<BrowserContextOptions["storageState"], string>;
}

type ClientMessage =
  | { t: "mouse"; a: "move" | "down" | "up"; x: number; y: number; button?: "left" | "right" | "middle"; clickCount?: number; sync?: boolean }
  | { t: "wheel"; x: number; y: number; dx: number; dy: number; sync?: boolean }
  | { t: "key"; a: "down" | "up"; key: string; sync?: boolean }
  | { t: "text"; text: string; sync?: boolean }
  | { t: "navigate"; url: string; sync?: boolean }
  | { t: "back" | "forward" | "reload"; sync?: boolean }
  | { t: "resize"; width: number; height: number }
  | { t: "tab"; index: number }
  | { t: "screenshot" }
  | { t: "recorder"; mode: string }
  | { t: "highlight"; requestId?: string; locator: Locator; frames?: string[] }
  | { t: "saveState" }
  | { t: "ping" };

const MAX_BUFFERED = 3 * 1024 * 1024;

export class LiveSession {
  readonly id: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly kind: SessionKind;
  readonly browser: BrowserName;
  readonly compareGroupId?: string;
  readonly testId?: string;
  viewport: Viewport;
  readonly startedAt = Date.now();
  lastActivity = Date.now();
  closed = false;

  private context!: BrowserContext;
  private pages: Page[] = [];
  private active!: Page;
  private sockets = new Set<WebSocket>();
  private cdp: CDPSession | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private lastFrameHash = "";
  private lastFrame: Buffer | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private steps: Step[] = [];
  private saveTimer: NodeJS.Timeout | null = null;
  private mode = "paused";
  private pendingWheel: Extract<ClientMessage, { t: "wheel" }> | null = null;
  private lastQueuedWheel = false;
  private mousePos = { x: -1, y: -1 };

  constructor(id: string, opts: CreateSessionOptions, private readonly manager: SessionManager) {
    this.id = id;
    this.tenantId = opts.tenantId;
    this.userId = opts.userId;
    this.kind = opts.kind;
    this.browser = opts.browser;
    this.viewport = opts.viewport;
    this.compareGroupId = opts.compareGroupId;
    this.testId = opts.testId;
    this.steps = [...(opts.existingSteps ?? [])];
  }

  get isRecording(): boolean {
    return this.kind === "record";
  }

  async start(opts: CreateSessionOptions): Promise<void> {
    this.context = await newContext(this.browser, this.viewport, opts.storageState ? { storageState: opts.storageState } : {});
    if (this.isRecording) {
      await this.context.exposeBinding("__m10Binding", (source, msg) => {
        void this.onRecorderMessage(source.frame, msg as Record<string, unknown>);
      });
      const startOpts = {
        testIdAttributes: opts.testIdAttributes ?? [],
        initialMode: opts.recordImmediately === false ? "paused" : "record",
      };
      this.mode = startOpts.initialMode;
      await this.context.addInitScript({
        content: `${PAGE_BUNDLE};try{window.__m10&&window.__m10.recorder.start(${JSON.stringify(startOpts)})}catch(e){}`,
      });
    } else {
      await this.context.addInitScript({ content: PAGE_BUNDLE });
    }
    this.context.on("page", (p) => this.addPage(p, true));
    const page = await this.context.newPage();
    this.addPage(page, false);
    this.active = page;
    page.goto(opts.url, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch((err) => {
      this.broadcast({ t: "error", message: `Navigation failed: ${errorMessage(err).split("\n")[0]}` });
    });
    await this.startStreaming();
  }

  // ── Pages / tabs ────────────────────────────────────────────────────────

  private addPage(page: Page, switchTo: boolean): void {
    if (this.pages.includes(page)) return;
    this.pages.push(page);
    page.on("framenavigated", (f) => {
      if (f === page.mainFrame()) this.sendState();
    });
    page.on("load", () => this.sendState());
    page.on("console", (m) => {
      const level = m.type();
      if (level === "error" || level === "warning") this.broadcast({ t: "console", level, text: m.text().slice(0, 500) });
    });
    page.on("pageerror", (e) => this.broadcast({ t: "console", level: "error", text: e.message.slice(0, 500) }));
    page.on("dialog", (d) => {
      this.broadcast({ t: "dialog", type: d.type(), message: d.message() });
      if (this.isRecording && this.mode !== "paused") this.appendStep({ id: crypto.randomUUID(), type: "dialog", value: "accept" });
      d.accept().catch(() => undefined);
    });
    page.on("close", () => {
      this.pages = this.pages.filter((p) => p !== page);
      if (this.active === page && this.pages.length) void this.switchTo(this.pages[this.pages.length - 1]);
      else if (!this.pages.length) void this.manager.close(this.id, "All tabs were closed");
      this.sendState();
    });
    if (switchTo) void this.switchTo(page);
    this.sendState();
  }

  private async switchTo(page: Page): Promise<void> {
    if (this.closed) return;
    this.active = page;
    await page.bringToFront().catch(() => undefined);
    await this.startStreaming();
    this.sendState();
  }

  private sendState(): void {
    if (this.closed || !this.active) return;
    const tabs = this.pages.map((p, index) => ({ index, url: p.url() }));
    void this.active
      .title()
      .catch(() => "")
      .then((title) =>
        this.broadcast({
          t: "state",
          url: this.active.url(),
          title,
          tabs,
          active: this.pages.indexOf(this.active),
          viewport: this.viewport,
          browser: this.browser,
          kind: this.kind,
          mode: this.mode,
          steps: this.isRecording ? this.steps.length : undefined,
        }),
      );
  }

  // ── Streaming ───────────────────────────────────────────────────────────

  private async stopStreaming(): Promise<void> {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    if (this.cdp) {
      const cdp = this.cdp;
      this.cdp = null;
      await cdp.send("Page.stopScreencast").catch(() => undefined);
      await cdp.detach().catch(() => undefined);
    }
  }

  private async startStreaming(): Promise<void> {
    await this.stopStreaming();
    if (this.closed) return;
    const page = this.active;
    if (this.browser === "chrome" || this.browser === "edge") {
      try {
        const cdp = await this.context.newCDPSession(page);
        this.cdp = cdp;
        cdp.on("Page.screencastFrame", (frame: { data: string; sessionId: number }) => {
          const buf = Buffer.from(frame.data, "base64");
          this.lastFrame = buf;
          this.sendFrame(buf);
          cdp.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => undefined);
        });
        await cdp.send("Page.startScreencast", {
          format: "jpeg",
          quality: 65,
          maxWidth: this.viewport.width,
          maxHeight: this.viewport.height,
          everyNthFrame: 1,
        });
        return;
      } catch {
        this.cdp = null; // fall back to polling
      }
    }
    // Firefox / WebKit: poll screenshots and only send changed frames.
    const tick = async () => {
      if (this.closed || this.sockets.size === 0 || page.isClosed() || page !== this.active) return;
      try {
        const buf = await page.screenshot({ type: "jpeg", quality: 60, scale: "css", timeout: 5_000, caret: "initial" });
        const hash = createHash("md5").update(buf).digest("hex");
        if (hash !== this.lastFrameHash) {
          this.lastFrameHash = hash;
          this.lastFrame = buf;
          this.sendFrame(buf);
        }
      } catch {
        /* page busy / navigating */
      }
    };
    let busy = false;
    this.pollTimer = setInterval(() => {
      if (busy) return;
      busy = true;
      void tick().finally(() => {
        busy = false;
      });
    }, 200);
  }

  private sendFrame(buf: Buffer): void {
    for (const ws of this.sockets) {
      if (ws.readyState === ws.OPEN && ws.bufferedAmount < MAX_BUFFERED) ws.send(buf, { binary: true });
    }
  }

  broadcast(msg: Record<string, unknown>): void {
    const data = JSON.stringify(msg);
    for (const ws of this.sockets) if (ws.readyState === ws.OPEN) ws.send(data);
  }

  attach(ws: WebSocket, readOnly = false): void {
    this.sockets.add(ws);
    this.lastActivity = Date.now();
    ws.on("message", (raw, isBinary) => {
      if (isBinary || readOnly) return;
      let msg: ClientMessage;
      try {
        msg = JSON.parse(raw.toString()) as ClientMessage;
      } catch {
        return;
      }
      this.lastActivity = Date.now();
      if ("sync" in msg && msg.sync && this.compareGroupId) {
        this.manager.forGroup(this.compareGroupId).forEach((s) => s.enqueue(msg));
      } else {
        this.enqueue(msg);
      }
    });
    ws.on("close", () => this.sockets.delete(ws));
    this.sendState();
    if (this.isRecording) this.send(ws, { t: "steps", steps: this.steps });
    if (this.lastFrame) ws.send(this.lastFrame, { binary: true });
    // Force a fresh frame for Chromium screencasts that only emit on change.
    if (this.cdp) void this.startStreaming();
  }

  private send(ws: WebSocket, msg: Record<string, unknown>): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }

  enqueue(msg: ClientMessage): void {
    if (msg.t === "wheel") {
      // Merge into the wheel that is still waiting in the queue (only if nothing else was queued after it),
      // so bursts of scroll input collapse into one step instead of building a backlog.
      if (this.pendingWheel && this.lastQueuedWheel) {
        this.pendingWheel.x = msg.x;
        this.pendingWheel.y = msg.y;
        this.pendingWheel.dx += Number(msg.dx) || 0;
        this.pendingWheel.dy += Number(msg.dy) || 0;
        return;
      }
      const wheel = { ...msg, dx: Number(msg.dx) || 0, dy: Number(msg.dy) || 0 };
      this.pendingWheel = wheel;
      this.lastQueuedWheel = true;
      this.run(() => {
        if (this.pendingWheel === wheel) this.pendingWheel = null;
        return this.handle(wheel);
      });
      return;
    }
    this.lastQueuedWheel = false;
    this.run(() => this.handle(msg));
  }

  private run(fn: () => Promise<void>): void {
    this.queue = this.queue.then(fn).catch((err) => this.broadcast({ t: "error", message: errorMessage(err).split("\n")[0] }));
  }

  // ── Input & commands ────────────────────────────────────────────────────

  private clamp(x: number, max: number): number {
    return Math.max(0, Math.min(max - 1, Math.round(Number(x) || 0)));
  }

  private async handle(msg: ClientMessage): Promise<void> {
    if (this.closed) return;
    const page = this.active;
    switch (msg.t) {
      case "mouse": {
        const x = this.clamp(msg.x, this.viewport.width);
        const y = this.clamp(msg.y, this.viewport.height);
        await page.mouse.move(x, y);
        this.mousePos = { x, y };
        if (msg.a === "down") await page.mouse.down({ button: msg.button ?? "left", clickCount: msg.clickCount ?? 1 });
        if (msg.a === "up") await page.mouse.up({ button: msg.button ?? "left", clickCount: msg.clickCount ?? 1 });
        break;
      }
      case "wheel": {
        const x = this.clamp(msg.x, this.viewport.width);
        const y = this.clamp(msg.y, this.viewport.height);
        // Skip the extra round trip when the pointer has not moved since the last input.
        if (x !== this.mousePos.x || y !== this.mousePos.y) await page.mouse.move(x, y);
        this.mousePos = { x, y };
        await page.mouse.wheel(Number(msg.dx) || 0, Number(msg.dy) || 0);
        break;
      }
      case "key":
        try {
          if (msg.a === "down") await page.keyboard.down(msg.key === " " ? "Space" : msg.key);
          else await page.keyboard.up(msg.key === " " ? "Space" : msg.key);
        } catch {
          /* unknown key name */
        }
        break;
      case "text":
        await page.keyboard.insertText(String(msg.text).slice(0, 10_000));
        break;
      case "navigate": {
        const url = await assertAllowedUrl(msg.url);
        if (this.isRecording && this.mode !== "paused") this.appendStep({ id: crypto.randomUUID(), type: "navigate", value: url });
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
        break;
      }
      case "back":
        await page.goBack({ timeout: 15_000 }).catch(() => undefined);
        break;
      case "forward":
        await page.goForward({ timeout: 15_000 }).catch(() => undefined);
        break;
      case "reload":
        await page.reload({ timeout: 30_000 }).catch(() => undefined);
        break;
      case "resize": {
        const width = Math.max(240, Math.min(3840, Math.round(msg.width)));
        const height = Math.max(240, Math.min(2400, Math.round(msg.height)));
        this.viewport = { width, height };
        for (const p of this.pages) await p.setViewportSize(this.viewport).catch(() => undefined);
        await this.startStreaming();
        this.sendState();
        void db.update(schema.liveSessions).set({ width, height }).where(eq(schema.liveSessions.id, this.id));
        break;
      }
      case "tab": {
        const p = this.pages[msg.index];
        if (p) await this.switchTo(p);
        break;
      }
      case "screenshot": {
        const png = await page.screenshot({ type: "png", fullPage: false });
        const key = await putArtifact(this.tenantId, `live/${this.id}`, png);
        this.broadcast({ t: "screenshot", url: signedUrl(key) });
        break;
      }
      case "recorder": {
        if (!this.isRecording) throw new Error("This session is not recording");
        const mode = String(msg.mode);
        if (mode !== "assertUrl" && mode !== "assertTitle") this.mode = mode;
        // assertUrl/assertTitle are created by the top document only.
        const frames = mode === "assertUrl" || mode === "assertTitle" ? [page.mainFrame()] : page.frames();
        await Promise.all(
          frames.map((f) => f.evaluate((m) => (window as unknown as { __m10?: { recorder: { setMode(m: string): void } } }).__m10?.recorder.setMode(m), mode).catch(() => undefined)),
        );
        this.broadcast({ t: "mode", mode: this.mode });
        break;
      }
      case "highlight": {
        const frame = await this.resolveFrame(page, msg.frames ?? []);
        const res = await frame.evaluate((loc) => (window as unknown as { __m10?: { highlight(l: unknown): unknown } }).__m10?.highlight(loc), msg.locator);
        this.broadcast({ t: "highlightResult", requestId: msg.requestId, ...(res as object) });
        break;
      }
      case "saveState": {
        if (!this.testId) throw new Error("Session state can only be saved for a test");
        const state = await this.context.storageState();
        await db
          .update(schema.tests)
          .set({ sessionState: encrypt(JSON.stringify(state)), sessionStateSavedAt: new Date(), useSessionState: true })
          .where(eq(schema.tests.id, this.testId));
        this.broadcast({ t: "stateSaved", cookies: state.cookies.length, origins: state.origins.length });
        break;
      }
      case "ping":
        break;
    }
  }

  private async resolveFrame(page: Page, chain: string[]): Promise<Frame> {
    let frame = page.mainFrame();
    for (const sel of chain) {
      const handle = await frame.$(sel);
      const child = handle ? await handle.contentFrame() : null;
      if (!child) throw new Error(`Frame not found: ${sel}`);
      frame = child;
    }
    return frame;
  }

  /** CSS chain of iframe elements from the top document down to `frame`. */
  private async frameChain(frame: Frame): Promise<string[]> {
    const chain: string[] = [];
    let cur: Frame | null = frame;
    while (cur && cur.parentFrame()) {
      const parent: Frame = cur.parentFrame()!;
      const el = await cur.frameElement();
      const sel = await parent.evaluate((e) => (window as unknown as { __m10?: { cssFor(e: Element): string } }).__m10?.cssFor(e as Element) ?? "iframe", el);
      chain.unshift(sel);
      cur = parent;
    }
    return chain;
  }

  // ── Recording ───────────────────────────────────────────────────────────

  private async onRecorderMessage(frame: Frame, msg: Record<string, unknown>): Promise<void> {
    if (this.closed) return;
    switch (msg.type) {
      case "step": {
        const step = msg.step as Step;
        if (frame.parentFrame() && step.target) step.target.frames = await this.frameChain(frame).catch(() => undefined);
        this.appendStep(step);
        break;
      }
      case "stepUpdate": {
        const step = this.steps.find((s) => s.id === msg.stepId);
        if (step) {
          Object.assign(step, msg.patch as Partial<Step>);
          this.broadcast({ t: "stepUpdate", stepId: step.id, patch: msg.patch });
          this.scheduleSave();
        }
        break;
      }
      case "remove": {
        const ids = new Set(msg.stepIds as string[]);
        this.steps = this.steps.filter((s) => !ids.has(s.id));
        this.broadcast({ t: "stepRemove", ids: Array.from(ids) });
        this.scheduleSave();
        break;
      }
      case "picked": {
        const target = msg.target as Step["target"];
        if (frame.parentFrame() && target) target.frames = await this.frameChain(frame).catch(() => undefined);
        this.broadcast({ t: "picked", target });
        break;
      }
      case "mode":
        this.mode = String(msg.mode);
        this.broadcast({ t: "mode", mode: this.mode });
        break;
    }
  }

  private appendStep(step: Step): void {
    this.steps.push(step);
    this.broadcast({ t: "step", step });
    this.scheduleSave();
  }

  private scheduleSave(): void {
    if (!this.testId) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.saveSteps(false), 800);
  }

  async saveSteps(final: boolean): Promise<void> {
    if (!this.testId || !this.isRecording) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const [test] = await db.select({ version: schema.tests.version }).from(schema.tests).where(eq(schema.tests.id, this.testId));
    if (!test) return;
    await db
      .update(schema.tests)
      .set({ steps: this.steps, updatedAt: new Date(), ...(final ? { version: test.version + 1 } : {}) })
      .where(eq(schema.tests.id, this.testId));
  }

  async snapshot(): Promise<{ png: Buffer; layout: unknown[]; url: string }> {
    const page = this.active;
    const png = await page.screenshot({ type: "png", fullPage: false, scale: "css" });
    const layout = (await page
      .evaluate(() => (window as unknown as { __m10?: { layoutSnapshot(): unknown[] } }).__m10?.layoutSnapshot() ?? [])
      .catch(() => [])) as unknown[];
    return { png, layout, url: page.url() };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.saveSteps(true).catch(() => undefined);
    this.closed = true;
    await this.stopStreaming();
    for (const ws of this.sockets) {
      try {
        ws.close(1000, "session closed");
      } catch {
        /* ignore */
      }
    }
    this.sockets.clear();
    await this.context?.close().catch(() => undefined);
  }

  stepsSnapshot(): Step[] {
    return this.steps;
  }
}

export class SessionManager {
  private sessions = new Map<string, LiveSession>();
  private reaper: NodeJS.Timeout;

  constructor() {
    this.reaper = setInterval(() => void this.reap(), 30_000);
    this.reaper.unref();
  }

  get(id: string): LiveSession | undefined {
    return this.sessions.get(id);
  }

  forGroup(groupId: string): LiveSession[] {
    return Array.from(this.sessions.values()).filter((s) => s.compareGroupId === groupId);
  }

  countForTenant(tenantId: string): number {
    return Array.from(this.sessions.values()).filter((s) => s.tenantId === tenantId).length;
  }

  async create(opts: CreateSessionOptions): Promise<LiveSession> {
    const [row] = await db
      .insert(schema.liveSessions)
      .values({
        tenantId: opts.tenantId,
        userId: opts.userId,
        kind: opts.kind,
        compareGroupId: opts.compareGroupId,
        testId: opts.testId,
        url: opts.url,
        browser: opts.browser,
        width: opts.viewport.width,
        height: opts.viewport.height,
        status: "starting",
      })
      .returning({ id: schema.liveSessions.id });
    const session = new LiveSession(row.id, opts, this);
    this.sessions.set(row.id, session);
    try {
      await session.start(opts);
      await db.update(schema.liveSessions).set({ status: "active" }).where(eq(schema.liveSessions.id, row.id));
      return session;
    } catch (err) {
      this.sessions.delete(row.id);
      await session.close().catch(() => undefined);
      await db
        .update(schema.liveSessions)
        .set({ status: "error", error: errorMessage(err).slice(0, 1000), endedAt: new Date(), durationMs: 0 })
        .where(eq(schema.liveSessions.id, row.id));
      throw err;
    }
  }

  async close(id: string, reason = "closed"): Promise<void> {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    s.broadcast({ t: "closed", reason });
    await s.close();
    await db
      .update(schema.liveSessions)
      .set({ status: "closed", endedAt: new Date(), durationMs: Date.now() - s.startedAt })
      .where(eq(schema.liveSessions.id, id));
    // A comparison ends when its last browser closes, however that happened (idle timeout,
    // maximum duration, all tabs closed), not only through DELETE /compare/:id.
    if (s.compareGroupId && this.forGroup(s.compareGroupId).length === 0) {
      await db
        .update(schema.compareGroups)
        .set({ status: "closed", endedAt: new Date() })
        .where(and(eq(schema.compareGroups.id, s.compareGroupId), eq(schema.compareGroups.status, "active")));
    }
  }

  private async reap(): Promise<void> {
    const now = Date.now();
    for (const s of this.sessions.values()) {
      if (now - s.lastActivity > config.LIVE_IDLE_TIMEOUT_SEC * 1000) await this.close(s.id, "Closed after inactivity");
      else if (now - s.startedAt > config.LIVE_MAX_DURATION_SEC * 1000) await this.close(s.id, "Maximum session duration reached");
    }
  }

  async closeAll(): Promise<void> {
    clearInterval(this.reaper);
    await Promise.all(Array.from(this.sessions.keys()).map((id) => this.close(id, "Server shutting down")));
  }
}

export const sessions = new SessionManager();
