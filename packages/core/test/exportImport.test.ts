import { describe, expect, it } from "vitest";
import { EXPORT_LANGUAGES, exportTest, importChromeRecording, type TestDefinition } from "../src/index.js";

const test: TestDefinition = {
  name: "Checkout flow",
  startUrl: "https://shop.example/",
  viewport: { width: 1280, height: 800 },
  steps: [
    {
      id: "1",
      type: "fill",
      value: "jane@example.com",
      target: { locators: [{ kind: "label", value: "Email" }, { kind: "css", value: "#email" }] },
    },
    {
      id: "2",
      type: "click",
      target: { locators: [{ kind: "testid", value: "data-testid=buy" }, { kind: "role", value: "button|Buy now" }] },
    },
    { id: "3", type: "assertText", target: { locators: [{ kind: "css", value: "#msg" }] }, expected: { text: "Purchased", match: "contains" } },
    { id: "4", type: "assertUrl", expected: { text: "/thanks", match: "contains" } },
  ],
};

describe("exporters", () => {
  it.each(EXPORT_LANGUAGES)("exports %s with every step and a stable file name", (language) => {
    const out = exportTest(test, language);
    expect(out.fileName).toMatch(/checkout[-_]?flow/i);
    expect(out.code).toContain("https://shop.example/");
    expect(out.code).toContain("jane@example.com");
    expect(out.code).toContain("Purchased");
    expect(out.code).toContain("/thanks");
  });

  it("uses the recorded primary locator in Playwright output", () => {
    const { code } = exportTest(test, "playwright-ts");
    expect(code).toContain("getByLabel");
    expect(code).toContain("getByTestId");
  });
});

describe("Chrome DevTools Recorder import", () => {
  it("converts navigation, clicks, typing and assertions", () => {
    const recording = {
      title: "Login",
      steps: [
        { type: "setViewport", width: 1024, height: 700, deviceScaleFactor: 1, isMobile: false, hasTouch: false, isLandscape: false },
        { type: "navigate", url: "https://app.example/login" },
        { type: "click", selectors: [["aria/Email"], ["#email"]], offsetX: 5, offsetY: 5 },
        { type: "change", selectors: [["#email"]], value: "jane@example.com" },
        { type: "click", selectors: [["[data-testid='submit']"], ["xpath///button"]], offsetX: 5, offsetY: 5 },
        { type: "waitForElement", selectors: [["text/Welcome"]] },
      ],
    };
    const { test: imported } = importChromeRecording(recording);
    expect(imported.name).toBe("Login");
    expect(imported.startUrl).toBe("https://app.example/login");
    expect(imported.viewport).toEqual({ width: 1024, height: 700 });
    const types = imported.steps.map((s) => s.type);
    expect(types).toContain("click");
    expect(types).toContain("fill");
    expect(imported.steps.find((s) => s.type === "fill")?.value).toBe("jane@example.com");
    // Every recorded selector alternative is kept as a record-time backup (C4).
    const submit = imported.steps.filter((s) => s.type === "click").at(-1)!;
    expect(submit.target!.locators.length).toBe(2);
  });

  it("rejects input that is not a recording", () => {
    expect(() => importChromeRecording({ foo: 1 })).toThrow();
  });
});
