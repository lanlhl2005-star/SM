import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "..", "public");

test("memo guide uses fixed overlay (not in-flow details accordion)", () => {
  const html = fs.readFileSync(path.join(publicDir, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(publicDir, "styles.css"), "utf8");
  const js = fs.readFileSync(path.join(publicDir, "app.js"), "utf8");

  assert.match(html, /id="memoGuideOverlay"/);
  assert.match(html, /id="memoGuideOpenBtn"/);
  assert.match(html, /role="dialog"/);
  assert.doesNotMatch(html, /<details[^>]*class="memo-guide"/);
  assert.doesNotMatch(html, /<details[^>]*id="memoGuide"/);

  assert.match(css, /\.memo-guide-overlay\s*\{[^}]*position:\s*fixed/s);
  assert.match(html, /class="memo-guide-map"/);
  assert.match(css, /\.memo-guide-map\s*\{[^}]*position:\s*relative/s);
  assert.match(js, /function setGuideOpen\(/);
  assert.match(js, /function isGuideOpen\(/);
  assert.match(js, /preventScroll:\s*true/);
  // Field focus/hover must not force the overlay open (typing stability).
  assert.doesNotMatch(js, /guide\.open\s*=\s*true/);
  assert.doesNotMatch(js, /syncGuideOpenForViewport/);
});
