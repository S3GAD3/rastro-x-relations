/* Prueba de humo en un navegador real (Edge/Chromium sin interfaz) mediante CDP, con datos ficticios.
 * Carga la extensión sin empaquetar, siembra un caso (web + API + CSV) en el service worker,
 * abre Grafo, Tabla y «Ampliar desde API», recoge errores de JavaScript y guarda capturas de pantalla.
 * No contacta con ningún proveedor.
 *   node tests/browser-smoke.js "<ruta msedge.exe o chrome.exe>" "<carpeta de salida>"
 */
"use strict";
const { spawn } = require("child_process");
const fs = require("fs"), path = require("path"), os = require("os");
const EXT = path.join(__dirname, "..");
const BROWSER = process.argv[2] || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const OUT = process.argv[3] || fs.mkdtempSync(path.join(os.tmpdir(), "rastro-smoke-"));
const PORT = 9333 + Math.floor(Math.random() * 500);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function json(url) { const r = await fetch(url); return r.json(); }
function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl); let id = 0; const pending = new Map(), events = [];
  ws.onmessage = m => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { const { res, rej } = pending.get(d.id); pending.delete(d.id); d.error ? rej(new Error(d.error.message)) : res(d.result); } else events.push(d); };
  const ready = new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  return { ready, events, close: () => ws.close(), send: (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); }) };
}
async function evaluate(c, expr) {
  const r = await c.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}

(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "rastro-profile-"));
  const br = spawn(BROWSER, ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`, "--no-first-run", "--no-default-browser-check", "--window-size=1500,950", "about:blank"], { stdio: "ignore" });
  const report = { errors: [], checks: [] };
  try {
    let sw = null, s = null;
    for (let i = 0; i < 40 && !sw; i++) {
      await sleep(500);
      let list = [];
      try { list = (await json(`http://127.0.0.1:${PORT}/json/list`)).filter(t => t.type === "service_worker" && t.url.endsWith("/background.js")); } catch { /* arrancando */ }
      for (const t of list) {       // el navegador trae sus propias extensiones: se identifica la nuestra por el manifiesto
        const c = cdp(t.webSocketDebuggerUrl); await c.ready;
        const name = await evaluate(c, "chrome.runtime.getManifest().name").catch(() => "");
        if (name === "RASTRO X-RELATIONS") { sw = t; s = c; break; }
        c.close();
      }
    }
    if (!sw) throw new Error("No se cargó el service worker de la extensión (¿el navegador admite --load-extension?).");
    const base = sw.url.replace("background.js", "");
    report.checks.push(["service worker cargado", base]);
    await s.send("Runtime.enable");
    const seed = await evaluate(s, `(async () => {
      const now = new Date().toISOString();
      await chrome.storage.local.set({
        case_meta: { caseRef: "PRUEBA-1.3", investigator: "TEST" },
        targets: { alice_t: { username: "alice_t", displayName: "Alice (ficticia)", followersDeclared: 5000, followingDeclared: 300 }, david_t: { username: "david_t" } },
        captures: { "alice_t|followers": { owner: "alice_t", relation: "followers", count: 2, blocks: 1, nextChunk: 1, status: "completed", startedAt: now, finishedAt: now } },
        "rows_alice_t|followers_00000": [{ username: "bob_x", owner: "alice_t", relation: "followers", capturedAt: now, position: 1 }, { username: "web_only", owner: "alice_t", relation: "followers", capturedAt: now, position: 2 }]
      });
      const api = (owner, relation, rows, extra = {}) => apiEngine.ingest(RastroApi.sourceKey(owner, relation, "twitterapiio"), { owner, relation, source: "api", provider: "twitterapiio", providerLabel: "TwitterAPI.io", status: "completed", reasonCode: "exhausted", reason: RastroApi.REASONS.exhausted, job: { pages: 2, returned: rows.length, exhausted: true, used: [], cursor: "", limits: { maxPages: 10, maxAccounts: 2000 }, lastPageAt: now }, ...extra }, rows.map(r => ({ ...r, provider: "TwitterAPI.io", page: 1 })));
      await api("alice_t", "followers", [{ username: "bob_x", xid: "1844674407370955161" }, { username: "api_only", xid: "55" }]);
      await api("david_t", "followers", [{ username: "bob_x", xid: "1844674407370955161" }], { status: "paused", reasonCode: "limit_pages", reason: RastroApi.REASONS.limit_pages, job: { pages: 1, returned: 1, exhausted: false, used: ["x"], cursor: "c", limits: { maxPages: 1, maxAccounts: 2000 } } });
      await apiEngine.importList({ owner: "alice_t", relation: "following", providerLabel: "Otro proveedor", rows: [{ username: "bob_x", xid: "1844674407370955161" }, { username: "csv_only" }], fileName: "lista.csv", sha256: "abc" });
      return Object.keys((await chrome.storage.local.get("captures")).captures);
    })()`);
    report.checks.push(["caso sembrado", seed.join(", ")]);
    const keyCheck = await evaluate(s, `(async () => { await chrome.storage.session.set({ apikey_twitterapiio: "smoke-test-key-123" }); const local = JSON.stringify(await chrome.storage.local.get(null)); return { inLocal: local.includes("smoke-test-key-123"), perm: await chrome.permissions.contains({ origins: ["https://api.twitterapi.io/*"] }) }; })()`);
    report.checks.push(["clave fuera de storage.local", !keyCheck.inLocal], ["permiso opcional sin conceder por defecto", !keyCheck.perm]);

    const browser = cdp((await json(`http://127.0.0.1:${PORT}/json/version`)).webSocketDebuggerUrl); await browser.ready;
    async function openPage(name, url, after) {
      const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
      await sleep(300);
      const t = (await json(`http://127.0.0.1:${PORT}/json/list`)).find(x => x.id === targetId);
      const p = cdp(t.webSocketDebuggerUrl); await p.ready;
      await p.send("Runtime.enable"); await p.send("Page.enable"); await p.send("Log.enable");
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });
      await p.send("Page.navigate", { url }); await sleep(2500);
      const extra = after ? await after(p) : null;
      const shot = await p.send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(OUT, name + ".png"), Buffer.from(shot.data, "base64"));
      for (const e of p.events) {
        if (e.method === "Runtime.exceptionThrown") report.errors.push([name, e.params.exceptionDetails.exception?.description || e.params.exceptionDetails.text]);
        if (e.method === "Runtime.consoleAPICalled" && e.params.type === "error") report.errors.push([name, e.params.args.map(a => a.value ?? a.description).join(" ")]);
        if (e.method === "Log.entryAdded" && e.params.entry.level === "error" && !/favicon/.test(e.params.entry.text)) report.errors.push([name, e.params.entry.text]);
      }
      p.close();
      return extra;
    }
    const g = await openPage("grafo", base + "graph.html", async p => {
      const r = await evaluate(p, `(() => { const e = M.edges.get("alice_t|bob_x"); const out = { nodes: N.length, edges: visE.length, bobXid: M.nodes.get("bob_x").xid, bobCat: M.nodes.get("bob_x").category, srcBA: [...e.srcBA].sort().join("+"), srcBoxes: document.querySelectorAll("#srcFilter input").length };
        st.srcOn.web = false; applyFilters(false); const ed = E.find(x => x.e === e); out.webOff = { bobVisible: byId.get("web_only").vis, edgeBA: ed.ba, edgeVisible: visE.includes(ed), commonStill: M.nodes.get("bob_x").category };
        st.srcOn.web = true; applyFilters(false); focusNode("bob_x"); renderDetails();
        out.panelHasApi = !!document.querySelector('[data-d="api"]'); out.panelSources = document.getElementById("details").innerText.includes("Web X");
        return out; })()`);
      await sleep(600);
      return r;
    });
    report.checks.push(["grafo", JSON.stringify(g)]);
    const r = await openPage("tabla", base + "results.html", async p => evaluate(p, `({ csvBtn: !!document.getElementById("csvBtn"), ext: document.querySelector(".cv.ext")?.innerText || "" })`));
    report.checks.push(["tabla", JSON.stringify(r)]);
    const a = await openPage("ampliar-api", base + "api.html#owner=alice_t&mode=both", async p => { await sleep(800); return evaluate(p, `({ disclose: document.getElementById("disclose").innerText, start: document.getElementById("start").textContent, jobs: document.querySelectorAll(".job").length, key: document.getElementById("keyState").innerText, perm: document.getElementById("permState").innerText, nums: [...document.querySelectorAll(".job .nums b")].map(b => b.textContent).join("|") })`); });
    report.checks.push(["ampliar desde API", JSON.stringify(a)]);
    const rep = await openPage("informe", "about:blank", async p => {
      await p.send("Page.navigate", { url: base + "results.html" }); await sleep(2000);
      const html = await evaluate(p, `RIR.buildHtmlReport(data).text()`);
      fs.writeFileSync(path.join(OUT, "informe.html"), html);
      await p.send("Page.navigate", { url: "file:///" + path.join(OUT, "informe.html").replace(/\\/g, "/") }); await sleep(1200);
      return { size: html.length, coverage: html.includes("Cobertura por fuente y procedencia") };
    });
    report.checks.push(["informe HTML", JSON.stringify(rep)]);
    browser.close(); s.close();
  } catch (err) { report.errors.push(["fatal", err.message]); }
  finally { br.kill(); }
  console.log(JSON.stringify(report, null, 1));
  console.log("Capturas en", OUT);
  process.exit(report.errors.length ? 1 : 0);
})();
