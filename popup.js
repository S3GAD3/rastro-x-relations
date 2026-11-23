const $ = id => document.getElementById(id);
let tab = null, ctx = null, status = null, isX = false;
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = n => Number(n || 0).toLocaleString("es-ES");
const REL = { followers: "Seguidores", following: "Seguidos" };
const avatarCache = new Map();

document.addEventListener("DOMContentLoaded", init);
$("profile").onclick = () => toTab({type:"SAVE_PROFILE"});
$("graph").onclick = () => openPage("graph.html");
$("table").onclick = () => openPage("results.html");
$("start").onclick = () => toTab({ type: "START_CAPTURE", replace: false });
$("restart").onclick = () => { if (confirm("Se borrará la captura previa de esta lista y comenzará de cero. ¿Continuar?")) toTab({ type: "START_CAPTURE", replace: true }); };
$("capture").onclick = () => toTab({ type: "CAPTURE_VISIBLE" });
$("finish").onclick = () => toTab({ type: "FINISH_CAPTURE" });
$("clear").onclick = clearAll;
for (const id of ["caseRef", "investigator", "unit", "caseNotes"]) $(id).addEventListener("change", saveCase);
$("preserve").onchange = e => chrome.runtime.sendMessage({ type: "SET_SETTINGS", settings: { preserveAvatars: e.target.checked } });
$("maxRecords").onchange = e => chrome.runtime.sendMessage({ type: "SET_SETTINGS", settings: { maxRecords: Number(e.target.value) } });

async function init() {
  const forced = Number(new URLSearchParams(location.search).get("tab"));
  [tab] = forced ? [await chrome.tabs.get(forced)] : await chrome.tabs.query({ active: true, currentWindow: true });
  isX = /^https:\/\/(?:x|twitter)\.com\//.test(tab?.url || "");
  $("ver").textContent = "v" + chrome.runtime.getManifest().version;
  await loadStatus(true);
  await refreshCtx();
  // Sin sondeo continuo del almacenamiento: se reacciona a los cambios y solo se consulta la pestaña.
  let t = null;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !["session", "captures", "targets", "case_meta", "settings"].some(k => k in changes)) return;
    clearTimeout(t); t = setTimeout(() => loadStatus(false), 200);
  });
  setInterval(refreshCtx, 2000);
}

function openPage(p) { chrome.tabs.create({ url: chrome.runtime.getURL(p) }); window.close(); }

async function loadStatus(first = false) {
  status = await chrome.runtime.sendMessage({ type: "GET_STATUS" });
  if (!status?.ok) return;
  if (first) {
    $("caseRef").value = status.caseMeta.caseRef || "";
    $("investigator").value = status.caseMeta.investigator || "";
    $("unit").value = status.caseMeta.unit || "";
    $("caseNotes").value = status.caseMeta.notes || "";
    $("preserve").checked = !!status.settings.preserveAvatars;
    $("maxRecords").value = status.settings.maxRecords;
    if (!status.caseMeta.caseRef) $("caseBox").open = true;
  }
  $("caseSummary").textContent = status.caseMeta.caseRef || "Sin referencia";
  $("caseSummary").classList.toggle("missing", !status.caseMeta.caseRef);
  renderCtx();
  await renderTargets();
}

async function refreshCtx() {
  ctx = null;
  if (isX) ctx = await askTab({ type: "GET_CONTEXT" }).catch(() => ({ error: true }));
  if (status) renderCtx();
}

// Envía un mensaje a la pestaña; si el script no está cargado (pestaña abierta antes de instalar), lo inyecta y reintenta.
async function askTab(message) {
  try {
    const r = await chrome.tabs.sendMessage(tab.id, message);
    if (r) return r;
  } catch { /* sin script en la pestaña */ }
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
  await new Promise(r => setTimeout(r, 150));
  return chrome.tabs.sendMessage(tab.id, message);
}

function setStep(n) { document.querySelectorAll(".steps li").forEach((li, i) => { li.classList.toggle("done", i < n); li.classList.toggle("now", i === n); }); }

function renderCtx() {
  $("profile").hidden = !ctx?.owner || !!ctx.relation;
  const el = $("ctx");
  const s = status.session;
  const btn = (id, on) => { $(id).disabled = !on; };
  el.className = "ctx";
  $("cover").hidden = true;
  const off = () => { ["start", "capture", "restart"].forEach(i => btn(i, false)); btn("finish", false); };
  if (!status.caseMeta.caseRef) setStep(0);
  if (!isX) { el.innerHTML = "Abre <strong>x.com</strong>, entra en el perfil investigado y pulsa en sus <b>seguidores</b> o <b>seguidos</b>."; off(); if (status.caseMeta.caseRef) setStep(1); return; }
  if (ctx?.error) { el.className = "ctx err"; el.textContent = "La pestaña de X no responde. Recárgala con F5 y vuelve a abrir este panel."; off(); return; }
  if (!ctx) { el.textContent = "Comprobando la pestaña…"; off(); return; }
  if (!ctx.owner) { el.textContent = "Entra en el perfil investigado de X (x.com/usuario)."; off(); if (status.caseMeta.caseRef) setStep(1); return; }
  const key = ctx.relation ? `${ctx.owner.toLowerCase()}|${ctx.relation}` : "";
  const cap = key ? status.captures[key] : null;
  const tgt = status.targets[ctx.owner.toLowerCase()];
  const active = s?.token && s.tabId === tab?.id && s.owner.toLowerCase() === ctx.owner.toLowerCase() && s.relation === ctx.relation;
  el.innerHTML = `Objetivo <strong>@${esc(ctx.owner)}</strong> · ${ctx.relation ? REL[ctx.relation] : "<em>abre Seguidores o Seguidos</em>"}${active ? " · <strong class='live'>● capturando</strong>" : ""}${s && !active ? `<br><small class="muted">Captura abierta en @${esc(s.owner)} · ${REL[s.relation]}</small>` : ""}`;
  if (cap) {
    const declared = ctx.relation === "followers" ? tgt?.followersDeclared : tgt?.followingDeclared;
    const pct = declared ? Math.min(100, Math.round(cap.count / declared * 100)) : null;
    $("cover").hidden = false;
    $("coverBar").style.width = `${pct ?? 100}%`;
    $("coverTxt").textContent = `${fmt(cap.count)} capturados${declared ? ` de ${fmt(declared)} declarados (${pct} %)` : ""}${cap.status === "completed" ? " · finalizada" : ""}`;
  }
  $("start").textContent = active ? "Capturando ✓" : cap?.count ? "Continuar captura" : "Iniciar captura";
  btn("start", !active && !!ctx.relation);
  btn("capture", !!active);
  btn("finish", !!active);
  btn("restart", !!cap);
  if (status.caseMeta.caseRef) setStep(ctx.relation ? 2 : 1);
  if (!ctx.relation) hint("Pulsa en «seguidores» o «seguidos» del perfil para abrir la lista.");
  else if (active) hint("Desplaza la lista en X hasta el final: con la captura continua se registra sola.");
  else if (!ctx.listOpen) hint("No detecto la lista abierta. Si lo está, pulsa igualmente; si falla, usa «Diagnóstico».");
  else hint("");
}

async function renderTargets() {
  const box = $("targets");
  const byOwner = Object.create(null);
  for (const t of Object.values(status.targets)) byOwner[t.username.toLowerCase()] = {owner:t.username, caps:{}};
  for (const c of Object.values(status.captures)) { const o = (byOwner[c.owner.toLowerCase()] ||= { owner: c.owner, caps: {} }); if ((c.source || "web") === "web") o.caps[c.relation] = c; else (o.ext ||= []).push(c); }
  const owners = Object.values(byOwner).sort((a, b) => a.owner.localeCompare(b.owner));
  $("tcount").textContent = owners.length ? `(${owners.length})` : "";
  $("graph").disabled = !owners.length;
  if (!owners.length) { box.innerHTML = `<div class="empty">Aún no hay capturas. Abre la lista de un perfil y pulsa «Iniciar captura».</div>`; return; }
  const missing = owners.map(o => `av_${o.owner.toLowerCase()}`).filter(k => !avatarCache.has(k));
  if (missing.length) { const got = await chrome.storage.local.get(missing); for (const k of missing) avatarCache.set(k, got[k] || ""); }
  box.innerHTML = owners.map(o => {
    const t = status.targets[o.owner.toLowerCase()] || {};
    const av = avatarCache.get(`av_${o.owner.toLowerCase()}`);
    const chip = rel => {
      const c = o.caps[rel]; if (!c) return `<span class="chip">${REL[rel]}: —</span>`;
      const d = rel === "followers" ? t.followersDeclared : t.followingDeclared;
      return `<span class="chip ${c.status === "collecting" ? "on" : c.status === "completed" ? "ok" : ""}" title="${c.status === "completed" ? "Finalizada" : c.status === "collecting" ? "Abierta" : "Pausada"}">${REL[rel]}: ${fmt(c.count)}${d ? `/${fmt(d)}` : ""}<button data-del="${esc(o.owner)}|${rel}" title="Borrar esta lista">×</button></span>`;
    };
    return `<div class="t">${av ? `<img src="${av}" alt="">` : `<span class="ph">${esc(o.owner[0].toUpperCase())}</span>`}<div class="u"><a href="https://x.com/${esc(o.owner)}/" target="_blank">@${esc(o.owner)}</a><button class="ego" data-ego="${esc(o.owner.toLowerCase())}" title="Ver en el grafo con este perfil en el centro">◎ grafo</button></div><div class="l">${chip("followers")}${chip("following")}${(o.ext || []).map(c => `<span class="chip ${c.status === "collecting" ? "on" : c.status === "completed" ? "ok" : ""}" title="${esc(c.reason || "")}">${c.source === "csv" ? "CSV" : "API"} ${REL[c.relation]}: ${fmt(c.count)}</span>`).join("")}</div></div>`;
  }).join("");
  box.querySelectorAll("[data-del]").forEach(b => b.onclick = async () => {
    const [owner, relation] = b.dataset.del.split("|");
    if (!confirm(`¿Borrar la lista de ${REL[relation]} de @${owner}? Esta acción queda registrada.`)) return;
    await chrome.runtime.sendMessage({ type: "DELETE_CAPTURE", owner, relation });
  });
  box.querySelectorAll("[data-ego]").forEach(b => b.onclick = () => { chrome.tabs.create({ url: chrome.runtime.getURL(`graph.html#ego=${encodeURIComponent(b.dataset.ego)}`) }); window.close(); });
}

async function toTab(message) {
  if (!tab?.id) return;
  try {
    if (!isX) throw new Error("La pestaña activa no es X.");
    const r = await askTab(message);
    if (!r?.ok) throw new Error(r?.error || "No se pudo completar la acción.");
    if (message.type === "FINISH_CAPTURE") say("Captura finalizada.");
    if (message.type === "SAVE_PROFILE") say("Ficha guardada en Tabla · Exportar.");
    if ("added" in r) say(`+${r.added} nuevos · total ${fmt(r.count)}${r.endReached ? " · fin de lista detectado" : ""}`);
  } catch (e) { say(/Receiving end|Cannot access|context/i.test(e.message) ? "No puedo comunicarme con la pestaña. Recárgala (F5) y repite." : e.message); }
  refreshCtx();
}

async function saveCase() {
  await chrome.runtime.sendMessage({ type: "SET_CASE", meta: { caseRef: $("caseRef").value.trim(), investigator: $("investigator").value.trim(), unit: $("unit").value.trim(), notes: $("caseNotes").value.trim() } });
}

async function clearAll() {
  const ref = status?.caseMeta?.caseRef || "sin referencia";
  if (!confirm(`¿Eliminar el caso «${ref}» de este navegador? Se eliminarán perfiles, listas, notas, grafo, referencia y registro. Puedes guardar una copia antes con Exportar caso completo. Los archivos descargados se conservan.`)) return;
  const r = await chrome.runtime.sendMessage({type:"DELETE_CASE"});
  if (!r?.ok) { say(r?.error || "No se pudo eliminar el caso."); return; }
  avatarCache.clear();
  await loadStatus(true);
  say("Caso eliminado. Puedes iniciar uno nuevo.");
}

function say(t) { $("msg").textContent = t; $("msg").dataset.until = Date.now() + 6000; }
function hint(t) { if (Number($("msg").dataset.until || 0) < Date.now()) $("msg").textContent = t; }

$("diag").onclick = async () => {
  try {
    const r = await askTab({ type: "DIAGNOSE" });
    const txt = JSON.stringify(r.report, null, 1);
    await navigator.clipboard.writeText(txt).catch(() => {});
    $("diagOut").hidden = false; $("diagOut").textContent = txt;
    say("Diagnóstico copiado al portapapeles.");
  } catch (e) { $("diagOut").hidden = false; $("diagOut").textContent = "Sin respuesta de la pestaña: " + e.message; }
};
