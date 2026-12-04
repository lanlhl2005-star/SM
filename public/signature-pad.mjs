/**
 * Minimal touch/mouse signature pad. Strokes are kept as CSS-pixel points so the
 * pad survives rotation/resize; toPngDataUrl() crops to the ink with padding and
 * keeps the background transparent (the PDF stamps it over the memo).
 */
export function createSignaturePad(canvas, { onChange } = {}) {
  const ctx = canvas.getContext("2d");
  /** @type {{x:number,y:number}[][]} */
  let strokes = [];
  let current = null;
  const INK = "#0b1b4d";

  function size() {
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const rect = canvas.getBoundingClientRect();
    canvas.width = Math.max(1, Math.round(rect.width * dpr));
    canvas.height = Math.max(1, Math.round(rect.height * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    redraw();
  }

  function drawStroke(c, pts, scale = 1, dx = 0, dy = 0) {
    c.lineCap = "round";
    c.lineJoin = "round";
    c.strokeStyle = INK;
    c.fillStyle = INK;
    c.lineWidth = 2.6 * scale;
    if (pts.length === 1) {
      c.beginPath();
      c.arc(pts[0].x * scale + dx, pts[0].y * scale + dy, 1.4 * scale, 0, Math.PI * 2);
      c.fill();
      return;
    }
    c.beginPath();
    c.moveTo(pts[0].x * scale + dx, pts[0].y * scale + dy);
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = (pts[i].x + pts[i + 1].x) / 2;
      const my = (pts[i].y + pts[i + 1].y) / 2;
      c.quadraticCurveTo(pts[i].x * scale + dx, pts[i].y * scale + dy, mx * scale + dx, my * scale + dy);
    }
    const last = pts[pts.length - 1];
    c.lineTo(last.x * scale + dx, last.y * scale + dy);
    c.stroke();
  }

  function redraw() {
    const rect = canvas.getBoundingClientRect();
    ctx.clearRect(0, 0, rect.width, rect.height);
    for (const s of strokes) drawStroke(ctx, s);
  }

  function point(e) {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== undefined && e.button > 0) return;
    canvas.setPointerCapture?.(e.pointerId);
    current = [point(e)];
    strokes.push(current);
    redraw();
    e.preventDefault();
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!current) return;
    current.push(point(e));
    redraw();
    e.preventDefault();
  });
  const end = () => {
    if (!current) return;
    current = null;
    onChange?.(strokes.length > 0);
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("pointerleave", end);
  window.addEventListener("resize", size);
  size();

  return {
    isEmpty: () => strokes.length === 0,
    clear() {
      strokes = [];
      current = null;
      redraw();
      onChange?.(false);
    },
    resize: size,
    toPngDataUrl() {
      if (!strokes.length) return null;
      const pts = strokes.flat();
      const pad = 8;
      const minX = Math.min(...pts.map((p) => p.x)) - pad;
      const minY = Math.min(...pts.map((p) => p.y)) - pad;
      const maxX = Math.max(...pts.map((p) => p.x)) + pad;
      const maxY = Math.max(...pts.map((p) => p.y)) + pad;
      const scale = 2;
      const out = document.createElement("canvas");
      out.width = Math.ceil((maxX - minX) * scale);
      out.height = Math.ceil((maxY - minY) * scale);
      const c = out.getContext("2d");
      for (const s of strokes) drawStroke(c, s, scale, -minX * scale, -minY * scale);
      return out.toDataURL("image/png");
    },
  };
}
