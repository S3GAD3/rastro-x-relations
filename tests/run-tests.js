/* Pruebas de RASTRO X-RELATIONS 1.3.0 con respuestas simuladas y perfiles ficticios.
 * Ejecutar:  node tests/run-tests.js
 */
"use strict";
const assert = require("assert/strict");
const { makeStore, loadBackground, loadCore, fakeProvider, response, user, waitFor } = require("./harness");

const KEY = "test-key-0001";
const ORIGIN = "https://api.twitterapi.io/*";
const X_TAB = { url: "https://x.com/alice_t/followers", tab: { id: 1 } };
const BIG_ID = "1844674407370955161";          // > 2^53: un Number lo redondearía
const results = [];

async function setup() {
  const store = makeStore(), prov = fakeProvider();
  const bg = loadBackground(store, prov);
  return { store, prov, bg };
}
async function enableApi(bg, store) {
  store.granted.add(ORIGIN);
  const r = await bg.send({ type: "API_SET_KEY", provider: "twitterapiio", key: KEY, remember: false });
  assert.equal(r.ok, true, r.error);
}
const capOf = async (store, key) => (await store.local.get("captures")).captures?.[key];
const doneOrPaused = (store, key) => waitFor(async () => { const c = await capOf(store, key); return c && c.status !== "collecting" ? c : null; }, 30000, key);
async function webCapture(bg, owner, relation, rows) {
  const sender = { url: `https://x.com/${owner}/${relation}`, tab: { id: 1 } };
  const s = await bg.send({ type: "START_SESSION", owner, relation, url: sender.url }, sender);
  assert.equal(s.ok, true, s.error);
  const a = await bg.send({ type: "APPEND", owner, relation, token: s.session.token, url: sender.url, rows }, sender);
  assert.equal(a.ok, true, a.error);
  const f = await bg.send({ type: "FINISH_SESSION", token: s.session.token }, sender);
  assert.equal(f.ok, true, f.error);
}

async function test(name, fn) {
  const t0 = Date.now();
  try { await fn(); results.push([true, name, Date.now() - t0]); console.log(`  ✔ ${name} (${Date.now() - t0} ms)`); }
  catch (err) { results.push([false, name]); console.log(`  ✘ ${name}\n    ${err.stack.split("\n").slice(0, 4).join("\n    ")}`); }
}

(async () => {
  console.log("RASTRO X-RELATIONS · pruebas simuladas\n");

  await test("Lista de varias páginas: cursores, cabecera de clave, agotamiento y deduplicación entre páginas", async () => {
    const { store, prov, bg } = await setup();
    await enableApi(bg, store);
    prov.setList("alice_t", "followers", {
      "": { users: [user("101", "f_uno"), user("102", "f_dos"), user("103", "f_tres")], next: "c1" },
      c1: { users: [user("104", "f_cuatro"), user("102", "f_dos")], next: "c2" },            // repite una cuenta
      c2: { users: [user("105", "f_cinco"), user("106", "f_seis")], next: "" }
    });
    const st = await bg.send({ type: "API_START", owner: "alice_t", mode: "followers", provider: "twitterapiio", limits: { maxPages: 10, maxAccounts: 1000 } });
    assert.equal(st.ok, true, st.error);
    const cap = await doneOrPaused(store, "alice_t|followers|twitterapiio");
    assert.equal(cap.status, "completed");
    assert.equal(cap.reasonCode, "exhausted");
    assert.equal(cap.job.exhausted, true);
    assert.equal(cap.job.pages, 3);
    assert.equal(cap.job.returned, 7);
    assert.equal(cap.count, 6);
    assert.deepEqual(prov.requests.map(r => r.cursor), ["", "c1", "c2"]);
    assert.ok(prov.requests.every(r => r.headers["X-API-Key"] === KEY && r.userName === "alice_t" && r.pageSize === "200"));
    assert.ok(prov.requests.every(r => r.init.credentials === "omit"));
    const chunks = [...store.local.data.keys()].filter(k => k.startsWith("rows_alice_t|followers|twitterapiio_"));
    assert.equal(chunks.length, 3, "un bloque por página");
  });

  await test("Misma cuenta en web y API: un nodo, una flecha, dos observaciones con fuente, fecha y lista; ID sin pérdida de precisión", async () => {
    const { store, prov, bg } = await setup();
    await enableApi(bg, store);
    await webCapture(bg, "alice_t", "followers", [{ username: "Bob_x", displayName: "Bob" }, { username: "solo_web" }]);
    prov.setList("alice_t", "followers", { "": { users: [user(BIG_ID, "bob_x", "Bob"), user("201", "solo_api")], next: "" } });
    await bg.send({ type: "API_START", owner: "alice_t", mode: "followers", provider: "twitterapiio", limits: {} });
    await doneOrPaused(store, "alice_t|followers|twitterapiio");
    const RIR = loadCore(store), data = await RIR.loadCase(), m = data.model;
    const bob = m.nodes.get("bob_x");
    assert.ok(bob, "nodo conciliado");
    assert.equal(bob.xid, BIG_ID);
    assert.equal([...m.nodes.keys()].filter(k => k.startsWith("bob_x")).length, 1);
    const e = m.edges.get("alice_t|bob_x");
    assert.equal(e.ba, true); assert.equal(e.ab, false, "flecha bob→alice (seguidor), sin la inversa");
    assert.deepEqual([...e.srcBA].sort(), ["api", "web"]);
    assert.equal(e.evidence.length, 2);
    assert.ok(e.evidence.every(o => o.from === "bob_x" && o.to === "alice_t" && /Z$/.test(o.capturedAt) && o.list === "Seguidores de @alice_t"));
    const cov = RIR.coverageInfo(data, "alice_t", "followers");
    assert.deepEqual([cov.web, cov.api, cov.added, cov.union], [2, 2, 1, 3]);
    assert.ok(cov.states.includes("Listado del proveedor agotado") && cov.states.includes("Cobertura indeterminada"));
    const csv = await RIR.buildEdgesCsv(m).text();
    const lines = csv.split("\r\n").filter(l => l.includes('"Bob_x"') || l.includes('"bob_x"'));
    assert.equal(lines.length, 1, "una fila por relación dirigida");
    assert.ok(lines[0].startsWith('"Bob_x";"alice_t"') || lines[0].startsWith('"bob_x";"alice_t"'));
    assert.ok(lines[0].includes('"Web X + API"') && lines[0].includes(`"${BIG_ID}"`));
  });

  await test("Captura antigua sin IDs (JSON 1.2.0) se importa y se concilia después con la API", async () => {
    const { store, prov, bg } = await setup();
    await enableApi(bg, store);
    const legacy = { format: "rastro-x-relations-case", version: "1.2.0", caseMeta: { caseRef: "DP-TEST" }, targets: { alice_t: { username: "alice_t", followersDeclared: 10 } }, notes: { carla_x: { tag: "interes", note: "nota previa" } }, log: [],
      captures: [{ owner: "alice_t", relation: "following", count: 2, status: "completed", rows: [{ username: "carla_x", capturedAt: "2026-01-01T00:00:00.000Z", position: 1 }, { username: "dani_x", capturedAt: "2026-01-01T00:00:00.000Z", position: 2 }] }], avatars: [] };
    const r = await bg.send({ type: "IMPORT_CASE", data: legacy, fileName: "antiguo.json", sha256: "x" });
    assert.equal(r.ok, true, r.error); assert.equal(r.imported, 2);
    prov.setList("alice_t", "following", { "": { users: [user("301", "carla_x"), user("302", "eva_x")], next: "" } });
    await bg.send({ type: "API_START", owner: "alice_t", mode: "following", provider: "twitterapiio", limits: {} });
    await doneOrPaused(store, "alice_t|following|twitterapiio");
    const RIR = loadCore(store), data = await RIR.loadCase(), m = data.model;
    assert.equal(m.nodes.get("carla_x").xid, "301");
    assert.equal(m.nodes.get("carla_x").tag, "interes", "la nota anterior se conserva");
    assert.equal(m.nodes.get("dani_x").xid, "", "sin ID: referencia provisional por @usuario");
    const e = m.edges.get("alice_t|carla_x");
    assert.equal(e.ab, true); assert.equal(e.ba, false, "alice sigue a carla");
    assert.deepEqual([...e.srcAB].sort(), ["api", "web"]);
    const cov = RIR.coverageInfo(data, "alice_t", "following");
    assert.deepEqual([cov.web, cov.api, cov.added, cov.union], [2, 2, 1, 3]);
  });

  await test("Cursor repetido: se detiene sin pedir otra vez la misma página", async () => {
    const { store, prov, bg } = await setup();
    await enableApi(bg, store);
    prov.setList("alice_t", "followers", { "": { users: [user("1", "a_1")], next: "c1" }, c1: { users: [user("2", "a_2")], next: "c1" } });
    await bg.send({ type: "API_START", owner: "alice_t", mode: "followers", provider: "twitterapiio", limits: {} });
    const cap = await doneOrPaused(store, "alice_t|followers|twitterapiio");
    assert.equal(cap.status, "paused"); assert.equal(cap.reasonCode, "cursor_repeat");
    assert.match(cap.reason, /cursor ya utilizado/);
    assert.equal(prov.requests.length, 2);
    assert.equal(cap.count, 2);
    // Reanudar no vuelve a gastar en el cursor repetido
    await bg.send({ type: "API_START", owner: "alice_t", mode: "followers", provider: "twitterapiio", limits: {} });
    const again = await doneOrPaused(store, "alice_t|followers|twitterapiio");
    assert.equal(again.reasonCode, "cursor_repeat"); assert.equal(prov.requests.length, 2);
  });

  await test("HTTP 429: respeta Retry-After, registra la espera y continúa", async () => {
    const { store, prov, bg } = await setup();
    await enableApi(bg, store);
    prov.setList("alice_t", "followers", { "": { users: [user("1", "a_1")], next: "" } });
    let at429 = 0;
    prov.script.push({ match: r => r.cursor === "", respond: () => { at429 = Date.now(); return response(429, { error: "Too Many Requests", message: "Too Many Requests.your qps is 20" }, { "Retry-After": "2" }); } });
    await bg.send({ type: "API_START", owner: "alice_t", mode: "followers", provider: "twitterapiio", limits: {} });
    const cap = await doneOrPaused(store, "alice_t|followers|twitterapiio");
    assert.equal(cap.status, "completed");
    assert.equal(prov.requests.length, 2);
    const wait = Date.now() - at429;
    assert.ok(wait >= 1950, `esperó ${wait} ms`);
    assert.equal(cap.job.rateLimited, 1);
    const log = Object.entries(Object.fromEntries(store.local.data)).filter(([k]) => k.startsWith("logc_")).flatMap(([, v]) => v);
    assert.ok(log.some(l => l.action === "api_429" && l.esperaMs === 2000 && l.retryAfter === "sí"));
  });

  await test("Reanudación: límite de páginas, reanudar desde el cursor guardado, página repetida sin duplicados y reinicio del service worker", async () => {
    const { store, prov, bg } = await setup();
    await enableApi(bg, store);
    prov.setList("alice_t", "following", {
      "": { users: [user("1", "s_1"), user("2", "s_2")], next: "c1" },
      c1: { users: [user("1", "s_1"), user("2", "s_2"), user("3", "s_3")], next: "c2" },   // página que repite cuentas
      c2: { users: [user("4", "s_4")], next: "" }
    });
    await bg.send({ type: "API_START", owner: "alice_t", mode: "following", provider: "twitterapiio", limits: { maxPages: 1 } });
    let cap = await doneOrPaused(store, "alice_t|following|twitterapiio");
    assert.equal(cap.reasonCode, "limit_pages"); assert.equal(cap.count, 2); assert.equal(cap.job.cursor, "c1");
    // Segunda tanda: la petición de c2 queda colgada (se cierra el navegador a mitad)
    prov.hangs.add("c2");
    await bg.send({ type: "API_START", owner: "alice_t", mode: "following", provider: "twitterapiio", limits: { maxPages: 5 } });
    await waitFor(() => prov.requests.some(r => r.cursor === "c2"), 10000, "petición c2");
    cap = await capOf(store, "alice_t|following|twitterapiio");
    assert.equal(cap.status, "collecting"); assert.equal(cap.count, 3, "la página repetida solo añade s_3"); assert.equal(cap.job.cursor, "c2");
    // Nuevo service worker sobre el mismo almacenamiento (la clave de sesión sigue disponible)
    prov.hangs.delete("c2");
    const bg2 = loadBackground(store, prov);
    cap = await doneOrPaused(store, "alice_t|following|twitterapiio");
    assert.equal(cap.status, "completed"); assert.equal(cap.count, 4);
    assert.deepEqual(prov.requests.map(r => r.cursor), ["", "c1", "c2", "c2"]);
    const RIR = loadCore(store), m = (await RIR.loadCase()).model;
    assert.equal([...m.nodes.values()].filter(n => /^s_\d$/.test(n.id)).length, 4);
    void bg2;
  });

  await test("Límite de cuentas: se detiene y muestra el motivo", async () => {
    const { store, prov, bg } = await setup();
    await enableApi(bg, store);
    prov.setList("alice_t", "followers", { "": { users: [user("1", "a_1"), user("2", "a_2")], next: "c1" }, c1: { users: [user("3", "a_3")], next: "" } });
    await bg.send({ type: "API_START", owner: "alice_t", mode: "followers", provider: "twitterapiio", limits: { maxAccounts: 2 } });
    const cap = await doneOrPaused(store, "alice_t|followers|twitterapiio");
    assert.equal(cap.reasonCode, "limit_accounts"); assert.match(cap.reason, /2 cuentas/); assert.equal(prov.requests.length, 1);
  });

  await test("Pausa pedida por el usuario durante una consulta: guarda la página en curso y se detiene", async () => {
    const { store, prov, bg } = await setup();
    await enableApi(bg, store);
    let release;
    prov.setList("alice_t", "followers", { "": { users: [user("1", "a_1")], next: "c1" }, c1: { users: [user("2", "a_2")], next: "" } });
    prov.script.push({ match: r => r.cursor === "", respond: () => new Promise(r => { release = () => r(response(200, { followers: [user("1", "a_1")], has_next_page: true, next_cursor: "c1", status: "success", code: 0 })); }) });
    await bg.send({ type: "API_START", owner: "alice_t", mode: "followers", provider: "twitterapiio", limits: {} });
    await waitFor(() => release, 5000, "petición");
    await bg.send({ type: "API_PAUSE", keys: ["alice_t|followers|twitterapiio"] });
    release();
    await waitFor(async () => (await capOf(store, "alice_t|followers|twitterapiio"))?.count === 1, 5000, "página guardada");
    await new Promise(r => setTimeout(r, 1500));
    const cap = await capOf(store, "alice_t|followers|twitterapiio");
    assert.equal(cap.status, "paused"); assert.equal(cap.reasonCode, "user"); assert.equal(cap.job.cursor, "c1"); assert.equal(prov.requests.length, 1);
  });

  await test("Errores del proveedor: 401, status=error con HTTP 200 e ID numérico inseguro", async () => {
    const { store, prov, bg } = await setup();
    store.granted.add(ORIGIN);
    await bg.send({ type: "API_SET_KEY", provider: "twitterapiio", key: "otra-clave-mala", remember: false });
    prov.setList("alice_t", "followers", { "": { users: [user("1", "a_1")], next: "" } });
    await bg.send({ type: "API_START", owner: "alice_t", mode: "followers", provider: "twitterapiio", limits: {} });
    let cap = await doneOrPaused(store, "alice_t|followers|twitterapiio");
    assert.equal(cap.reasonCode, "http"); assert.match(cap.reason, /401/);
    await enableApi(bg, store);
    await bg.send({ type: "API_START", owner: "nadie_x", mode: "followers", provider: "twitterapiio", limits: {} });
    cap = await doneOrPaused(store, "nadie_x|followers|twitterapiio");
    assert.equal(cap.reasonCode, "provider_error"); assert.match(cap.reason, /user not found/);
    prov.setList("zoe_t", "followers", { "": { users: [{ ...user("x", "num_id"), id: 1844674407370955161 }, user("77", "ok_id")], next: "" } });
    await bg.send({ type: "API_START", owner: "zoe_t", mode: "followers", provider: "twitterapiio", limits: {} });
    cap = await doneOrPaused(store, "zoe_t|followers|twitterapiio");
    assert.equal(cap.job.unsafeIds, 1);
    const rows = (await store.local.get("rows_zoe_t|followers|twitterapiio_00000"))["rows_zoe_t|followers|twitterapiio_00000"];
    assert.equal(rows.find(r => r.username === "num_id").xid, "", "un ID que llega como Number inseguro se descarta");
    assert.equal(rows.find(r => r.username === "ok_id").xid, "77");
  });

  await test("Importación CSV: vista previa de columnas, ID en notación científica, misma lógica de incorporación e importación repetida", async () => {
    const { store, bg } = await setup();
    const RIR0 = loadCore(store);
    const text = "﻿user_id;screen_name;name\r\n\"2001\";@csv_uno;Uno\r\n2002;https://x.com/csv_dos;Dos\r\n2,00E+18;csv_tres;Tres\r\n;;\r\n2004;no válido!;X\r\n";
    const parsed = RIR0.parseCsv(text), map = RIR0.detectColumns(parsed.headers);
    assert.deepEqual([parsed.delimiter, map.id, map.username, map.name], [";", 0, 1, 2]);
    const plain = v => JSON.parse(JSON.stringify(v));
    const { rows, issues } = RIR0.csvRows(parsed, map);
    assert.deepEqual(plain(rows.map(r => [r.username, r.xid])), [["csv_uno", "2001"], ["csv_dos", "2002"], ["csv_tres", ""]]);
    assert.deepEqual([issues.sciId, issues.noUser], [1, 1]);
    const msg = { type: "IMPORT_LIST", owner: "alice_t", relation: "following", providerLabel: "Proveedor B", rows, fileName: "lista.csv", sha256: "abc", columns: { id: "user_id", username: "screen_name" } };
    const r1 = await bg.send(msg);
    assert.equal(r1.ok, true, r1.error); assert.equal(r1.added, 3);
    const r2 = await bg.send(msg);
    assert.equal(r2.added, 0); assert.equal(r2.duplicates, 3);
    const cap = await capOf(store, "alice_t|following|csv");
    assert.equal(cap.imports.length, 2); assert.equal(cap.count, 3);
    const rej = await bg.send(msg, X_TAB);
    assert.equal(rej.ok, false, "el script de X no puede importar listas");
    const RIR = loadCore(store), m = (await RIR.loadCase()).model;
    assert.equal(m.edges.get("alice_t|csv_uno").ab, true, "alice → csv_uno (seguido)");
    assert.deepEqual([...m.edges.get("alice_t|csv_uno").srcAB], ["csv"]);
  });

  await test("Identificadores incompatibles: mismo @usuario con IDs distintos no se fusiona", async () => {
    const { store, prov, bg } = await setup();
    await enableApi(bg, store);
    prov.setList("alice_t", "followers", { "": { users: [user("900", "pepe_x")], next: "" } });
    await bg.send({ type: "API_START", owner: "alice_t", mode: "followers", provider: "twitterapiio", limits: {} });
    await doneOrPaused(store, "alice_t|followers|twitterapiio");
    await bg.send({ type: "IMPORT_LIST", owner: "alice_t", relation: "followers", providerLabel: "Otro", rows: [{ username: "pepe_x", xid: "901" }], fileName: "b.csv" });
    const RIR = loadCore(store), data = await RIR.loadCase(), m = data.model;
    const pepes = [...m.nodes.values()].filter(n => n.id === "pepe_x" || n.id.startsWith("pepe_x~"));
    assert.equal(pepes.length, 2);
    assert.deepEqual(pepes.map(n => n.xid).sort(), ["900", "901"]);
    assert.ok(pepes.every(n => n.conflict));
    const other = pepes.find(n => n.id.includes("~"));
    assert.equal(m.conflicts.length, 1);
    const html = await RIR.buildHtmlReport(data).text();
    assert.match(html, /Identidades no fusionadas/);
    const view = RIR.exportView(data, new Set(["alice_t", other.id]));
    assert.ok(view.model.nodes.has(other.id), "la vista filtrada conserva el nodo en conflicto");
  });

  await test("Grafo, matriz e informe: sentido de las flechas y procedencia", async () => {
    const { store, prov, bg } = await setup();
    await enableApi(bg, store);
    await webCapture(bg, "alice_t", "followers", [{ username: "comun_x" }]);
    prov.setList("alice_t", "following", { "": { users: [user("11", "comun_x"), user("12", "seguido_a")], next: "" } });
    prov.setList("david_t", "followers", { "": { users: [user("11", "comun_x")], next: "" } });
    await bg.send({ type: "API_START", owner: "alice_t", mode: "following", provider: "twitterapiio", limits: {} });
    await doneOrPaused(store, "alice_t|following|twitterapiio");
    await bg.send({ type: "API_START", owner: "david_t", mode: "followers", provider: "twitterapiio", limits: {} });
    await doneOrPaused(store, "david_t|followers|twitterapiio");
    const RIR = loadCore(store), data = await RIR.loadCase(), m = data.model;
    const c = m.nodes.get("comun_x");
    assert.equal(c.category, "common"); assert.equal(c.xid, "11");
    assert.equal(RIR.linkText(c.targets.get("alice_t")), "Recíproco", "seguidor (web) + seguido (API)");
    assert.equal(RIR.linkText(c.targets.get("david_t")), "Seguidor");
    const e = m.edges.get("alice_t|comun_x");
    assert.equal(e.mutual, true); assert.deepEqual([...e.srcBA], ["web"]); assert.deepEqual([...e.srcAB], ["api"]);
    assert.match(RIR.provenanceText(c, m.nodes), /sigue a @alice_t \[Web X\]; @alice_t le sigue \[API\]/);
    // GEXF: comun_x → alice_t (web) y alice_t → comun_x (API); seguido_a solo alice_t → seguido_a
    const gexf = await RIR.buildGexf(m).text();
    assert.match(gexf, /source="comun_x" target="alice_t"[^>]*><attvalues><attvalue for="0" value="true"\/><attvalue for="1" value="Web X"\/>/);
    assert.match(gexf, /source="alice_t" target="comun_x"[^>]*><attvalues><attvalue for="0" value="true"\/><attvalue for="1" value="API"\/>/);
    assert.match(gexf, /source="alice_t" target="seguido_a"/); assert.doesNotMatch(gexf, /source="seguido_a" target="alice_t"/);
    const gml = await RIR.buildGraphml(m).text();
    assert.match(gml, /<edge source="david_t" target="comun_x"|<edge source="comun_x" target="david_t"/);
    assert.match(gml, /<edge source="comun_x" target="david_t"><data key="rel">sigue a<\/data><data key="mut">false<\/data><data key="src">API<\/data>/);
    // Excel: matriz de comunes y hoja de cobertura
    const xlsx = Buffer.from(await RIR.buildExcel(data).arrayBuffer()).toString("utf8");
    assert.match(xlsx, /Cobertura y procedencia/);
    assert.match(xlsx, /Comunes \(matriz\)/);
    assert.match(xlsx, /Devuelta por la API/); assert.match(xlsx, /Observada en X/);
    assert.match(xlsx, /Listado del proveedor agotado/);
    // Informe HTML
    const html = await RIR.buildHtmlReport(data).text();
    for (const s of ["Cobertura por fuente y procedencia", "Observadas en X", "Devueltas por la API", "Añadidas al caso", "Total declarado por X", "Listado del proveedor agotado", "Cobertura indeterminada", "api inicio"]) assert.ok(html.includes(s), "informe: " + s);
    assert.match(html, /Perfiles comunes a varios objetivos \(1\)/);
    // Filtrado de vista: las coincidencias del caso completo se mantienen en el modelo completo
    const nodesCsv = await RIR.buildNodesCsv([c], m).text();
    assert.match(nodesCsv, /"11";"Web X \+ API"/);
  });

  await test("La clave del proveedor no llega al script de X, al almacenamiento local, al registro ni a las exportaciones", async () => {
    const { store, prov, bg } = await setup();
    store.granted.add(ORIGIN);
    const bad = await bg.send({ type: "API_SET_KEY", provider: "twitterapiio", key: KEY }, X_TAB);
    assert.equal(bad.ok, false, "rechazada desde x.com");
    const bad2 = await bg.send({ type: "API_STATUS" }, X_TAB);
    assert.equal(bad2.ok, false);
    await enableApi(bg, store);
    prov.setList("alice_t", "followers", { "": { users: [user("1", "a_1")], next: "" } });
    await bg.send({ type: "API_START", owner: "alice_t", mode: "followers", provider: "twitterapiio", limits: {} });
    await doneOrPaused(store, "alice_t|followers|twitterapiio");
    assert.ok(!store.local.dump().includes(KEY), "storage.local (legible por content scripts) no contiene la clave");
    assert.ok(store.session.dump().includes(KEY), "la clave está en storage.session");
    const tabStatus = await bg.send({ type: "GET_STATUS", owner: "alice_t" }, X_TAB);
    assert.ok(!JSON.stringify(tabStatus).includes(KEY));
    assert.ok(!JSON.stringify(tabStatus).includes('"used"'), "ni los cursores");
    const st = await bg.send({ type: "API_STATUS", owner: "alice_t" });
    assert.ok(!JSON.stringify(st).includes(KEY)); assert.equal(st.providers[0].key.present, true);
    const RIR = loadCore(store), data = await RIR.loadCase();
    const json = await RIR.buildCaseJson(data).text();
    assert.ok(!json.includes(KEY)); assert.ok(json.includes('"source":"api"'));
    const rows = data.rowsByCap["alice_t|followers|twitterapiio"];
    assert.ok(rows.every(r => !r.sourceUrl.includes("cursor") && !r.sourceUrl.includes(KEY)));
    // El JSON exportado se reimporta en otra instalación con su fuente y sin cursores
    const other = await setup();
    const imp = await other.bg.send({ type: "IMPORT_CASE", data: JSON.parse(json), fileName: "caso.json" });
    assert.equal(imp.ok, true, imp.error); assert.equal(imp.imported, 1);
    const cap2 = await capOf(other.store, "alice_t|followers|twitterapiio");
    assert.equal(cap2.source, "api"); assert.equal(cap2.job.exhausted, true); assert.equal(cap2.job.cursor, "");
    await bg.send({ type: "API_CLEAR_KEY", provider: "twitterapiio" });
    assert.ok(!store.session.dump().includes(KEY));
  });

  await test("Compatibilidad: las capturas web siguen funcionando y no pausan consultas API", async () => {
    const { store, bg } = await setup();
    await webCapture(bg, "alice_t", "following", [{ username: "w_1" }, { username: "W_1" }, { username: "w_2" }]);
    const caps = (await store.local.get("captures")).captures;
    assert.equal(caps["alice_t|following"].count, 2);
    assert.equal(caps["alice_t|following"].source, undefined, "el formato web no cambia");
    caps["zz|followers|twitterapiio"] = { owner: "zz", relation: "followers", source: "api", provider: "twitterapiio", status: "collecting", count: 0, job: { limits: {} } };
    await store.local.set({ captures: caps });
    const sender = { url: "https://x.com/alice_t/followers", tab: { id: 1 } };
    await bg.send({ type: "START_SESSION", owner: "alice_t", relation: "followers", url: sender.url }, sender);
    assert.equal((await capOf(store, "zz|followers|twitterapiio")).status, "collecting");
  });

  const failed = results.filter(r => !r[0]);
  console.log(`\n${results.length - failed.length}/${results.length} pruebas superadas.`);
  process.exit(failed.length ? 1 : 0);
})();
