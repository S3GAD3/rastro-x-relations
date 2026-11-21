const { CATEGORIES, TAGS, fmt, fmtDate, esc } = RIR;
const $ = id => document.getElementById(id);
let data = null, rows = [], page = 0, pageSize = 100, sortKey = "targetCount", sortDir = -1;
const selected = new Set();
let idFilter = null;   // selección recibida desde el grafo (?ids=)

$("deleteCase").addEventListener("click", async () => {
  if (await RIR.deleteCurrentCase()) location.reload();
});

document.addEventListener("DOMContentLoaded", async () => {
  for (const [k, c] of Object.entries(CATEGORIES)) if (k !== "isolated") $("fCat").add(new Option(c.label, k));
  $("fCat").add(new Option("⇄ Recíproco con algún objetivo (incluye comunes)", "_mutual"));
  for (const [k, t] of Object.entries(TAGS)) { if (k) { $("fTag").add(new Option(t.label, k)); $("bulkTag").add(new Option(t.label, k)); } }
  $("fTag").add(new Option("Sin etiqueta", "none"));
  $("bulkTag").add(new Option("— Quitar etiqueta —", "__clear"));
  const qs = new URLSearchParams(location.search);
  if (qs.get("q")) $("search").value = qs.get("q");
  if (qs.get("cat")) $("fCat").value = qs.get("cat");
  if (qs.get("ids")) idFilter = new Set(qs.get("ids").split(",").map(s => s.trim().toLowerCase()).filter(Boolean));
  await load();
  bind();
  // Actualización en vivo mientras se captura en otra pestaña
  let timer = null;
  let logTimer = null, avTimer = null;
  let pendingLoad = false;
  $("body").addEventListener("focusout", () => {
    if (pendingLoad) { pendingLoad = false; clearTimeout(timer); timer = setTimeout(load, 200); }
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !data) return;
    const keys = Object.keys(changes);
    // Fotos: se actualizan en sitio. Registro: solo se recarga la lista del registro.
    if (keys.some(k => k.startsWith("av_")) && RIR.applyAvatarChanges(changes, data.model).length) { clearTimeout(avTimer); avTimer = setTimeout(() => { if (!document.activeElement?.classList.contains("note")) render(); }, 1500); }
    if (keys.some(k => k.startsWith("logc_"))) { clearTimeout(logTimer); logTimer = setTimeout(async () => { data.log = await RIR.loadLog(); renderLog(); }, 800); }
    if (!keys.some(k => k.startsWith("rows_") || ["captures", "targets", "notes", "case_meta"].includes(k))) return;
    clearTimeout(timer);
    timer = setTimeout(() => { if (document.activeElement?.classList.contains("note")) pendingLoad = true; else load(); }, 1200);
  });
});

let loadId = 0;
async function load() {
  const id = ++loadId;
  const next = await RIR.loadCase();
  if (id !== loadId) return;
  data = next;
  for (const selectedId of selected) if (!data.model.nodes.has(selectedId)) selected.delete(selectedId);
  const cm = data.caseMeta;
  $("caseChip").innerHTML = cm.caseRef ? `Caso <b>${esc(cm.caseRef)}</b>${cm.investigator ? ` · ${esc(cm.investigator)}` : ""}` : "Caso sin referencia (defínela en el popup)";
  const cur = $("fTarget").value;
  $("fTarget").length = 1;
  for (const id of data.model.targetIds) $("fTarget").add(new Option("@" + data.model.nodes.get(id).username, id));
  $("fTarget").value = cur;
  renderCards(); renderTargets(); renderLog(); apply();
}

function renderCards() {
  const nodes = [...data.model.nodes.values()];
  const count = c => nodes.filter(n => n.category === c).length;
  const items = [
    ["Objetivos", data.model.targetIds.length, "target"],
    ["Perfiles relacionados", nodes.length - data.model.targetIds.length, ""],
    ["Comunes (≥2 objetivos)", count("common"), "common"],
    ["Recíprocos con algún objetivo", nodes.filter(n => !n.isTarget && n.mutualCount > 0).length, "_mutual"],
    ["Pares vinculados", data.model.edges.size, null],
    ["Etiquetados", nodes.filter(n => n.tag).length, "tagged"]
  ];
  $("cards").innerHTML = items.map(([l, v, k]) => `<div data-card="${k ?? ""}"><span>${fmt(v)}</span><small>${k && CATEGORIES[k] ? `<i class="dot" style="background:${CATEGORIES[k].color}"></i>` : k === "_mutual" ? `<i class="dot" style="background:${CATEGORIES.mutual.color}"></i>` : ""}${l}</small></div>`).join("");
  $("idChip").hidden = !idFilter;
  if (idFilter) $("idChipTxt").textContent = `Mostrando ${fmt(idFilter.size)} perfiles enviados desde el grafo`;
}

function renderTargets() {
  const box = $("targets");
  if (!data.model.targetIds.length) { box.innerHTML = ""; return; }
  box.innerHTML = data.model.targetIds.map(id => {
    const n = data.model.nodes.get(id), t = data.targets[id] || {};
    const line = rel => {
      const c = data.captures[`${id}|${rel}`], d = rel === "followers" ? t.followersDeclared : t.followingDeclared;
      const pct = c && d ? Math.min(100, Math.round(c.count / d * 100)) : null;
      return `<div class="cv"><span>${rel === "followers" ? "Seguidores" : "Seguidos"}</span><div class="bar"><i style="width:${c ? (pct ?? 100) : 0}%"></i></div><span>${c ? fmt(c.count) : "—"}${d ? ` / ${fmt(d)}` : ""}${pct != null ? ` · ${pct}%` : ""}</span></div>`;
    };
    const img = n.avatar ? `<img src="${n.avatar}" alt="">` : `<span class="ph">${esc(n.username[0].toUpperCase())}</span>`;
    const s = data.model.targetStats.get(id) || {};
    return `<div class="tg">${img}<div class="n"><a href="https://x.com/${esc(n.username)}/" target="_blank" rel="noopener noreferrer">@${esc(n.username)}</a><small>${esc(t.displayName || "")}${t.isPrivate ? " · privada" : ""}</small><details><summary>Ficha de X</summary>${[["Biografía",t.bio],["Ubicación",t.location],["Web",t.website],["Alta",t.joined],["Ficha UTC",t.observedAt]].filter(([,v])=>v).map(([k,v])=>`<p><b>${k}</b> ${esc(v)}</p>`).join("") || "Abre el perfil y pulsa Guardar ficha."}</details></div>${line("followers")}${line("following")}<div class="tq"><button data-tq="${esc(id)}" title="Filtrar la tabla por sus recíprocos">⇄ ${fmt(s.mutual)} recíprocos</button>${data.model.targetIds.length > 1 ? `<span>◆ ${fmt(s.common)} comunes</span>` : ""}<a href="graph.html#ego=${encodeURIComponent(id)}&mode=mutual" title="Ver en el grafo con el perfil en el centro">◎ grafo</a></div></div>`;
  }).join("");
}

function currentFilter() {
  const q = $("search").value.trim().toLowerCase(), tgt = $("fTarget").value, cat = $("fCat").value, tag = $("fTag").value, ver = $("fVer").checked, note = $("fNote").checked;
  return n => {
    if (idFilter && !idFilter.has(n.id)) return false;
    if (tgt && n.id !== tgt && !n.targets.has(tgt)) return false;
    if (cat === "_mutual") { const l = tgt ? n.targets.get(tgt) : null; if (n.isTarget || !(tgt ? l?.follower && l?.following : n.mutualCount > 0)) return false; }
    else if (cat && n.category !== cat) return false;
    if (tag === "any" && !n.tag) return false;
    if (tag === "none" && n.tag) return false;
    if (tag !== "*" && tag !== "any" && tag !== "none" && n.tag !== tag) return false;
    if (ver && !n.verified) return false;
    if (note && !n.note) return false;
    if (q && !`${n.username} ${n.displayName} ${n.note}`.toLowerCase().includes(q)) return false;
    return true;
  };
}

function apply() {
  const f = currentFilter();
  rows = [...data.model.nodes.values()].filter(f);
  rows.sort((a, b) => {
    let va = a[sortKey], vb = b[sortKey];
    if (sortKey === "category") { va = CATEGORIES[a.category].order; vb = CATEGORIES[b.category].order; }
    if (sortKey === "tag") { va = a.tag || "~"; vb = b.tag || "~"; }
    if (typeof va === "string") return va.localeCompare(vb) * sortDir || a.username.localeCompare(b.username);
    return ((va || 0) - (vb || 0)) * sortDir || a.username.localeCompare(b.username);
  });
  document.querySelectorAll("th[data-sort]").forEach(th => th.className = th.dataset.sort === sortKey ? (sortDir > 0 ? "asc" : "desc") : "");
  page = Math.min(page, Math.max(0, Math.ceil(rows.length / pageSize) - 1));
  render();
}

function render() {
  const start = page * pageSize, vis = rows.slice(start, start + pageSize);
  const tagOptions = Object.entries(TAGS).map(([k, t]) => `<option value="${k}">${t.label}</option>`).join("");
  $("body").innerHTML = vis.map(n => {
    const cat = CATEGORIES[n.category], tag = TAGS[n.tag];
    const rel = esc(n.relationText).replace(/(@[A-Za-z0-9._]+):/g, "<b>$1</b>:").replace(/recíproco/g, '<span class="mut">⇄ recíproco</span>');
    return `<tr data-id="${esc(n.id)}" class="${selected.has(n.id) ? "sel" : ""}">
      <td class="c"><input type="checkbox" class="rowsel" ${selected.has(n.id) ? "checked" : ""}></td>
      <td>${n.avatar || n.avatarUrl ? `<img class="avatar" loading="lazy" referrerpolicy="no-referrer" src="${esc(n.avatar || n.avatarUrl)}" alt="" style="border-color:${tag?.color || cat.color}">` : `<span class="placeholder">${esc(n.username[0].toUpperCase())}</span>`}</td>
      <td class="un"><a href="https://x.com/${esc(n.username)}/" target="_blank" rel="noopener noreferrer">${esc(n.username)}</a>${n.verified ? '<span class="ver" title="Verificado">✔</span>' : ""}</td>
      <td>${esc(n.displayName) || "<span style='color:#5f78b8'>—</span>"}</td>
      <td><span class="pill" style="color:${cat.color}"><i class="dot" style="background:${cat.color}"></i>${cat.label}</span></td>
      <td style="text-align:center;font-weight:700">${n.isTarget ? "—" : n.targetCount}</td>
      <td class="rel">${rel || (n.isTarget ? "Perfil objetivo" : "")}</td>
      <td><select class="tagsel" style="${tag?.color ? `border-color:${tag.color};color:${tag.color}` : ""}">${tagOptions.replace(`value="${n.tag}"`, `value="${n.tag}" selected`)}</select></td>
      <td><input class="note" value="${esc(n.note)}" placeholder="Añadir nota…" maxlength="4000"></td>
      <td style="white-space:nowrap;color:#9db3e6">${fmtDate(n.firstSeen)}</td>
      <td><div class="act"><button data-act="graph" title="Ver en el grafo">Grafo</button></div></td>
    </tr>`;
  }).join("");
  $("body").querySelectorAll("img.avatar").forEach(img => img.addEventListener("error", () => { const s = document.createElement("span"); s.className = "placeholder"; s.textContent = img.closest("tr").dataset.id[0].toUpperCase(); img.replaceWith(s); }, { once: true }));
  $("empty").hidden = rows.length > 0;
  $("range").textContent = rows.length ? `${fmt(start + 1)}–${fmt(Math.min(start + pageSize, rows.length))} de ${fmt(rows.length)} perfiles` : "0 perfiles";
  $("prev").disabled = page === 0;
  $("next").disabled = start + pageSize >= rows.length;
  $("selAll").checked = vis.length > 0 && vis.every(n => selected.has(n.id));
  updateBulk();
}

function updateBulk() { $("bulk").hidden = selected.size === 0; $("selCount").textContent = fmt(selected.size); }

function renderLog() {
  const log = data.log.slice(-500).reverse();
  $("logCount").textContent = `(${fmt(data.log.length)})`;
  $("logList").innerHTML = log.map(l => { const { ts, action, ...rest } = l; return `<div><span>${esc(fmtDate(ts))}</span> <i>${esc(action)}</i> ${esc(Object.entries(rest).filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => `${k}=${v}`).join(" · "))}</div>`; }).join("") || "<div>Sin entradas.</div>";
}

function bind() {
  let t;
  $("search").addEventListener("input", () => { clearTimeout(t); t = setTimeout(() => { page = 0; apply(); }, 150); });
  ["fTarget", "fCat", "fTag", "fVer", "fNote"].forEach(id => $(id).addEventListener("change", () => { page = 0; apply(); }));
  $("pageSize").addEventListener("change", e => { pageSize = Number(e.target.value); page = 0; render(); });
  $("prev").onclick = () => { page = Math.max(0, page - 1); render(); };
  $("next").onclick = () => { page += 1; render(); };
  document.querySelectorAll("th[data-sort]").forEach(th => th.addEventListener("click", () => { const k = th.dataset.sort; sortDir = sortKey === k ? -sortDir : (k === "targetCount" ? -1 : 1); sortKey = k; apply(); }));
  $("cards").addEventListener("click", e => {
    const k = e.target.closest("[data-card]")?.dataset.card; if (k === undefined) return;
    $("fTag").value = k === "tagged" ? "any" : "*";
    $("fCat").value = CATEGORIES[k] || k === "_mutual" ? k : "";
    page = 0; apply();
  });
  $("selAll").addEventListener("change", e => { const vis = rows.slice(page * pageSize, page * pageSize + pageSize); vis.forEach(n => e.target.checked ? selected.add(n.id) : selected.delete(n.id)); render(); });
  $("body").addEventListener("change", async e => {
    const tr = e.target.closest("tr"); if (!tr) return;
    const id = tr.dataset.id, n = data.model.nodes.get(id);
    if (e.target.classList.contains("rowsel")) { e.target.checked ? selected.add(id) : selected.delete(id); tr.classList.toggle("sel", e.target.checked); updateBulk(); }
    if (e.target.classList.contains("tagsel")) { n.tag = e.target.value; await chrome.runtime.sendMessage({ type: "SET_NOTE", usernames: [id], tag: n.tag }); render(); }
    if (e.target.classList.contains("note")) { n.note = e.target.value; await chrome.runtime.sendMessage({ type: "SET_NOTE", usernames: [id], note: n.note }); RIR.toast(`Nota guardada para <b>@${esc(n.username)}</b>`); }
  });
  $("body").addEventListener("click", e => {
    const b = e.target.closest("button[data-act]"); if (!b) return;
    const id = b.closest("tr").dataset.id;
    if (b.dataset.act === "graph") location.href = `graph.html#focus=${encodeURIComponent(id)}`;
  });
  $("bulkTag").addEventListener("change", async e => {
    const v = e.target.value; if (!v) return;
    const tag = v === "__clear" ? "" : v;
    await chrome.runtime.sendMessage({ type: "SET_NOTE", usernames: [...selected], tag });
    for (const id of selected) { const n = data.model.nodes.get(id); if (n) n.tag = tag; }
    RIR.toast(`${fmt(selected.size)} perfiles etiquetados como <b>${esc(TAGS[tag].label)}</b>`);
    e.target.value = ""; render(); renderCards();
  });
  $("bulkGraph").onclick = () => location.href = `graph.html#select=${encodeURIComponent([...selected].join(","))}`;
  const menu = $("exportMenu");
  $("exportBtn").onclick = e => { e.stopPropagation(); menu.classList.toggle("open"); };
  document.addEventListener("click", () => menu.classList.remove("open"));
  menu.querySelector(".menu-list").addEventListener("click", e => { const b = e.target.closest("[data-exp]"); if (b) { menu.classList.remove("open"); doExport(b.dataset.exp); } });
  $("targets").addEventListener("click", e => { const b = e.target.closest("[data-tq]"); if (!b) return; $("fTarget").value = b.dataset.tq; $("fCat").value = "_mutual"; page = 0; apply(); });
  $("idChipX").onclick = () => { idFilter = null; history.replaceState(null, "", "results.html"); renderCards(); page = 0; apply(); };
  $("importBtn").onclick = () => $("importFile").click();
  $("importFile").addEventListener("change", importCase);
  $("logCsv").onclick = () => RIR.exportBlob(new Blob([RIR.toCsv(RIR.logRows(data.log))], { type: "text/csv;charset=utf-8" }), `${RIR.filePrefix(data.caseMeta)}_registro.csv`, { tipo: "registro" });

  document.addEventListener("keydown", e => { if (e.key === "/" && document.activeElement.tagName !== "INPUT") { e.preventDefault(); $("search").focus(); } });
}

let exporting = false;
async function doExport(kind) {
  if (exporting) { RIR.toast("Hay una exportación en curso…"); return; }
  exporting = true;
  try { await runExport(kind); }
  catch (err) { RIR.toast(`No se pudo exportar: ${esc(err.message)}`, { timeout: 8000 }); }
  finally { exporting = false; }
}
async function runExport(kind) {
  const prefix = RIR.filePrefix(data.caseMeta);
  const ids = new Set(rows.map(n => n.id));
  const filtered = rows.length !== data.model.nodes.size;
  // Añade el objetivo como contexto solo cuando participa en un vínculo seleccionado.
  const selectedTarget = $("fTarget").value;
  for (const node of rows) {
    for (const id of node.targets.keys()) if (!selectedTarget || selectedTarget === id) ids.add(id);
  }
  const needsView = !["zip","json","xlsx"].includes(kind) && (filtered || kind.endsWith("-view"));
  const view = needsView ? RIR.exportView(data, ids) : data;
  if (kind === "zip" || kind === "zip-view") {
    RIR.toast("Preparando paquete de evidencias…", { timeout: 2500 });
    const pkg = await RIR.buildPackage(view, kind === "zip" ? { title: "Caso completo" } : { ids, title: "Vista filtrada de la tabla" });
    await RIR.exportBlob(pkg.blob, kind === "zip" ? pkg.name : pkg.name.replace("_paquete", "_paquete_vista"), { tipo: kind === "zip" ? "paquete_zip" : "paquete_zip_vista", ficheros: pkg.files.length, perfiles: kind === "zip" ? data.model.nodes.size : ids.size });
    data.log = await RIR.loadLog(); renderLog();
    return;
  }
  const map = {
    "report": () => [RIR.buildHtmlReport(view, filtered ? { nodeFilter: n => ids.has(n.id), title: "Vista filtrada de la tabla" } : { title: "Caso completo" }), `${prefix}_informe${filtered ? "_vista" : ""}.html`, { tipo: "informe_html", perfiles: filtered ? ids.size : data.model.nodes.size }],
    "xlsx": () => [RIR.buildExcel(data), `${prefix}.xlsx`, { tipo: "excel_completo", perfiles: data.model.nodes.size }],
    "xlsx-view": () => [RIR.buildExcel(view), `${prefix}_vista.xlsx`, { tipo: "excel_vista", perfiles: rows.length }],
    "csv-nodes": () => [RIR.buildNodesCsv(rows.map(n => view.model.nodes.get(n.id))), `${prefix}_perfiles.csv`, { tipo: "csv_perfiles", perfiles: rows.length }],
    "csv-edges": () => [RIR.buildEdgesCsv(view.model, ids), `${prefix}_aristas.csv`, { tipo: "csv_aristas" }],
    "gexf": () => [RIR.buildGexf(view.model, ids, null, data.caseMeta), `${prefix}.gexf`, { tipo: "gexf" }],
    "graphml": () => [RIR.buildGraphml(view.model, ids), `${prefix}.graphml`, { tipo: "graphml" }],
    "json": () => [RIR.buildCaseJson(data), `${prefix}_caso.json`, { tipo: "caso_json" }]
  };
  const [blob, name, detail] = map[kind]();
  await RIR.exportBlob(blob, name, detail);
  data.log = await RIR.loadLog();
  renderLog();
}

async function importCase(e) {
  const file = e.target.files[0]; e.target.value = "";
  if (!file) return;
  try {
    const buf = await file.arrayBuffer();
    const hash = await RIR.sha256Hex(buf);
    const json = JSON.parse(new TextDecoder().decode(buf));
    if (!confirm(`Importar «${file.name}» y fusionarlo con el caso actual?\nSHA-256: ${hash}`)) return;
    const r = await chrome.runtime.sendMessage({ type: "IMPORT_CASE", data: json, fileName: file.name, sha256: hash });
    if (!r?.ok) throw new Error(r?.error);
    RIR.toast(`Importados <b>${fmt(r.imported)}</b> registros nuevos desde ${esc(file.name)}`);
    await load();
  } catch (err) { RIR.toast(`No se pudo importar: ${esc(err.message)}`); }
}
