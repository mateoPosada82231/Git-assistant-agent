import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// `public/app.js` is browser code, so it needs the DOM globals it touches at load time
// before it can be evaluated. The renderer itself is pure and gets tested directly.
const stubElement = () => ({
  style: {},
  className: "",
  textContent: "",
  innerHTML: "",
  isConnected: true,
  scrollTop: 0,
  scrollHeight: 0,
  addEventListener() {},
  append() {},
  remove() {},
  replaceChildren() {},
  querySelector() {
    return null;
  },
  focus() {},
});

globalThis.document = {
  getElementById: stubElement,
  createElement: stubElement,
  querySelectorAll: () => [],
};
globalThis.localStorage = { getItem: () => null, setItem: () => {} };
globalThis.fetch = () => new Promise(() => {});

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, "..", "public", "app.js"), "utf8");
const { renderMarkdown } = new Function(`${source}\nreturn { renderMarkdown };`)();

test("escapes html coming from the agent", () => {
  const html = renderMarkdown("<img src=x onerror=alert(1)>");

  assert.ok(!html.includes("<img"));
  assert.ok(html.includes("&lt;img"));
});

test("renders code fences and escapes their body", () => {
  const html = renderMarkdown("```bash\nrm -rf <b>\n```");

  assert.ok(html.includes("<pre><code>"));
  assert.ok(html.includes("&lt;b&gt;"));
  assert.ok(!html.includes("<b>"));
});

test("escapes a script tag inside a fence", () => {
  const html = renderMarkdown("```\n<script>alert(1)</script>\n```");

  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;"));
});

test("keeps inline code and bold", () => {
  const html = renderMarkdown("usa `git add` y **listo**");

  assert.ok(html.includes("<code>git add</code>"));
  assert.ok(html.includes("<strong>listo</strong>"));
});

test("does not throw on an unclosed fence", () => {
  const html = renderMarkdown("texto ```bash\ngit log");

  assert.ok(html.includes("<pre><code>"));
});

test("renders a > line as a blockquote", () => {
  const html = renderMarkdown("> Ojo con el push\nresto");

  assert.ok(html.includes("<blockquote>Ojo con el push</blockquote>"));
  assert.ok(!html.includes("&gt; Ojo"));
  assert.ok(html.includes("resto"));
});

test("keeps plain newlines for the pre-wrap bubble", () => {
  assert.equal(renderMarkdown("uno\ndos"), "uno\ndos");
});

// Only <pre>, <code>, <strong> and <blockquote> may appear: everything else is escaped.
const assertNoRawTags = (html) => {
  const withoutAllowedTags = html.replace(/<\/?(?:pre|code|strong|blockquote)>/g, "");
  assert.equal(withoutAllowedTags.includes("<"), false, html);
};

test("cannot break out of the bold markers", () => {
  const html = renderMarkdown('**" onmouseover="alert(1)**');

  assertNoRawTags(html);
  assert.ok(html.includes("&quot;"));
});

test("cannot break out of inline code", () => {
  assertNoRawTags(renderMarkdown('`"><script>alert(1)</script>`'));
});

test("cannot close the fence with a tag inside it", () => {
  assertNoRawTags(renderMarkdown("```\n`</code><img src=x onerror=alert(1)>`\n```"));
});

test("does not decode entities twice", () => {
  assert.ok(renderMarkdown("&lt;script&gt;").includes("&amp;lt;script&amp;gt;"));
});
