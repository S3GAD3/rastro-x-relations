/* RASTRO X-RELATIONS · ventana «Ampliar desde API»
 * Elige objetivo, listas, proveedor y límites; pide el permiso del dominio; muestra el avance; pausa y reanuda.
 * Las peticiones las hace el service worker. Esta página solo envía la clave una vez al service worker.
 */
const $ = id => document.getElementById(id);
const { esc, fmt, fmtDate, REL_LABEL } = RIR;
const LISTS = { followers: "Seguidores", following: "Seguidos" };
let status = null, coverage = {}, mode = "both", busy = false;

const hash = new URLSearchParams(location.hash.slice(1));
$("owner").value = hash.get("owner") || "";
if (["followers", "following", "both"].includes(hash.get("mode"))) setMode(hash.get("mode"));

function setMode(m) { mode = m; document.querySelectorAll("#mode button").forEach(b => b.classList.toggle("on", b.dataset.mode === m)); }
const owner = () => $("owner").value.trim().replace(/^@/, "");
const validOwner = () => /^[A-Za-z0-9_]{1,15}$/.test(owner());
const prov = () => status?.providers.find(p => p.id === $("provider").value) || status?.providers.find(p => p.enabled);
const lists = () => (mode === "both" ? ["followers", "following"] : [mode]);
const keyOf = rel => `${owner().toLowerCase()}|${rel}|${prov()?.id}`;

$("mode").addEventListener("click", e => { const b = e.target.closest("[data-mode]"); if (b) { setMode(b.dataset.mode); render(); } });
for (const id of ["owner", "provider", "maxPages", "maxAccounts", "pageSize", "restart"]) $(id).addEventListener("input", () => { if (id === "owner") { location.hash = "owner=" + encodeURIComponent(owner()); refresh(); } else render(); });
$("start").addEventListener("click", start);
$("pauseAll").addEventListener("click", () => pause(lists().map(keyOf)));
$("forgetKey").addEventListener("click", async () => {
  if (!confirm("¿Olvidar la clave de este proveedor en este navegador?")) return;
  await chrome.runtime.sendMessage({ type: "API_CLEAR_KEY", provider: prov().id });
  say("Clave eliminada."); refresh();
});
$("jobs").addEventListener("click", e => {
  const b = e.target.closest("[data-pause]"); if (b) pause([b.dataset.pause]);
});

let t = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !("captures" in changes || "targets" in changes || Object.keys(changes).some(k => k.startsWith("rows_")))) return;
  clearTimeout(t); t = setTimeout(refresh, 400);
});
setInterval(render, 1000);   // cuenta atrás de Retry-After
refresh();

async function refresh() {
  const r = await chrome.runtime.sendMessage({ type: "API_STATUS", owner: validOwner() ? owner() : "" });
  if (!r?.ok) { say(r?.error || "Sin respuesta de la extensión.", true); return; }
  status = r;
  if (!$("provider").options.length) {
    for (const p of status.providers) { const o = new Option(p.enabled ? `${p.label} (${p.host})` : `${p.label} · próximamente`, p.id); o.disabled = !p.enabled; $("provider").add(o); }
    $("provider").value = status.providers.find(p => p.enabled)?.id || "";
  }
  $("ownersDL").innerHTML = status.targets.map(u => `<option value="${esc(u)}">`).join("");
  await loadCoverage();
  render();
}

// Cifras conciliadas del caso (observadas en X / devueltas por la API / añadidas) con la misma lógica que el grafo.
let covBusy = false;
async function loadCoverage() {
  if (covBusy || !validOwner()) { if (!validOwner()) coverage = {}; return; }
  covBusy = true;
  try {
    const data = await RIR.loadCase();
    const id = owner().toLowerCase();
    coverage = data.model.nodes.has(id) ? { followers: RIR.coverageInfo(data, id, "followers"), following: RIR.coverageInfo(data, id, "following") } : {};
  } finally { covBusy = false; }
}

function render() {
  if (!status) return;
  const p = prov(), o = owner(), ok = validOwner();
  const caps = status.captures || {};
  // Clave y permiso
  $("keyState").innerHTML = p?.key.present ? `Clave disponible ${p.key.remembered ? "(recordada en este navegador)" : "(solo durante esta sesión del navegador)"}.` : "No hay clave guardada para este proveedor.";
  $("keyInputRow").hidden = false;
  $("apiKey").placeholder = p?.key.present ? "Introduce otra clave solo si quieres sustituirla" : "Pega aquí tu clave (X-API-Key)";
  $("forgetKey").hidden = !p?.key.present;
  $("permState").textContent = p?.permission ? `Permiso para ${p.host}: concedido.` : `Se pedirá permiso para acceder a ${p?.host || "el proveedor"} al iniciar.`;
  // Estimación de consumo
  const maxP = Number($("maxPages").value) || 0, maxA = Number($("maxAccounts").value) || 0, ps = Math.min(200, Math.max(20, Number($("pageSize").value) || 200));
  const perList = Math.min(maxA, maxP * ps), total = perList * lists().length;
  $("estimate").textContent = `Como máximo unas ${fmt(total)} cuentas (${fmt(Math.ceil(perList / ps) * lists().length)} peticiones). La consulta se detiene al alcanzar cualquiera de los dos límites; la última página puede rebasar el límite de cuentas en menos de ${ps}.${p?.pricePer1k ? ` Tarifa publicada por ${p.label} para páginas de 200: ${p.pricePer1k} USD por 1 000 cuentas (verifícala en su web).` : ""}`;
  // Aviso de envío
  $("disclose").innerHTML = ok && p
    ? `Al pulsar el botón, la extensión enviará <b>@${esc(o)}</b> y tu clave a <b>${esc(p.label)}</b> (<code>${esc(p.host)}</code>) para obtener ${mode === "both" ? "sus <b>seguidores</b> y <b>seguidos</b>" : `sus <b>${LISTS[mode].toLowerCase()}</b>`}. Las cuentas recibidas se guardan solo en este navegador y se incorporan al caso sin borrar la captura web.`
    : "Indica un @usuario válido y elige el proveedor.";
  // Estado de las listas
  const active = lists().map(keyOf).filter(k => caps[k]?.status === "collecting");
  const resumable = lists().some(rel => caps[keyOf(rel)]?.status === "paused");
  $("start").disabled = busy || !ok || !p?.enabled;
  $("start").textContent = !ok ? "Indica el perfil" : active.length ? "Aplicar límites" : resumable && !$("restart").checked ? `Reanudar · enviar @${o} a ${p?.label}` : `Iniciar · enviar @${o} a ${p?.label}`;
  $("pauseAll").hidden = !active.length;
  $("jobs").innerHTML = ok ? lists().map(rel => jobCard(rel, caps)).join("") : "";
}

function jobCard(rel, caps) {
  const key = keyOf(rel), c = caps[key], j = c?.job, cv = coverage[rel] || {};
  const st = c?.status || "none";
  const label = { collecting: "En curso", paused: "Pausada", completed: "Finalizada", none: "Sin consultar" }[st];
  const declared = cv.declared;
  const pct = declared ? Math.min(100, Math.round((cv.union || 0) / declared * 100)) : null;
  const wait = j?.retryAt && j.retryAt > Date.now() ? Math.ceil((j.retryAt - Date.now()) / 1000) : 0;
  return `<div class="job ${st}">
    <div class="hd"><b>${LISTS[rel]} de @${esc(owner())}</b><span class="state ${st}">${label}</span>${c?.status === "collecting" ? `<button class="ghost" data-pause="${esc(key)}">Pausar</button>` : ""}<span class="small" style="margin-left:auto">${j?.lastPageAt ? "Última página " + esc(fmtDate(j.lastPageAt)) : ""}</span></div>
    <div class="nums">
      <div><b>${fmt(cv.web || 0)}</b><small>Observadas en X</small></div>
      <div><b>${fmt(cv.api || 0)}</b><small>Devueltas por la API (únicas en el caso)</small></div>
      <div><b style="color:var(--cyan)">${fmt(cv.added || 0)}</b><small>Añadidas al caso</small></div>
      <div><b>${declared != null ? fmt(declared) : "—"}</b><small>Total declarado por X</small></div>
    </div>
    ${pct != null ? `<div class="bar"><i style="width:${pct}%"></i></div>` : ""}
    <div class="small">${j ? `Páginas ${fmt(j.pages)} / ${fmt(j.limits?.maxPages)} · cuentas devueltas ${fmt(j.returned)} / ${fmt(j.limits?.maxAccounts)} · guardadas sin duplicar ${fmt(c.count)}${j.lastPage ? ` · última página: ${fmt(j.lastPage.returned)} recibidas, ${fmt(j.lastPage.added)} nuevas, ${fmt(j.lastPage.duplicates)} repetidas` : ""}${j.rateLimited ? ` · HTTP 429: ${fmt(j.rateLimited)}` : ""}${j.unsafeIds ? ` · ${fmt(j.unsafeIds)} ID descartados por formato numérico inseguro` : ""}` : "Aún no se ha consultado esta lista con este proveedor."}</div>
    ${wait ? `<div class="reason">Esperando ${wait} s antes de reintentar (Retry-After / límite de peticiones del proveedor).</div>` : ""}
    ${c?.reason ? `<div class="reason ${st === "completed" ? "ok" : ""}">${esc(c.reason)}</div>` : ""}
    ${cv.status ? `<div class="small">Estado de cobertura: <b>${esc(cv.status)}</b></div>` : ""}
  </div>`;
}

async function start() {
  if (busy || !validOwner()) return;
  const p = prov(); if (!p) return;
  busy = true; render(); say("");
  try {
    // El permiso se solicita primero, dentro del gesto del usuario.
    if (!p.permission) {
      const granted = await chrome.permissions.request({ origins: [p.origin] });
      if (!granted) throw new Error(`Sin permiso para ${p.host} no se puede consultar el proveedor.`);
    }
    const key = $("apiKey").value.trim();
    if (key) {
      const r = await chrome.runtime.sendMessage({ type: "API_SET_KEY", provider: p.id, key, remember: $("remember").checked });
      if (!r?.ok) throw new Error(r?.error || "No se pudo guardar la clave.");
      $("apiKey").value = "";
    } else if (!p.key.present) throw new Error("Introduce la clave del proveedor.");
    const r = await chrome.runtime.sendMessage({ type: "API_START", owner: owner(), mode, provider: p.id, restart: $("restart").checked,
      limits: { maxPages: Number($("maxPages").value), maxAccounts: Number($("maxAccounts").value), pageSize: Number($("pageSize").value) } });
    if (!r?.ok) throw new Error(r?.error || "No se pudo iniciar.");
    $("restart").checked = false;
    say(`Consulta en curso. Puedes cerrar esta ventana: continúa en segundo plano y el grafo se actualiza solo.`);
  } catch (err) { say(err.message, true); }
  finally { busy = false; await refresh(); }
}

async function pause(keys) {
  const r = await chrome.runtime.sendMessage({ type: "API_PAUSE", keys });
  say(r?.ok ? "Pausa solicitada. La página en curso se guarda antes de detenerse." : r?.error || "No se pudo pausar.", !r?.ok);
  refresh();
}

function say(text, err = false) { $("msg").textContent = text; $("msg").classList.toggle("err", !!err); }
