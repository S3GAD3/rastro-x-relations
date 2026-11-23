/* RASTRO X-RELATIONS · service worker
 * Modelo de datos (chrome.storage.local):
 *   case_meta                 {caseRef, investigator, unit, notes, createdAt}
 *   settings                  {preserveAvatars, maxRecords}
 *   session                   {owner, relation, startedAt} | null   (captura abierta)
 *   captures                  {"owner|relation": estado de captura}
 *   targets                   {owner: datos del perfil objetivo}
 *   rows_<owner>|<rel>_<n>    bloques de filas capturadas
 *   notes                     {username: {tag, note, updatedAt}}
 *   log_meta / logc_<n>       registro de actividad en bloques de 500 (cadena de custodia, sin recorte)
 *   av_<username>             foto de perfil preservada (data URL)
 *   captures["owner|rel|<proveedor>"] y rows_owner|rel|<proveedor>_<n>  listas ampliadas por API o CSV (ver lib/apisync.js)
 * La clave del proveedor no se guarda en storage.local (legible por el script de X): vive en storage.session
 * (solo contextos de la extensión) y, si el usuario lo pide, en IndexedDB del origen de la extensión.
 */
importScripts("lib/apisync.js");
const VERSION = chrome.runtime.getManifest().version;
const DEFAULT_SETTINGS = { preserveAvatars: false, maxRecords: 10000 };
const LOG_CHUNK = 500;

/* ---------- Exclusión mutua para evitar carreras en lectura/escritura ---------- */
let chain = Promise.resolve();
function locked(fn) { const run = chain.then(fn, fn); chain = run.catch(() => {}); return run; }

const get = keys => chrome.storage.local.get(keys);
const set = obj => chrome.storage.local.set(obj);
const capKey = (owner, relation) => `${owner.toLowerCase()}|${relation}`;
const chunkKey = (key, n) => `rows_${key}_${String(n).padStart(5, "0")}`;
const logKey = n => `logc_${String(n).padStart(6, "0")}`;
const nowIso = () => new Date().toISOString();
// Lista de claves sin cargar los valores (las fotos preservadas pueden ocupar decenas de MB).
async function allKeys() { return chrome.storage.local.getKeys ? chrome.storage.local.getKeys() : Object.keys(await get(null)); }

/* ---------- Registro de actividad por bloques: añadir una entrada no reescribe todo el registro ---------- */
let logState = null;
async function loadLogState() {
  if (logState) return logState;
  const { log_meta, log } = await get(["log_meta", "log"]);
  if (log_meta) {
    const k = logKey(log_meta.n);
    logState = { n: log_meta.n, cur: (await get(k))[k] || [] };
  } else {
    // Migración del registro único de versiones anteriores
    const legacy = Array.isArray(log) ? log : [];
    const out = {}; let n = 0;
    for (let i = 0; i < legacy.length; i += LOG_CHUNK) out[logKey(n++)] = legacy.slice(i, i + LOG_CHUNK);
    n = Math.max(0, n - 1);
    logState = { n, cur: out[logKey(n)] || [] };
    await set({ ...out, log_meta: { n } });
    if (log) await chrome.storage.local.remove("log");
  }
  return logState;
}
async function addLog(action, detail = {}) {
  const s = await loadLogState();
  const entry = { ts: nowIso(), action, ...detail };
  if (s.cur.length >= LOG_CHUNK) { s.n += 1; s.cur = []; }
  s.cur.push(entry);
  await set({ [logKey(s.n)]: s.cur, log_meta: { n: s.n } });
}

async function getSettings() { const { settings } = await get("settings"); return { ...DEFAULT_SETTINGS, ...(settings || {}) }; }

/* ---------- Deduplicación en memoria (se reconstruye desde las filas si el service worker se reinicia) ---------- */
const seenCache = new Map();
async function getSeen(key, state) {
  let seen = seenCache.get(key);
  if (seen) return seen;
  const keys = state && Number.isInteger(state.nextChunk)
    ? Array.from({ length: state.nextChunk }, (_, i) => chunkKey(key, i))
    : (await allKeys()).filter(k => k.startsWith(`rows_${key}_`));
  const blocks = keys.length ? await get(keys) : {};
  seen = new Set();
  for (const rows of Object.values(blocks)) for (const r of rows || []) if (r?.username) seen.add(r.username.toLowerCase());
  seenCache.set(key, seen);
  return seen;
}

/* ---------- Clave del proveedor (solo en el service worker) ---------- */
try { chrome.storage.session.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" })?.catch?.(() => {}); } catch { /* versión antigua */ }
const SECRET_DB = "rastro_secrets";
function secretDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SECRET_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("keys");
    req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
  });
}
async function secretOp(mode, fn) {
  const db = await secretDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("keys", mode), req = fn(tx.objectStore("keys"));
    tx.oncomplete = () => { db.close(); resolve(req?.result); };
    tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
  });
}
const hasIdb = () => typeof indexedDB !== "undefined";
const secrets = {
  async get(p) {
    const k = "apikey_" + p, s = (await chrome.storage.session.get(k))[k];
    if (s) return s;
    if (!hasIdb()) return "";
    try { const v = await secretOp("readonly", st => st.get(p)); if (v) await chrome.storage.session.set({ [k]: v }); return v || ""; } catch { return ""; }
  },
  async set(p, key, remember) {
    await chrome.storage.session.set({ ["apikey_" + p]: key });
    if (hasIdb()) { if (remember) await secretOp("readwrite", st => st.put(key, p)); else await secretOp("readwrite", st => st.delete(p)).catch(() => {}); }
  },
  async clear(p) { await chrome.storage.session.remove("apikey_" + p); if (hasIdb()) await secretOp("readwrite", st => st.delete(p)).catch(() => {}); },
  async status(p) {
    const k = "apikey_" + p, session = !!(await chrome.storage.session.get(k))[k];
    let remembered = false;
    if (hasIdb()) try { remembered = !!(await secretOp("readonly", st => st.get(p))); } catch { /* sin IndexedDB */ }
    return { present: session || remembered, remembered };
  }
};

const apiEngine = RastroApi.createEngine({
  get, set, locked, addLog, nowIso,
  fetch: (url, init) => fetch(url, init),
  getKey: p => secrets.get(p),
  hasPermission: origin => chrome.permissions.contains({ origins: [origin] }),
  keepAlive: () => chrome.runtime.getPlatformInfo(),
  scheduleResume: at => chrome.alarms?.create("rastro-api-resume", { when: Math.max(Date.now() + 30000, at) })
});
chrome.alarms?.onAlarm.addListener(a => { if (a.name === "rastro-api-resume" || a.name === "rastro-api-watch") apiEngine.resumeAll(); });
chrome.runtime.onStartup.addListener(() => apiEngine.resumeAll());
// Vigilancia mientras haya consultas abiertas: si el service worker se detuvo, se reanudan desde el último cursor guardado.
chrome.alarms?.create("rastro-api-watch", { periodInMinutes: 1 });
apiEngine.resumeAll();

const fromExtensionPage = sender => typeof sender?.url === "string" && sender.url.startsWith(chrome.runtime.getURL(""));
function publicCapture(c) {
  if (!c) return c;
  const { job, ...rest } = c;
  if (!job) return rest;
  const { used, cursor, ...j } = job;
  return { ...rest, job: { ...j, cursorsUsed: (used || []).length, hasCursor: !!cursor } };
}
function ensureTarget(owner) {
  return locked(async () => {
    const { targets = {} } = await get("targets");
    const id = owner.toLowerCase();
    if (!targets[id]) { targets[id] = { username: owner, profileUrl: `https://x.com/${owner}/` }; await set({ targets }); }
  });
}

chrome.runtime.onInstalled.addListener(async () => {
  // Las pestañas de X abiertas antes de instalar/actualizar no tienen el script: se inyecta ahora.
  await locked(async () => {
    const { session, captures = {} } = await get(["session","captures"]);
    if (session && !session.token) {
      const cap = captures[capKey(session.owner,session.relation)];
      if (cap) cap.status = "paused";
      await set({captures,session:null});
    }
  });
  const tabs = await chrome.tabs.query({ url: ["https://x.com/*", "https://twitter.com/*"] });
  for (const t of tabs) chrome.scripting.executeScript({ target: { tabId: t.id }, files: ["content.js"] }).catch(() => {});
});


chrome.tabs.onRemoved.addListener(tabId => locked(async () => {
  const {session, captures = {}} = await get(["session", "captures"]);
  const flowKey = "expand_"+tabId;
  if ((await get(flowKey))[flowKey]) await chrome.storage.local.remove(flowKey);
  if (session?.tabId !== tabId) return;
  const cap = captures[capKey(session.owner, session.relation)];
  if (cap) cap.status = "paused";
  await set({session:null, captures});
  await addLog("pausa_por_cierre", {owner:session.owner, relation:session.relation});
}));

/* ---------- Atajos de teclado ---------- */
chrome.commands.onCommand.addListener(async command => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !/^https:\/\/(?:x|twitter)\.com\//.test(tab.url || "")) return;
  const type = command === "capture-visible" ? "SHORTCUT_CAPTURE" : command === "toggle-panel" ? "TOGGLE_PANEL" : null;
  if (!type) return;
  try { await chrome.tabs.sendMessage(tab.id, { type }); }
  catch {
    // Pestaña sin script (abierta antes de instalar): se inyecta y se repite.
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] }).catch(() => {});
    setTimeout(() => chrome.tabs.sendMessage(tab.id, { type }).catch(() => {}), 300);
  }
});

/* ---------- Mensajería ---------- */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return;
  const handler = Object.hasOwn(HANDLERS, message.type) && HANDLERS[message.type];
  if (!handler) { sendResponse({ ok: false, error: "Solicitud desconocida" }); return; }
  (UNLOCKED.has(message.type) ? Promise.resolve().then(() => handler(message, sender)) : locked(() => handler(message, sender)))
    .then(result => sendResponse({ ok: true, ...(result || {}) }))
    .catch(error => sendResponse({ ok: false, error: error?.message || "Error interno" }));
  return true;
});

// Estas acciones gestionan su propia exclusión mutua (el motor bloquea solo al escribir cada página).
const UNLOCKED = new Set(["API_STATUS", "API_SET_KEY", "API_CLEAR_KEY", "API_START", "API_PAUSE", "IMPORT_LIST"]);

const HANDLERS = {
  async API_STATUS(msg, sender) {
    if (!fromExtensionPage(sender)) throw new Error("Solo disponible desde las páginas de la extensión.");
    const { captures = {}, targets = {} } = await get(["captures", "targets"]);
    const owner = msg.owner ? String(msg.owner).toLowerCase() : "";
    const list = {};
    for (const [k, c] of Object.entries(captures)) if (!owner || c.owner.toLowerCase() === owner) list[k] = publicCapture(c);
    const providers = [];
    for (const p of Object.values(RastroApi.PROVIDERS)) providers.push({ id: p.id, label: p.label, host: p.host, origin: p.origin, enabled: !!p.enabled, pricePer1k: p.pricePer1k, pageSize: p.pageSize,
      key: p.enabled ? await secrets.status(p.id) : { present: false }, permission: p.enabled ? await chrome.permissions.contains({ origins: [p.origin] }) : false });
    return { captures: list, providers, target: owner ? targets[owner] || null : null, targets: Object.values(targets).map(t => t.username).filter(Boolean), running: [...apiEngine.running.keys()] };
  },

  async API_SET_KEY(msg, sender) {
    if (!fromExtensionPage(sender)) throw new Error("Solo disponible desde las páginas de la extensión.");
    const p = RastroApi.providerOf(msg.provider); if (!p) throw new Error("Proveedor no disponible.");
    const key = String(msg.key || "").trim();
    if (!/^[\x21-\x7e]{8,256}$/.test(key)) throw new Error("La clave no tiene un formato válido.");
    await secrets.set(p.id, key, !!msg.remember);
    await addLog("api_clave", { proveedor: p.label, accion: msg.remember ? "guardada en este navegador" : "solo en esta sesión" });
    return { key: await secrets.status(p.id) };
  },

  async API_CLEAR_KEY(msg, sender) {
    if (!fromExtensionPage(sender)) throw new Error("Solo disponible desde las páginas de la extensión.");
    const p = RastroApi.providerOf(msg.provider); if (!p) throw new Error("Proveedor no disponible.");
    await secrets.clear(p.id);
    await addLog("api_clave", { proveedor: p.label, accion: "eliminada" });
    return {};
  },

  async API_START(msg, sender) {
    if (!fromExtensionPage(sender)) throw new Error("Solo disponible desde las páginas de la extensión.");
    const owner = validOwner(msg.owner);
    const lists = msg.mode === "both" ? ["followers", "following"] : [validRelation(msg.mode)];
    const p = RastroApi.providerOf(msg.provider); if (!p) throw new Error("Proveedor no disponible.");
    if (!(await chrome.permissions.contains({ origins: [p.origin] }))) throw new Error(`Concede primero el permiso para ${p.host}.`);
    if (!(await secrets.get(p.id))) throw new Error("Introduce la clave del proveedor.");
    await ensureTarget(owner);
    return apiEngine.start({ owner, lists, provider: p.id, limits: msg.limits, restart: !!msg.restart });
  },

  async API_PAUSE(msg, sender) {
    if (!fromExtensionPage(sender)) throw new Error("Solo disponible desde las páginas de la extensión.");
    const keys = (Array.isArray(msg.keys) ? msg.keys : []).map(String).filter(k => /\|(followers|following)\|[a-z]+$/.test(k));
    await apiEngine.pause(keys);
    return {};
  },

  async IMPORT_LIST(msg, sender) {
    if (!fromExtensionPage(sender)) throw new Error("Solo disponible desde las páginas de la extensión.");
    const owner = validOwner(msg.owner), relation = validRelation(msg.relation);
    if (!Array.isArray(msg.rows) || !msg.rows.length) throw new Error("La lista está vacía.");
    if (msg.rows.length > 200000) throw new Error("La lista supera 200 000 filas. Divídela en varios archivos.");
    await ensureTarget(owner);
    const rows = msg.rows.map(r => ({ username: r?.username, xid: r?.xid, displayName: r?.displayName }));
    const r = await apiEngine.importList({ owner, relation, providerLabel: msg.providerLabel, rows, fileName: msg.fileName, sha256: msg.sha256, columns: msg.columns });
    return { added: r.added, duplicates: r.duplicates, invalid: r.invalid, count: r.count };
  },

  async EXPAND(msg,sender) {
    const owner = validOwner(msg.owner);
    const lists = msg.mode === "both" ? ["followers","following"] : [validRelation(msg.mode)];
    if (!sender.tab || sender.url?.split(/[?#]/)[0] !== chrome.runtime.getURL("graph.html")) throw new Error("Abre esta acción desde el grafo.");
    const tab = await chrome.tabs.create({url:"about:blank",active:false});
    const flow = {owner,lists,step:0,graphTab:sender.tab.id};
    const key = "expand_"+tab.id;
    await set({[key]:flow});
    await chrome.tabs.update(tab.id,{url:`https://x.com/${owner}/${lists[0]}`,active:true});
    return {};
  },

  async ADVANCE(msg,sender) {
    const key = "expand_"+sender.tab.id;
    const flow = (await get(key))[key];
    if (!flow || flow.owner.toLowerCase() !== msg.owner.toLowerCase() || flow.lists[flow.step] !== msg.relation) throw new Error("El recorrido ha cambiado.");
    const {captures={}} = await get("captures");
    if (captures[capKey(msg.owner,msg.relation)]?.status !== "completed") throw new Error("Finaliza primero la captura.");
    if (flow.step+1 < flow.lists.length) {
      const next = {...flow,step:flow.step+1};
      await set({[key]:next});
      try { await chrome.tabs.update(sender.tab.id,{url:`https://x.com/${flow.owner}/${next.lists[next.step]}`}); }
      catch (error) { await set({[key]:flow}); throw error; }
    } else {
      const graph = await chrome.tabs.get(flow.graphTab).catch(()=>null);
      const url = chrome.runtime.getURL("graph.html");
      if (graph?.url?.split(/[?#]/)[0] === url) {
        await chrome.tabs.update(graph.id,{active:true,url:url+"#focus="+encodeURIComponent(flow.owner)});
        await chrome.windows.update(graph.windowId,{focused:true});
      } else await chrome.tabs.create({url:url+"#focus="+encodeURIComponent(flow.owner)});
      await chrome.storage.local.remove(key);
    }
    return {};
  },

  async DELETE_CASE() {
    const preferences = new Set(["settings","ui_auto","ui_hidden"]);
    await chrome.storage.local.remove((await allKeys()).filter(k=>!preferences.has(k)));
    seenCache.clear(); logState=null; apiEngine.reset();
    avatarGeneration++; avatarQueue.length=0; avatarPending.clear();
    return {};
  },

  async GET_STATUS(msg, sender) {
    const { session = null, captures = {}, case_meta = {}, targets = {} } = await get(["session", "captures", "case_meta", "targets"]);
    if (sender.tab && msg.owner !== undefined) {
      const id = String(msg.owner).toLowerCase();
      const relevant = {};
      for (const [key, c] of Object.entries(captures)) if (c.owner.toLowerCase() === id) relevant[key] = publicCapture(c);
      const key = "expand_"+sender.tab.id;
      const flow = (await get(key))[key];
      return {tabId: sender.tab.id, flow, session, captures: relevant,
        targets: Object.hasOwn(targets,id) ? {[id]:targets[id]} : {}, caseMeta:{caseRef:case_meta.caseRef}};
    }
    return { tabId: sender.tab?.id, session, captures, caseMeta: case_meta, targets, settings: await getSettings(), version: VERSION };
  },

  async SAVE_PROFILE(msg) {
    const owner = validOwner(msg.owner), id = owner.toLowerCase();
    const { targets = {} } = await get("targets");
    const observedAt = nowIso();
    targets[id] = { ...sanitizeTarget(msg.target, owner, targets[id]), observedAt };
    await set({ targets });
    await addLog("ficha_perfil", {owner, url: msg.url, fecha: observedAt});
    if ((await getSettings()).preserveAvatars) queueAvatars([targets[id]]);
    return {};
  },

  async START_SESSION(msg, sender) {
    const owner = validOwner(msg.owner), relation = validRelation(msg.relation);
    const key = capKey(owner, relation);
    const { captures = {}, targets = {} } = await get(["captures", "targets"]);
    const existing = captures[key];
    if (msg.replace && existing) await removeCapture(owner, relation, captures);
    const settings = await getSettings();
    const fresh = msg.replace || !existing;
    const base = fresh ? { count: 0, blocks: 0, nextChunk: 0, startedAt: nowIso() } : existing;
    captures[key] = { ...base, owner, relation, status: "collecting", finishedAt: undefined, profileUrl: `https://x.com/${owner}/`, maxRecords: settings.maxRecords, resumedAt: fresh ? undefined : nowIso(), updatedAt: nowIso(), note: undefined };
    const tk = owner.toLowerCase();
    if (msg.target) targets[tk] = { ...(targets[tk] || {}), ...sanitizeTarget(msg.target, owner, targets[tk]), observedAt: nowIso() };
    else targets[tk] = targets[tk] || { username: owner, profileUrl: `https://x.com/${owner}/` };
    // Solo una captura activa a la vez: las demás quedan en pausa.
    for (const [k, c] of Object.entries(captures)) if (k !== key && c.status === "collecting" && (c.source || "web") === "web") c.status = "paused";
    if (settings.preserveAvatars && targets[tk]?.avatarUrl) queueAvatars([{ username: owner, avatarUrl: targets[tk].avatarUrl }], true);
    const session = { owner, relation, tabId: sender.tab.id, token: crypto.randomUUID(), startedAt: nowIso() };
    await set({ captures, targets, session });
    await addLog(fresh ? "inicio_captura" : "reanudar_captura", { owner, relation, url: String(msg.url || ""), declared: targets[tk]?.[relation === "followers" ? "followersDeclared" : "followingDeclared"] ?? null, acumulados: captures[key].count });
    return { session, capture: captures[key] };
  },

  async APPEND(msg, sender) {
    const owner = validOwner(msg.owner), relation = validRelation(msg.relation);
    const { session, captures = {} } = await get(["session", "captures"]);
    const key = capKey(owner, relation);
    const state = captures[key];
    if (!session || !state || !ownsSession(session, msg, sender) || session.owner.toLowerCase() !== owner.toLowerCase() || session.relation !== relation) {
      throw new Error(`No hay una captura abierta para @${owner} · ${relLabel(relation)}. Pulsa «Iniciar captura».`);
    }
    if (!Array.isArray(msg.rows)) throw new Error("Lote no válido");
    const seen = await getSeen(key, state);
    const fresh = [];
    let limitHit = false;
    for (const row of msg.rows) {
      const username = String(row?.username || "").trim();
      const lower = username.toLowerCase();
      if (!/^[A-Za-z0-9_]{1,15}$/.test(username) || seen.has(lower) || lower === owner.toLowerCase()) continue;
      if (state.count + fresh.length >= state.maxRecords) { limitHit = true; break; }
      seen.add(lower);
      fresh.push({
        username, owner, relation,
        displayName: String(row.displayName || "").slice(0, 150),
        verified: !!row.verified,
        avatarUrl: String(row.avatarUrl || "").slice(0, 2000),
        profileUrl: `https://x.com/${username}/`,
        sourceUrl: msg.url, capturedAt: nowIso(), position: state.count + fresh.length + 1
      });
    }
    const duplicates = msg.rows.length - fresh.length;
    if (fresh.length) {
      const dataKey = chunkKey(key, state.nextChunk || 0);
      Object.assign(state, { count: state.count + fresh.length, nextChunk: (state.nextChunk || 0) + 1, blocks: (state.blocks || 0) + 1, updatedAt: nowIso() });
      if (state.count >= state.maxRecords) state.note = `Límite preventivo de ${state.maxRecords.toLocaleString("es-ES")} perfiles alcanzado.`;
      try { await set({ [dataKey]: fresh, captures }); }
      catch (e) { for (const r of fresh) seen.delete(r.username.toLowerCase()); throw e; }
      await addLog("bloque", { owner, relation, nuevos: fresh.length, duplicados: duplicates, total: state.count, modo: msg.auto ? "auto" : "manual" });
      if ((await getSettings()).preserveAvatars) queueAvatars(fresh);
    }
    return { added: fresh.length, duplicates, count: state.count, limitReached: limitHit || state.count >= state.maxRecords };
  },

  async FINISH_SESSION(msg, sender) {
    const { session, captures = {} } = await get(["session", "captures"]);
    if (!session || !ownsSession(session, msg, sender)) throw new Error("La sesión ha cambiado. Abre la lista activa para finalizar.");
    const key = capKey(session.owner, session.relation);
    if (captures[key]) Object.assign(captures[key], { status: "completed", finishedAt: nowIso() });
    await set({ captures, session: null });
    await addLog("fin_captura", { owner: session.owner, relation: session.relation, total: captures[key]?.count || 0 });
    return { finished: true, capture: captures[key] };
  },

  async DELETE_CAPTURE(msg) {
    const owner = validOwner(msg.owner), relation = validRelation(msg.relation);
    const provider = msg.provider ? String(msg.provider) : "";
    if (provider && !/^[a-z]{2,20}$/.test(provider)) throw new Error("Fuente no válida");
    const { captures = {}, session, targets = {} } = await get(["captures", "session", "targets"]);
    const key = provider ? RastroApi.sourceKey(owner, relation, provider) : capKey(owner, relation);
    const total = captures[key]?.count || 0;
    if (provider) {
      const keys = (await allKeys()).filter(k => k.startsWith(`rows_${key}_`));
      if (keys.length) await chrome.storage.local.remove(keys);
      delete captures[key]; apiEngine.forget(key);
      await set({ captures });
      await addLog("borrar_captura", { owner, relation, fuente: provider, total });
      return {};
    }
    await removeCapture(owner, relation, captures);
    const stillHas = Object.values(captures).some(c => c.owner.toLowerCase() === owner.toLowerCase());
    if (!stillHas && !targets[owner.toLowerCase()]?.observedAt) delete targets[owner.toLowerCase()];
    const out = { captures, targets };
    if (session && session.owner.toLowerCase() === owner.toLowerCase() && session.relation === relation) out.session = null;
    await set(out);
    await addLog("borrar_captura", { owner, relation, total });
    return {};
  },

  async CLEAR_ALL(msg) {
    const keep = k => k === "settings" || (msg.keepLog && (k === "log_meta" || k.startsWith("logc_") || k === "log")) || (msg.keepCase && k === "case_meta");
    await chrome.storage.local.remove((await allKeys()).filter(k => !keep(k)));
    seenCache.clear(); apiEngine.reset();
    avatarGeneration++; avatarQueue.length = 0; avatarPending.clear();
    if (!msg.keepLog) logState = null;
    await addLog("borrado_total", { detail: "Datos locales eliminados por el usuario." });
    return {};
  },

  async SET_CASE(msg) {
    const { case_meta = {} } = await get("case_meta");
    const meta = { ...case_meta };
    for (const f of ["caseRef", "investigator", "unit", "notes"]) if (f in (msg.meta || {})) meta[f] = String(msg.meta[f] || "").slice(0, 500);
    meta.createdAt = meta.createdAt || nowIso();
    meta.updatedAt = nowIso();
    await set({ case_meta: meta });
    if (["caseRef", "investigator", "unit"].some(f => (case_meta[f] || "") !== (meta[f] || ""))) await addLog("datos_caso", { caseRef: meta.caseRef, investigator: meta.investigator, unit: meta.unit });
    return { caseMeta: meta };
  },

  async SET_SETTINGS(msg) {
    const settings = { ...(await getSettings()), ...(msg.settings || {}) };
    settings.maxRecords = Math.max(100, Math.min(100000, Number(settings.maxRecords) || DEFAULT_SETTINGS.maxRecords));
    settings.preserveAvatars = !!settings.preserveAvatars;
    await set({ settings });
    // El nuevo límite se aplica también a las capturas existentes.
    const { captures = {} } = await get("captures");
    for (const c of Object.values(captures)) { c.maxRecords = settings.maxRecords; if (c.count < c.maxRecords) delete c.note; }
    await set({ captures });
    return { settings };
  },

  async SET_NOTE(msg) {
    const { notes = {} } = await get("notes");
    const users = (Array.isArray(msg.usernames) ? msg.usernames : [msg.username]).map(u => String(u || "").toLowerCase()).filter(u => /^[a-z0-9_]{1,15}$/.test(u));
    for (const u of users) {
      const cur = { ...(notes[u] || {}) };
      if ("tag" in msg) cur.tag = String(msg.tag || "");
      if ("note" in msg) cur.note = String(msg.note || "").slice(0, 4000);
      cur.updatedAt = nowIso();
      if (!cur.tag && !cur.note) delete notes[u]; else notes[u] = cur;
    }
    await set({ notes });
    await addLog("anotacion", { perfiles: users.length > 5 ? `${users.slice(0, 5).join(", ")}… (+${users.length - 5})` : users.join(", "), tag: msg.tag, note: "note" in msg ? "(editada)" : undefined });
    return { notes };
  },

  async LOG(msg) { await addLog(String(msg.action || "evento").slice(0, 60), msg.detail && typeof msg.detail === "object" ? msg.detail : {}); return {}; },

  async IMPORT_CASE(msg) {
    const data = msg.data;
    if (!data || data.format !== "rastro-x-relations-case") throw new Error("El archivo no es un caso de RASTRO X-RELATIONS.");
    const { captures = {}, targets = {}, notes = {} } = await get(["captures", "targets", "notes"]);
    const settings = await getSettings();
    const chunks = {};
    const seenByList = new Map();
    let imported = 0;
    const extended = [];
    for (const cap of data.captures || []) {
      const owner = validOwner(cap.owner), relation = validRelation(cap.relation);
      const source = cap.source === "api" || cap.source === "csv" ? cap.source : "web";
      if (source !== "web") {
        const provider = source === "csv" ? "csv" : String(cap.provider || "");
        if (!/^[a-z]{2,20}$/.test(provider)) continue;
        extended.push({ owner, relation, source, provider, cap });
        continue;
      }
      const key = capKey(owner, relation);
      const state = captures[key] || { owner, relation, count: 0, blocks: 0, nextChunk: 0, status: cap.status || "completed", startedAt: cap.startedAt, finishedAt: cap.finishedAt, profileUrl: `https://x.com/${owner}/`, maxRecords: settings.maxRecords };
      if (!captures[key] && state.status === "collecting") state.status = "paused";
      const seen = seenByList.get(key) || new Set(await getSeen(key, state));
      seenByList.set(key, seen);
      const rows = [];
      for (const r of cap.rows || []) {
        const u = String(r?.username || "").trim(), l = u.toLowerCase();
        if (!/^[A-Za-z0-9_]{1,15}$/.test(u) || seen.has(l) || l === owner.toLowerCase()) continue;
        seen.add(l);
        const xid = RastroApi.normXid(r.xid);
        rows.push({
          username: u, owner, relation, ...(xid ? { xid } : {}),
          displayName: String(r.displayName || "").slice(0, 150), verified: !!r.verified,
          avatarUrl: String(r.avatarUrl || "").slice(0, 2000), profileUrl: `https://x.com/${u}/`,
          sourceUrl: String(r.sourceUrl || ""), capturedAt: String(r.capturedAt || ""), position: Number(r.position) || state.count + rows.length + 1, imported: true
        });
      }
      for (let i = 0; i < rows.length; i += 500) {
        chunks[chunkKey(key, state.nextChunk)] = rows.slice(i, i + 500);
        state.nextChunk += 1; state.blocks += 1;
      }
      state.count += rows.length;
      imported += rows.length;
      captures[key] = state;
    }
    for (const [k, t] of Object.entries(data.targets || {})) { const lk = k.toLowerCase(); if (/^[a-z0-9_]{1,15}$/.test(lk) && t && typeof t === "object") targets[lk] = { ...sanitizeTarget(t, lk), observedAt: String(t.observedAt || ""), ...(Object.hasOwn(targets,lk) ? targets[lk] : {}) }; }
    for (const [k, n] of Object.entries(data.notes || {})) { const lk = k.toLowerCase(); if (/^[a-z0-9_]{1,15}$/.test(lk) && !notes[lk] && n && typeof n === "object") notes[lk] = { tag: String(n.tag || ""), note: String(n.note || "").slice(0, 4000), updatedAt: n.updatedAt }; }
    const out = { ...chunks, captures, targets, notes };
    if (data.caseMeta && !(await get("case_meta")).case_meta?.caseRef) out.case_meta = data.caseMeta;
    if (Array.isArray(data.avatars)) for (const [u, d] of data.avatars) if (/^[A-Za-z0-9_]{1,15}$/.test(String(u)) && typeof d === "string" && /^data:image\/(png|jpe?g|webp|gif);base64,/.test(d) && /^[A-Za-z0-9+/]+=*$/.test(d.slice(d.indexOf(",")+1)) && d.length < 400000) out[`av_${String(u).toLowerCase()}`] = d;
    await set(out);
    for (const key of seenByList.keys()) seenCache.delete(key);
    imported += await importExtended(extended);
    await addLog("importar_caso", { fichero: String(msg.fileName || ""), registros: imported, sha256: String(msg.sha256 || ""), origen: data.caseMeta?.caseRef || "" });
    return { imported };
  },

  async OPEN_PAGE(msg) {
    const page = ["graph.html", "results.html", "api.html"].includes(msg.page) ? msg.page : "graph.html";
    const url = chrome.runtime.getURL(page) + (typeof msg.hash === "string" ? "#" + msg.hash.slice(0, 200) : "");
    if (page === "api.html") await chrome.windows.create({ url, type: "popup", width: 640, height: 820 }).catch(() => chrome.tabs.create({ url }));
    else await chrome.tabs.create({ url });
    return {};
  },

  async PRESERVE_AVATARS(msg) {
    const list = Array.isArray(msg.rows) ? msg.rows : [];
    queueAvatars(list);
    return { queued: list.length };
  }
};

// Listas ampliadas de un caso importado: misma lógica de incorporación que el conector (deduplicación por ID y @usuario).
// Las consultas abiertas llegan en pausa; su cursor no se traslada.
async function importExtended(list) {
  let n = 0;
  for (const { owner, relation, source, provider, cap } of list) {
    const key = RastroApi.sourceKey(owner, relation, provider);
    const label = source === "csv" ? "Lista CSV" : (RastroApi.PROVIDERS[provider]?.label || String(cap.providerLabel || provider).slice(0, 60));
    const rows = (cap.rows || []).map(r => ({ username: r?.username, xid: r?.xid, displayName: r?.displayName, verified: r?.verified, avatarUrl: r?.avatarUrl, sourceUrl: r?.sourceUrl, capturedAt: String(r?.capturedAt || ""), page: Number(r?.page) || undefined, provider: String(r?.provider || label).slice(0, 60) }));
    const job = cap.job && typeof cap.job === "object" ? { pages: Number(cap.job.pages) || 0, returned: Number(cap.job.returned) || 0, exhausted: !!cap.job.exhausted, limits: cap.job.limits, imported: true, cursor: "", used: [] } : undefined;
    const init = { owner, relation, source, provider, providerLabel: label, profileUrl: `https://x.com/${owner}/`, status: cap.status === "completed" ? "completed" : "paused", reasonCode: String(cap.reasonCode || ""), reason: String(cap.reason || "").slice(0, 400), startedAt: cap.startedAt, finishedAt: cap.finishedAt, imports: Array.isArray(cap.imports) ? cap.imports.slice(-200) : undefined, job };
    // Se ejecuta dentro del bloqueo de IMPORT_CASE: escritura directa sin volver a bloquear.
    const r = await apiEngine.ingest(key, init, rows, c => { if (c.status === "collecting") { c.status = "paused"; c.reasonCode = "interrupted"; c.reason = RastroApi.REASONS.interrupted; } }, { unlocked: true });
    n += r.added;
  }
  return n;
}

async function removeCapture(owner, relation, captures) {
  const key = capKey(owner, relation);
  const keys = (await allKeys()).filter(k => k.startsWith(`rows_${key}_`) || k === `seen_${key}`);
  if (keys.length) await chrome.storage.local.remove(keys);
  seenCache.delete(key);
  delete captures[key];
}

function sanitizeTarget(t, owner, prev = {}) {
  const num = v => (v !== null && v !== "" && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null);
  const keep = (v, old) => (v === null || v === "" ? (old ?? v) : v);   // no pisar datos buenos con lecturas vacías
  return {
    username: owner,
    displayName: keep(String(t.displayName || "").slice(0, 150), prev.displayName),
    avatarUrl: keep(String(t.avatarUrl || "").slice(0, 2000), prev.avatarUrl),
    bio: keep(String(t.bio || "").slice(0, 1000), prev.bio),
    followersDeclared: keep(num(t.followersDeclared), prev.followersDeclared),
    followingDeclared: keep(num(t.followingDeclared), prev.followingDeclared),
    postsDeclared: keep(num(t.postsDeclared), prev.postsDeclared),
    location: keep(String(t.location || "").slice(0,250), prev.location),
    website: keep(String(t.website || "").slice(0,2000), prev.website),
    joined: keep(String(t.joined || "").slice(0,150), prev.joined),
    isPrivate: t.isPrivate ?? prev.isPrivate ?? null,
    verified: !!t.verified || !!prev.verified,
    profileUrl: `https://x.com/${owner}/`
  };
}

/* ---------- Preservación de fotos de perfil (las URL del CDN caducan) ---------- */
let avatarGeneration = 0;
const avatarQueue = [], avatarPending = new Set();
let avatarWorkers = 0;
function queueAvatars(rows, priority = false) {
  for (const r of rows) {
    const u = String(r?.username || "").toLowerCase();
    if (!u || avatarPending.has(u) || !/^https:\/\/pbs\.twimg\.com\//.test(r.avatarUrl || "")) continue;
    avatarPending.add(u);
    avatarQueue[priority ? "unshift" : "push"]({ username: u, url: r.avatarUrl });
  }
  while (avatarWorkers < 4 && avatarQueue.length) { avatarWorkers += 1; avatarWorker().finally(() => { avatarWorkers -= 1; }); }
}
async function avatarWorker() {
  while (avatarQueue.length) {
    const generation = avatarGeneration;
    const batch = avatarQueue.splice(0, 8);
    const have = await get(batch.map(b => `av_${b.username}`));
    const out = {};
    for (const { username, url } of batch) {
      const key = `av_${username}`;
      if (have[key]) { avatarPending.delete(username); continue; }
      try {
        const res = await fetch(url, { credentials: "omit" });
        if (!res.ok) continue;
        const blob = await res.blob();
        if (!blob.type.startsWith("image/") || blob.size > 250000) continue;
        const buf = new Uint8Array(await blob.arrayBuffer());
        let bin = ""; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
        out[key] = `data:${blob.type};base64,${btoa(bin)}`;
      } catch { /* URL caducada o sin red: se ignora */ }
      finally { avatarPending.delete(username); }
      await new Promise(r => setTimeout(r, 60));
    }
    // Escritura agrupada: menos eventos de cambio para la tabla y el grafo.
    if (Object.keys(out).length) await locked(async () => {
      if (generation === avatarGeneration) await set(out);
    });
  }
}

function ownsSession(session, msg, sender) {
  return !!session.token && session.token === msg.token && session.tabId === sender.tab?.id;
}

function validRelation(v) { if (v !== "followers" && v !== "following") throw new Error("Tipo de lista no válido"); return v; }
function validOwner(v) { const s = String(v || "").trim().replace(/^@/, ""); if (!/^[A-Za-z0-9_]{1,15}$/.test(s)) throw new Error("Perfil objetivo no válido"); return s; }
function relLabel(r) { return r === "followers" ? "Seguidores" : "Seguidos"; }
