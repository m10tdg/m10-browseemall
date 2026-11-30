// Translates M10 locators into plain CSS / XPath for Selenium-based exports.
import type { Locator } from "../types.js";

export type SeleniumBy = { by: "css" | "xpath" | "id" | "name"; value: string };

export function xpathLiteral(value: string): string {
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('"')) return `"${value}"`;
  return "concat('" + value.split("'").join(`', "'", '`) + "')";
}

function cssAttrValue(v: string): string {
  return '"' + v.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

const ROLE_TAGS: Record<string, string> = {
  button: "self::button or (self::input and (@type='submit' or @type='button' or @type='reset')) or @role='button'",
  link: "(self::a and @href) or @role='link'",
  textbox: "self::textarea or (self::input and (not(@type) or @type='text' or @type='email' or @type='tel' or @type='url')) or @role='textbox'",
  searchbox: "(self::input and @type='search') or @role='searchbox'",
  checkbox: "(self::input and @type='checkbox') or @role='checkbox'",
  radio: "(self::input and @type='radio') or @role='radio'",
  combobox: "self::select or @role='combobox'",
  listbox: "self::select or @role='listbox'",
  heading: "self::h1 or self::h2 or self::h3 or self::h4 or self::h5 or self::h6 or @role='heading'",
  img: "self::img or @role='img'",
  option: "self::option or @role='option'",
  listitem: "self::li or @role='listitem'",
  cell: "self::td or @role='cell'",
  row: "self::tr or @role='row'",
  navigation: "self::nav or @role='navigation'",
  dialog: "self::dialog or @role='dialog'",
};

export function roleXpath(role: string, name: string): string {
  const tagCond = ROLE_TAGS[role] ?? `@role=${xpathLiteral(role)}`;
  if (!name) return `//*[${tagCond}]`;
  const n = xpathLiteral(name);
  return `//*[(${tagCond}) and (normalize-space(.)=${n} or @aria-label=${n} or @value=${n} or @title=${n} or @alt=${n})]`;
}

export function toSelenium(loc: Locator): SeleniumBy {
  const v = loc.value;
  switch (loc.kind) {
    case "testid": {
      const i = v.indexOf("=");
      return { by: "css", value: `[${v.slice(0, i)}=${cssAttrValue(v.slice(i + 1))}]` };
    }
    case "role": {
      const i = v.indexOf("|");
      return { by: "xpath", value: roleXpath(i >= 0 ? v.slice(0, i) : v, i >= 0 ? v.slice(i + 1) : "") };
    }
    case "label": {
      const l = xpathLiteral(v);
      return {
        by: "xpath",
        value: `//*[@id=//label[normalize-space(.)=${l}]/@for] | //label[normalize-space(.)=${l}]//*[self::input or self::textarea or self::select] | //*[(self::input or self::textarea or self::select) and @aria-label=${l}]`,
      };
    }
    case "placeholder":
      return { by: "css", value: `[placeholder=${cssAttrValue(v)}]` };
    case "id":
      return { by: "id", value: v };
    case "name":
      return { by: "name", value: v };
    case "css":
      return { by: "css", value: v };
    case "text": {
      const t = xpathLiteral(v);
      return { by: "xpath", value: `//*[normalize-space(.)=${t} and not(*[normalize-space(.)=${t}])]` };
    }
    case "xpath":
      return { by: "xpath", value: v };
  }
}

/** XPath must be made relative when searched inside a scope element. */
export function relativeForScope(by: SeleniumBy): SeleniumBy {
  if (by.by !== "xpath") return by;
  return { by: "xpath", value: by.value.split(" | ").map((p) => (p.startsWith("/") ? "." + p : p)).join(" | ") };
}
