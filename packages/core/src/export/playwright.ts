// Playwright Test (TypeScript) exporter. Uses web-first assertions which retry automatically (E2).
import type { Locator, Step, TestDefinition } from "../types.js";

const q = (s: string) => JSON.stringify(s);

function cssAttrValue(v: string): string {
  return '"' + v.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

export function playwrightLocator(loc: Locator, root: string): string {
  const base = loc.scope ? `${root}.locator(${q(loc.scope)})` : root;
  const v = loc.value;
  switch (loc.kind) {
    case "testid": {
      const i = v.indexOf("=");
      const attr = v.slice(0, i);
      const val = v.slice(i + 1);
      return attr === "data-testid" ? `${base}.getByTestId(${q(val)})` : `${base}.locator(${q(`[${attr}=${cssAttrValue(val)}]`)})`;
    }
    case "role": {
      const i = v.indexOf("|");
      const role = i >= 0 ? v.slice(0, i) : v;
      const name = i >= 0 ? v.slice(i + 1) : "";
      return name ? `${base}.getByRole(${q(role)}, { name: ${q(name)}, exact: true })` : `${base}.getByRole(${q(role)})`;
    }
    case "label":
      return `${base}.getByLabel(${q(v)}, { exact: true })`;
    case "placeholder":
      return `${base}.getByPlaceholder(${q(v)}, { exact: true })`;
    case "id":
      return `${base}.locator(${q(`[id=${cssAttrValue(v)}]`)})`;
    case "name":
      return `${base}.locator(${q(`[name=${cssAttrValue(v)}]`)})`;
    case "css":
      return `${base}.locator(${q(v)})`;
    case "text":
      return `${base}.getByText(${q(v)}, { exact: true })`;
    case "xpath":
      return `${base}.locator(${q("xpath=" + v)})`;
  }
}

function textExpectation(text: string, match: string | undefined): string {
  if (match === "regex") return `new RegExp(${q(text)})`;
  return q(text);
}

function stepCode(step: Step): string[] {
  const out: string[] = [];
  let root = "page";
  for (const f of step.target?.frames ?? []) root = `${root === "page" ? "page" : root}.frameLocator(${q(f)})`;
  const loc = step.target?.locators?.[0];
  const el = loc ? playwrightLocator(loc, root) : "";
  const backups = (step.target?.locators ?? []).slice(1, 4).map((l) => `${l.kind}=${l.value}`);
  if (backups.length) out.push(`// backup locators: ${backups.join(" | ").replace(/\n/g, " ")}`);
  if (step.description) out.push(`// ${step.description}`);
  const exp = step.expected ?? {};
  switch (step.type) {
    case "navigate":
      out.push(`await page.goto(${q(step.value ?? "")});`);
      break;
    case "click":
      out.push(`await ${el}.click();`);
      break;
    case "dblclick":
      out.push(`await ${el}.dblclick();`);
      break;
    case "rightclick":
      out.push(`await ${el}.click({ button: "right" });`);
      break;
    case "hover":
      out.push(`await ${el}.hover();`);
      break;
    case "fill":
      out.push(`await ${el}.fill(${q(step.value ?? "")});`);
      break;
    case "press":
      out.push(loc ? `await ${el}.press(${q(step.value ?? "Enter")});` : `await page.keyboard.press(${q(step.value ?? "Enter")});`);
      break;
    case "select": {
      const values = (step.value ?? "").split("\n");
      out.push(`await ${el}.selectOption(${values.length > 1 ? JSON.stringify(values) : q(values[0])});`);
      break;
    }
    case "check":
      out.push(`await ${el}.check();`);
      break;
    case "uncheck":
      out.push(`await ${el}.uncheck();`);
      break;
    case "scroll":
      out.push(loc ? `await ${el}.scrollIntoViewIfNeeded();` : `await page.mouse.wheel(0, ${Number(step.value) || 400});`);
      break;
    case "upload":
      out.push(`// await ${el}.setInputFiles([${(step.value ?? "").split("\n").map(q).join(", ")}]);`);
      break;
    case "wait":
      out.push(`await page.waitForTimeout(${Number(step.value) || 1000});`);
      break;
    case "screenshot":
      out.push(`await page.screenshot({ path: ${q((step.value || `step-${step.id.slice(0, 6)}`) + ".png")} });`);
      break;
    case "dialog":
      out.push(`page.once("dialog", (dialog) => dialog.${step.value === "dismiss" ? "dismiss" : "accept"}());`);
      break;
    case "assertText":
      out.push(
        exp.match === "equals"
          ? `await expect(${el}).toHaveText(${textExpectation(exp.text ?? "", exp.match)});`
          : `await expect(${el}).toContainText(${textExpectation(exp.text ?? "", exp.match)});`,
      );
      break;
    case "assertValue":
      out.push(`await expect(${el}).toHaveValue(${textExpectation(exp.text ?? "", exp.match)});`);
      break;
    case "assertVisible":
      out.push(`await expect(${el}).toBeVisible();`);
      break;
    case "assertHidden":
      out.push(`await expect(${el}).toBeHidden();`);
      break;
    case "assertChecked":
      out.push(`await expect(${el}).toBeChecked({ checked: ${exp.checked !== false} });`);
      break;
    case "assertEnabled":
      out.push(exp.enabled === false ? `await expect(${el}).toBeDisabled();` : `await expect(${el}).toBeEnabled();`);
      break;
    case "assertCount":
      out.push(`await expect(${el}).toHaveCount(${exp.count ?? 0});`);
      break;
    case "assertUrl":
      out.push(`await expect(page).toHaveURL(${exp.match === "contains" ? `new RegExp(${q(escapeRegex(exp.text ?? ""))})` : textExpectation(exp.text ?? "", exp.match)});`);
      break;
    case "assertTitle":
      out.push(`await expect(page).toHaveTitle(${exp.match === "contains" ? `new RegExp(${q(escapeRegex(exp.text ?? ""))})` : textExpectation(exp.text ?? "", exp.match)});`);
      break;
  }
  return out;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function exportPlaywright(test: TestDefinition, baseName: string): { fileName: string; code: string } {
  const lines = [
    `// Generated by M10 BrowseEmAll. Run: npx playwright test`,
    `import { test, expect } from "@playwright/test";`,
    ``,
  ];
  if (test.viewport) lines.push(`test.use({ viewport: { width: ${test.viewport.width}, height: ${test.viewport.height} } });`, ``);
  lines.push(`test(${q(test.name)}, async ({ page }) => {`);
  const steps: Step[] = test.steps[0]?.type === "navigate" ? test.steps : [{ id: "start", type: "navigate", value: test.startUrl }, ...test.steps];
  for (const s of steps) for (const l of stepCode(s)) lines.push("  " + l);
  lines.push(`});`, ``);
  return { fileName: `${baseName}.spec.ts`, code: lines.join("\n") };
}
