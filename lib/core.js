/* RASTRO X-RELATIONS · núcleo compartido (tabla y grafo)
 * Construye el modelo de relaciones multi-objetivo y ofrece exportadores con hash SHA-256.
 */
(() => {
  const CATEGORIES = {
    isolated:  { label: "Sin vínculo en la vista", color: "#77869a", order: 5 },
    target:    { label: "Objetivo",               color: "#4274b8", order: 0 },
    common:    { label: "Común (≥2 objetivos)",   color: "#FFC233", order: 1 },
    mutual:    { label: "Recíproco",              color: "#00ECFA", order: 2 },
    follower:  { label: "Solo seguidor",          color: "#4C8DFF", order: 3 },
    following: { label: "Solo seguido",           color: "#7CF29A", order: 4 }
  };
  const TAGS = {
    "":            { label: "Sin etiqueta",        color: "" },
    sospechoso:    { label: "Sospechoso",          color: "#FF4D5E" },
    interes:       { label: "De interés",          color: "#FF9F1C" },
    identificado:  { label: "Identificado",        color: "#2EE6A8" },
    victima:       { label: "Víctima / testigo",   color: "#B388FF" },
    descartado:    { label: "Descartado",          color: "#7A869A" }
  };
  const REL_LABEL = { followers: "Seguidores", following: "Seguidos" };
  const linkText = l => l.follower && l.following ? "Recíproco" : l.follower ? "Seguidor" : l.following ? "Seguido" : "";

  /* ---------- Carga y modelo ---------- */
  // Las fotos preservadas se cachean: las recargas en vivo no vuelven a leer decenas de MB de imágenes.
  const avatarCache = new Map();
  async function loadCase() {
    const store = chrome.storage.local;
    let all;
    if (store.getKeys) {
      const keys = await store.getKeys();
      const avKeys = keys.filter(k => k.startsWith("av_"));
      all = await store.get(keys.filter(k => !k.startsWith("av_")));
      const live = new Set(avKeys.map(k => k.slice(3)));
      for (const k of [...avatarCache.keys()]) if (!live.has(k)) avatarCache.delete(k);
      const missing = avKeys.filter(k => !avatarCache.has(k.slice(3)));
      for (let i = 0; i < missing.length; i += 2000) {
        const got = await store.get(missing.slice(i, i + 2000));
        for (const [k, v] of Object.entries(got)) avatarCache.set(k.slice(3), v);
      }
    } else {
      all = await store.get(null);
      avatarCache.clear();
      for (const k of Object.keys(all)) if (k.startsWith("av_")) { avatarCache.set(k.slice(3), all[k]); delete all[k]; }
    }
    const captures = all.captures || {}, targets = all.targets || {}, notes = all.notes || {};
    const rowsByCap = {};
    for (const key of Object.keys(all).filter(k => k.startsWith("rows_")).sort()) {
      const capKey = key.slice(5, key.lastIndexOf("_"));
      const list = (rowsByCap[capKey] ||= []);
      for (const r of all[key] || []) list.push(r);
    }
    const data = { captures, targets, notes, rowsByCap, avatars: avatarCache, caseMeta: all.case_meta || {}, log: logFrom(all), settings: all.settings || {}, session: all.session || null, graphLayout: all.graph_layout || null };
    data.model = buildModel(data);
    return data;
  }

  function logFrom(all) {
    const out = Array.isArray(all.log) ? all.log.slice() : [];
    for (const k of Object.keys(all).filter(k => k.startsWith("logc_")).sort()) out.push(...(all[k] || []));
    return out;
  }
  async function loadLog() {
    const store = chrome.storage.local;
    const keys = store.getKeys ? (await store.getKeys()).filter(k => k === "log" || k.startsWith("logc_")) : null;
    return logFrom(keys ? await store.get(keys) : await store.get(null));
  }

  // Aplica cambios de fotos recibidos por storage.onChanged sin recargar el caso. Devuelve los perfiles afectados.
  function applyAvatarChanges(changes, model) {
    const changed = [];
    for (const [k, ch] of Object.entries(changes)) {
      if (!k.startsWith("av_")) continue;
      const id = k.slice(3);
      if (ch.newValue) avatarCache.set(id, ch.newValue); else avatarCache.delete(id);
      const n = model?.nodes.get(id);
      if (n) { n.avatar = ch.newValue || ""; changed.push(id); }
    }
    return changed;
  }

  /* Fuentes de observación. «web» = vista en la interfaz de X; «api» = proveedor paginado; «csv» = lista importada. */
  const SOURCES = {
    web: { label: "Observada en X", short: "Web X", color: "#00ECFA" },
    api: { label: "Devuelta por la API", short: "API", color: "#FF9F1C" },
    csv: { label: "Lista CSV importada", short: "CSV", color: "#B388FF" }
  };
  const capSource = cap => (cap?.source === "api" || cap?.source === "csv" ? cap.source : "web");
  const validXid = v => (typeof v === "string" && /^[1-9]\d{0,24}$/.test(v) ? v : "");
  const srcList = set => [...(set || [])].sort((a, b) => Object.keys(SOURCES).indexOf(a) - Object.keys(SOURCES).indexOf(b));
  const srcText = set => srcList(set).map(k => SOURCES[k]?.short || k).join(" + ");

  // Conciliación: el ID numérico (cadena) manda cuando existe; el @usuario es la referencia provisional.
  // Mismo @usuario con IDs distintos → nodos separados y marcados (no se fusionan identidades dudosas).
  function buildModel({ captures, targets, notes, rowsByCap, avatars }) {
    const nodes = new Map(), edges = new Map(), byXid = new Map(), rowNode = new Map(), conflicts = [];
    const mk = (id, username) => {
      let n = nodes.get(id);
      if (!n) { n = { id, username, displayName: "", verified: false, avatarUrl: "", isTarget: false, targets: new Map(), firstSeen: "", lastSeen: "", sources: [], xid: "", aliases: [], srcSet: new Set(), conflict: false }; nodes.set(id, n); }
      return n;
    };
    const fill = (n, extra) => { for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null && v !== "" && k !== "isTarget" && !n[k]) n[k] = v; if (extra.isTarget) n.isTarget = true; return n; };
    const node = (username, extra = {}) => fill(mk(username.toLowerCase(), username), extra);
    const resolve = (username, xid) => {
      const u = username.toLowerCase();
      if (xid) {
        const known = byXid.get(xid);
        if (known) { if (known.username.toLowerCase() !== u && !known.aliases.some(a => a.toLowerCase() === u)) known.aliases.push(username); return known; }
        const ex = nodes.get(u);
        if (ex && !ex.xid) { ex.xid = xid; byXid.set(xid, ex); return ex; }
        if (ex && ex.xid !== xid) {
          const c = mk(`${u}~${xid}`, username); c.xid = xid; c.conflict = true; ex.conflict = true; byXid.set(xid, c);
          conflicts.push({ username, xids: [ex.xid, xid] });
          return c;
        }
        const n = mk(u, username); n.xid = xid; byXid.set(xid, n); return n;
      }
      return mk(u, username);
    };
    const edge = (fromId, toId, info) => {
      const [a, b] = fromId < toId ? [fromId, toId] : [toId, fromId];
      const key = `${a}|${b}`;
      let e = edges.get(key);
      if (!e) { e = { id: key, a, b, ab: false, ba: false, evidence: [], srcAB: new Set(), srcBA: new Set() }; edges.set(key, e); }
      if (fromId === a) { e.ab = true; e.srcAB.add(info.source); } else { e.ba = true; e.srcBA.add(info.source); }
      e.evidence.push({ from: fromId, to: toId, ...info });
      return e;
    };
    const newLink = () => ({ follower: false, following: false, src: { follower: new Set(), following: new Set() } });
    for (const t of Object.values(targets)) if (t?.username) node(t.username, { displayName: t.displayName, avatarUrl: t.avatarUrl, verified: t.verified, isTarget: true });
    for (const cap of Object.values(captures)) if (cap?.owner) node(cap.owner, { isTarget: true });
    // Primero las filas con ID (fijan identidades), después las que solo tienen @usuario.
    const capKeys = Object.keys(rowsByCap).filter(k => captures[k]?.owner).sort();
    for (const pass of [true, false]) for (const capKey of capKeys) {
      const cap = captures[capKey], source = capSource(cap);
      const owner = node(cap.owner, { isTarget: true });
      for (const r of rowsByCap[capKey]) {
        if (!r?.username) continue;
        const xid = validXid(r.xid);
        if (!!xid !== pass) continue;
        const n = fill(resolve(r.username, xid), { displayName: r.displayName, avatarUrl: r.avatarUrl, verified: r.verified || undefined });
        rowNode.set(r, n.id);
        if (n === owner) continue;
        if (r.capturedAt && (!n.firstSeen || r.capturedAt < n.firstSeen)) n.firstSeen = r.capturedAt;
        if (r.capturedAt && (!n.lastSeen || r.capturedAt > n.lastSeen)) n.lastSeen = r.capturedAt;
        n.srcSet.add(source);
        const provider = source === "web" ? "Interfaz web de X" : String(r.provider || cap.providerLabel || source);
        n.sources.push({ owner: cap.owner, relation: cap.relation, capturedAt: r.capturedAt, position: r.position, source, provider, page: r.page });
        const obs = { owner: cap.owner, relation: cap.relation, capturedAt: r.capturedAt, source, provider, list: `${REL_LABEL[cap.relation]} de @${cap.owner}` };
        const link = n.targets.get(owner.id) || newLink();
        if (cap.relation === "followers") { link.follower = true; link.src.follower.add(source); edge(n.id, owner.id, obs); }
        else { link.following = true; link.src.following.add(source); edge(owner.id, n.id, obs); }
        n.targets.set(owner.id, link);
        // Relación inversa vista desde el objetivo (para objetivos que aparecen en listas de otros objetivos)
        if (n.isTarget) {
          const back = owner.targets.get(n.id) || newLink();
          if (cap.relation === "followers") { back.following = true; back.src.following.add(source); } else { back.follower = true; back.src.follower.add(source); }
          owner.targets.set(n.id, back);
        }
      }
    }
    for (const n of nodes.values()) {
      const nk = n.id.includes("~") ? "" : n.id;
      n.note = notes[nk]?.note || "";
      n.tag = Object.hasOwn(TAGS, notes[nk]?.tag) ? notes[nk].tag : "";
      n.avatar = (avatars instanceof Map ? avatars.get(nk) : avatars?.[nk]) || "";
      n.degree = 0;
      n.targets.delete(n.id);
      n.targetCount = n.targets.size;
      n.mutualCount = [...n.targets.values()].filter(l => l.follower && l.following).length;
      n.category = categoryOf(n);
      n.relationText = relationText(n, nodes);
    }
    for (const e of edges.values()) { nodes.get(e.a).degree += 1; nodes.get(e.b).degree += 1; e.mutual = e.ab && e.ba; }
    const targetIds = [...nodes.values()].filter(n => n.isTarget).map(n => n.id).sort();
    // Resumen por objetivo: recíprocos, solo seguidores, solo seguidos y comunes
    const targetStats = new Map(targetIds.map(id => [id, { mutual: 0, follower: 0, following: 0, common: 0 }]));
    // Cobertura por objetivo y lista, por fuente (cuentas únicas tras conciliar)
    const blank = () => ({ web: 0, api: 0, csv: 0, added: 0, union: 0 });
    const coverage = new Map(targetIds.map(id => [id, { followers: blank(), following: blank() }]));
    for (const n of nodes.values()) {
      for (const [t, l] of n.targets) {
        const cv = coverage.get(t);
        if (cv) for (const [flag, rel] of [["follower", "followers"], ["following", "following"]]) {
          if (!l[flag]) continue;
          const c = cv[rel], src = l.src[flag];
          c.union++;
          for (const k of src) if (k in c) c[k]++;
          if (!src.has("web")) c.added++;
        }
        if (n.isTarget) continue;
        const s = targetStats.get(t); if (!s) continue;
        if (l.follower && l.following) s.mutual++; else if (l.follower) s.follower++; else s.following++;
        if (n.targetCount >= 2) s.common++;
      }
    }
    return { nodes, edges, targetIds, targetStats, coverage, rowNode, conflicts };
  }

  /* Cobertura de una lista: cifras por fuente y estado. Agotar el cursor no demuestra la totalidad. */
  function coverageInfo(data, id, relation) {
    const c = data.model.coverage?.get(id)?.[relation] || { web: 0, api: 0, csv: 0, added: 0, union: 0 };
    const t = data.targets[id] || {};
    const declared = relation === "followers" ? t.followersDeclared : t.followingDeclared;
    const caps = Object.values(data.captures).filter(cp => cp.owner?.toLowerCase() === id && cp.relation === relation);
    const web = caps.find(cp => capSource(cp) === "web"), apis = caps.filter(cp => capSource(cp) === "api"), csv = caps.find(cp => capSource(cp) === "csv");
    const exhausted = apis.some(cp => cp.job?.exhausted);
    const states = [];
    if (exhausted) states.push("Listado del proveedor agotado");
    if (c.union && !exhausted) states.push("Captura parcial");
    if (apis.some(cp => cp.status === "collecting")) states.push("Consulta API en curso");
    if (declared == null || declared === "") states.push("Cobertura indeterminada");
    if (!c.union) states.push("Sin datos");
    const pctU = declared ? Math.round(c.union / declared * 1000) / 10 : null;
    return { ...c, declared: declared ?? null, pct: pctU, exhausted, states, status: states.join(" · "), web_cap: web, api_caps: apis, csv_cap: csv,
      apiReason: apis.map(cp => cp.reason).filter(Boolean).join(" "), providers: apis.map(cp => cp.providerLabel || cp.provider).join(", ") };
  }

  function categoryOf(n) {
    if (n.isTarget) return "target";
    if (n.targetCount >= 2) return "common";
    const link = [...n.targets.values()][0];
    if (!link) return "isolated";
    if (link.follower && link.following) return "mutual";
    return link.follower ? "follower" : "following";
  }

  function relationText(n, nodes) {
    return [...n.targets.entries()].map(([t, l]) => `@${nodes.get(t)?.username || t}: ${linkText(l).toLowerCase()}`).join("; ");
  }
  // Procedencia por sentido: «sigue a @A [Web X + API]; @A le sigue [API]».
  function provenanceText(n, nodes) {
    return [...n.targets.entries()].map(([t, l]) => {
      const name = "@" + (nodes.get(t)?.username || t), parts = [];
      if (l.follower) parts.push(`sigue a ${name} [${srcText(l.src?.follower)}]`);
      if (l.following) parts.push(`${name} le sigue [${srcText(l.src?.following)}]`);
      return parts.join("; ");
    }).join("; ");
  }

  // Recalcula la red y las estadísticas con las observaciones incluidas en la vista.
  function exportView(data, ids) {
    const captures = {}, rowsByCap = {}, targets = Object.create(null);
    for (const id of data.model.targetIds) {
      if (ids.has(id)) targets[id] = data.targets[id] || {username: data.model.nodes.get(id).username};
    }
    for (const [key, cap] of Object.entries(data.captures)) {
      if (!ids.has(cap.owner.toLowerCase())) continue;
      const rows = (data.rowsByCap[key] || []).filter(row => ids.has(data.model.rowNode?.get(row) || row.username.toLowerCase()));
      captures[key] = {...cap, count: rows.length};
      rowsByCap[key] = rows;
    }
    const view = {...data, captures, rowsByCap, targets, log: [], filtered: true};
    view.model = buildModel(view);
    for (const id of ids) {
      if (view.model.nodes.has(id)) continue;
      const node = data.model.nodes.get(id);
      if (node) view.model.nodes.set(id, {...node, targets: new Map(), sources: [], degree: 0,
        targetCount: 0, mutualCount: 0, relationText: "", category: "isolated"});
    }
    return view;
  }

  /* ---------- Utilidades ---------- */
  const fmt = n => Number(n || 0).toLocaleString("es-ES");
  const fmtDate = iso => iso ? new Date(iso).toLocaleString("es-ES") : "";
  const stamp = () => { const d = new Date(), p = v => String(v).padStart(2, "0"); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const xmlEsc = s => String(s ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]));
  function csvCell(value) {
    let text = String(value ?? "");
    if (/^[\s\u0000-\u001f]*[=+\-@]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  }
  const toCsv = rows => "﻿" + rows.map(r => r.map(csvCell).join(";")).join("\r\n");
  function filePrefix(caseMeta) {
    const ref = String(caseMeta?.caseRef || "").replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
    return `RASTRO-X${ref ? "_" + ref : ""}_${stamp()}`;
  }
  const pct = (c, d) => d ? Math.round((c || 0) / d * 1000) / 10 + " %" : "";
  const statusTxt = s => ({ collecting: "Abierta", paused: "Pausada", completed: "Finalizada" }[s] || "Sin captura");
  const allNodeSources = n => srcText(n.srcSet);

  async function blobToDataUrl(blob) {
    const buf = new Uint8Array(await blob.arrayBuffer());
    let bin = "";
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return `data:${blob.type || "application/octet-stream"};base64,${btoa(bin)}`;
  }

  async function sha256Hex(buf) {
    const ab = buf instanceof Blob ? await buf.arrayBuffer() : buf instanceof Uint8Array ? buf : buf;
    const h = await crypto.subtle.digest("SHA-256", ab);
    return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, "0")).join("");
  }

  async function exportBlob(blob, name, detail = {}) {
    const hash = await sha256Hex(blob);
    const url = URL.createObjectURL(blob), a = document.createElement("a");
    a.href = url; a.download = name; document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    await chrome.runtime.sendMessage({ type: "LOG", action: "exportacion", detail: { fichero: name, bytes: blob.size, sha256: hash, ...detail } });
    toast(`<b>${esc(name)}</b><br>SHA-256: <code>${hash}</code>`, { copy: `${name}\nSHA-256: ${hash}`, timeout: 15000 });
    return hash;
  }

  function toast(html, opts = {}) {
    let box = document.getElementById("rir-toasts");
    if (!box) { box = document.createElement("div"); box.id = "rir-toasts"; document.body.append(box); }
    const t = document.createElement("div");
    t.className = "rir-toast";
    t.innerHTML = `<div>${html}</div>`;
    if (opts.copy) { const b = document.createElement("button"); b.textContent = "Copiar"; b.onclick = () => { navigator.clipboard.writeText(opts.copy); b.textContent = "Copiado"; }; t.append(b); }
    const x = document.createElement("button"); x.textContent = "×"; x.className = "x"; x.onclick = () => t.remove(); t.append(x);
    box.append(t);
    setTimeout(() => t.remove(), opts.timeout || 4000);
  }

  /* ---------- Exportadores ---------- */
  function nodeRow(n) {
    const mutualWith = [...n.targets.entries()].filter(([, l]) => l.follower && l.following).map(([t]) => "@" + t).join(", ");
    return [n.username, n.displayName, n.verified ? "Sí" : "No", CATEGORIES[n.category].label, n.targetCount, n.mutualCount || 0, mutualWith, n.degree, n.relationText, n.tag ? TAGS[n.tag]?.label || "" : "", n.note, `https://x.com/${n.username}/`, n.avatarUrl, n.firstSeen, n.avatar ? "Sí" : "No",
      n.xid || "", allNodeSources(n), n.sources?.length ? provenanceText(n, currentNodes || new Map()) : "", [n.conflict ? "Mismo @usuario con IDs distintos: no fusionado" : "", n.aliases?.length ? "Otros @usuario con el mismo ID: " + n.aliases.join(", ") : ""].filter(Boolean).join(" · ")];
  }
  let currentNodes = null;
  const NODE_HEADERS = ["Username", "Nombre visible", "Verificado", "Categoría", "Nº objetivos conectados", "Nº objetivos recíprocos", "Recíproco con", "Grado (conexiones)", "Relación con objetivos", "Etiqueta", "Nota del investigador", "URL perfil", "URL foto (CDN, caduca)", "Primera captura (ISO)", "Foto preservada", "ID X (cadena)", "Fuentes", "Procedencia por sentido", "Conciliación"];
  const NODE_WIDTHS = [26, 30, 11, 22, 14, 14, 30, 12, 50, 18, 40, 44, 50, 26, 12, 22, 16, 60, 40];

  function targetRows(data) {
    const { model, captures, targets } = data;
    const rows = [["Objetivo", "Nombre visible", "Privada", "Seguidores declarados", "Seguidores observados en X", "Cobertura web seguidores", "Seguidos declarados", "Seguidos observados en X", "Cobertura web seguidos", "Recíprocos (se siguen mutuamente)", "Solo le siguen", "Solo sigue", "Compartidos con otros objetivos", "Estado captura web seguidores", "Estado captura web seguidos", "Inicio captura", "Fin captura", "URL","Biografía","Ubicación declarada","Web visible","Alta mostrada","Fecha de ficha (UTC)"]];
    for (const id of model.targetIds) {
      const t = targets[id] || { username: model.nodes.get(id).username };
      const cf = captures[`${id}|followers`], cg = captures[`${id}|following`], s = model.targetStats.get(id) || {};
      const starts = [cf?.startedAt, cg?.startedAt].filter(Boolean).sort(), ends = [cf?.finishedAt, cg?.finishedAt].filter(Boolean).sort();
      rows.push([t.username, t.displayName || "", t.isPrivate == null ? "Sin observar" : t.isPrivate ? "Sí" : "Sin distintivo", t.followersDeclared ?? "", cf?.count ?? 0, pct(cf?.count, t.followersDeclared), t.followingDeclared ?? "", cg?.count ?? 0, pct(cg?.count, t.followingDeclared), s.mutual || 0, s.follower || 0, s.following || 0, s.common || 0, statusTxt(cf?.status), statusTxt(cg?.status), starts[0] || "", ends.at(-1) || "", `https://x.com/${t.username}/`,t.bio,t.location,t.website,t.joined,t.observedAt]);
    }
    return rows;
  }

  function coverageRows(data, ids = null) {
    const rows = [["Objetivo", "Lista", "Total declarado por X", "Observadas en X", "Devueltas por la API", "Importadas CSV", "Añadidas al caso (no vistas en la web)", "Total en el caso", "Cobertura sobre lo declarado", "Estado", "Proveedor", "Páginas API", "Cuentas devueltas (brutas)", "Motivo de fin o pausa", "Última página (UTC)", "Ficheros CSV"]];
    for (const id of data.model.targetIds) {
      if (ids && !ids.has(id)) continue;
      for (const rel of ["followers", "following"]) {
        const c = coverageInfo(data, id, rel);
        if (!c.union && !c.api_caps.length && !c.web_cap && !c.csv_cap) continue;
        const pages = c.api_caps.reduce((s, cp) => s + (cp.job?.pages || 0), 0), raw = c.api_caps.reduce((s, cp) => s + (cp.job?.returned || 0), 0);
        rows.push(["@" + data.model.nodes.get(id).username, REL_LABEL[rel], c.declared ?? "", c.web, c.api, c.csv, c.added, c.union, c.pct != null ? c.pct + " %" : "", c.status, c.providers, pages || "", raw || "", c.apiReason, c.api_caps.map(cp => cp.job?.lastPageAt).filter(Boolean).sort().at(-1) || "", (c.csv_cap?.imports || []).map(i => `${i.fileName} (${i.provider}, +${i.added})`).join("; ")]);
      }
    }
    return rows;
  }

  function buildExcel(data, nodeFilter = null) {
    const { model, captures, caseMeta, log, rowsByCap } = data;
    currentNodes = model.nodes;
    const nodes = [...model.nodes.values()].filter(n => !nodeFilter || nodeFilter(n)).sort((a, b) => a.username.localeCompare(b.username));
    const ids = new Set(nodes.map(n => n.id));
    const tIds = model.targetIds.filter(id => ids.has(id));
    const sum = [
      ["RASTRO X-RELATIONS", "Valor"],
      ["Referencia del caso", caseMeta.caseRef || ""],
      ["Investigador / ID", caseMeta.investigator || ""],
      ["Organización o equipo", caseMeta.unit || ""],
      ["Observaciones", caseMeta.notes || ""],
      ["Fecha de generación", new Date().toLocaleString("es-ES") + " (" + new Date().toISOString() + ")"],
      ["Versión de la herramienta", chrome.runtime.getManifest().version],
      ["Perfiles objetivo", tIds.length],
      ["Perfiles en el libro", nodes.length],
      ["Pares de cuentas vinculadas", [...model.edges.values()].filter(e => ids.has(e.a) && ids.has(e.b)).length],
      ["Perfiles comunes a ≥2 objetivos", nodes.filter(n => n.category === "common").length],
      ["Perfiles recíprocos con algún objetivo", nodes.filter(n => !n.isTarget && n.mutualCount > 0).length],
      ["Perfiles etiquetados", nodes.filter(n => n.tag).length],
      ["Filtro aplicado", data.filtered || nodeFilter ? "Sí (exportación de la vista filtrada)" : "No (caso completo)"],
      ["Nota metodológica", METHOD_NOTE]
    ];
    // Una fila por observación: la misma relación vista en la web y en la API aparece dos veces, con su fuente.
    const edgeRows = [["Origen (sigue a →)", "Destino", "Tipo", "Recíproca", "Lista de captura", "Objetivo de la captura", "Fecha captura (ISO)", "URL lista observada", "Fuente", "Proveedor", "ID X de la cuenta listada", "Página API"]];
    const nid = r => model.rowNode?.get(r) || r.username.toLowerCase();
    for (const [capKey, rows] of Object.entries(rowsByCap)) {
      const cap = captures[capKey]; if (!cap || !ids.has(cap.owner.toLowerCase())) continue;
      const src = capSource(cap);
      for (const r of rows) {
        const id = nid(r);
        if (!ids.has(id)) continue;
        const ownerId = cap.owner.toLowerCase();
        const [from, to] = cap.relation === "followers" ? [r.username, cap.owner] : [cap.owner, r.username];
        const e = model.edges.get([id, ownerId].sort().join("|"));
        edgeRows.push([from, to, "sigue a", e?.mutual ? "Sí" : "No", REL_LABEL[cap.relation], cap.owner, r.capturedAt, r.sourceUrl, SOURCES[src].label, src === "web" ? "Interfaz web de X" : r.provider || cap.providerLabel || "", r.xid || "", r.page || ""]);
      }
    }
    const nodeSheet = list => [NODE_HEADERS, ...list.map(nodeRow)];
    // Matriz de comunes: una columna por objetivo con el tipo de vínculo
    const commons = nodes.filter(n => n.category === "common").sort((a, b) => b.targetCount - a.targetCount || b.mutualCount - a.mutualCount || a.username.localeCompare(b.username));
    const matrix = [["Username", "Nombre visible", "Nº objetivos", "Nº recíprocos", ...tIds.map(id => "@" + model.nodes.get(id).username), "Etiqueta", "Nota", "URL perfil"],
      ...commons.map(n => [n.username, n.displayName, n.targetCount, n.mutualCount, ...tIds.map(id => n.targets.has(id) ? linkText(n.targets.get(id)) : ""), n.tag ? TAGS[n.tag]?.label || "" : "", n.note, `https://x.com/${n.username}/`])];
    // Recíprocos por objetivo: una fila por par (objetivo, perfil)
    const recip = [["Objetivo", "Username recíproco", "Nombre visible", "Categoría", "Nº objetivos conectados", "Etiqueta", "Nota", "URL perfil"]];
    for (const id of tIds) {
      const tn = model.nodes.get(id);
      for (const n of nodes) { const l = n.targets.get(id); if (!n.isTarget && l?.follower && l?.following) recip.push([tn.username, n.username, n.displayName, CATEGORIES[n.category].label, n.targetCount, n.tag ? TAGS[n.tag]?.label || "" : "", n.note, `https://x.com/${n.username}/`]); }
    }
    const sheets = [
      { name: "Resumen", rows: sum, widths: [36, 90] },
      { name: "Objetivos", rows: targetRows(data).filter((r, i) => i === 0 || ids.has(String(r[0]).toLowerCase())), widths: [24, 28, 9, 14, 14, 13, 14, 14, 13, 16, 13, 13, 16, 13, 13, 26, 26, 44] },
      { name: "Cobertura y procedencia", rows: coverageRows(data, new Set(tIds)), widths: [22, 12, 14, 14, 14, 12, 18, 12, 14, 44, 16, 10, 14, 60, 24, 50] },
      { name: "Perfiles", rows: nodeSheet(nodes.filter(n => !n.isTarget)), widths: NODE_WIDTHS },
      { name: "Comunes (matriz)", rows: matrix, widths: [26, 30, 12, 12, ...tIds.map(() => 16), 18, 40, 44] },
      { name: "Recíprocos por objetivo", rows: recip, widths: [24, 26, 30, 22, 14, 18, 40, 44] },
      { name: "Relaciones", rows: edgeRows, widths: [26, 26, 10, 10, 14, 24, 26, 50, 22, 18, 22, 10] },
      { name: "Etiquetados", rows: nodeSheet(nodes.filter(n => n.tag || n.note)), widths: NODE_WIDTHS }
    ];
    for (const [capKey, rows] of Object.entries(rowsByCap)) {
      const cap = captures[capKey]; if (!cap || !ids.has(cap.owner.toLowerCase())) continue;
      const list = rows.filter(r => ids.has(nid(r)));
      if (!list.length) continue;
      const src = capSource(cap);
      sheets.push({ name: `${cap.relation === "followers" ? "Sgd" : "Sig"}${src === "web" ? "" : " " + SOURCES[src].short} ${cap.owner}`, rows: [["Nº orden", "Username", "Nombre visible", "Verificado", "Recíproco con el objetivo", "URL perfil", "URL foto", "Fecha captura (ISO)", "Fuente", "ID X", "Página API"], ...list.map(r => { const l = model.nodes.get(nid(r))?.targets.get(cap.owner.toLowerCase()); return [r.position || "", r.username, r.displayName || "", r.verified ? "Sí" : "No", l?.follower && l?.following ? "Sí" : "No", `https://x.com/${r.username}/`, r.avatarUrl || "", r.capturedAt, SOURCES[src].label + (src === "web" ? "" : ` · ${r.provider || cap.providerLabel || ""}`), r.xid || "", r.page || ""]; })], widths: [9, 26, 30, 10, 14, 44, 50, 26, 30, 22, 10] });
    }
    if (!data.filtered) sheets.push({ name: "Registro actividad", rows: logRows(log), widths: [26, 22, 120] });
    return new Blob([window.RastroXlsx.buildWorkbook(sheets)], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  }

  function logRows(log) {
    return [["Fecha (ISO)", "Acción", "Detalle"], ...log.map(l => { const { ts, action, ...rest } = l; return [ts, action, Object.entries(rest).filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => `${k}: ${v}`).join(" · ")]; })];
  }

  function buildNodesCsv(nodes, model = null) { if (model) currentNodes = model.nodes; return new Blob([toCsv([NODE_HEADERS, ...nodes.map(nodeRow)])], { type: "text/csv;charset=utf-8" }); }
  const METHOD_NOTE = "Fuentes: «Observada en X» = registros que la interfaz web de X mostró a la sesión del investigador; «Devuelta por la API» = cuentas entregadas por un proveedor externo paginado; «Lista CSV» = lista importada de otro proveedor. Ninguna fuente certifica la totalidad de una lista: agotar el cursor del proveedor solo indica que no entregó más páginas. Compárese con el total declarado por X. Las cuentas se concilian por ID numérico cuando está disponible y, en su defecto, por @usuario (provisional). Las URL de foto del CDN caducan; ver «Foto preservada».";
  const dirSources = (e, forward) => srcText(forward ? e.srcAB : e.srcBA);
  const dirFirst = (e, fromId) => e.evidence.filter(o => o.from === fromId).map(o => o.capturedAt).filter(Boolean).sort()[0] || "";

  // Lista de aristas dirigidas: compatible con Gephi, Maltego (importación tabular) e i2 Analyst's Notebook.
  function buildEdgesCsv(model, ids = null) {
    const rows = [["Source", "Target", "Type", "Label", "Source_Name", "Target_Name", "Source_Category", "Target_Category", "Mutual", "Source_URL", "Target_URL", "Sources", "Observations", "First_observed_UTC", "Source_XID", "Target_XID"]];
    for (const e of model.edges.values()) {
      if (ids && !(ids.has(e.a) && ids.has(e.b))) continue;
      const A = model.nodes.get(e.a), B = model.nodes.get(e.b);
      const push = (f, t, fw) => rows.push([f.username, t.username, "Directed", "sigue a", f.displayName, t.displayName, CATEGORIES[f.category].label, CATEGORIES[t.category].label, e.mutual ? "Sí" : "No", `https://x.com/${f.username}/`, `https://x.com/${t.username}/`, dirSources(e, fw), e.evidence.filter(o => o.from === f.id).length, dirFirst(e, f.id), f.xid || "", t.xid || ""]);
      if (e.ab) push(A, B, true);
      if (e.ba) push(B, A, false);
    }
    return new Blob([toCsv(rows)], { type: "text/csv;charset=utf-8" });
  }

  function buildGexf(model, ids = null, positions = null, caseMeta = {}) {
    const ns = [...model.nodes.values()].filter(n => !ids || ids.has(n.id));
    const hex = c => { const v = parseInt(c.slice(1), 16); return `r="${v >> 16}" g="${(v >> 8) & 255}" b="${v & 255}"`; };
    const parts = [`<?xml version="1.0" encoding="UTF-8"?>\n<gexf xmlns="http://gexf.net/1.3" xmlns:viz="http://gexf.net/1.3/viz" version="1.3">\n<meta lastmodifieddate="${new Date().toISOString().slice(0, 10)}"><creator>RASTRO X-RELATIONS</creator><description>${xmlEsc(caseMeta.caseRef || "")}</description></meta>\n<graph defaultedgetype="directed" mode="static">\n<attributes class="node"><attribute id="0" title="nombre" type="string"/><attribute id="1" title="categoria" type="string"/><attribute id="2" title="objetivos_conectados" type="integer"/><attribute id="3" title="etiqueta" type="string"/><attribute id="4" title="nota" type="string"/><attribute id="5" title="verificado" type="boolean"/><attribute id="6" title="url" type="string"/><attribute id="7" title="relacion" type="string"/><attribute id="8" title="objetivos_reciprocos" type="integer"/><attribute id="9" title="id_x" type="string"/><attribute id="10" title="fuentes" type="string"/></attributes>\n<attributes class="edge"><attribute id="0" title="reciproca" type="boolean"/><attribute id="1" title="fuentes" type="string"/><attribute id="2" title="observaciones" type="integer"/></attributes>\n<nodes>\n`];
    for (const n of ns) {
      const p = positions?.get(n.id);
      const size = n.isTarget ? 20 : 4 + n.targetCount * 3 + (n.mutualCount ? 2 : 0);
      parts.push(`<node id="${xmlEsc(n.id)}" label="${xmlEsc(n.username)}"><attvalues><attvalue for="0" value="${xmlEsc(n.displayName)}"/><attvalue for="1" value="${xmlEsc(CATEGORIES[n.category].label)}"/><attvalue for="2" value="${n.targetCount}"/><attvalue for="3" value="${xmlEsc(n.tag ? TAGS[n.tag]?.label || "" : "")}"/><attvalue for="4" value="${xmlEsc(n.note)}"/><attvalue for="5" value="${n.verified}"/><attvalue for="6" value="https://x.com/${xmlEsc(n.username)}/"/><attvalue for="7" value="${xmlEsc(n.relationText)}"/><attvalue for="8" value="${n.mutualCount || 0}"/><attvalue for="9" value="${xmlEsc(n.xid || "")}"/><attvalue for="10" value="${xmlEsc(srcText(n.srcSet))}"/></attvalues><viz:color ${hex(CATEGORIES[n.category].color)}/><viz:size value="${size}"/>${p ? `<viz:position x="${p.x.toFixed(2)}" y="${(-p.y).toFixed(2)}" z="0"/>` : ""}</node>\n`);
    }
    parts.push(`</nodes>\n<edges>\n`);
    let i = 0;
    for (const e of model.edges.values()) {
      if (ids && !(ids.has(e.a) && ids.has(e.b))) continue;
      const att = (fw, from) => `<attvalues><attvalue for="0" value="${!!e.mutual}"/><attvalue for="1" value="${xmlEsc(dirSources(e, fw))}"/><attvalue for="2" value="${e.evidence.filter(o => o.from === from).length}"/></attvalues>`;
      if (e.ab) parts.push(`<edge id="${i++}" source="${xmlEsc(e.a)}" target="${xmlEsc(e.b)}" label="sigue a">${att(true, e.a)}</edge>\n`);
      if (e.ba) parts.push(`<edge id="${i++}" source="${xmlEsc(e.b)}" target="${xmlEsc(e.a)}" label="sigue a">${att(false, e.b)}</edge>\n`);
    }
    parts.push(`</edges>\n</graph>\n</gexf>\n`);
    return new Blob(parts, { type: "application/xml" });
  }

  function buildGraphml(model, ids = null) {
    const ns = [...model.nodes.values()].filter(n => !ids || ids.has(n.id));
    const parts = [`<?xml version="1.0" encoding="UTF-8"?>\n<graphml xmlns="http://graphml.graphdrawing.org/xmlns">\n<key id="label" for="node" attr.name="username" attr.type="string"/><key id="name" for="node" attr.name="nombre" attr.type="string"/><key id="cat" for="node" attr.name="categoria" attr.type="string"/><key id="tc" for="node" attr.name="objetivos_conectados" attr.type="int"/><key id="mc" for="node" attr.name="objetivos_reciprocos" attr.type="int"/><key id="tag" for="node" attr.name="etiqueta" attr.type="string"/><key id="note" for="node" attr.name="nota" attr.type="string"/><key id="url" for="node" attr.name="url" attr.type="string"/><key id="xid" for="node" attr.name="id_x" attr.type="string"/><key id="nsrc" for="node" attr.name="fuentes" attr.type="string"/><key id="rel" for="edge" attr.name="relacion" attr.type="string"/><key id="mut" for="edge" attr.name="reciproca" attr.type="boolean"/><key id="src" for="edge" attr.name="fuentes" attr.type="string"/>\n<graph id="G" edgedefault="directed">\n`];
    for (const n of ns) parts.push(`<node id="${xmlEsc(n.id)}"><data key="label">${xmlEsc(n.username)}</data><data key="name">${xmlEsc(n.displayName)}</data><data key="cat">${xmlEsc(CATEGORIES[n.category].label)}</data><data key="tc">${n.targetCount}</data><data key="mc">${n.mutualCount || 0}</data><data key="tag">${xmlEsc(n.tag ? TAGS[n.tag]?.label || "" : "")}</data><data key="note">${xmlEsc(n.note)}</data><data key="url">https://x.com/${xmlEsc(n.username)}/</data><data key="xid">${xmlEsc(n.xid || "")}</data><data key="nsrc">${xmlEsc(srcText(n.srcSet))}</data></node>\n`);
    for (const e of model.edges.values()) {
      if (ids && !(ids.has(e.a) && ids.has(e.b))) continue;
      if (e.ab) parts.push(`<edge source="${xmlEsc(e.a)}" target="${xmlEsc(e.b)}"><data key="rel">sigue a</data><data key="mut">${!!e.mutual}</data><data key="src">${xmlEsc(dirSources(e, true))}</data></edge>\n`);
      if (e.ba) parts.push(`<edge source="${xmlEsc(e.b)}" target="${xmlEsc(e.a)}"><data key="rel">sigue a</data><data key="mut">${!!e.mutual}</data><data key="src">${xmlEsc(dirSources(e, false))}</data></edge>\n`);
    }
    parts.push(`</graph>\n</graphml>\n`);
    return new Blob(parts, { type: "application/xml" });
  }

  function buildCaseJson(data, includeAvatars = true) {
    const out = {
      format: "rastro-x-relations-case", version: chrome.runtime.getManifest().version, exportedAt: new Date().toISOString(),
      caseMeta: data.caseMeta, targets: data.targets, notes: data.notes, log: data.log,
      captures: Object.entries(data.captures).map(([k, c]) => {
        const out = { ...c, key: k, source: capSource(c), rows: data.rowsByCap[k] || [] };
        if (c.job) { const { used, cursor, ...j } = c.job; out.job = { ...j, cursorsUsed: (used || []).length }; }
        return out;
      }),
      avatars: includeAvatars ? [...(data.avatars instanceof Map ? data.avatars : Object.entries(data.avatars || {}))] : []
    };
    return new Blob([JSON.stringify(out)], { type: "application/json" });
  }

  /* ---------- Informe HTML imprimible (diligencias) ---------- */
  function buildHtmlReport(data, { nodeFilter = null, image = "", title = "", focusId = "" } = {}) {
    const { model, caseMeta, log } = data;
    currentNodes = model.nodes;
    const nodes = [...model.nodes.values()].filter(n => !nodeFilter || nodeFilter(n));
    const ids = new Set(nodes.map(n => n.id));
    const tIds = model.targetIds.filter(id => ids.has(id));
    const tName = id => model.nodes.get(id)?.username || id;
    const prof = n => `<a href="https://x.com/${esc(n.username)}/">@${esc(n.username)}</a>${n.verified ? " ✔" : ""}`;
    const tagCell = n => n.tag ? `<span class="tag" style="border-color:${TAGS[n.tag].color};color:${TAGS[n.tag].color}">${esc(TAGS[n.tag].label)}</span>` : "";
    const LIMIT = 3000;
    const table = (head, rows, empty = "Sin registros.") => rows.length ? `<table><thead><tr>${head.map(h => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.slice(0, LIMIT).join("")}</tbody></table>${rows.length > LIMIT ? `<p class="muted">Se muestran ${fmt(LIMIT)} de ${fmt(rows.length)} filas. El listado completo está en el Excel.</p>` : ""}` : `<p class="muted">${empty}</p>`;
    const tgtRows = targetRows(data).slice(1).filter(r => ids.has(String(r[0]).toLowerCase())).map(r => `<tr><td><b>@${esc(r[0])}</b><br><small>${esc(r[1])}</small></td><td>${r[4] === 0 && !r[3] ? "—" : `${fmt(r[4])}${r[3] !== "" ? ` / ${fmt(r[3])}` : ""}`}<br><small>${esc(r[5])}</small></td><td>${fmt(r[7])}${r[6] !== "" ? ` / ${fmt(r[6])}` : ""}<br><small>${esc(r[8])}</small></td><td class="n hl">${fmt(r[9])}</td><td class="n">${fmt(r[10])}</td><td class="n">${fmt(r[11])}</td><td class="n">${fmt(r[12])}</td><td><small>${esc(r[13])} / ${esc(r[14])}</small></td></tr>`);
    const tt = [...model.edges.values()].filter(e => model.nodes.get(e.a).isTarget && model.nodes.get(e.b).isTarget && ids.has(e.a) && ids.has(e.b))
      .map(e => `<tr><td>@${esc(tName(e.a))}</td><td class="c">${e.mutual ? "⇄ se siguen mutuamente" : e.ab ? "→ sigue a" : "← es seguido por"}</td><td>@${esc(tName(e.b))}</td></tr>`);
    const commons = nodes.filter(n => n.category === "common").sort((a, b) => b.targetCount - a.targetCount || b.mutualCount - a.mutualCount || a.id.localeCompare(b.id));
    const commonRows = commons.map(n => `<tr><td>${prof(n)}<br><small>${esc(n.displayName)}</small></td><td class="n">${n.targetCount}</td>${tIds.map(id => { const l = n.targets.get(id); return `<td class="c ${l?.follower && l?.following ? "hl" : ""}">${l ? esc(linkText(l)) : ""}</td>`; }).join("")}<td>${tagCell(n)}</td><td>${esc(n.note)}</td></tr>`);
    const recipSections = tIds.map(id => {
      const list = nodes.filter(n => !n.isTarget && n.targets.get(id)?.follower && n.targets.get(id)?.following).sort((a, b) => b.targetCount - a.targetCount || a.id.localeCompare(b.id));
      return `<h3>@${esc(tName(id))} · ${fmt(list.length)} recíprocos</h3>${table(["Perfil", "Nombre visible", "Otros objetivos", "Etiqueta", "Nota"], list.map(n => `<tr><td>${prof(n)}</td><td>${esc(n.displayName)}</td><td>${[...n.targets.keys()].filter(t => t !== id).map(t => "@" + esc(tName(t))).join(", ")}</td><td>${tagCell(n)}</td><td>${esc(n.note)}</td></tr>`), "Ningún perfil recíproco en los datos capturados.")}`;
    }).join("");
    const tagged = nodes.filter(n => n.tag || n.note).sort((a, b) => (a.tag || "~").localeCompare(b.tag || "~") || a.id.localeCompare(b.id));
    const taggedRows = tagged.map(n => `<tr><td>${prof(n)}<br><small>${esc(n.displayName)}</small></td><td>${esc(CATEGORIES[n.category].label)}</td><td>${tagCell(n)}</td><td>${esc(n.relationText)}</td><td>${esc(n.note)}</td></tr>`);
    const exportsLog = log.filter(l => l.action === "exportacion").slice(-40).reverse().map(l => `<tr><td>${esc(fmtDate(l.ts))}</td><td>${esc(l.fichero)}</td><td><code>${esc(l.sha256)}</code></td></tr>`);
    const captureLog = log.filter(l => ["inicio_captura", "reanudar_captura", "fin_captura", "borrar_captura", "importar_caso", "api_inicio", "api_reanudar", "api_fin", "api_pausa", "api_429", "importar_lista_csv"].includes(l.action)).slice(-120).map(l => `<tr><td>${esc(fmtDate(l.ts))}</td><td>${esc(l.action.replace(/_/g, " "))}${l.proveedor ? ` · ${esc(l.proveedor)}` : ""}${l.motivo ? ` · ${esc(l.motivo)}` : ""}</td><td>${l.owner ? "@" + esc(l.owner) : ""} ${l.relation ? esc(REL_LABEL[l.relation] || l.relation) : ""}</td><td class="n">${esc(l.total ?? l.acumulados ?? l.registros ?? l.cuentas ?? l.nuevas ?? "")}</td></tr>`);
    const covRows = coverageRows(data, new Set(tIds)).slice(1).map(r => `<tr><td><b>${esc(r[0])}</b></td><td>${esc(r[1])}</td><td class="n">${r[2] === "" ? "—" : fmt(r[2])}</td><td class="n">${fmt(r[3])}</td><td class="n">${fmt(r[4])}</td><td class="n">${fmt(r[5])}</td><td class="n hl">${fmt(r[6])}</td><td class="n">${fmt(r[7])}${r[8] ? `<br><small>${esc(r[8])}</small>` : ""}</td><td><small>${esc(r[9])}${r[10] ? `<br>${esc(r[10])} · ${fmt(r[11])} págs.` : ""}${r[13] ? `<br>${esc(r[13])}` : ""}${r[15] ? `<br>CSV: ${esc(r[15])}` : ""}</small></td></tr>`);
    const srcCount = { web: 0, api: 0, csv: 0, multi: 0 };
    for (const e of model.edges.values()) {
      if (!(ids.has(e.a) && ids.has(e.b))) continue;
      for (const set of [e.ab ? e.srcAB : null, e.ba ? e.srcBA : null]) { if (!set) continue; for (const k of set) srcCount[k]++; if (set.size > 1) srcCount.multi++; }
    }
    const conflictRows = (model.conflicts || []).filter(c => ids.has(c.username.toLowerCase())).map(c => `<tr><td>@${esc(c.username)}</td><td>${c.xids.map(esc).join(" / ")}</td></tr>`);
    const focus = focusId ? model.nodes.get(focusId) : null;
    const now = new Date();
    const stats = [["Objetivos", tIds.length], ["Perfiles relacionados", nodes.length - tIds.length], ["Comunes a ≥2 objetivos", commons.length], ["Recíprocos con algún objetivo", nodes.filter(n => !n.isTarget && n.mutualCount).length], ["Etiquetados", nodes.filter(n => n.tag).length]];
    return new Blob([`<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Informe RASTRO X-RELATIONS ${esc(caseMeta.caseRef || "")}</title><style>
      body{font:12px/1.45 "Segoe UI",Arial,sans-serif;color:#111;margin:28px auto;max-width:1100px;padding:0 20px}
      h1{font-size:20px;margin:0}h1 i{font-style:normal;color:#b000b5}h2{font-size:15px;border-bottom:2px solid #01104a;padding-bottom:4px;margin-top:28px;color:#01104a}h3{font-size:13px;margin:18px 0 6px}
      .head{display:flex;justify-content:space-between;gap:20px;border-bottom:3px solid #01104a;padding-bottom:10px}
      .meta{display:grid;grid-template-columns:auto 1fr;gap:2px 12px;font-size:12px}.meta span{color:#555}
      .stats{display:flex;gap:10px;flex-wrap:wrap;margin:14px 0}.stats div{border:1px solid #ccd;border-radius:6px;padding:6px 12px}.stats b{display:block;font-size:18px;color:#01104a}
      table{border-collapse:collapse;width:100%;margin:6px 0 10px;page-break-inside:auto}tr{page-break-inside:avoid}
      th,td{border:1px solid #ccd;padding:4px 6px;text-align:left;vertical-align:top}th{background:#01104a;color:#fff;font-weight:600}
      td.n{text-align:right}td.c{text-align:center}.hl{background:#e3fbfd;font-weight:600}
      small,.muted{color:#666}a{color:#01104a}code{font-size:10px;word-break:break-all}
      .tag{border:1px solid;border-radius:10px;padding:0 6px;font-size:11px;white-space:nowrap}
      .img{border:1px solid #ccd;max-width:100%;display:block;margin:10px 0}
      .note{border-left:4px solid #b000b5;background:#faf3fb;padding:8px 12px;margin:14px 0}
      @media print{body{margin:0;max-width:none}h2{page-break-after:avoid}.noprint{display:none}}
    </style></head><body>
    <div class="head"><div><h1>RASTRO <i>X-RELATIONS</i> · Informe de relaciones</h1><div class="muted">${esc(title || (nodeFilter ? "Vista filtrada" : "Caso completo"))}${focus ? ` · centrado en @${esc(focus.username)}` : ""}</div></div>
    <div class="meta"><span>Referencia del caso</span><b>${esc(caseMeta.caseRef || "—")}</b><span>Investigador</span><b>${esc(caseMeta.investigator || "—")}</b><span>Organización o equipo</span><b>${esc(caseMeta.unit || "—")}</b><span>Generado</span><b>${esc(now.toLocaleString("es-ES"))}</b><span>Versión</span><b>${esc(chrome.runtime.getManifest().version)}</b></div></div>
    <div class="stats">${stats.map(([l, v]) => `<div><b>${fmt(v)}</b>${l}</div>`).join("")}</div>
    <p class="noprint muted">Para guardar en PDF: Ctrl+P → «Guardar como PDF».</p>
    ${image ? `<h2>Grafo de relaciones</h2><img class="img" src="${image}" alt="Grafo">` : ""}
    <h2>Objetivos y cobertura</h2>${table(["Objetivo", "Seguidores observados en X / decl.", "Seguidos observados en X / decl.", "Recíprocos (todas las fuentes)", "Solo le siguen", "Solo sigue", "Compartidos", "Estado captura web"], tgtRows)}
    <h2>Cobertura por fuente y procedencia</h2>${table(["Objetivo", "Lista", "Total declarado por X", "Observadas en X", "Devueltas por la API", "Importadas CSV", "Añadidas al caso", "Total en el caso", "Estado y motivo"], covRows, "Sin listas capturadas.")}
    <p class="muted">Relaciones dirigidas del informe por fuente: Web X ${fmt(srcCount.web)} · API ${fmt(srcCount.api)} · CSV ${fmt(srcCount.csv)} · con más de una fuente ${fmt(srcCount.multi)}. «Añadidas al caso» = cuentas de la lista que no se habían observado en la web. «Listado del proveedor agotado» indica que el proveedor no entregó más páginas; no acredita que se haya obtenido la lista completa.</p>
    ${conflictRows.length ? `<h3>Identidades no fusionadas (mismo @usuario, ID distinto)</h3>${table(["@usuario", "IDs X"], conflictRows)}` : ""}
    ${tIds.length > 1 ? `<h2>Vínculos directos entre objetivos</h2>${table(["Perfil", "Relación", "Perfil"], tt, "Ningún objetivo aparece en las listas capturadas de otro objetivo.")}` : ""}
    ${tIds.length > 1 ? `<h2>Perfiles comunes a varios objetivos (${fmt(commons.length)})</h2><p class="muted">Resaltado: el perfil y el objetivo se siguen mutuamente.</p>${table(["Perfil", "Nº obj.", ...tIds.map(id => "@" + esc(tName(id))), "Etiqueta", "Nota"], commonRows, "No hay perfiles comunes en los datos capturados.")}` : ""}
    <h2>Seguidores y seguidos coincidentes (recíprocos) por objetivo</h2>${recipSections || '<p class="muted">Sin objetivos.</p>'}
    <h2>Perfiles etiquetados o con nota (${fmt(tagged.length)})</h2>${table(["Perfil", "Categoría", "Etiqueta", "Relación con objetivos", "Nota"], taggedRows)}
    <h2>Registro de capturas</h2>${table(["Fecha", "Acción", "Lista", "Registros"], captureLog)}
    <h2>Exportaciones recientes y huellas SHA-256</h2>${table(["Fecha", "Fichero", "SHA-256"], exportsLog)}
    <div class="note"><b>Nota metodológica.</b> ${esc(METHOD_NOTE)} Las relaciones «recíprocas» indican que el perfil aparece a la vez en la lista de seguidores y en la de seguidos del objetivo, con independencia de la fuente de cada sentido.</div>
    </body></html>`], { type: "text/html;charset=utf-8" });
  }

  /* ---------- Paquete de evidencias (.zip con SHA256SUMS) ---------- */
  async function buildPackage(data, { nodeFilter = null, ids = null, positions = null, png = null, reportPng = null, title = "", focusId = "", includeCase = true } = {}) {
    const prefix = filePrefix(data.caseMeta);
    const filterIds = ids || (nodeFilter ? new Set([...data.model.nodes.values()].filter(nodeFilter).map(n => n.id)) : null);
    if (filterIds && !data.filtered) data = exportView(data, filterIds);
    const nf = nodeFilter || (filterIds ? n => filterIds.has(n.id) : null);
    const nodes = [...data.model.nodes.values()].filter(n => !nf || nf(n));
    let image = "";
    if (reportPng || png) image = await blobToDataUrl(reportPng || png);
    const files = [
      [`${prefix}.xlsx`, buildExcel(data, nf)],
      [`${prefix}_informe.html`, buildHtmlReport(data, { nodeFilter: nf, image, title, focusId })],
      [`${prefix}_perfiles.csv`, buildNodesCsv(nodes, data.model)],
      [`${prefix}_aristas.csv`, buildEdgesCsv(data.model, filterIds)],
      [`${prefix}.gexf`, buildGexf(data.model, filterIds, positions, data.caseMeta)],
      [`${prefix}.graphml`, buildGraphml(data.model, filterIds)],

    ];
    if (!data.filtered) files.push([`${prefix}_registro.csv`, new Blob([toCsv(logRows(data.log))], {type:"text/csv"})]);
    if (png) files.push([`${prefix}_grafo.png`, png]);
    if (includeCase && !data.filtered && !filterIds) files.push([`${prefix}_caso.json`, buildCaseJson(data)]);

    const out = {}, sums = [];
    for (const [name, blob] of files) {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      out[name] = bytes;
      sums.push(`${await sha256Hex(bytes)}  ${name}`);
    }
    out["SHA256SUMS.txt"] = `# RASTRO X-RELATIONS ${chrome.runtime.getManifest().version} · ${new Date().toISOString()}\n# Caso: ${data.caseMeta.caseRef || "-"} · Investigador: ${data.caseMeta.investigator || "-"}\n# Verificación: sha256sum -c SHA256SUMS.txt  (Windows: Get-FileHash -Algorithm SHA256)\n${sums.join("\n")}\n`;
    return { blob: new Blob([window.RastroXlsx.zip(out)], { type: "application/zip" }), name: `${prefix}_paquete.zip`, files: files.map(f => f[0]) };
  }

  /* ---------- Importación de listas CSV de otros proveedores ---------- */
  function parseCsv(text) {
    text = String(text || "").replace(/^﻿/, "");
    const first = text.split(/\r?\n/).find(l => l.trim()) || "";
    const delim = [";", ",", "\t", "|"].map(d => [d, first.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
    const rows = []; let row = [], cell = "", q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
      if (ch === '"' && cell === "") q = true;
      else if (ch === delim) { row.push(cell); cell = ""; }
      else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cell); cell = ""; if (row.some(c => c.trim())) rows.push(row); row = []; }
      else cell += ch;
    }
    row.push(cell); if (row.some(c => c.trim())) rows.push(row);
    const headers = (rows.shift() || []).map(h => h.trim());
    return { delimiter: delim, headers, rows };
  }
  function detectColumns(headers) {
    const norm = h => String(h).toLowerCase().replace(/[^a-z0-9]/g, "");
    const find = list => headers.findIndex(h => list.includes(norm(h)));
    return {
      id: find(["id", "idstr", "userid", "useridstr", "restid", "twitterid", "xid", "accountid", "idx"]),
      username: find(["username", "screenname", "handle", "user", "usuario", "login", "account", "twitterhandle"]),
      name: find(["name", "displayname", "nombre", "fullname", "nombrevisible"])
    };
  }
  // Devuelve filas normalizadas. Los ID en notación científica (Excel) se descartan: ya perdieron precisión.
  function csvRows(parsed, map) {
    const out = [], issues = { noUser: 0, sciId: 0, badId: 0 };
    for (const r of parsed.rows) {
      let u = map.username >= 0 ? String(r[map.username] ?? "").trim() : "";
      const url = u.match(/^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})/i);
      if (url) u = url[1];
      u = u.replace(/^@/, "");
      const rawId = map.id >= 0 ? String(r[map.id] ?? "").trim().replace(/^'/, "") : "";
      let xid = "";
      if (rawId) { if (/e\+?\d+$/i.test(rawId) || /[.,]/.test(rawId)) issues.sciId++; else if (/^[1-9]\d{0,24}$/.test(rawId)) xid = rawId; else issues.badId++; }
      if (!/^[A-Za-z0-9_]{1,15}$/.test(u)) { issues.noUser++; continue; }
      out.push({ username: u, xid, displayName: map.name >= 0 ? String(r[map.name] ?? "").trim().slice(0, 150) : "" });
    }
    return { rows: out, issues };
  }

  async function deleteCurrentCase() {
    const {case_meta} = await chrome.storage.local.get("case_meta");
    const name = case_meta?.caseRef || "sin referencia";
    if (!confirm(`¿Eliminar el caso «${name}» de este navegador? Se borrarán sus perfiles, listas, notas, fotos, grafo y registro. Puedes exportar el caso completo antes. Los archivos descargados se conservan.`)) return false;
    const result = await chrome.runtime.sendMessage({type:"DELETE_CASE"});
    if (!result?.ok) alert(result?.error || "No se pudo eliminar el caso.");
    return !!result?.ok;
  }

  window.RIR = { parseCsv, detectColumns, csvRows, deleteCurrentCase, CATEGORIES, TAGS, REL_LABEL, SOURCES, capSource, srcText, srcList, provenanceText, coverageInfo, coverageRows, linkText, loadCase, loadLog, applyAvatarChanges, buildModel, exportView, fmt, fmtDate, esc, stamp, filePrefix, sha256Hex, exportBlob, toast, buildExcel, buildNodesCsv, buildEdgesCsv, buildGexf, buildGraphml, buildCaseJson, buildHtmlReport, buildPackage, blobToDataUrl, toCsv, logRows };
})();
