/* RASTRO X-RELATIONS · ampliación de listas desde proveedores externos (sin backend propio)
 * Se carga en el service worker (importScripts) y en las pruebas de Node (require).
 * Las páginas extensión solo leen el estado; la clave nunca sale del service worker.
 *
 * Almacenamiento (chrome.storage.local, el mismo de las capturas web):
 *   captures["<owner>|<relation>|<provider>"]   estado de la lista ampliada + trabajo de paginación (job)
 *   rows_<owner>|<relation>|<provider>_<n>       un bloque por página recibida (o por importación CSV)
 * Cada página y su cursor de continuación se guardan en una única llamada a storage.set.
 */
(function (root) {
  "use strict";

  /* ---------- Validación ---------- */
  const USER_RE = /^[A-Za-z0-9_]{1,15}$/;
  function normUsername(v) {
    let s = String(v ?? "").trim();
    const url = s.match(/^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})(?:[/?#].*)?$/i);
    if (url) s = url[1];
    s = s.replace(/^@/, "");
    return USER_RE.test(s) ? s : "";
  }
  // El ID numérico de X se trata siempre como cadena: un Number pierde precisión por encima de 2^53.
  function normXid(v) {
    if (typeof v === "number") return Number.isSafeInteger(v) && v > 0 ? String(v) : "";
    if (typeof v === "bigint") return v > 0n ? v.toString() : "";
    const s = String(v ?? "").trim();
    return /^[1-9]\d{0,24}$/.test(s) ? s : "";
  }

  /* ---------- Proveedores ---------- */
  // Cada proveedor declara su dominio (permiso opcional), cómo construir la petición y cómo leer la respuesta.
  const PROVIDERS = {
    twitterapiio: {
      id: "twitterapiio",
      label: "TwitterAPI.io",
      host: "api.twitterapi.io",
      origin: "https://api.twitterapi.io/*",
      docs: ["https://docs.twitterapi.io/api-reference/endpoint/get_user_followers", "https://docs.twitterapi.io/api-reference/endpoint/get_user_followings"],
      enabled: true,
      pageSize: { min: 20, max: 200, def: 200 },
      // Tarifa publicada (consultada 2026-11): 1 crédito por cuenta con páginas de 200; 100 000 créditos = 1 USD.
      pricePer1k: 0.01,
      endpoint(relation) { return `https://api.twitterapi.io/twitter/user/${relation === "followers" ? "followers" : "followings"}`; },
      request({ relation, userName, cursor, pageSize, key }) {
        const url = new URL(this.endpoint(relation));
        url.searchParams.set("userName", userName);
        url.searchParams.set("cursor", cursor || "");
        url.searchParams.set("pageSize", String(pageSize));
        return {
          url: url.toString(),
          publicUrl: `${this.endpoint(relation)}?userName=${encodeURIComponent(userName)}`,
          init: { method: "GET", headers: { "X-API-Key": key, Accept: "application/json" }, credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", redirect: "error" }
        };
      },
      parse(json, relation) {
        if (!json || typeof json !== "object") return { error: "Respuesta no válida del proveedor." };
        if (json.status === "error" || (json.code !== undefined && json.code !== null && Number(json.code) !== 0)) return { error: String(json.msg || json.message || "El proveedor devolvió status=error.").slice(0, 300) };
        const list = json[relation === "followers" ? "followers" : "followings"];
        if (!Array.isArray(list)) return { error: "La respuesta no contiene la lista esperada." };
        return {
          users: list.map(u => ({
            xid: normXid(u?.id ?? u?.id_str ?? u?.rest_id),
            rawId: u?.id,
            username: u?.userName ?? u?.screen_name ?? u?.username,
            displayName: u?.name,
            avatarUrl: u?.profile_image_url_https ?? u?.profilePicture,
            verified: !!(u?.isBlueVerified || u?.verified),
            protected: u?.protected === true
          })),
          hasNext: json.has_next_page === true,
          nextCursor: typeof json.next_cursor === "string" ? json.next_cursor : (json.next_cursor == null ? "" : String(json.next_cursor))
        };
      },
      httpReason(status, body) {
        const msg = String(body?.message || body?.msg || body?.detail || body?.error || "").slice(0, 200);
        if (status === 401) return "Clave no válida (HTTP 401).";
        if (status === 402) return "Sin créditos suficientes en el proveedor (HTTP 402).";
        if (status === 403) return "Acceso denegado o clave ausente (HTTP 403).";
        if (status === 400) return `Parámetros rechazados (HTTP 400)${msg ? ": " + msg : ""}.`;
        if (status === 404) return "Recurso no encontrado (HTTP 404).";
        return `HTTP ${status}${msg ? ": " + msg : ""}.`;
      }
    },
    // Plantilla para un segundo proveedor. SocialData pagina por ID numérico y usa autenticación Bearer;
    // verificar su documentación vigente antes de habilitarlo y completar request/parse.
    socialdata: { id: "socialdata", label: "SocialData", host: "api.socialdata.tools", origin: "https://api.socialdata.tools/*", enabled: false }
  };
  const providerOf = id => (Object.hasOwn(PROVIDERS, id) && PROVIDERS[id].enabled ? PROVIDERS[id] : null);

  const REASONS = {
    exhausted: "Listado del proveedor agotado (has_next_page = false). No demuestra que se hayan obtenido todas las relaciones del perfil.",
    user: "Pausada por el usuario.",
    limit_pages: "Límite de páginas fijado alcanzado.",
    limit_accounts: "Límite de cuentas fijado alcanzado.",
    cursor_repeat: "El proveedor devolvió un cursor ya utilizado. Se detiene para evitar un bucle y consumo repetido.",
    no_cursor: "El proveedor indica más páginas pero no entrega cursor de continuación.",
    empty_pages: "Tres páginas seguidas sin cuentas.",
    rate_limit: "HTTP 429 repetido. Reanuda más tarde.",
    network: "Error de red o tiempo de espera agotado repetidamente.",
    server: "Error temporal del proveedor (5xx) repetido.",
    no_key: "No hay clave del proveedor disponible. Introdúcela en la ventana de ampliación.",
    permission: "Falta el permiso de acceso al dominio del proveedor.",
    bad_json: "La respuesta del proveedor no es JSON válido.",
    provider_error: "El proveedor respondió con un error.",
    http: "El proveedor rechazó la petición.",
    interrupted: "Consulta interrumpida (navegador o extensión reiniciados). Puede reanudarse."
  };

  function retryAfterMs(value, nowMs) {
    if (value == null || value === "") return null;
    const s = String(value).trim();
    if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
    const t = Date.parse(s);
    return Number.isFinite(t) ? Math.max(0, t - nowMs) : null;
  }

  async function shortHash(text) {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
    return [...new Uint8Array(buf)].slice(0, 8).map(b => b.toString(16).padStart(2, "0")).join("");
  }

  const sourceKey = (owner, relation, provider) => `${owner.toLowerCase()}|${relation}|${provider}`;
  const chunkKey = (key, n) => `rows_${key}_${String(n).padStart(5, "0")}`;

  /* ---------- Motor ---------- */
  function createEngine(d) {
    const nowIso = d.nowIso || (() => new Date().toISOString());
    const nowMs = d.nowMs || (() => Date.now());
    const sleep = d.sleep || (ms => new Promise(r => setTimeout(r, ms)));
    const keepAlive = d.keepAlive || (async () => {});
    const scheduleResume = d.scheduleResume || (async () => {});
    const seenCache = new Map();
    const running = new Map();          // proveedor → promesa del bucle
    const lastRequest = new Map();      // proveedor → ms de la última petición

    async function seenFor(key, cap) {
      let s = seenCache.get(key);
      if (s) return s;
      s = { ids: new Set(), users: new Map() };
      const keys = Array.from({ length: cap?.nextChunk || 0 }, (_, i) => chunkKey(key, i));
      const blocks = keys.length ? await d.get(keys) : {};
      for (const rows of Object.values(blocks)) for (const r of rows || []) addSeen(s, r);
      seenCache.set(key, s);
      return s;
    }
    function addSeen(s, r) {
      const u = String(r.username || "").toLowerCase(), x = normXid(r.xid);
      if (x) s.ids.add(x);
      if (u && (!s.users.has(u) || x)) s.users.set(u, x || s.users.get(u) || "");
    }
    // Duplicado: mismo ID; o mismo @usuario cuando alguna de las dos observaciones carece de ID.
    // Mismo @usuario con IDs distintos se conserva (cuenta renombrada o reasignada).
    function isDup(s, u, x) {
      if (x && s.ids.has(x)) return true;
      if (!s.users.has(u)) return false;
      const prev = s.users.get(u);
      return !x || !prev;
    }

    // Lógica única de incorporación (conector API e importación CSV).
    async function ingest(key, init, rows, update, opts = {}) {
      const run = opts.unlocked ? (fn => fn()) : d.locked;
      return run(async () => {
        const { captures = {} } = await d.get("captures");
        let cap = captures[key];
        if (!cap) { if (!init) throw new Error("La lista ampliada ya no existe."); cap = captures[key] = { count: 0, blocks: 0, nextChunk: 0, startedAt: nowIso(), ...init }; }
        const seen = await seenFor(key, cap);
        const ownerL = cap.owner.toLowerCase();
        const fresh = [], local = { ids: new Set(), users: new Map() };
        let duplicates = 0, invalid = 0;
        for (const raw of rows) {
          const username = normUsername(raw.username), xid = normXid(raw.xid);
          if (!username) { invalid++; continue; }
          const lower = username.toLowerCase();
          if (lower === ownerL || isDup(seen, lower, xid) || isDup(local, lower, xid)) { duplicates++; continue; }
          const row = {
            username, xid, owner: cap.owner, relation: cap.relation, source: cap.source, provider: raw.provider || cap.providerLabel,
            displayName: String(raw.displayName || "").slice(0, 150), verified: !!raw.verified,
            avatarUrl: /^https:\/\//.test(raw.avatarUrl || "") ? String(raw.avatarUrl).slice(0, 2000) : "",
            profileUrl: `https://x.com/${username}/`, sourceUrl: String(raw.sourceUrl || "").slice(0, 500),
            capturedAt: raw.capturedAt || nowIso(), position: cap.count + fresh.length + 1
          };
          if (raw.page) row.page = raw.page;
          if (raw.protected) row.protected = true;
          addSeen(local, row);
          fresh.push(row);
        }
        const out = { captures };
        if (fresh.length) {
          out[chunkKey(key, cap.nextChunk || 0)] = fresh;
          cap.nextChunk = (cap.nextChunk || 0) + 1; cap.blocks = (cap.blocks || 0) + 1; cap.count += fresh.length;
        }
        cap.updatedAt = nowIso();
        if (update) update(cap, { added: fresh.length, duplicates, invalid });
        await d.set(out);              // página + cursor + contadores en una sola escritura
        for (const r of fresh) addSeen(seen, r);
        return { added: fresh.length, duplicates, invalid, count: cap.count, capture: cap };
      });
    }

    async function readCap(key) { const { captures = {} } = await d.get("captures"); return captures[key] || null; }
    async function patch(key, fn) {
      return d.locked(async () => {
        const { captures = {} } = await d.get("captures");
        const cap = captures[key]; if (!cap) return null;
        fn(cap); cap.updatedAt = nowIso();
        await d.set({ captures });
        return cap;
      });
    }
    const stopWith = (key, code, extra = "", status = "paused") => patch(key, c => {
      c.status = status; c.reasonCode = code; c.reason = REASONS[code] + (extra ? " " + extra : "");
      if (c.job) c.job.retryAt = null;
    }).then(async c => { if (c) await d.addLog("api_pausa", { owner: c.owner, relation: c.relation, proveedor: c.providerLabel, motivo: code, cuentas: c.job?.returned, paginas: c.job?.pages }); return c; });

    function clampLimits(l = {}, prev = {}) {
      const int = (v, def, min, max) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= min ? Math.min(max, n) : def; };
      return { maxPages: int(l.maxPages, prev.maxPages ?? 10, 1, 100000), maxAccounts: int(l.maxAccounts, prev.maxAccounts ?? 2000, 1, 10000000), pageSize: int(l.pageSize, prev.pageSize ?? 200, 20, 200) };
    }

    async function start({ owner, lists, provider, limits, restart = false }) {
      const prov = providerOf(provider);
      if (!prov) throw new Error("Proveedor no disponible.");
      const keys = [];
      await d.locked(async () => {
        const { captures = {} } = await d.get("captures");
        for (const relation of lists) {
          const key = sourceKey(owner, relation, prov.id);
          const prev = captures[key];
          const lim = clampLimits(limits, prev?.job?.limits);
          const fromScratch = !prev?.job || restart || prev.status === "completed";
          const job = fromScratch
            ? { cursor: "", used: [], pages: 0, returned: 0, emptyStreak: 0, attempts: 0, retryAt: null, rateLimited: 0, intervalMs: prev?.job?.intervalMs || 1100, exhausted: false, runs: (prev?.job?.runs || 0) + 1, runStartedAt: nowIso() }
            : { ...prev.job, attempts: 0, retryAt: null };
          job.limits = lim;
          // Los límites cuentan para esta consulta; al reanudar se amplían respecto a lo ya consumido.
          if (!fromScratch && (job.pages >= lim.maxPages || job.returned >= lim.maxAccounts)) {
            if (job.pages >= lim.maxPages) lim.maxPages = job.pages + Math.max(1, Number(limits?.maxPages) || 1);
            if (job.returned >= lim.maxAccounts) lim.maxAccounts = job.returned + Math.max(1, Number(limits?.maxAccounts) || 1);
          }
          job.queuedAt = nowIso() + "#" + relation;
          captures[key] = {
            ...(prev || { count: 0, blocks: 0, nextChunk: 0, startedAt: nowIso() }),
            owner: prev?.owner || owner, relation, source: "api", provider: prov.id, providerLabel: prov.label,
            profileUrl: `https://x.com/${owner}/`, status: "collecting", reason: "", reasonCode: "", finishedAt: undefined, job, updatedAt: nowIso()
          };
          keys.push(key);
          await d.addLog(fromScratch ? "api_inicio" : "api_reanudar", { owner, relation, proveedor: prov.label, destino: prov.host, maxPaginas: lim.maxPages, maxCuentas: lim.maxAccounts, cursorPrevio: fromScratch ? "no" : "sí" });
        }
        await d.set({ captures });
      });
      kick(prov.id);
      return { keys };
    }

    async function pause(keys) {
      for (const key of keys) {
        const c = await readCap(key);
        if (c?.status === "collecting") await stopWith(key, "user");
      }
    }

    function kick(provider) {
      if (running.has(provider)) return running.get(provider);
      const p = (async () => {
        try {
          for (;;) {
            const { captures = {} } = await d.get("captures");
            const next = Object.entries(captures).filter(([, c]) => c.source === "api" && c.provider === provider && c.status === "collecting")
              .sort((a, b) => String(a[1].job?.queuedAt).localeCompare(String(b[1].job?.queuedAt)))[0];
            if (!next) return;
            try { await runJob(next[0]); }
            catch (err) { await stopWith(next[0], "http", String(err?.message || err).slice(0, 200)).catch(() => {}); }
          }
        } finally { running.delete(provider); }
      })();
      running.set(provider, p);
      return p;
    }

    async function wait(ms, key) {
      const until = nowMs() + ms;
      if (ms > 20000) await scheduleResume(until);
      while (nowMs() < until) {
        await sleep(Math.min(10000, until - nowMs()));
        await keepAlive();
        const c = await readCap(key);
        if (c?.status !== "collecting") return false;
      }
      return true;
    }

    async function runJob(key) {
      for (;;) {
        const cap = await readCap(key);
        if (!cap || cap.status !== "collecting") return;
        const prov = providerOf(cap.provider), job = cap.job, lim = job.limits;
        if (!prov) { await stopWith(key, "http", "Proveedor desconocido."); return; }
        if (job.pages >= lim.maxPages) { await stopWith(key, "limit_pages", `(${lim.maxPages} páginas)`); return; }
        if (job.returned >= lim.maxAccounts) { await stopWith(key, "limit_accounts", `(${lim.maxAccounts} cuentas)`); return; }
        if (!(await d.hasPermission(prov.origin))) { await stopWith(key, "permission"); return; }
        const apiKey = await d.getKey(prov.id);
        if (!apiKey) { await stopWith(key, "no_key"); return; }
        const curHash = await shortHash(job.cursor || "");
        if (job.cursor && job.used.includes(curHash)) { await stopWith(key, "cursor_repeat"); return; }

        // Respeta Retry-After / espera de reintento y un intervalo mínimo entre peticiones.
        const gap = (job.intervalMs || 0) - (nowMs() - (lastRequest.get(prov.id) || 0));
        if (job.retryAt && job.retryAt > nowMs()) { if (!(await wait(job.retryAt - nowMs(), key))) return; continue; }
        if (gap > 0) { if (!(await wait(gap, key))) return; continue; }

        const req = prov.request({ relation: cap.relation, userName: cap.owner, cursor: job.cursor, pageSize: lim.pageSize, key: apiKey });
        lastRequest.set(prov.id, nowMs());
        let res;
        try { res = await d.fetch(req.url, req.init); }
        catch (err) {
          const attempts = job.attempts + 1;
          if (attempts > 5) { await stopWith(key, "network", String(err?.message || "").slice(0, 120)); return; }
          await patch(key, c => { c.job.attempts = attempts; c.job.retryAt = nowMs() + 1000 * 2 ** (attempts - 1); });
          continue;
        }
        if (res.status === 429 || res.status >= 500) {
          const attempts = job.attempts + 1, is429 = res.status === 429;
          if (attempts > (is429 ? 8 : 5)) { await stopWith(key, is429 ? "rate_limit" : "server", `(HTTP ${res.status})`); return; }
          const ra = retryAfterMs(res.headers?.get?.("Retry-After"), nowMs());
          const ms = Math.min(15 * 60000, Math.max(1000, ra ?? 5000 * 2 ** (attempts - 1)));
          await patch(key, c => {
            c.job.attempts = attempts; c.job.retryAt = nowMs() + ms;
            if (is429) { c.job.rateLimited = (c.job.rateLimited || 0) + 1; c.job.intervalMs = Math.min(30000, Math.max(5000, (c.job.intervalMs || 1100) * 2)); }
          });
          await d.addLog(is429 ? "api_429" : "api_reintento", { owner: cap.owner, relation: cap.relation, proveedor: prov.label, http: res.status, esperaMs: ms, retryAfter: ra != null ? "sí" : "no" });
          continue;
        }
        let body = null;
        try { body = await res.json(); } catch { body = null; }
        if (!res.ok) { await stopWith(key, "http", prov.httpReason(res.status, body)); return; }
        if (!body) { await stopWith(key, "bad_json"); return; }
        const parsed = prov.parse(body, cap.relation);
        if (parsed.error) { await stopWith(key, "provider_error", parsed.error); return; }
        const nextHash = parsed.nextCursor ? await shortHash(parsed.nextCursor) : "";
        const at = nowIso(), pageNo = job.pages + 1;
        const unsafeIds = parsed.users.filter(u => u.rawId != null && u.rawId !== "" && !u.xid).length;
        const rows = parsed.users.map(u => ({ ...u, capturedAt: at, page: pageNo, sourceUrl: req.publicUrl, provider: prov.label }));
        const r = await ingest(key, null, rows, (c, stats) => {
          const j = c.job;
          j.pages += 1; j.returned += parsed.users.length; j.used.push(curHash); j.lastPageAt = at; j.attempts = 0; j.retryAt = null;
          j.emptyStreak = parsed.users.length ? 0 : (j.emptyStreak || 0) + 1;
          j.cursor = parsed.nextCursor; j.lastPage = { n: pageNo, returned: parsed.users.length, added: stats.added, duplicates: stats.duplicates, invalid: stats.invalid, at };
          j.unsafeIds = (j.unsafeIds || 0) + unsafeIds;
          const userPaused = c.status !== "collecting";
          const end = (code, status = "paused") => { c.status = status; c.reasonCode = code; c.reason = REASONS[code]; };
          if (!parsed.hasNext) { j.exhausted = true; c.finishedAt = at; end("exhausted", "completed"); }
          else if (!parsed.nextCursor) end("no_cursor");
          else if (j.used.includes(nextHash)) end("cursor_repeat");
          else if (j.emptyStreak >= 3) end("empty_pages");
          else if (userPaused) { /* pausa pedida durante la petición: se guarda la página y se respeta la pausa */ }
        });
        await d.addLog("api_pagina", { owner: cap.owner, relation: cap.relation, proveedor: prov.label, pagina: pageNo, devueltas: parsed.users.length, nuevas: r.added, duplicadas: r.duplicates, invalidas: r.invalid, siguiente: parsed.hasNext ? "sí" : "no", cursor: curHash });
        if (r.capture.status === "completed") await d.addLog("api_fin", { owner: cap.owner, relation: cap.relation, proveedor: prov.label, paginas: r.capture.job.pages, cuentas: r.capture.job.returned, motivo: "exhausted" });
        else if (r.capture.status === "paused" && r.capture.reasonCode !== "user") await d.addLog("api_pausa", { owner: cap.owner, relation: cap.relation, proveedor: prov.label, motivo: r.capture.reasonCode, paginas: r.capture.job.pages });
      }
    }

    // Tras reiniciar el service worker: continúa las consultas que seguían abiertas.
    async function resumeAll() {
      const { captures = {} } = await d.get("captures");
      const provs = new Set(Object.values(captures).filter(c => c.source === "api" && c.status === "collecting").map(c => c.provider));
      for (const p of provs) if (providerOf(p)) kick(p);
      return [...provs];
    }

    async function importList({ owner, relation, providerLabel, rows, fileName, sha256, columns }) {
      const key = sourceKey(owner, relation, "csv");
      const at = nowIso();
      const label = String(providerLabel || "CSV").slice(0, 60);
      const prepared = rows.map((r, i) => ({ ...r, capturedAt: at, sourceUrl: `csv:${String(fileName || "").slice(0, 120)}#${i + 2}`, provider: label }));
      const r = await ingest(key, { owner, relation, source: "csv", provider: "csv", providerLabel: "Lista CSV", profileUrl: `https://x.com/${owner}/`, status: "completed", imports: [] }, prepared, (c, s) => {
        c.status = "completed"; c.finishedAt = at;
        c.imports = [...(c.imports || []), { fileName: String(fileName || "").slice(0, 200), sha256: String(sha256 || ""), at, provider: label, rows: rows.length, added: s.added, duplicates: s.duplicates, invalid: s.invalid, columns }].slice(-200);
      });
      await d.addLog("importar_lista_csv", { owner, relation, fichero: fileName, sha256, origen: label, filas: rows.length, nuevas: r.added, duplicadas: r.duplicates, invalidas: r.invalid });
      return r;
    }

    function forget(key) { seenCache.delete(key); }
    function reset() { seenCache.clear(); }

    return { ingest, start, pause, kick, resumeAll, importList, forget, reset, running, seenFor };
  }

  const api = { PROVIDERS, REASONS, providerOf, createEngine, normUsername, normXid, retryAfterMs, shortHash, sourceKey, chunkKey };
  if (typeof module === "object" && module.exports) module.exports = api;
  root.RastroApi = api;
})(typeof self !== "undefined" ? self : globalThis);
