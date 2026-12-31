#!/usr/bin/env node
// Takes a picture of a page, so that an agent can look at it: a mockup or the running product.
const { existsSync } = require("node:fs");
const { resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const { parseArgs } = require("node:util");
const { chromium } = require("playwright");
const { fullSize } = require("./compare"); // its name in the image

const USAGE = `screenshot <address or html file> <image.png> [--width 1440] [--height 900] [--element <css selector>] [--full] [--dark] [--html <attribute>=<value>]
--element: only this part of the page; in a mockup that draws its screens shrunk to fit, unshrunk and as wide as the window. --full: the whole page, not only what fits the window. --dark: the system asks for the dark theme.
--html: sets an attribute of <html>, for example --html data-theme=dark.
For clicks, typing or made-up answers of an API write a script: require("playwright") works everywhere.`;

(async () => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { width: { type: "string", default: "1440" }, height: { type: "string", default: "900" }, element: { type: "string" }, full: { type: "boolean" }, dark: { type: "boolean" }, html: { type: "string" } },
  });
  const [page_, image] = positionals;
  if (!page_ || !image) throw new Error(USAGE);
  const [file, rest = ""] = page_.split(/(?=[?#])(.*)/s);
  const url = /^\w+:\/\//.test(page_) ? page_ : pathToFileURL(resolve(file)).href + rest;
  if (url.startsWith("file:") && !existsSync(resolve(file))) throw new Error(`No such file: ${file}`);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: Number(values.width), height: Number(values.height) }, colorScheme: values.dark ? "dark" : "light" });
    page.on("console", (m) => m.type() === "error" && console.log(`console error: ${m.text()}`));
    page.on("pageerror", (e) => console.log(`page error: ${e.message}`));
    const answer = await page.goto(url, { waitUntil: "load", timeout: 60_000 });
    if (answer && answer.status() >= 400) console.log(`the page answered ${answer.status()}`);
    if (values.html) await page.evaluate(([name, value]) => document.documentElement.setAttribute(name, value ?? ""), values.html.split(/=(.*)/s));
    if (values.element && url.startsWith("file:")) await page.locator(values.element).first().evaluate(fullSize, Number(values.width));
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300); // what the page draws after loading
    if (values.element) await page.locator(values.element).first().screenshot({ path: image });
    else await page.screenshot({ path: image, fullPage: values.full });
  } finally {
    await browser.close();
  }
  console.log(image);
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
