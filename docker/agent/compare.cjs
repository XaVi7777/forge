#!/usr/bin/env node
// Measures an element of a mockup and the same element of the product and prints what differs, so that an
// agent does not have to see half a pixel in a picture. Texts are the anchors: a text both show is compared
// in its font, its colour, its place and the box around it. Boxes without a text, such as the track of a bar,
// are compared in their order. Exit code 1: there are differences.
const { existsSync } = require("node:fs");
const { resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const { parseArgs } = require("node:util");

const USAGE = `compare <mockup html> <css selector> <product address> <css selector> [--widths 390,768,1024,1440] [--html <attribute>=<value>|<value>...] [--mockup-js <code>] [--product-js <code>]
Compares at every width, in the light and the dark theme. The themes are what the system asks for, or with --html the values
of an attribute of <html> on both pages, for example --html "data-theme=light|dark".
A screen the mockup draws shrunk to fit is measured unshrunk and as wide as the window; no need to switch its zoom or device.
--mockup-js, --product-js: code run in the page first, to open a menu or a state. It may use await.
The gap above the element is measured too. The first lines name the texts and icons that are missing or too many, then come the measures.`;
const STYLES = ["font-family", "font-size", "font-weight", "line-height", "letter-spacing", "text-transform", "text-decoration-line", "color"];
const BOX = ["background-color", "border-top-width", "border-top-style", "border-top-color", "border-top-left-radius", "padding-top", "padding-right", "padding-bottom", "padding-left", "box-shadow", "opacity"];
const LIMIT = 60;

/**
 * Runs in the page of a mockup. Such pages often draw a screen of one device shrunk until it fits the window
 * (CSS `zoom`), so every size in it differs from the product. Draws it unshrunk and as wide as the window.
 */
function fullSize(element, width) {
  let frame;
  for (let e = element; e; e = e.parentElement) {
    if (!(Number(getComputedStyle(e).zoom) < 1)) continue;
    e.style.setProperty("zoom", "1", "important");
    frame = e;
  }
  frame?.style.setProperty("width", `${width}px`, "important");
}

/** Runs in the page: the distance to what stands above the element. Undefined if it floats, as a dialog does, or nothing is above it. */
function gapAbove(root) {
  const { top } = root.getBoundingClientRect();
  for (let e = root; e; e = e.parentElement) {
    if (["fixed", "absolute"].includes(getComputedStyle(e).position)) return undefined;
    for (let s = e.previousElementSibling; s; s = s.previousElementSibling) {
      const r = s.getBoundingClientRect();
      if (r.height > 0 && r.bottom <= top + 1 && s.checkVisibility() && !["fixed", "absolute"].includes(getComputedStyle(s).position)) return top - r.bottom;
    }
  }
}

/** Runs in the page: the element, its texts and the boxes around them. */
function measure(root, [STYLES, BOX]) {
  const styles = (e, names) => Object.fromEntries(names.map((n) => [n, getComputedStyle(e).getPropertyValue(n)]));
  const rect = (r, o) => ({ x: r.x - o.x, y: r.y - o.y, width: r.width, height: r.height });
  const origin = root.getBoundingClientRect();
  const painted = (e) => {
    const s = getComputedStyle(e);
    return s.backgroundColor !== "rgba(0, 0, 0, 0)" || s.borderTopWidth !== "0px" || s.boxShadow !== "none";
  };
  const texts = [];
  const boxes = [root];
  const boxOf = (e) => ({ id: boxes.includes(e) ? boxes.indexOf(e) : boxes.push(e) - 1, at: rect(e.getBoundingClientRect(), origin), style: styles(e, BOX) });
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const text = n.data.replace(/\s+/g, " ").trim();
    const el = n.parentElement;
    if (!text || !el.checkVisibility({ checkVisibilityCSS: true })) continue;
    range.selectNodeContents(n);
    let box = el;
    while (box !== root && !painted(box)) box = box.parentElement;
    texts.push({ text, at: rect(range.getBoundingClientRect(), origin), style: styles(el, STYLES), box: boxOf(box) });
  }
  for (const f of root.matches("input, textarea") ? [root] : root.querySelectorAll("input, textarea")) {
    const text = f.value || f.placeholder;
    if (text && f.checkVisibility()) texts.push({ text, at: rect(f.getBoundingClientRect(), origin), style: styles(f, STYLES), box: boxOf(f) });
  }
  const shapes = [...root.querySelectorAll("*")].filter((e) => !boxes.includes(e) && !e.closest("svg *") && (painted(e) || e.matches("svg, img, canvas")) && e.checkVisibility())
    .map((e) => ({ at: rect(e.getBoundingClientRect(), origin), style: styles(e, BOX) }));
  return { size: rect(origin, origin), box: styles(root, BOX), texts, shapes };
}

/** What differs between two measured elements, one line each. */
function differences(mockup, product) {
  const out = [];
  const px = (what, a, b) => ["x", "y", "width", "height"].forEach((k) => a[k] !== undefined && Math.abs(a[k] - b[k]) >= 0.5 && out.push(`${what} ${k}: ${+b[k].toFixed(1)} px, mockup ${+a[k].toFixed(1)} px`));
  // The first family that is named is the one meant; the fallbacks may differ.
  const same = (k, a, b) => (k === "font-family" ? a.split(",")[0].replace(/["']/g, "") === b.split(",")[0].replace(/["']/g, "") : a === b);
  const style = (what, a, b) => Object.keys(a).forEach((k) => same(k, a[k], b[k]) || out.push(`${what} ${k}: ${b[k]}, mockup ${a[k]}`));
  px("the element", { width: mockup.size.width, height: mockup.size.height }, product.size);
  style("the element", mockup.box, product.box);
  if (mockup.above !== undefined && product.above !== undefined && Math.abs(mockup.above - product.above) >= 0.5) out.push(`the gap above the element: ${+product.above.toFixed(1)} px, mockup ${+mockup.above.toFixed(1)} px`);
  const left = [...product.texts];
  const seen = new Set([0]); // the boxes of the mockup already compared; 0 is the element itself
  for (const m of mockup.texts) {
    const i = left.findIndex((p) => p.text === m.text);
    const name = `«${m.text.slice(0, 40)}»`;
    if (i < 0) {
      out.push(`${name} is only in the mockup`);
      continue;
    }
    const [p] = left.splice(i, 1);
    style(name, m.style, p.style);
    px(name, m.at, p.at);
    if (seen.has(m.box.id)) continue;
    seen.add(m.box.id);
    px(`the box around ${name}`, { width: m.box.at.width, height: m.box.at.height }, p.box.at);
    style(`the box around ${name}`, m.box.style, p.box.style);
  }
  for (const p of left) out.push(`«${p.text.slice(0, 40)}» is only in the product`);
  if (mockup.shapes.length !== product.shapes.length) out.push(`${product.shapes.length} boxes and pictures without a text, mockup ${mockup.shapes.length}`);
  else {
    mockup.shapes.forEach((m, i) => {
      const name = `box ${i + 1} without a text (at ${Math.round(m.at.x)}, ${Math.round(m.at.y)})`;
      px(name, m.at, product.shapes[i].at);
      style(name, m.style, product.shapes[i].style);
    });
  }
  return [...new Set(out)];
}

/** The lines to print. What is missing comes first and in one line: agents cut the output and filter out what repeats. */
function report(found, all) {
  const where = (at) => (at.length === all ? "" : ` [${at.join(", ")}]`);
  const named = (end) => [...found].filter(([line]) => line.endsWith(end)).map(([line, at]) => line.slice(0, -end.length) + where(at));
  const [missing, extra] = [named(" is only in the mockup"), named(" is only in the product")];
  const rest = [...found].filter(([line]) => !/» is only in the (mockup|product)$/.test(line));
  return [
    ...(missing.length > 0 ? [`MISSING, the mockup shows it and the product does not: ${missing.join(", ")}`] : []),
    ...(extra.length > 0 ? [`EXTRA, the product shows it and the mockup does not: ${extra.join(", ")}`] : []),
    ...rest.slice(0, LIMIT).map(([line, at]) => `${line}  [${at.length === all ? "everywhere" : at.join(", ")}]`),
    ...(rest.length > LIMIT ? [`... and ${rest.length - LIMIT} more`] : []),
  ];
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { widths: { type: "string", default: "390,768,1024,1440" }, html: { type: "string" }, "mockup-js": { type: "string" }, "product-js": { type: "string" } },
  });
  if (positionals.length !== 4) throw new Error(USAGE);
  const [mockup, mockupSelector, product, productSelector] = positionals;
  const address = (page) => {
    if (/^\w+:\/\//.test(page)) return page;
    const [, file, rest] = /^([^?#]*)(.*)$/s.exec(page);
    if (!existsSync(resolve(file))) throw new Error(`No such file: ${file}`);
    return pathToFileURL(resolve(file)).href + rest;
  };
  const [attribute, list] = values.html ? values.html.split(/=(.*)/s) : [];
  const themes = values.html ? list.split("|") : ["light", "dark"];
  const { chromium } = require("playwright");
  const browser = await chromium.launch();
  const found = new Map(); // difference -> where
  let shown = 0;
  try {
    const look = async (url, selector, js, width, theme, isMockup) => {
      const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce", colorScheme: attribute ? undefined : theme });
      try {
        await page.goto(url, { waitUntil: "load", timeout: 60_000 });
        if (attribute) await page.evaluate(([a, v]) => document.documentElement.setAttribute(a, v), [attribute, theme]);
        if (js) await page.evaluate(`(async () => { ${js} })()`);
        const element = page.locator(selector).first();
        if (isMockup && (await element.count()) > 0) await element.evaluate(fullSize, width);
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(400); // what the page draws after loading
        if ((await element.count()) === 0) throw new Error(`${selector} is not on ${url}`);
        if (!(await element.isVisible())) return undefined;
        return { ...(await element.evaluate(measure, [STYLES, BOX])), above: await element.evaluate(gapAbove) };
      } finally {
        await page.close();
      }
    };
    for (const width of values.widths.split(",").map(Number)) {
      for (const theme of themes) {
        const [a, b] = await Promise.all([look(address(mockup), mockupSelector, values["mockup-js"], width, theme, true), look(address(product), productSelector, values["product-js"], width, theme)]);
        const lines = a && b ? differences(a, b) : a || b ? [`the element is visible only in the ${a ? "mockup" : "product"}`] : [];
        if (a && b) shown++;
        for (const line of lines) found.set(line, [...(found.get(line) ?? []), `${width} ${theme}`]);
      }
    }
  } finally {
    await browser.close();
  }
  if (shown === 0 && found.size === 0) throw new Error("Neither page shows the element at any width");
  if (found.size === 0) return console.log(`No difference at ${values.widths}, ${themes.join(" and ")}`);
  const all = values.widths.split(",").length * themes.length;
  console.log(report(found, all).join("\n"));
  process.exitCode = 1;
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(2);
  });
}
module.exports = { differences, fullSize, gapAbove, report };
