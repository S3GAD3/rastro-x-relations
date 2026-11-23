/* Entorno simulado para probar el service worker real y lib/core.js en Node (sin navegador).
 * - chrome.storage.local/session en memoria, compartido entre contextos (simula reinicios del service worker).
 * - Proveedor TwitterAPI.io simulado con páginas, cursores, 429, errores y cuentas ficticias.
 */
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const ROOT = path.join(__dirname, "..");

function makeArea() {
  const data = new Map();
  const clone = v => (v === undefined ? undefined : structuredClone(v));
  return {
    data,
    async get(keys) {
      const out = {};
      if (keys == null) { for (const [k, v] of data) out[k] = clone(v); return out; }
      const list = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      for (const k of list) if (data.has(k)) out[k] = clone(data.get(k));
      return out;
    },
    async set(obj) { for (const [k, v] of Object.entries(obj)) data.set(k, clone(v)); },
    async remove(keys) { for (const k of [].concat(keys)) data.delete(k); },
    async getKeys() { return [...data.keys()]; },
    async setAccessLevel() {},
    dump() { return JSON.stringify(Object.fromEntries(data)); }
  };
}

function makeStore() { return { local: makeArea(), session: makeArea(), granted: new Set() }; }

const ev = () => { const l = []; return { addListener: f => l.push(f), listeners: l }; };

function makeChrome(store, extra = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  const onMessage = ev();
  return {
    runtime: {
      id: "test", getManifest: () => manifest, getURL: p => "chrome-extension://test/" + p,
      onMessage, onInstalled: ev(), onStartup: ev(), getPlatformInfo: async () => ({ os: "win" }),
      sendMessage: async () => ({ ok: true })
    },
    storage: { local: store.local, session: store.session, onChanged: ev() },
    tabs: { onRemoved: ev(), query: async () => [], create: async () => ({ id: 9 }), update: async () => ({}), get: async () => null, sendMessage: async () => ({}) },
    windows: { update: async () => ({}) },
    commands: { onCommand: ev() },
    scripting: { executeScript: async () => [] },
    permissions: { contains: async ({ origins }) => origins.every(o => store.granted.has(o)), request: async ({ origins }) => { origins.forEach(o => store.granted.add(o)); return true; } },
    alarms: { create: () => {}, onAlarm: ev() },
    ...extra
  };
}

/* ---------- Proveedor simulado ---------- */
function fakeProvider() {
  const lists = new Map();      // "user|followers" → { pages: { "<cursor>": {users, next} } }
  const script = [];            // respuestas forzadas: {match(url), respond()}
  const requests = [];
  const hangs = new Set();      // cursores cuyo fetch no responde nunca (simula reinicio a mitad)
  function setList(user, relation, pages) { lists.set(`${user.toLowerCase()}|${relation}`, pages); }
  async function fetch(url, init) {
    const u = new URL(url);
    const relation = u.pathname.endsWith("/followers") ? "followers" : "following";
    const entry = { url, relation, userName: u.searchParams.get("userName"), cursor: u.searchParams.get("cursor"), pageSize: u.searchParams.get("pageSize"), headers: { ...(init?.headers || {}) }, init };
    requests.push(entry);
    const forced = script.findIndex(s => s.match(entry));
    if (forced >= 0) { const s = script[forced]; if (s.once !== false) script.splice(forced, 1); return s.respond(entry); }
    if (hangs.has(entry.cursor)) return new Promise(() => {});
    if (init?.headers?.["X-API-Key"] !== "test-key-0001") return response(401, { error: "Unauthorized", message: "API key is invalid" });
    const pages = lists.get(`${entry.userName.toLowerCase()}|${relation}`);
    if (!pages) return response(200, { status: "error", msg: "user not found", code: 1 });
    const pg = pages[entry.cursor || ""];
    if (!pg) return response(400, { detail: "invalid cursor" });
    const field = relation === "followers" ? "followers" : "followings";
    return response(200, { [field]: pg.users, has_next_page: !!pg.next, next_cursor: pg.next || "", status: "success", msg: "", code: 0 });
  }
  return { setList, fetch, requests, script, hangs };
}
function response(status, body, headers = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return { status, ok: status >= 200 && status < 300, headers: { get: k => h.get(String(k).toLowerCase()) ?? null }, json: async () => { if (typeof body === "string") throw new SyntaxError("bad json"); return structuredClone(body); } };
}
const user = (id, userName, name = "") => ({ id, userName, screen_name: userName, name: name || userName, profile_image_url_https: `https://pbs.twimg.com/profile_images/${userName}.jpg`, isBlueVerified: false, protected: false, followers_count: 1, following_count: 1 });

/* ---------- Carga del service worker real ---------- */
function loadBackground(store, provider) {
  const chrome = makeChrome(store);
  const ctx = { chrome, console, URL, TextEncoder, TextDecoder, structuredClone, crypto: globalThis.crypto, setTimeout, clearTimeout, Promise, fetch: provider.fetch };
  ctx.self = ctx; ctx.globalThis = ctx;
  ctx.importScripts = (...files) => { for (const f of files) vm.runInContext(fs.readFileSync(path.join(ROOT, f), "utf8"), ctx, { filename: f }); };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "background.js"), "utf8"), ctx, { filename: "background.js" });
  const listener = chrome.runtime.onMessage.listeners[0];
  const send = (msg, sender = { url: "chrome-extension://test/api.html", tab: { id: 7 } }) => new Promise(resolve => { const r = listener(msg, sender, resolve); if (r !== true) resolve(undefined); });
  return { ctx, chrome, send, engine: () => vm.runInContext("apiEngine", ctx) };
}

/* ---------- Carga de lib/core.js (modelo y exportadores) ---------- */
function loadCore(store) {
  const chrome = makeChrome(store);
  const ctx = { chrome, console, Blob, URL, TextEncoder, TextDecoder, crypto: globalThis.crypto, setTimeout, clearTimeout, Map, Set, Promise };
  ctx.window = ctx; ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const f of ["lib/xlsx.js", "lib/core.js"]) vm.runInContext(fs.readFileSync(path.join(ROOT, f), "utf8"), ctx, { filename: f });
  return ctx.RIR;
}

async function waitFor(fn, ms = 20000, label = "condición") {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error("Tiempo agotado esperando: " + label);
    await new Promise(r => setTimeout(r, 50));
  }
}

module.exports = { makeStore, loadBackground, loadCore, fakeProvider, response, user, waitFor, ROOT };
