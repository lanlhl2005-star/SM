import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "..", "public");

test("browse photos open an enlarge detail dialog without dropping multi-select", () => {
  const html = fs.readFileSync(path.join(publicDir, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(publicDir, "styles.css"), "utf8");
  const js = fs.readFileSync(path.join(publicDir, "app.js"), "utf8");

  assert.match(html, /id="photoEnlargeOverlay"/);
  assert.match(html, /id="photoEnlargeDialog"/);
  assert.match(html, /id="photoEnlargeImg"/);
  assert.match(html, /id="photoEnlargeSelectBtn"/);
  assert.match(html, /role="dialog"/);
  assert.match(html, /Tap a photo to <b>enlarge<\/b>/);

  assert.match(css, /\.photo-enlarge-overlay\s*\{[^}]*position:\s*fixed/s);
  assert.match(css, /\.photo-enlarge-img\s*\{/s);
  assert.match(css, /\.photo-select-btn\s*\{/s);

  assert.match(js, /function openPhotoEnlarge\(/);
  assert.match(js, /function closePhotoEnlarge\(/);
  assert.match(js, /function isPhotoEnlargeOpen\(/);
  assert.match(js, /function initPhotoEnlarge\(/);
  assert.match(js, /openPhotoEnlarge\(p/);
  assert.match(js, /photo-select-btn/);
  assert.match(js, /function toggleSelect\(/);
  // Multi-select remains available from the card control and the dialog.
  assert.match(js, /photoEnlargeSelectBtn/);
});
