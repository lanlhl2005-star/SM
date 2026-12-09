import {
  DRAG_MIME,
  applyDropOnBlock as applyDropOnBlockPure,
  applyDropOnBlocksTray as applyDropOnBlocksTrayPure,
  defaultCaptionFor,
  parseDrag,
  serializeDrag,
  usedPaths as usedPathsIn,
} from "./photo-blocks.mjs";

const state = {
  groups: [],
  group: "",
  days: [],
  day: "",
  photos: [],
  /** Pending multi-select in the browse grid (not yet a photo block). */
  selected: new Set(),
  /** Ordered photo blocks: each { images: [{relativePath,name}], caption }. */
  blocks: [],
  defaults: null,
  browseError: null,
  filters: { sender: "", date: "", text: "" },
  /**
   * When set, Create becomes Save/regenerate for this (Draft) folder.
   * @type {{ folder: string, memo_number: string, approve_path?: string, preview_path?: string } | null}
   */
  editing: null,
};

const $ = (id) => document.getElementById(id);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function formatApiError(data, fallback) {
  const base = data?.error || fallback || "Request failed";
  const bits = [];
  if (data?.code) bits.push(`code=${data.code}`);
  if (data?.errno != null && data.errno !== "") bits.push(`errno=${data.errno}`);
  if (data?.path) bits.push(`path=${data.path}`);
  return bits.length ? `${base} (${bits.join(", ")})` : base;
}

async function api(url, options) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(formatApiError(data, res.statusText));
  return data;
}

function photoUrl(rel) {
  return `/api/photo-file?path=${encodeURIComponent(rel)}`;
}

function usedPaths() {
  return usedPathsIn(state.blocks);
}

function renderPathMeta() {
  const d = state.defaults;
  if (!d) return;
  const err =
    state.browseError ||
    (d.paths.listError && formatApiError(d.paths.listError));
  $("pathMeta").textContent =
    `mode: ${d.paths.useMock ? "MOCK" : "LIVE"}\n` +
    `photos: ${d.paths.photoBackupRoot}\n` +
    `Site Memo: ${d.paths.siteMemoRoot}` +
    (state.group ? `\ngroup: ${state.group}` : "") +
    (err ? `\nERROR: ${err}` : "");
  $("pathMeta").classList.toggle("error", Boolean(err));
}

function renderLocked() {
  const L = state.defaults.projectLocked;
  $("lockedFields").innerHTML =
    `<div class="guide-locked-row">` +
    `<span class="guide-locked-item" data-guide-field="3"><span class="guide-num" data-guide="3" aria-hidden="true">3</span><b>To</b> ${escape(L.to_names)}</span>` +
    `</div>` +
    `<div class="guide-locked-row">` +
    `<span class="guide-locked-item" data-guide-field="5"><span class="guide-num" data-guide="5" aria-hidden="true">5</span><b>Company</b> ${escape(L.company)}</span>` +
    `<span class="guide-locked-item" data-guide-field="8"><span class="guide-num" data-guide="8" aria-hidden="true">8</span><b>Project</b> (locked)</span>` +
    `</div>` +
    `<div class="guide-locked-row">` +
    `<span class="guide-locked-item" data-guide-field="6"><span class="guide-num" data-guide="6" aria-hidden="true">6</span><b>Our Ref.</b> ${escape(L.our_ref_prefix)}{nnn}</span>` +
    `<span class="guide-locked-item" data-guide-field="12"><span class="guide-num" data-guide="12" aria-hidden="true">12</span><b>Signatory</b> ${escape(L.signatory_name)}</span>` +
    `</div>` +
    `<div>Project-locked for LK-P01043 — not editable in this UI</div>`;
  bindGuideFieldHovers($("lockedFields"));
}

function renderFromSelect() {
  const sel = $("fromSelect");
  const from = state.defaults?.from;
  if (!sel || !from) return;
  const keep = sel.value;
  sel.innerHTML = "";
  for (const name of from.options) {
    const opt = document.createElement("option");
    opt.value = name;
    opt.textContent = name;
    sel.appendChild(opt);
  }
  sel.value = from.options.includes(keep) ? keep : from.default;
}

function escape(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderGroups() {
  const sel = $("groupSelect");
  sel.innerHTML = "";
  if (!state.groups.length) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "(no group folders under Group_photo_backup)";
    sel.appendChild(opt);
    return;
  }
  for (const group of state.groups) {
    const opt = document.createElement("option");
    opt.value = group;
    opt.textContent = group;
    sel.appendChild(opt);
  }
  sel.value = state.group;
}

function renderDays() {
  const sel = $("daySelect");
  sel.innerHTML = "";
  if (!state.days.length) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "(no YYYY-MM-DD folders found)";
    sel.appendChild(opt);
    return;
  }
  for (const day of state.days) {
    const opt = document.createElement("option");
    opt.value = day;
    opt.textContent = day;
    sel.appendChild(opt);
  }
  sel.value = state.day;
}

function tagSummary(p) {
  const t = p.tags;
  if (!t) return "";
  const bits = [];
  if (t.sender) bits.push(t.sender);
  if (t.sendDate) bits.push(t.sendDate);
  if (t.caption) bits.push(t.caption);
  return bits.join(" · ");
}

/** @type {null | { kind: 'gallery'|'thumb'|'block', relativePath?: string, name?: string, blockIndex?: number, imageIndex?: number }} */
let activeDrag = null;
/** Skip the click that follows a successful drag on gallery cards. */
let suppressNextPhotoClick = false;
/** relativePath of the photo open in the enlarge dialog, or null. */
let enlargePhotoPath = null;
/** Element that opened the enlarge dialog (for focus restore). */
let enlargeReturnFocus = null;
/** Extra enlarge scale in the detail dialog (1 = fit-to-pane). */
let enlargeZoom = 1;
/** Active two-finger pinch gesture, or null. */
let enlargePinch = null;
/** Active pan gesture (mouse or one-finger), or null. */
let enlargePan = null;
/** Natural fit size (CSS px) for the open enlarge image at zoom 1. */
let enlargeFitSize = null;

const ENLARGE_ZOOM_MIN = 1;
const ENLARGE_ZOOM_MAX = 6;
const ENLARGE_ZOOM_WHEEL_FACTOR = 0.0018;

function clearDropHighlights() {
  document
    .querySelectorAll(".drop-target, .dragging")
    .forEach((el) => el.classList.remove("drop-target", "dragging"));
}

function endDrag() {
  activeDrag = null;
  clearDropHighlights();
}

/** Resolve drag payload from memory or dataTransfer (drop may race dragend). */
function dragFromEvent(e) {
  if (activeDrag) return activeDrag;
  const raw =
    e?.dataTransfer?.getData(DRAG_MIME) ||
    e?.dataTransfer?.getData("text/plain") ||
    "";
  // text/plain may be a path only — prefer JSON MIME.
  const parsed = parseDrag(
    e?.dataTransfer?.getData(DRAG_MIME) || (raw.startsWith("{") ? raw : "")
  );
  return parsed;
}

function writeDragPayload(e, drag) {
  const json = serializeDrag(drag);
  try {
    e.dataTransfer.setData(DRAG_MIME, json);
  } catch {
    /* some browsers only allow text/plain in certain modes */
  }
  e.dataTransfer.setData("text/plain", json);
}

function afterBlockMutation(ok, drag) {
  if (!ok) return;
  if (drag?.kind === "gallery" && drag.relativePath) {
    state.selected.delete(drag.relativePath);
  }
  renderPhotos();
  renderBlocks();
}

function applyDropOnBlock(blockIndex, beforeImageIndex, drag) {
  const d = drag || activeDrag;
  const ok = applyDropOnBlockPure(state.blocks, d, blockIndex, beforeImageIndex);
  if (ok && d?.kind === "gallery" && d.relativePath) {
    state.selected.delete(d.relativePath);
  }
  return ok;
}

function applyDropOnBlocksTray(drag) {
  const d = drag || activeDrag;
  const ok = applyDropOnBlocksTrayPure(state.blocks, d);
  if (ok && d?.kind === "gallery" && d.relativePath) {
    state.selected.delete(d.relativePath);
  }
  return ok;
}

function moveImageWithinBlock(blockIndex, fromIndex, delta) {
  const block = state.blocks[blockIndex];
  if (!block) return;
  const to = fromIndex + delta;
  if (to < 0 || to >= block.images.length) return;
  const tmp = block.images[fromIndex];
  block.images[fromIndex] = block.images[to];
  block.images[to] = tmp;
  renderBlocks();
}

function bindBlockDropTarget(el, blockIndex) {
  el.addEventListener("dragover", (e) => {
    const drag = dragFromEvent(e) || activeDrag;
    if (!drag) return;
    if (drag.kind === "gallery" || drag.kind === "thumb" || drag.kind === "block") {
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = drag.kind === "gallery" ? "copy" : "move";
      el.classList.add("drop-target");
    }
  });
  el.addEventListener("dragleave", (e) => {
    if (!el.contains(e.relatedTarget)) el.classList.remove("drop-target");
  });
  el.addEventListener("drop", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const drag = dragFromEvent(e);
    const ok = applyDropOnBlock(blockIndex, null, drag);
    endDrag();
    afterBlockMutation(ok, drag);
  });
}

function bindTrayDropTarget(root) {
  if (root.dataset.dndBound === "1") return;
  root.dataset.dndBound = "1";
  root.addEventListener("dragover", (e) => {
    const drag = dragFromEvent(e) || activeDrag;
    if (!drag) return;
    if (drag.kind === "gallery" || drag.kind === "thumb" || drag.kind === "block") {
      e.preventDefault();
      e.dataTransfer.dropEffect = drag.kind === "gallery" ? "copy" : "move";
      root.classList.add("drop-target");
    }
  });
  root.addEventListener("dragleave", (e) => {
    if (!root.contains(e.relatedTarget)) root.classList.remove("drop-target");
  });
  root.addEventListener("drop", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const drag = dragFromEvent(e);
    const ok = applyDropOnBlocksTray(drag);
    endDrag();
    afterBlockMutation(ok, drag);
  });
}

function isPhotoEnlargeOpen() {
  const overlay = $("photoEnlargeOverlay");
  return Boolean(overlay && !overlay.hidden);
}

function clampEnlargeZoom(z) {
  return Math.min(ENLARGE_ZOOM_MAX, Math.max(ENLARGE_ZOOM_MIN, z));
}

function touchDistance(a, b) {
  const dx = a.clientX - b.clientX;
  const dy = a.clientY - b.clientY;
  return Math.hypot(dx, dy);
}

function touchMidpoint(a, b) {
  return {
    clientX: (a.clientX + b.clientX) / 2,
    clientY: (a.clientY + b.clientY) / 2,
  };
}

function enlargeBodyEl() {
  return $("photoEnlargeBody") || document.querySelector(".photo-enlarge-body");
}

function measureEnlargeFitSize() {
  const body = enlargeBodyEl();
  const stage = $("photoEnlargeStage");
  const img = $("photoEnlargeImg");
  if (!body || !img || img.hidden || !img.naturalWidth || !img.naturalHeight) {
    enlargeFitSize = null;
    return null;
  }
  const padEl = stage || body;
  const style = getComputedStyle(padEl);
  const padX =
    (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
  const padY =
    (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  // Match .photo-enlarge-img max-height: min(72vh, 36rem); never trust a collapsed body.
  const cssMaxH = Math.min(window.innerHeight * 0.72, 36 * rem);
  const availW = Math.max(1, body.clientWidth - padX);
  const availH = Math.max(1, Math.max(body.clientHeight - padY, cssMaxH));
  const fit = Math.min(availW / img.naturalWidth, availH / img.naturalHeight, 1);
  enlargeFitSize = {
    width: img.naturalWidth * fit,
    height: img.naturalHeight * fit,
  };
  return enlargeFitSize;
}

function updateEnlargeZoomHint() {
  const hint = $("photoEnlargeZoomHint");
  if (!hint) return;
  hint.hidden = false;
  if (enlargeZoom <= 1.01) {
    hint.textContent = "Scroll or pinch to zoom";
  } else {
    hint.textContent = `${Math.round(enlargeZoom * 100)}% · drag to pan · scroll/pinch to zoom`;
  }
}

function endEnlargePan() {
  const body = enlargeBodyEl();
  enlargePan = null;
  body?.classList.remove("is-panning");
}

/**
 * @param {number} nextZoom
 * @param {{ clientX: number, clientY: number } | null} [focal]
 */
function setEnlargeZoom(nextZoom, focal = null) {
  const body = enlargeBodyEl();
  const stage = $("photoEnlargeStage");
  const img = $("photoEnlargeImg");
  if (!body || !img) return;
  enlargeZoom = clampEnlargeZoom(nextZoom);
  if (!enlargeFitSize) measureEnlargeFitSize();
  const fit = enlargeFitSize;
  if (!fit) return;

  const zoomed = enlargeZoom > 1.01;
  body.classList.toggle("is-zoomed", zoomed);
  if (!zoomed) endEnlargePan();

  // At 1× keep CSS fit-to-pane (no inline size) so the dialog layout stays stable.
  if (!zoomed) {
    img.style.width = "";
    img.style.height = "";
    img.style.maxWidth = "";
    img.style.maxHeight = "";
    if (stage) {
      stage.style.width = "";
      stage.style.height = "";
    }
    body.scrollLeft = 0;
    body.scrollTop = 0;
    updateEnlargeZoomHint();
    return;
  }

  const bodyRect = body.getBoundingClientRect();
  const focalX = focal ? focal.clientX - bodyRect.left : body.clientWidth / 2;
  const focalY = focal ? focal.clientY - bodyRect.top : body.clientHeight / 2;
  const prevImgRect = img.getBoundingClientRect();
  const ratioX =
    prevImgRect.width > 0
      ? ((focal ? focal.clientX : bodyRect.left + focalX) - prevImgRect.left) /
        prevImgRect.width
      : 0.5;
  const ratioY =
    prevImgRect.height > 0
      ? ((focal ? focal.clientY : bodyRect.top + focalY) - prevImgRect.top) /
        prevImgRect.height
      : 0.5;

  const w = fit.width * enlargeZoom;
  const h = fit.height * enlargeZoom;
  img.style.width = `${w}px`;
  img.style.height = `${h}px`;
  img.style.maxWidth = "none";
  img.style.maxHeight = "none";
  if (stage) {
    const pad = 24; /* stage padding * 2 */
    stage.style.width = `${Math.max(body.clientWidth, Math.ceil(w + pad))}px`;
    stage.style.height = `${Math.max(body.clientHeight, Math.ceil(h + pad))}px`;
  }

  // Keep the point under the cursor/fingers stable across the scale change.
  const nextImgRect = img.getBoundingClientRect();
  const nextBodyRect = body.getBoundingClientRect();
  const imgOffsetX = nextImgRect.left - nextBodyRect.left + body.scrollLeft;
  const imgOffsetY = nextImgRect.top - nextBodyRect.top + body.scrollTop;
  body.scrollLeft = imgOffsetX + ratioX * w - focalX;
  body.scrollTop = imgOffsetY + ratioY * h - focalY;
  updateEnlargeZoomHint();
}

function resetEnlargeZoom() {
  enlargeZoom = 1;
  enlargePinch = null;
  enlargeFitSize = null;
  endEnlargePan();
  const body = enlargeBodyEl();
  const stage = $("photoEnlargeStage");
  const img = $("photoEnlargeImg");
  const hint = $("photoEnlargeZoomHint");
  if (img) {
    img.style.width = "";
    img.style.height = "";
    img.style.maxWidth = "";
    img.style.maxHeight = "";
  }
  if (stage) {
    stage.style.width = "";
    stage.style.height = "";
  }
  if (body) {
    body.classList.remove("is-zoomed");
    body.scrollLeft = 0;
    body.scrollTop = 0;
  }
  if (hint) {
    hint.hidden = true;
    hint.textContent = "";
  }
}

function startEnlargePan(clientX, clientY, pointerId = null) {
  const body = enlargeBodyEl();
  if (!body || enlargeZoom <= 1.01) return false;
  enlargePan = {
    x: clientX,
    y: clientY,
    scrollLeft: body.scrollLeft,
    scrollTop: body.scrollTop,
    pointerId,
  };
  body.classList.add("is-panning");
  return true;
}

function moveEnlargePan(clientX, clientY) {
  const body = enlargeBodyEl();
  if (!body || !enlargePan) return;
  body.scrollLeft = enlargePan.scrollLeft - (clientX - enlargePan.x);
  body.scrollTop = enlargePan.scrollTop - (clientY - enlargePan.y);
}

function syncPhotoEnlargeUi() {
  if (!enlargePhotoPath) return;
  const photo = state.photos.find((p) => p.relativePath === enlargePhotoPath);
  if (!photo) {
    closePhotoEnlarge({ restoreFocus: false });
    return;
  }
  const isPdf = photo.mediaType === "pdf" || photo.pickable === false;
  const inBlock = usedPaths().has(photo.relativePath);
  const pending = state.selected.has(photo.relativePath);
  const pickable = !isPdf && !inBlock;
  const title = $("photoEnlargeTitle");
  const meta = $("photoEnlargeMeta");
  const img = $("photoEnlargeImg");
  const selectBtn = $("photoEnlargeSelectBtn");
  const status = $("photoEnlargeStatus");
  if (title) title.textContent = photo.name || "Photo";
  if (meta) meta.textContent = tagSummary(photo) || (isPdf ? "PDF — browse/filter only" : "");
  if (img) {
    if (isPdf) {
      img.removeAttribute("src");
      img.alt = "";
      img.hidden = true;
      resetEnlargeZoom();
    } else {
      const nextSrc = photoUrl(photo.relativePath);
      const srcChanged = img.getAttribute("src") !== nextSrc;
      img.hidden = false;
      img.alt = photo.name || "Enlarged photo";
      if (srcChanged) {
        resetEnlargeZoom();
        img.onload = () => {
          if (!isPhotoEnlargeOpen() || enlargePhotoPath !== photo.relativePath) return;
          measureEnlargeFitSize();
          setEnlargeZoom(1);
        };
        img.src = nextSrc;
        if (img.complete && img.naturalWidth) {
          measureEnlargeFitSize();
          setEnlargeZoom(1);
        }
      }
    }
  }
  if (selectBtn) {
    selectBtn.hidden = !pickable;
    selectBtn.textContent = pending ? "Deselect" : "Select";
    selectBtn.setAttribute("aria-pressed", pending ? "true" : "false");
  }
  if (status) {
    if (isPdf) {
      status.hidden = false;
      status.textContent = "PDFs cannot be added to Site Memo photo blocks.";
    } else if (inBlock) {
      status.hidden = false;
      status.textContent = "Already in a photo block.";
    } else {
      status.hidden = true;
      status.textContent = "";
    }
  }
}

/**
 * @param {object} photo
 * @param {{ focusEl?: HTMLElement | null }} [opts]
 */
function openPhotoEnlarge(photo, opts = {}) {
  if (!photo || photo.mediaType === "pdf" || photo.pickable === false) return;
  const overlay = $("photoEnlargeOverlay");
  const dialog = $("photoEnlargeDialog");
  if (!overlay || !dialog) return;
  enlargeReturnFocus =
    opts.focusEl ||
    (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  enlargePhotoPath = photo.relativePath;
  resetEnlargeZoom();
  syncPhotoEnlargeUi();
  overlay.hidden = false;
  dialog.focus({ preventScroll: true });
}

/**
 * @param {{ restoreFocus?: boolean }} [opts]
 */
function closePhotoEnlarge(opts = {}) {
  const restoreFocus = opts.restoreFocus !== false;
  const overlay = $("photoEnlargeOverlay");
  if (overlay) overlay.hidden = true;
  const img = $("photoEnlargeImg");
  if (img) {
    img.onload = null;
    img.removeAttribute("src");
    img.alt = "";
  }
  enlargePhotoPath = null;
  resetEnlargeZoom();
  const returnEl = enlargeReturnFocus;
  enlargeReturnFocus = null;
  if (restoreFocus && returnEl && document.contains(returnEl)) {
    returnEl.focus({ preventScroll: true });
  }
}

function initPhotoEnlarge() {
  const overlay = $("photoEnlargeOverlay");
  const closeBtn = $("photoEnlargeCloseBtn");
  const selectBtn = $("photoEnlargeSelectBtn");
  const body = enlargeBodyEl();
  closeBtn?.addEventListener("click", () => closePhotoEnlarge());
  overlay?.querySelectorAll("[data-photo-enlarge-dismiss]").forEach((el) => {
    el.addEventListener("click", () => closePhotoEnlarge());
  });
  selectBtn?.addEventListener("click", () => {
    if (!enlargePhotoPath) return;
    const photo = state.photos.find((p) => p.relativePath === enlargePhotoPath);
    if (photo) toggleSelect(photo);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !isPhotoEnlargeOpen()) return;
    e.preventDefault();
    e.stopPropagation();
    closePhotoEnlarge();
  });

  body?.addEventListener(
    "wheel",
    (e) => {
      if (!isPhotoEnlargeOpen()) return;
      e.preventDefault();
      e.stopPropagation();
      if (!enlargeFitSize) measureEnlargeFitSize();
      const factor = Math.exp(-e.deltaY * ENLARGE_ZOOM_WHEEL_FACTOR);
      setEnlargeZoom(enlargeZoom * factor, {
        clientX: e.clientX,
        clientY: e.clientY,
      });
    },
    { passive: false }
  );

  body?.addEventListener("mousedown", (e) => {
    if (!isPhotoEnlargeOpen() || e.button !== 0) return;
    if (enlargeZoom <= 1.01) return;
    e.preventDefault();
    startEnlargePan(e.clientX, e.clientY, "mouse");
  });

  window.addEventListener("mousemove", (e) => {
    if (!enlargePan || enlargePan.pointerId !== "mouse") return;
    e.preventDefault();
    moveEnlargePan(e.clientX, e.clientY);
  });

  window.addEventListener("mouseup", () => {
    if (enlargePan?.pointerId === "mouse") endEnlargePan();
  });

  body?.addEventListener(
    "touchstart",
    (e) => {
      if (!isPhotoEnlargeOpen()) return;
      if (e.touches.length === 2) {
        endEnlargePan();
        if (!enlargeFitSize) measureEnlargeFitSize();
        enlargePinch = {
          dist: touchDistance(e.touches[0], e.touches[1]),
          zoom: enlargeZoom,
        };
        return;
      }
      if (e.touches.length === 1 && enlargeZoom > 1.01 && !enlargePinch) {
        const t = e.touches[0];
        startEnlargePan(t.clientX, t.clientY, t.identifier);
      }
    },
    { passive: true }
  );

  body?.addEventListener(
    "touchmove",
    (e) => {
      if (!isPhotoEnlargeOpen()) return;
      if (e.touches.length === 2 && enlargePinch) {
        e.preventDefault();
        const dist = touchDistance(e.touches[0], e.touches[1]);
        if (!(enlargePinch.dist > 0)) return;
        const mid = touchMidpoint(e.touches[0], e.touches[1]);
        setEnlargeZoom(enlargePinch.zoom * (dist / enlargePinch.dist), mid);
        return;
      }
      if (e.touches.length === 1 && enlargePan && enlargePan.pointerId !== "mouse") {
        e.preventDefault();
        const t = e.touches[0];
        moveEnlargePan(t.clientX, t.clientY);
      }
    },
    { passive: false }
  );

  const endTouchGestures = (e) => {
    if (e.touches.length < 2) enlargePinch = null;
    if (e.touches.length === 0) endEnlargePan();
    if (
      e.touches.length === 1 &&
      enlargePan &&
      enlargePan.pointerId !== "mouse" &&
      e.touches[0].identifier !== enlargePan.pointerId
    ) {
      endEnlargePan();
    }
  };
  body?.addEventListener("touchend", endTouchGestures, { passive: true });
  body?.addEventListener("touchcancel", endTouchGestures, { passive: true });

  window.addEventListener("resize", () => {
    if (!isPhotoEnlargeOpen()) return;
    const keep = enlargeZoom;
    measureEnlargeFitSize();
    setEnlargeZoom(keep);
  });
}

function renderPhotos() {
  const grid = $("photoGrid");
  grid.innerHTML = "";
  const used = usedPaths();
  for (const p of state.photos) {
    const isPdf = p.mediaType === "pdf" || p.pickable === false;
    const inBlock = used.has(p.relativePath);
    const pending = state.selected.has(p.relativePath);
    const pickable = !isPdf && !inBlock;
    const card = document.createElement("article");
    card.className =
      "photo-card" +
      (isPdf ? " is-pdf" : "") +
      (pending ? " selected" : "") +
      (inBlock ? " in-block" : "");
    card.draggable = pickable;
    card.dataset.path = p.relativePath;
    const mediaHtml = isPdf
      ? `<div class="pdf-placeholder" aria-hidden="true">PDF</div>`
      : `<img src="${photoUrl(p.relativePath)}" alt="" draggable="false"/>`;
    const badge = isPdf ? `<span class="media-badge">PDF</span>` : "";
    const tags = tagSummary(p);
    const mainTitle = isPdf
      ? "PDF — browse/filter only (not for Site Memo photo blocks)"
      : inBlock
        ? "View larger · already in a photo block"
        : "View larger · use ✓ to select · drag onto a photo block";
    card.innerHTML =
      `<button type="button" class="photo-card-main" title="${escape(mainTitle)}">` +
      `${badge}${mediaHtml}<span class="photo-card-name">${escape(p.name)}</span>` +
      (tags
        ? `<span class="tag-line" title="${escape(tags)}">${escape(tags)}</span>`
        : "") +
      `</button>`;
    const mainBtn = card.querySelector(".photo-card-main");
    if (!isPdf) {
      mainBtn.addEventListener("click", () => {
        if (suppressNextPhotoClick) {
          suppressNextPhotoClick = false;
          return;
        }
        openPhotoEnlarge(p, { focusEl: mainBtn });
      });
    }
    if (pickable) {
      const selectBtn = document.createElement("button");
      selectBtn.type = "button";
      selectBtn.className = "photo-select-btn";
      selectBtn.setAttribute("aria-pressed", pending ? "true" : "false");
      selectBtn.setAttribute(
        "aria-label",
        pending ? `Deselect ${p.name}` : `Select ${p.name}`
      );
      selectBtn.title = pending ? "Deselect" : "Select";
      selectBtn.textContent = pending ? "✓" : "＋";
      selectBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (suppressNextPhotoClick) {
          suppressNextPhotoClick = false;
          return;
        }
        toggleSelect(p);
      });
      card.appendChild(selectBtn);
      card.addEventListener("dragstart", (e) => {
        // Don't start a gallery drag from the select control.
        if (e.target instanceof Element && e.target.closest(".photo-select-btn")) {
          e.preventDefault();
          return;
        }
        activeDrag = {
          kind: "gallery",
          relativePath: p.relativePath,
          name: p.name,
        };
        suppressNextPhotoClick = true;
        card.classList.add("dragging");
        e.dataTransfer.effectAllowed = "copyMove";
        writeDragPayload(e, activeDrag);
      });
      card.addEventListener("dragend", () => {
        endDrag();
        // Allow a short window so the following click is ignored.
        setTimeout(() => {
          suppressNextPhotoClick = false;
        }, 50);
      });
    }
    grid.appendChild(card);
  }
  renderSelectActions();
  if (isPhotoEnlargeOpen()) {
    // renderPhotos rebuilds cards; keep return-focus on the live main button.
    if (enlargePhotoPath) {
      const live = document.querySelector(
        `.photo-card[data-path="${CSS.escape(enlargePhotoPath)}"] .photo-card-main`
      );
      if (live instanceof HTMLElement) enlargeReturnFocus = live;
    }
    syncPhotoEnlargeUi();
  }
}

function toggleSelect(photo) {
  if (photo.mediaType === "pdf" || photo.pickable === false) return;
  if (usedPaths().has(photo.relativePath)) return;
  if (state.selected.has(photo.relativePath)) {
    state.selected.delete(photo.relativePath);
  } else {
    state.selected.add(photo.relativePath);
  }
  renderPhotos();
  // Refresh "+ selected" enable state on existing blocks.
  if (state.blocks.length) renderBlocks();
}

function selectedPhotos() {
  return state.photos.filter(
    (p) =>
      state.selected.has(p.relativePath) &&
      p.mediaType !== "pdf" &&
      p.pickable !== false
  );
}

function readFiltersFromDom() {
  state.filters = {
    sender: ($("filterSender")?.value || "").trim(),
    date: ($("filterDate")?.value || "").trim(),
    text: ($("filterText")?.value || "").trim(),
  };
  return state.filters;
}

function filterQuery() {
  const f = readFiltersFromDom();
  const q = new URLSearchParams();
  if (f.sender) q.set("sender", f.sender);
  if (f.date) q.set("date", f.date);
  if (f.text) q.set("text", f.text);
  const s = q.toString();
  return s ? `&${s}` : "";
}

function renderSelectActions() {
  const n = state.selected.size;
  const countEl = $("selectCount");
  if (countEl) countEl.textContent = n ? `${n} selected` : "None selected";
  const one = $("addOneBlockBtn");
  const each = $("addEachBtn");
  const clear = $("clearSelectBtn");
  if (one) one.disabled = n === 0;
  if (each) each.disabled = n === 0;
  if (clear) clear.disabled = n === 0;
}

function addAsOneBlock() {
  const photos = selectedPhotos();
  if (!photos.length) return;
  state.blocks.push({
    images: photos.map((p) => ({
      relativePath: p.relativePath,
      name: p.name,
    })),
    caption: defaultCaptionFor(photos),
  });
  state.selected.clear();
  renderPhotos();
  renderBlocks();
}

function addEachSeparately() {
  const photos = selectedPhotos();
  if (!photos.length) return;
  for (const p of photos) {
    state.blocks.push({
      images: [{ relativePath: p.relativePath, name: p.name }],
      caption: defaultCaptionFor([p]),
    });
  }
  state.selected.clear();
  renderPhotos();
  renderBlocks();
}

function clearSelection() {
  state.selected.clear();
  renderPhotos();
}

function moveBlock(index, delta) {
  const j = index + delta;
  if (j < 0 || j >= state.blocks.length) return;
  const tmp = state.blocks[index];
  state.blocks[index] = state.blocks[j];
  state.blocks[j] = tmp;
  renderBlocks();
}

function removeBlock(index) {
  state.blocks.splice(index, 1);
  renderPhotos();
  renderBlocks();
}

function removeImageFromBlock(blockIndex, imageIndex) {
  const block = state.blocks[blockIndex];
  if (!block) return;
  block.images.splice(imageIndex, 1);
  if (!block.images.length) {
    state.blocks.splice(blockIndex, 1);
  }
  renderPhotos();
  renderBlocks();
}

function addSelectedToBlock(blockIndex) {
  const photos = selectedPhotos();
  if (!photos.length) return;
  const block = state.blocks[blockIndex];
  if (!block) return;
  for (const p of photos) {
    if (block.images.some((img) => img.relativePath === p.relativePath)) continue;
    block.images.push({ relativePath: p.relativePath, name: p.name });
  }
  state.selected.clear();
  renderPhotos();
  renderBlocks();
}

function renderBlocks() {
  const root = $("blocks");
  const emptyEl = $("blocksEmpty");
  // Keep empty-state node; rebuild only block cards.
  root.querySelectorAll(".block").forEach((el) => el.remove());
  if (emptyEl) {
    emptyEl.hidden = state.blocks.length > 0;
    // Ensure empty hint stays inside the scroll/drop tray.
    if (emptyEl.parentElement !== root) root.appendChild(emptyEl);
  }
  const hasPending = state.selected.size > 0;
  state.blocks.forEach((b, i) => {
    const el = document.createElement("div");
    el.className = "block";
    el.dataset.blockIndex = String(i);
    const multi = b.images.length > 1;
    const thumbs = b.images
      .map((img, j) => {
        const reorderBtns = multi
          ? `<div class="thumb-controls">
              <button type="button" class="btn btn-ghost btn-icon" data-img-left="${i}:${j}" title="Move left" ${j === 0 ? "disabled" : ""}>←</button>
              <button type="button" class="btn btn-ghost btn-icon" data-img-right="${i}:${j}" title="Move right" ${j === b.images.length - 1 ? "disabled" : ""}>→</button>
            </div>`
          : "";
        return `<div class="thumb" draggable="true" data-thumb="${i}:${j}" title="Drag to move or reorder">
            <div class="thumb-preview">
              <img src="${photoUrl(img.relativePath)}" alt="" draggable="false"/>
              <button type="button" class="thumb-rm" data-rm-img="${i}:${j}" title="Remove photo">×</button>
            </div>
            <div class="thumb-name" title="${escape(img.name)}">${escape(img.name)}</div>
            ${reorderBtns}
          </div>`;
      })
      .join("");
    el.innerHTML = `
      <div class="block-handle" draggable="true" title="Drag to reorder blocks" aria-label="Reorder block">⋮⋮</div>
      <div class="block-main">
        <div class="block-head">
          <div class="meta">#${i + 1} · ${b.images.length} photo${b.images.length === 1 ? "" : "s"}</div>
          <div class="block-actions">
            <button type="button" class="btn btn-ghost btn-icon" data-up="${i}" title="Move block up">↑</button>
            <button type="button" class="btn btn-ghost btn-icon" data-down="${i}" title="Move block down">↓</button>
            <button type="button" class="btn btn-secondary" data-add-sel="${i}" ${hasPending ? "" : "disabled"} title="Add currently selected photos to this block">+ selected</button>
            <button type="button" class="btn btn-danger" data-rm="${i}">Remove</button>
          </div>
        </div>
        <div class="thumbs">${thumbs}</div>
        <textarea data-i="${i}" placeholder="Caption for this bordered group"></textarea>
      </div>`;
    const ta = el.querySelector("textarea");
    ta.value = b.caption;
    ta.addEventListener("input", (e) => {
      state.blocks[i].caption = e.target.value;
    });
    el.querySelector("[data-up]").addEventListener("click", () => moveBlock(i, -1));
    el.querySelector("[data-down]").addEventListener("click", () => moveBlock(i, 1));
    el.querySelector("[data-rm]").addEventListener("click", () => removeBlock(i));
    el.querySelector("[data-add-sel]").addEventListener("click", () =>
      addSelectedToBlock(i)
    );
    el.querySelectorAll("[data-rm-img]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const [bi, ii] = btn.getAttribute("data-rm-img").split(":").map(Number);
        removeImageFromBlock(bi, ii);
      });
    });
    el.querySelectorAll("[data-img-left]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const [bi, ii] = btn.getAttribute("data-img-left").split(":").map(Number);
        moveImageWithinBlock(bi, ii, -1);
      });
    });
    el.querySelectorAll("[data-img-right]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const [bi, ii] = btn.getAttribute("data-img-right").split(":").map(Number);
        moveImageWithinBlock(bi, ii, 1);
      });
    });

    const handle = el.querySelector(".block-handle");
    handle.addEventListener("dragstart", (e) => {
      activeDrag = { kind: "block", blockIndex: i };
      el.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
      writeDragPayload(e, activeDrag);
      e.stopPropagation();
    });
    handle.addEventListener("dragend", () => endDrag());

    const thumbsEl = el.querySelector(".thumbs");
    thumbsEl.addEventListener("dragover", (e) => {
      const drag = dragFromEvent(e) || activeDrag;
      if (!drag || (drag.kind !== "gallery" && drag.kind !== "thumb")) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = drag.kind === "gallery" ? "copy" : "move";
      thumbsEl.classList.add("drop-target");
    });
    thumbsEl.addEventListener("dragleave", (e) => {
      if (!thumbsEl.contains(e.relatedTarget)) {
        thumbsEl.classList.remove("drop-target");
      }
    });
    thumbsEl.addEventListener("drop", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const drag = dragFromEvent(e);
      const ok = applyDropOnBlock(i, state.blocks[i]?.images.length ?? 0, drag);
      endDrag();
      afterBlockMutation(ok, drag);
    });

    el.querySelectorAll(".thumb[data-thumb]").forEach((thumb) => {
      const [bi, ii] = thumb.getAttribute("data-thumb").split(":").map(Number);
      const img = state.blocks[bi]?.images[ii];
      if (!img) return;
      thumb.addEventListener("dragstart", (e) => {
        activeDrag = {
          kind: "thumb",
          blockIndex: bi,
          imageIndex: ii,
          relativePath: img.relativePath,
          name: img.name,
        };
        thumb.classList.add("dragging");
        e.dataTransfer.effectAllowed = "move";
        writeDragPayload(e, activeDrag);
        e.stopPropagation();
      });
      thumb.addEventListener("dragend", () => endDrag());
      thumb.addEventListener("dragover", (e) => {
        const drag = dragFromEvent(e) || activeDrag;
        if (!drag || (drag.kind !== "thumb" && drag.kind !== "gallery")) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = drag.kind === "gallery" ? "copy" : "move";
        thumb.classList.add("drop-target");
      });
      thumb.addEventListener("dragleave", () => thumb.classList.remove("drop-target"));
      thumb.addEventListener("drop", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const drag = dragFromEvent(e);
        const ok = applyDropOnBlock(bi, ii, drag);
        endDrag();
        afterBlockMutation(ok, drag);
      });
    });

    bindBlockDropTarget(el, i);
    // Insert before empty hint so empty stays at the bottom of the tray.
    if (emptyEl && emptyEl.parentElement === root) {
      root.insertBefore(el, emptyEl);
    } else {
      root.appendChild(el);
    }
  });

  bindTrayDropTarget(root);
  updateFolderPreview();
}

function updateFolderPreview() {
  const preview = $("folderPreview");
  if (!preview) return;
  if (state.editing) {
    preview.textContent =
      `Editing: ${state.editing.folder} — Save regenerates the .doc in this folder ` +
      `(memo SM-${state.editing.memo_number}; no new SM-xxx; approve/preview link unchanged).`;
    return;
  }
  const subject = $("subject").value.trim() || "{short subject}";
  const short = ($("shortSubject").value.trim() || subject).slice(0, 48);
  const nn = state.defaults?.next?.folder_nn || "nn";
  preview.textContent = `Will create: SM-${nn} ${short} (Draft)`;
}

function setEditChrome() {
  const btn = $("submitBtn");
  const short = $("shortSubject");
  const cancel = $("cancelEditBtn");
  const banner = $("editBanner");
  if (state.editing) {
    if (btn) btn.textContent = "Save Draft .doc";
    if (short) {
      short.disabled = true;
      short.title =
        "Folder name stays fixed while editing so the approve link keeps working";
    }
    if (cancel) cancel.hidden = false;
    if (banner) {
      banner.hidden = false;
      banner.textContent = `Editing ${state.editing.folder} (SM-${state.editing.memo_number})`;
    }
    if ($("memoNumber")) $("memoNumber").value = state.editing.memo_number;
  } else {
    if (btn) btn.textContent = "Create Draft .doc";
    if (short) {
      short.disabled = false;
      short.title = "";
    }
    if (cancel) cancel.hidden = true;
    if (banner) {
      banner.hidden = true;
      banner.textContent = "";
    }
    if ($("memoNumber") && state.defaults) {
      $("memoNumber").value = state.defaults.next.memo_number;
    }
  }
  updateFolderPreview();
}

function clearFormForNew() {
  state.editing = null;
  state.blocks = [];
  state.selected.clear();
  if ($("subject")) $("subject").value = "";
  if ($("shortSubject")) $("shortSubject").value = "";
  if ($("copyTo")) $("copyTo").value = "";
  if ($("creatorEmail")) $("creatorEmail").value = "";
  if ($("bodyIntro")) $("bodyIntro").value = "";
  if ($("bodyBullets")) $("bodyBullets").value = "";
  if ($("result")) {
    $("result").hidden = true;
    $("result").textContent = "";
  }
  if ($("afterCreate")) {
    $("afterCreate").hidden = true;
    $("afterCreate").innerHTML = "";
  }
  renderFromSelect();
  if (state.defaults && $("date")) $("date").value = state.defaults.date;
  setEditChrome();
  renderPhotos();
  renderBlocks();
}

/**
 * Load a Draft folder into the form for edit + regenerate.
 * @param {string} folderOrToken
 */
async function enterEditMode(folderOrToken) {
  const data = await api(
    `/api/drafts/${encodeURIComponent(folderOrToken)}/edit`
  );
  state.editing = {
    folder: data.folder_name,
    memo_number: data.memo_number,
    approve_path: data.approve_path,
    preview_path: data.preview_path,
  };
  if ($("date")) $("date").value = data.date || state.defaults?.date || "";
  if ($("subject")) $("subject").value = data.subject || "";
  if ($("shortSubject")) $("shortSubject").value = data.short_subject || "";
  if ($("copyTo")) $("copyTo").value = data.copy_to ?? "";
  if ($("creatorEmail")) $("creatorEmail").value = data.creator_email || "";
  if ($("bodyIntro")) $("bodyIntro").value = data.body_intro || "";
  if ($("bodyBullets")) {
    $("bodyBullets").value = (data.body_items || []).join("\n");
  }
  state.blocks = (data.photo_blocks || []).map((b) => ({
    images: (b.images || []).map((img) =>
      typeof img === "string"
        ? { relativePath: img, name: img.split("/").pop() }
        : {
            relativePath: img.relativePath,
            name: img.name || String(img.relativePath || "").split("/").pop(),
          }
    ),
    caption: b.caption || "",
  }));
  state.selected.clear();
  const sel = $("fromSelect");
  if (sel && data.from_name) {
    const want = String(data.from_name)
      .replace(/^(mr|mrs|ms|miss|dr)\.?\s+/i, "")
      .trim()
      .toLowerCase();
    let hit = "";
    for (const opt of sel.options) {
      const key = opt.value
        .replace(/^(mr|mrs|ms|miss|dr)\.?\s+/i, "")
        .trim()
        .toLowerCase();
      if (key === want || opt.value === data.from_name) {
        hit = opt.value;
        break;
      }
    }
    if (hit) sel.value = hit;
  }
  setEditChrome();
  renderPhotos();
  renderBlocks();
  ($("fields-heading") || $("subject"))?.scrollIntoView?.({
    behavior: "smooth",
    block: "start",
  });
  const result = $("result");
  if (result) {
    result.hidden = false;
    result.classList.remove("error");
    result.textContent =
      `Loaded ${data.folder_name} for editing (${data.source}). ` +
      `Change fields / photo blocks, then Save Draft .doc. ` +
      `Approve & preview links stay the same.`;
  }
  if ($("afterCreate")) {
    $("afterCreate").hidden = false;
    renderApprovalActions(
      $("afterCreate"),
      data.folder_name,
      data.approve_path,
      data.preview_path
    );
  }
}

async function loadGroups() {
  try {
    const data = await api("/api/groups");
    state.browseError = null;
    state.groups = data.groups || [];
    state.group =
      data.defaultGroup ||
      state.defaults?.paths?.defaultGroup ||
      state.groups[0] ||
      "";
    renderGroups();
    renderPathMeta();
    if (state.group) await loadDays(state.group);
    else {
      state.days = [];
      state.day = "";
      state.photos = [];
      renderDays();
      renderPhotos();
    }
  } catch (err) {
    state.browseError = String(err.message || err);
    state.groups = [];
    state.group = "";
    state.days = [];
    state.day = "";
    state.photos = [];
    renderGroups();
    renderDays();
    renderPhotos();
    renderPathMeta();
  }
}

async function loadDays(group) {
  state.group = group;
  try {
    const data = await api(`/api/days?group=${encodeURIComponent(group)}`);
    state.browseError = null;
    state.days = data.days;
    state.day = state.days[0] || "";
    renderDays();
    renderPathMeta();
    if (state.day) await loadPhotos(group, state.day);
    else {
      state.photos = [];
      renderPhotos();
    }
  } catch (err) {
    state.browseError = String(err.message || err);
    state.days = [];
    state.day = "";
    state.photos = [];
    renderDays();
    renderPhotos();
    renderPathMeta();
  }
}

async function loadPhotos(group, day) {
  state.group = group;
  state.day = day;
  const data = await api(
    `/api/photos?group=${encodeURIComponent(group)}&day=${encodeURIComponent(day)}${filterQuery()}`
  );
  state.photos = data.photos;
  // Drop pending selections that are no longer in this day grid.
  const alive = new Set(state.photos.map((p) => p.relativePath));
  for (const rel of [...state.selected]) {
    if (!alive.has(rel)) state.selected.delete(rel);
  }
  // Never keep PDFs in the pending selection set.
  for (const p of state.photos) {
    if (
      (p.mediaType === "pdf" || p.pickable === false) &&
      state.selected.has(p.relativePath)
    ) {
      state.selected.delete(p.relativePath);
    }
  }
  renderPhotos();
}

function clearFilters() {
  if ($("filterSender")) $("filterSender").value = "";
  if ($("filterDate")) $("filterDate").value = "";
  if ($("filterText")) $("filterText").value = "";
  state.filters = { sender: "", date: "", text: "" };
  if (state.group && state.day) loadPhotos(state.group, state.day);
}

let filterTimer = null;
function onFilterInput() {
  clearTimeout(filterTimer);
  filterTimer = setTimeout(() => {
    if (state.group && state.day) loadPhotos(state.group, state.day);
  }, 250);
}

async function loadAuthChrome() {
  const banner = $("authBanner");
  const signOut = $("signOutLink");
  try {
    const st = await fetch("/api/auth-status", { cache: "no-store" }).then((r) =>
      r.json()
    );
    if (banner) {
      if (st.authRequired) {
        banner.hidden = true;
        banner.textContent = "";
      } else {
        banner.hidden = false;
        banner.textContent =
          "Password gate is OFF. Set DRAFT_UI_PASSWORD in .env and restart before sharing a tunnel URL.";
      }
    }
    if (signOut) {
      signOut.hidden = !st.authRequired;
      signOut.href = st.logout || "/logout";
    }
  } catch {
    if (banner) {
      banner.hidden = false;
      banner.textContent =
        "Could not read /api/auth-status — restart Draft UI after git pull.";
    }
  }
}

async function loadDefaults() {
  state.defaults = await api("/api/defaults");
  $("date").value = state.defaults.date;
  $("memoNumber").value = state.defaults.next.memo_number;
  renderPathMeta();
  renderLocked();
  renderFromSelect();
  updateFolderPreview();
}

/** Percent-encode every path segment (spaces -> %20, parentheses too) so chat apps never cut the link. */
function encodePathSafe(p) {
  return String(p)
    .split("/")
    .map((seg) => {
      let raw = seg;
      try {
        raw = decodeURIComponent(seg);
      } catch {
        /* keep as is */
      }
      return encodeURIComponent(raw).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
      );
    })
    .join("/");
}

function approvalUrl(approvePath) {
  const base = String(state.defaults?.publicBaseUrl || location.origin).replace(/\/+$/, "");
  return `${base}${encodePathSafe(approvePath)}`;
}

function isLocalOrigin(url) {
  return /^https?:\/\/(localhost|127\.|\[::1\])/i.test(url);
}

/**
 * Author actions: send/copy the signer's approve link, or open a read-only preview.
 * Approve and signature live only on the approve page (shared with KS Ho), never here.
 */
function renderApprovalActions(root, folder, approvePath, previewPath) {
  const url = approvalUrl(approvePath);
  root.innerHTML = "";
  const row = document.createElement("div");
  row.className = "approval-actions";

  const memoId = /^SM-\d+/i.exec(folder)?.[0] || "Site Memo";

  const flash = (btn, label, text) => {
    btn.textContent = text;
    setTimeout(() => (btn.textContent = label), 2500);
  };
  const copy = async (btn, label) => {
    try {
      await navigator.clipboard.writeText(url);
      flash(btn, label, "Link copied");
    } catch {
      window.prompt("Copy this approval link", url);
    }
  };

  const send = document.createElement("button");
  send.type = "button";
  send.className = "btn btn-primary";
  send.textContent = "Send for approval";
  send.addEventListener("click", async () => {
    if (navigator.share) {
      try {
        await navigator.share({ title: `${memoId} for approval`, text: `${memoId} for approval:`, url });
        return;
      } catch (err) {
        if (err?.name === "AbortError") return;
      }
    }
    await copy(send, "Send for approval");
  });

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "btn btn-secondary";
  copyBtn.textContent = "Copy link";
  copyBtn.addEventListener("click", () => copy(copyBtn, "Copy link"));

  const open = document.createElement("a");
  open.className = "btn btn-secondary";
  open.href = encodePathSafe(previewPath);
  open.target = "_blank";
  open.rel = "noopener";
  open.textContent = "Open preview (read-only)";

  row.append(send, copyBtn, open);
  root.append(row);

  const hint = document.createElement("p");
  hint.className = "hint";
  hint.textContent = isLocalOrigin(url)
    ? `Link: ${url} — this only works on this PC. For a phone, open Draft UI through the tunnel (npm run tunnel) or set PUBLIC_BASE_URL in .env.`
    : `Link for KS Ho: ${url} (opens with the link; Approve needs the email code or approve password)`;
  root.append(hint);
}

async function loadDrafts() {
  const root = $("draftList");
  try {
    const data = await api("/api/drafts");
    if (!data.drafts.length) {
      root.innerHTML = '<p class="hint">No Draft memos yet.</p>';
      return;
    }
    root.innerHTML = "";
    for (const d of data.drafts) {
      const item = document.createElement("div");
      item.className = "draft-item";
      const head = document.createElement("div");
      head.className = "draft-head";
      const name = document.createElement("b");
      name.textContent = d.folder;
      const badge = document.createElement("span");
      badge.className = `status-badge ${d.status.state}`;
      badge.textContent = d.status.label;
      head.append(name, badge);
      item.append(head);
      if (d.status.state === "changes_requested" || d.status.state === "changes_edited") {
        const cr = document.createElement("p");
        cr.className = "hint error";
        cr.textContent =
          d.status.state === "changes_requested"
            ? `Changes requested – edit and re-send. Use Edit in Draft UI (or open ${d.docFile} in Word), then Send for approval again.`
            : "Edited since changes were requested – Send for approval again.";
        item.append(cr);
      }
      if (d.status.note) {
        const note = document.createElement("p");
        note.className = "hint";
        note.textContent = `Note from approver: ${d.status.note}`;
        item.append(note);
      }
      if (d.status.hasSignedPdf) {
        const pdf = document.createElement("p");
        pdf.className = "hint";
        const a = document.createElement("a");
        a.href = `/api/drafts/${encodeURIComponent(d.folder)}/signed-pdf`;
        a.target = "_blank";
        a.rel = "noopener";
        a.textContent = d.status.pdfFile;
        pdf.append("Signed PDF: ", a, ` — ${d.status.pdfPath}`);
        item.append(pdf);
      }
      const editRow = document.createElement("div");
      editRow.className = "select-actions";
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "btn btn-primary";
      editBtn.textContent = "Edit in Draft UI";
      editBtn.addEventListener("click", async () => {
        editBtn.disabled = true;
        try {
          await enterEditMode(d.token || d.folder);
          const url = new URL(window.location.href);
          url.searchParams.set("edit", d.token || d.folder);
          history.replaceState(null, "", url.pathname + url.search);
        } catch (err) {
          alert(String(err.message || err));
        } finally {
          editBtn.disabled = false;
        }
      });
      editRow.append(editBtn);
      item.append(editRow);
      const actions = document.createElement("div");
      renderApprovalActions(actions, d.folder, d.approvePath, d.previewPath);
      item.append(actions);
      const submitRow = document.createElement("div");
      submitRow.className = "select-actions mark-submitted-row";
      const markBtn = document.createElement("button");
      markBtn.type = "button";
      markBtn.className = "btn btn-secondary";
      markBtn.textContent = "Mark as Submitted";
      markBtn.title =
        "Only after you have already sent the memo out. Renames (Draft) → (Submitted). Does not send WhatsApp.";
      markBtn.addEventListener("click", async () => {
        const ok = window.confirm(
          `Mark as Submitted only after you have already sent this site memo out.\n\n` +
            `This renames:\n${d.folder}\n→ … (Submitted)\n\n` +
            `It does not send WhatsApp or email. Old approve/preview links will stop working.\n\nContinue?`
        );
        if (!ok) return;
        markBtn.disabled = true;
        try {
          const result = await api(
            `/api/drafts/${encodeURIComponent(d.token || d.folder)}/mark-submitted`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: "{}",
            }
          );
          alert(
            `Renamed to:\n${result.folder_name}\n\n` +
              `${result.token_note || "Old Draft approve/preview links no longer work."}`
          );
          if (state.editing?.folder === d.folder) {
            state.editing = null;
            setEditChrome();
            updateFolderPreview();
          }
          await loadDrafts();
        } catch (err) {
          alert(String(err.message || err));
          markBtn.disabled = false;
        }
      });
      const markHint = document.createElement("p");
      markHint.className = "hint";
      markHint.textContent =
        "Mark as Submitted after send-out only — renames the folder; does not send WhatsApp.";
      submitRow.append(markBtn, markHint);
      item.append(submitRow);
      root.append(item);
    }
  } catch (err) {
    root.innerHTML = "";
    const p = document.createElement("p");
    p.className = "hint error";
    p.textContent = String(err.message || err);
    root.append(p);
  }
}

function buildDraftPayload() {
  const bullets = $("bodyBullets")
    .value.split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const creatorEmailRaw = ($("creatorEmail")?.value || "").trim();
  const creator_email = EMAIL_RE.test(creatorEmailRaw) ? creatorEmailRaw : undefined;
  return {
    date: $("date").value.trim(),
    from_name: $("fromSelect").value || undefined,
    subject: $("subject").value.trim(),
    short_subject: $("shortSubject").value.trim() || undefined,
    copy_to: $("copyTo").value,
    body_intro: $("bodyIntro").value,
    body_items: bullets,
    creator_email,
    photo_blocks: state.blocks.map((b) => {
      const images = b.images.map((img) => img.relativePath);
      return {
        // Keep image for back-compat with older createDraft paths.
        image: images[0],
        images,
        caption: b.caption,
      };
    }),
  };
}

async function submit() {
  const result = $("result");
  const btn = $("submitBtn");
  result.hidden = false;
  result.classList.remove("error");
  const editing = state.editing;
  result.textContent = editing ? "Saving Draft…" : "Creating Draft…";
  btn.disabled = true;
  try {
    if (!editing) {
      const creatorEmailRaw = ($("creatorEmail")?.value || "").trim();
      if (!EMAIL_RE.test(creatorEmailRaw)) {
        result.classList.add("error");
        result.textContent = "Enter a valid creator email before creating a draft (e.g. you@example.com).";
        const el = $("creatorEmail");
        el?.focus?.();
        return;
      }
    }
    const payload = buildDraftPayload();
    if (editing) {
      const updated = await api(
        `/api/drafts/${encodeURIComponent(editing.folder)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }
      );
      const warn = updated?.emailWarning ? `\n\n⚠ ${updated.emailWarning}` : "";
      if (warn) result.classList.add("warn");
      result.textContent =
        `Draft updated (same folder / memo #).\n` +
        `Folder: ${updated.folder_path}\n` +
        `File:   ${updated.file_path}\n` +
        `Memo #: ${updated.memo_number}  (status Draft — never Submitted)\n` +
        `Photo blocks: ${updated.photo_count}\n` +
        (updated.approval?.label ? `Approval: ${updated.approval.label}\n` : "") +
        `\nRefresh /preview or /approve — they show this latest .doc. ` +
        `Send for approval again when ready.` +
        warn;
      const after = $("afterCreate");
      after.hidden = false;
      renderApprovalActions(
        after,
        updated.folder_name,
        updated.approve_path,
        updated.preview_path
      );
      loadDrafts();
    } else {
      const created = await api("/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const warn = created?.emailWarning ? `\n\n⚠ ${created.emailWarning}` : "";
      if (warn) result.classList.add("warn");
      result.textContent =
        `Draft created.\n` +
        `Folder: ${created.folder_path}\n` +
        `File:   ${created.file_path}\n` +
        `Memo #: ${created.memo_number}  (status Draft — never Submitted)\n` +
        `Photo blocks: ${created.photo_count}\n\n` +
`Open the .doc in Word to review. After you have already sent the memo out, use Mark as Submitted in section 4 (folder rename only — no WhatsApp send).` +
        warn;
      const after = $("afterCreate");
      after.hidden = false;
      renderApprovalActions(
        after,
        created.folder_name,
        created.approve_path,
        created.preview_path
      );
      await loadDefaults();
      loadDrafts();
    }
  } catch (err) {
    result.classList.add("error");
    result.textContent = String(err.message || err);
  } finally {
    btn.disabled = false;
  }
}

$("groupSelect").addEventListener("change", (e) => loadDays(e.target.value));
$("daySelect").addEventListener("change", (e) =>
  loadPhotos(state.group, e.target.value)
);
$("subject").addEventListener("input", updateFolderPreview);
$("shortSubject").addEventListener("input", updateFolderPreview);
$("submitBtn").addEventListener("click", submit);
$("cancelEditBtn")?.addEventListener("click", () => {
  clearFormForNew();
  const url = new URL(window.location.href);
  url.searchParams.delete("edit");
  history.replaceState(null, "", `${url.pathname}${url.search}`);
});
$("refreshDraftsBtn")?.addEventListener("click", loadDrafts);
$("addOneBlockBtn").addEventListener("click", addAsOneBlock);
$("addEachBtn").addEventListener("click", addEachSeparately);
$("clearSelectBtn").addEventListener("click", clearSelection);
$("filterSender")?.addEventListener("input", onFilterInput);
$("filterDate")?.addEventListener("input", onFilterInput);
$("filterText")?.addEventListener("input", onFilterInput);
$("clearFiltersBtn")?.addEventListener("click", clearFilters);

const IMAGE_NAME_RE = /\.(jpe?g|png|gif|bmp|webp|tiff?|heic|heif)$/i;

function imageFilesFrom(fileList) {
  return [...(fileList || [])].filter(
    (f) => (f.type && f.type.startsWith("image/")) || IMAGE_NAME_RE.test(f.name || "")
  );
}

function dragHasFiles(e) {
  const types = e?.dataTransfer?.types;
  return Boolean(types) && [...types].includes("Files");
}

function setUploadStatus(text, isError = false) {
  const el = $("uploadStatus");
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("error", isError);
}

/** Upload files one by one; returns saved entries, reports failures in the status line. */
async function uploadFiles(files) {
  const saved = [];
  const errors = [];
  let n = 0;
  for (const file of files) {
    n += 1;
    setUploadStatus(`Uploading ${n}/${files.length}: ${file.name || "photo"}…`);
    try {
      const entry = await api(
        `/api/upload?name=${encodeURIComponent(file.name || "photo.jpg")}`,
        {
          method: "POST",
          headers: { "Content-Type": file.type || "application/octet-stream" },
          body: file,
        }
      );
      saved.push(entry);
    } catch (err) {
      errors.push(`${file.name || "photo"}: ${err.message || err}`);
    }
  }
  if (errors.length) {
    setUploadStatus(
      `${saved.length ? `Added ${saved.length}. ` : ""}Failed — ${errors.join("; ")}`,
      true
    );
  } else if (saved.length) {
    setUploadStatus(`Added ${saved.length} photo${saved.length === 1 ? "" : "s"} from device.`);
  }
  return saved;
}

/** Browse area: upload, jump to Local_uploads/<today>, and pre-select the new photos. */
async function ingestToBrowse(files) {
  const imgs = imageFilesFrom(files);
  if (!imgs.length) {
    setUploadStatus("No image files found in that drop.", true);
    return;
  }
  const saved = await uploadFiles(imgs);
  if (!saved.length) return;
  for (const id of ["filterSender", "filterDate", "filterText"]) {
    if ($(id)) $(id).value = "";
  }
  const groupsData = await api("/api/groups");
  state.groups = groupsData.groups || [];
  state.group = saved[0].group;
  renderGroups();
  const daysData = await api(`/api/days?group=${encodeURIComponent(state.group)}`);
  state.days = daysData.days;
  state.day = saved[0].day;
  renderDays();
  renderPathMeta();
  await loadPhotos(state.group, state.day);
  for (const s of saved) {
    if (!usedPaths().has(s.relativePath)) state.selected.add(s.relativePath);
  }
  renderPhotos();
  if (state.blocks.length) renderBlocks();
}

/** Blocks area: upload and add straight into blocks (one new block each, or into blockIndex). */
async function ingestToBlocks(files, blockIndex = null) {
  const imgs = imageFilesFrom(files);
  if (!imgs.length) {
    setUploadStatus("No image files found in that drop.", true);
    return;
  }
  const saved = await uploadFiles(imgs);
  if (!saved.length) return;
  const images = saved.map((s) => ({ relativePath: s.relativePath, name: s.name }));
  const block = blockIndex != null ? state.blocks[blockIndex] : null;
  if (block) {
    block.images.push(...images);
  } else {
    for (const img of images) {
      state.blocks.push({ images: [img], caption: defaultCaptionFor([img]) });
    }
  }
  renderPhotos();
  renderBlocks();
}

function pickDeviceFiles(handler) {
  const input = $("deviceFileInput");
  if (!input) return;
  input.onchange = async () => {
    const files = [...input.files];
    input.value = "";
    if (files.length) await handler(files);
  };
  input.click();
}

function initDeviceUpload() {
  const zone = $("deviceDrop");
  const blocksRoot = $("blocks");

  // Files dropped outside a target must not navigate the browser away.
  window.addEventListener("dragover", (e) => {
    if (dragHasFiles(e)) e.preventDefault();
  });
  window.addEventListener("drop", (e) => {
    if (dragHasFiles(e)) e.preventDefault();
  });

  const hookFileDrop = (root, onFiles, resolveTarget) => {
    // Capture phase so OS file drags never reach the gallery/block DnD handlers.
    root.addEventListener(
      "dragover",
      (e) => {
        if (!dragHasFiles(e)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = "copy";
        root.classList.add("drop-target");
        resolveTarget?.(e)?.classList.add("drop-target");
      },
      true
    );
    root.addEventListener(
      "dragleave",
      (e) => {
        if (!dragHasFiles(e)) return;
        if (!root.contains(e.relatedTarget)) root.classList.remove("drop-target");
        resolveTarget?.(e)?.classList.remove("drop-target");
      },
      true
    );
    root.addEventListener(
      "drop",
      (e) => {
        if (!dragHasFiles(e)) return;
        e.preventDefault();
        e.stopPropagation();
        const target = resolveTarget?.(e);
        clearDropHighlights();
        root.classList.remove("drop-target");
        onFiles([...e.dataTransfer.files], target);
      },
      true
    );
  };

  hookFileDrop(zone, (files) => ingestToBrowse(files));
  hookFileDrop($("photoGrid"), (files) => ingestToBrowse(files));
  hookFileDrop(
    blocksRoot,
    (files, target) => {
      const idx = target ? Number(target.dataset.blockIndex) : null;
      return ingestToBlocks(files, Number.isInteger(idx) ? idx : null);
    },
    (e) => e.target?.closest?.(".block") || null
  );

  $("addFromDeviceBtn")?.addEventListener("click", () => pickDeviceFiles(ingestToBrowse));
  $("addDeviceBlocksBtn")?.addEventListener("click", () =>
    pickDeviceFiles((files) => ingestToBlocks(files))
  );

  document.addEventListener("paste", (e) => {
    const files = imageFilesFrom(e.clipboardData?.files);
    if (!files.length) return;
    e.preventDefault();
    const inBlocks = Boolean(e.target?.closest?.("#blocks"));
    (inBlocks ? ingestToBlocks : ingestToBrowse)(files);
  });
}

/** @type {string | null} */
let activeGuide = null;

/** @type {Element | null} */
let guideReturnFocus = null;

function isGuideOpen() {
  const overlay = $("memoGuideOverlay");
  return Boolean(overlay && !overlay.hasAttribute("hidden"));
}

/**
 * Open/close the fixed guide overlay. Does not change document-flow height.
 * @param {boolean} open
 * @param {{ restoreFocus?: boolean }} [opts]
 */
function setGuideOpen(open, opts = {}) {
  const overlay = $("memoGuideOverlay");
  const openBtn = $("memoGuideOpenBtn");
  const closeBtn = $("memoGuideCloseBtn");
  if (!overlay || !openBtn) return;

  const currentlyOpen = isGuideOpen();
  if (open === currentlyOpen) {
    openBtn.setAttribute("aria-expanded", open ? "true" : "false");
    return;
  }

  if (open) {
    guideReturnFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : openBtn;
    overlay.removeAttribute("hidden");
    openBtn.setAttribute("aria-expanded", "true");
    queueMicrotask(() => {
      const target = closeBtn || $("memoGuide");
      // Keep page scroll stable when the dialog takes focus.
      target?.focus?.({ preventScroll: true });
    });
  } else {
    overlay.setAttribute("hidden", "");
    openBtn.setAttribute("aria-expanded", "false");
    if (opts.restoreFocus !== false) {
      const back =
        guideReturnFocus instanceof HTMLElement && document.contains(guideReturnFocus)
          ? guideReturnFocus
          : openBtn;
      queueMicrotask(() => back.focus?.({ preventScroll: true }));
    }
    guideReturnFocus = null;
  }
}

function clearGuideHighlight() {
  document
    .querySelectorAll(".guide-active")
    .forEach((el) => el.classList.remove("guide-active"));
  activeGuide = null;
}

/**
 * Highlight sample markers + matching form controls for a guide number.
 * Never auto-opens the overlay — typing/focus must not shove the form.
 * @param {string | number | null} n
 * @param {{ scrollField?: boolean, scrollMarker?: boolean }} [opts]
 */
function setGuideActive(n, opts = {}) {
  const id = n == null || n === "" ? null : String(n);
  clearGuideHighlight();
  if (!id) return;
  activeGuide = id;
  document.querySelectorAll(`[data-guide="${id}"]`).forEach((el) => {
    el.classList.add("guide-active");
  });
  document.querySelectorAll(`[data-guide-field~="${id}"]`).forEach((el) => {
    el.classList.add("guide-active");
  });
  if (opts.scrollField !== false) {
    const field = document.querySelector(`[data-guide-field~="${id}"]`);
    if (field) field.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
  // Only scroll markers inside the overlay when it is already open.
  if (opts.scrollMarker && isGuideOpen()) {
    const marker = document.querySelector(
      `.memo-guide-figure .guide-marker[data-guide="${id}"]`
    );
    if (marker) marker.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
}

/**
 * @param {ParentNode | null} root
 */
function bindGuideFieldHovers(root) {
  if (!root) return;
  root.querySelectorAll("[data-guide-field]").forEach((el) => {
    if (el.dataset.guideBound === "1") return;
    el.dataset.guideBound = "1";
    const activate = () => {
      const n = el.getAttribute("data-guide-field")?.trim().split(/\s+/)[0];
      if (n) setGuideActive(n, { scrollField: false, scrollMarker: true });
    };
    el.addEventListener("mouseenter", activate);
    el.addEventListener("focusin", activate);
    el.addEventListener("click", activate);
  });
}

function initMemoGuide() {
  const openBtn = $("memoGuideOpenBtn");
  const closeBtn = $("memoGuideCloseBtn");
  const overlay = $("memoGuideOverlay");

  // Always start closed — fixed overlay never owns document-flow height.
  setGuideOpen(false, { restoreFocus: false });

  openBtn?.addEventListener("click", () => setGuideOpen(true));
  closeBtn?.addEventListener("click", () => setGuideOpen(false));
  overlay?.querySelectorAll("[data-guide-dismiss]").forEach((el) => {
    el.addEventListener("click", () => setGuideOpen(false));
  });
  document.addEventListener("keydown", (e) => {
    // Enlarge dialog sits above the guide; Escape closes that first.
    if (e.key === "Escape" && isGuideOpen() && !isPhotoEnlargeOpen()) {
      e.preventDefault();
      setGuideOpen(false);
    }
  });

  const figure = $("memoGuideFigure");
  if (!figure) return;

  figure.querySelectorAll(".guide-marker").forEach((btn) => {
    const activate = () =>
      setGuideActive(btn.getAttribute("data-guide"), {
        scrollField: true,
        scrollMarker: false,
      });
    btn.addEventListener("mouseenter", activate);
    btn.addEventListener("focus", activate);
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      activate();
    });
  });

  document.querySelectorAll(".memo-guide-legend [data-guide]").forEach((li) => {
    const activate = () =>
      setGuideActive(li.getAttribute("data-guide"), {
        scrollField: true,
        scrollMarker: true,
      });
    li.addEventListener("mouseenter", activate);
    li.addEventListener("click", activate);
  });

  bindGuideFieldHovers(document);
}

initMemoGuide();
initPhotoEnlarge();
initDeviceUpload();

// Bind empty tray drop zone before any blocks exist (gallery → new block).
renderBlocks();

await loadAuthChrome();
await loadDefaults();
await loadGroups();
loadDrafts();

const editParam = new URLSearchParams(window.location.search).get("edit");
if (editParam) {
  try {
    await enterEditMode(editParam);
  } catch (err) {
    const result = $("result");
    if (result) {
      result.hidden = false;
      result.classList.add("error");
      result.textContent = `Could not open draft for edit: ${err.message || err}`;
    }
  }
}
