// Node-side entry of @m10/bea-core.
export * from "./types.js";
export { exportPlaywright, playwrightLocator } from "./export/playwright.js";
export { exportSelenium, pascal, SELENIUM_DIALECTS, type SeleniumLanguage } from "./export/selenium.js";
export { toSelenium, roleXpath, relativeForScope, type SeleniumBy } from "./export/locatorTranslate.js";
export { importChromeRecording, type ImportResult } from "./import/chromeRecorder.js";

import { exportPlaywright } from "./export/playwright.js";
import { exportSelenium, type SeleniumLanguage } from "./export/selenium.js";
import type { TestDefinition } from "./types.js";

export const EXPORT_LANGUAGES = ["playwright-ts", "selenium-js", "python", "java", "csharp", "ruby"] as const;
export type ExportLanguage = (typeof EXPORT_LANGUAGES)[number];

export function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/[\s_]+/g, "-")
      .slice(0, 60) || "recorded-test"
  );
}

export function exportTest(test: TestDefinition, language: ExportLanguage): { fileName: string; code: string } {
  const base = slugify(test.name);
  if (language === "playwright-ts") return exportPlaywright(test, base);
  return exportSelenium(test, language as SeleniumLanguage, base);
}
