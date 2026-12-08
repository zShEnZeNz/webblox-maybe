// Client mods: image replacement and visual effects. Everything here changes
// only what this browser shows; nothing extra is sent to Roblox.
//
// Image swaps hook the page-side relay (relay.js): asset requests for a
// replaced ID are answered from IndexedDB, and the asset batch API's CDN
// locations for those IDs are pointed at a local URL that we answer the same way.
// Effects are CSS filters on the game canvas plus an overlay canvas that blends
// each new frame over the last ones (motion blur).

const KEY = "webblox-mods";
const DEFAULTS = {
  blur: 0, brightness: 100, contrast: 100, saturate: 100, hue: 0,
  fps: false, crosshair: false, swaps: true,
};
export const mods = load();
function load() {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || "{}") }; } catch { return { ...DEFAULTS }; }
}
function save() {
  try { localStorage.setItem(KEY, JSON.stringify(mods)); } catch {}
}

// ---- image store (IndexedDB) ------------------------------------------------
let dbp;
function db() {
  return (dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open("webblox-mods", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("swaps");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction("swaps", mode), req = fn(t.objectStore("swaps"));
    t.oncomplete = () => res(req?.result);
    t.onerror = () => rej(t.error);
  });
}
const getSwap = (id) => tx("readonly", (s) => s.get(String(id)));
const putSwap = (id, v) => tx("readwrite", (s) => s.put(v, String(id)));
const delSwap = (id) => tx("readwrite", (s) => s.delete(String(id)));
const allSwaps = async () => {
  const d = await db();
  return new Promise((res) => {
    const out = [], c = d.transaction("swaps").objectStore("swaps").openCursor();
    c.onsuccess = () => { const k = c.result; if (!k) return res(out); out.push({ id: k.key, ...k.value }); k.continue(); };
    c.onerror = () => res(out);
  });
};
let swapIds = new Set();
const swapIdsReady = allSwaps().then((l) => (swapIds = new Set(l.map((s) => s.id)))).catch(() => {});

// ---- relay hooks --------------------------------------------------------------
const MOD_PATH = "/webblox-mod/";
const seen = new Map(); // assetId -> { id, type, location }, newest last
function remember(id, type, location) {
  id = String(id);
  seen.delete(id);
  seen.set(id, { id, type, location });
  if (seen.size > 300) seen.delete(seen.keys().next().value);
}

function assetIdOf(url) {
  if (!/(^|\.)assetdelivery\.roblox\.com$/i.test(url.hostname)) return null;
  if (url.pathname.startsWith(MOD_PATH)) return url.pathname.slice(MOD_PATH.length);
  if (/^\/v1\/asset\/?$/i.test(url.pathname)) return url.searchParams.get("id") || url.searchParams.get("ID");
  const m = /^\/v\d\/assetId\/(\d+)/i.exec(url.pathname);
  return m && m[1];
}

// Called before the request goes upstream; a returned object is the response.
export async function modRequest(url) {
  if (!mods.swaps) return null;
  await swapIdsReady;
  const id = assetIdOf(url);
  if (!id || !swapIds.has(String(id))) return null;
  const s = await getSwap(id);
  if (!s) return null;
  if (/^\/v2\//.test(url.pathname)) {
    // v2 answers with JSON locations; point it at our local copy.
    const json = { locations: [{ assetFormat: "source", location: `https://assetdelivery.roblox.com${MOD_PATH}${id}` }], requestId: "", assetTypeId: 1 };
    return { status: 200, statusText: "OK", headers: [["content-type", "application/json"]], body: new TextEncoder().encode(JSON.stringify(json)).buffer };
  }
  const body = await s.blob.arrayBuffer();
  return { status: 200, statusText: "OK", headers: [["content-type", s.blob.type || "image/png"]], body };
}

// Called with the upstream response; returns the (possibly rewritten) body.
export function modResponse(url, reqBody, buf) {
  if (!/(^|\.)assetdelivery\.roblox\.com$/i.test(url.hostname) || !/\/assets\/batch/i.test(url.pathname)) return buf;
  try {
    const reqs = JSON.parse(new TextDecoder().decode(reqBody));
    const res = JSON.parse(new TextDecoder().decode(buf));
    if (!Array.isArray(reqs) || !Array.isArray(res)) return buf;
    const byReq = new Map(reqs.map((r) => [String(r.requestId), r]));
    let changed = false;
    res.forEach((item, i) => {
      const r = byReq.get(String(item.requestId)) || reqs[i];
      const id = r?.assetId ?? r?.assetid;
      if (!id) return;
      remember(id, item.assetTypeId, item.locations?.[0]?.location || item.location);
      if (mods.swaps && swapIds.has(String(id))) {
        const local = `https://assetdelivery.roblox.com${MOD_PATH}${id}`;
        item.locations = [{ assetFormat: "source", location: local }];
        if ("location" in item) item.location = local;
        delete item.errors;
        changed = true;
      }
    });
    return changed ? new TextEncoder().encode(JSON.stringify(res)).buffer : buf;
  } catch {
    return buf;
  }
}

// ---- visual effects -------------------------------------------------------------
let overlay, octx, fpsEl, crossEl, raf = 0;
function filterCss() {
  const f = [];
  if (mods.brightness !== 100) f.push(`brightness(${mods.brightness}%)`);
  if (mods.contrast !== 100) f.push(`contrast(${mods.contrast}%)`);
  if (mods.saturate !== 100) f.push(`saturate(${mods.saturate}%)`);
  if (mods.hue) f.push(`hue-rotate(${mods.hue}deg)`);
  return f.join(" ");
}

function applyEffects() {
  const game = document.getElementById("canvas");
  const player = document.getElementById("player");
  if (!game || !player) return;
  const css = filterCss();
  game.style.filter = css;

  if (!overlay) {
    overlay = document.createElement("canvas");
    overlay.className = "mods-overlay";
    octx = overlay.getContext("2d");
    player.appendChild(overlay);
    fpsEl = Object.assign(document.createElement("div"), { className: "mods-fps" });
    crossEl = Object.assign(document.createElement("div"), { className: "mods-cross" });
    player.append(fpsEl, crossEl);
  }
  overlay.style.filter = css;
  overlay.hidden = !(mods.blur > 0);
  fpsEl.hidden = !mods.fps;
  crossEl.hidden = !mods.crosshair;
  if ((mods.blur > 0 || mods.fps) && !raf) raf = requestAnimationFrame(tick);
}

let frames = 0, lastFps = performance.now();
function tick(now) {
  raf = 0;
  const game = document.getElementById("canvas");
  if (mods.fps) {
    frames++;
    if (now - lastFps >= 500) {
      // Game frames when we can count them (WebGPU), else page frames.
      const n = presented || frames;
      fpsEl.textContent = `${Math.round((n * 1000) / (now - lastFps))} FPS`;
      frames = 0; presented = 0; lastFps = now;
    }
  }
  if (mods.blur > 0 && game && game.width && game.height) {
    // Cap the overlay size: blending is a full-screen copy every frame.
    const scale = Math.min(1, 1600 / game.width);
    const w = Math.round(game.width * scale), h = Math.round(game.height * scale);
    if (overlay.width !== w || overlay.height !== h) { overlay.width = w; overlay.height = h; octx.drawImage(game, 0, 0, w, h); }
    octx.globalAlpha = 1 - Math.min(mods.blur, 90) / 100;
    octx.drawImage(game, 0, 0, w, h);
  }
  if (mods.blur > 0 || mods.fps) raf = requestAnimationFrame(tick);
}

// The engine draws with WebGL or WebGPU. Reading its canvas back between
// frames (for the blur) needs the drawing buffer kept, which costs speed, so
// that is only asked for when blur is on at join. Frames the game actually
// presents are counted for the FPS counter.
let presented = 0;
export function patchCanvas() {
  const blur = mods.blur > 0;
  const orig = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    if (blur && this.id === "canvas" && /^webgl/.test(type)) attrs = { ...(attrs || {}), preserveDrawingBuffer: true };
    return orig.call(this, type, attrs);
  };
  if (window.GPUCanvasContext) {
    const P = GPUCanvasContext.prototype;
    const conf = P.configure, cur = P.getCurrentTexture;
    if (blur) P.configure = function (c) {
      if (this.canvas?.id === "canvas") c = { ...c, usage: (c.usage ?? 0x10) | 0x01 }; // + COPY_SRC
      return conf.call(this, c);
    };
    let last = null;
    P.getCurrentTexture = function () {
      const t = cur.call(this);
      if (t !== last) { last = t; presented++; }
      return t;
    };
  }
}

// ---- menu -------------------------------------------------------------------------
const SLIDERS = [
  ["blur", "Motion blur", 0, 90, "%"],
  ["brightness", "Brightness", 50, 150, "%"],
  ["contrast", "Contrast", 50, 150, "%"],
  ["saturate", "Saturation", 0, 200, "%"],
  ["hue", "Hue shift", -180, 180, "°"],
];
const TOGGLES = [
  ["fps", "FPS counter"],
  ["crosshair", "Crosshair"],
  ["swaps", "Image swaps"],
];

function el(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
}

let dialog;
export function openMods() {
  if (!dialog) dialog = buildDialog();
  renderSwaps();
  dialog.showModal();
}

function buildDialog() {
  const d = el("dialog", { className: "mods-dialog", id: "mods-dialog" });
  const close = el("button", { className: "icon-btn mods-x", type: "button", ariaLabel: "Close", textContent: "✕", onclick: () => d.close() });

  const fx = el("div", { className: "mods-grid" });
  for (const [k, label, min, max, unit] of SLIDERS) {
    const out = el("output", { textContent: mods[k] + unit });
    const input = el("input", { type: "range", min, max, value: mods[k], ariaLabel: label });
    input.oninput = () => { mods[k] = +input.value; out.textContent = input.value + unit; save(); applyEffects(); };
    input.dataset.k = k;
    fx.append(el("label", { className: "mods-slider" }, el("span", {}, label, out), input));
  }
  const tg = el("div", { className: "mods-toggles" });
  for (const [k, label] of TOGGLES) {
    const input = el("input", { type: "checkbox", checked: mods[k] });
    input.dataset.k = k;
    input.onchange = () => { mods[k] = input.checked; save(); applyEffects(); };
    tg.append(el("label", { className: "mods-toggle" }, input, label));
  }
  const reset = el("button", { className: "btn ghost", type: "button", textContent: "Reset effects", onclick: () => {
    for (const k of Object.keys(DEFAULTS)) if (k !== "swaps") mods[k] = DEFAULTS[k];
    save(); applyEffects();
    d.querySelectorAll("input[data-k]").forEach((i) => {
      if (i.type === "range") { i.value = mods[i.dataset.k]; i.dispatchEvent(new Event("input")); } else i.checked = mods[i.dataset.k];
    });
  } });

  // Image swaps
  const idIn = el("input", { type: "text", inputMode: "numeric", placeholder: "Asset ID (e.g. 1234567)", ariaLabel: "Asset ID" });
  const fileIn = el("input", { type: "file", accept: "image/png,image/jpeg,image/webp", ariaLabel: "Replacement image" });
  const msg = el("p", { className: "muted mods-msg" });
  const add = el("button", { className: "btn primary", type: "button", textContent: "Add swap", onclick: async () => {
    const id = (idIn.value.match(/\d{3,}/) || [])[0];
    const f = fileIn.files[0];
    if (!id || !f) { msg.textContent = "Enter an asset ID (or paste its link) and pick an image."; return; }
    await addSwap(id, f);
    idIn.value = ""; fileIn.value = "";
    msg.textContent = `Swapped ${id}. Rejoin the game to see it.`;
  } });

  d.append(
    el("header", { className: "mods-head" }, el("h2", { textContent: "Mods" }), close),
    el("h3", { textContent: "Effects" }),
    el("p", { className: "muted", textContent: "Motion blur slows the game a little. If you turn it on mid-game, rejoin for it to work." }), fx, tg, el("div", { className: "dialog-actions" }, reset),
    el("h3", { textContent: "Image swaps" }),
    el("p", { className: "muted", textContent: "Replace any image or texture with your own. Changes show after you rejoin." }),
    el("div", { className: "mods-add" }, idIn, fileIn, add), msg,
    el("div", { className: "mods-list", id: "mods-swaps" }),
    el("h4", { textContent: "Images loaded in this game" }),
    el("p", { className: "muted", textContent: "Click one to replace it." }),
    el("div", { className: "mods-recent", id: "mods-recent" }),
  );
  d.addEventListener("click", (e) => { if (e.target === d) d.close(); });
  document.body.appendChild(d);
  return d;
}

async function addSwap(id, file) {
  await putSwap(id, { blob: file, name: file.name, added: Date.now() });
  swapIds.add(String(id));
  renderSwaps();
}

async function renderSwaps() {
  const list = document.getElementById("mods-swaps");
  const recent = document.getElementById("mods-recent");
  if (!list) return;
  const swaps = await allSwaps();
  list.replaceChildren(...(swaps.length ? swaps.map((s) => {
    const url = URL.createObjectURL(s.blob);
    return el("div", { className: "mods-item" },
      el("img", { src: url, alt: "" }),
      el("span", {}, el("b", { textContent: s.id }), el("small", { className: "muted", textContent: s.name || "" })),
      el("button", { className: "btn ghost", type: "button", textContent: "Remove", onclick: async () => {
        await delSwap(s.id); swapIds.delete(String(s.id)); renderSwaps();
      } }));
  }) : [el("p", { className: "muted", textContent: "No swaps yet." })]));

  const imgs = [...seen.values()].filter((a) => a.type === 1 && a.location).reverse();
  recent.replaceChildren(...(imgs.length ? imgs.map((a) => {
    const pick = el("input", { type: "file", accept: "image/png,image/jpeg,image/webp", hidden: true });
    pick.onchange = () => pick.files[0] && addSwap(a.id, pick.files[0]);
    return el("button", { className: "mods-thumb", type: "button", title: `Asset ${a.id}`, onclick: () => pick.click() },
      el("img", { src: a.location, alt: `Asset ${a.id}`, loading: "lazy" }), el("small", { textContent: a.id }), pick);
  }) : [el("p", { className: "muted", textContent: "Join a game to see its images here." })]));
}

// ---- wiring ---------------------------------------------------------------------
export function initMods() {
  applyEffects();
  if (!document.getElementById("mods-btn")) {
    const btn = el("button", { id: "mods-btn", className: "mods-btn", type: "button", title: "Mods (F8)", textContent: "Mods", onclick: openMods });
    document.getElementById("player")?.appendChild(btn);
  }
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && dialog?.open) { e.preventDefault(); e.stopPropagation(); dialog.close(); return; }
    if (e.key === "F8") { e.preventDefault(); e.stopPropagation(); dialog?.open ? dialog.close() : openMods(); }
  }, true);
}
