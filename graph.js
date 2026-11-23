/* RASTRO X-RELATIONS · Grafo de relaciones
 * Motor propio sobre canvas 2D: simulación de fuerzas Barnes-Hut, disposiciones deterministas,
 * filtros, selección, rutas y exportación. Sin dependencias externas (compatible con CSP de MV3).
 */
const { CATEGORIES, TAGS, SOURCES, fmt, fmtDate, esc } = RIR;
const TARGET_PALETTE = ["#4274b8", "#00ECFA", "#FFC233", "#7CF29A", "#FF7A45", "#B388FF", "#FF4D5E", "#4C8DFF", "#2EE6A8", "#FFE066", "#FF8AD8", "#6EE7FF"];
const TAG_KEYS = ["sospechoso", "interes", "identificado", "victima", "descartado"];
const $ = id => document.getElementById(id);
const cv = $("cv"), ctx = cv.getContext("2d");

let DATA = null, M = null, N = [], E = [], byId = new Map(), visN = [], visE = [];
let W = 0, H = 0, DPR = 1, dirty = true, tween = null;
const view = { x: 0, y: 0, k: 1 };
const st = {
  layout: "cluster", spread: 1, running: false, paused: false, alpha: 0,
  colorBy: "category", labels: "auto", sizeBy: "targets", photos: true, arrows: true, edgesOn: true,
  catOn: { target: true, common: true, mutual: true, follower: true, following: true },
  targetOff: new Set(), minT: 1, verOnly: false, taggedOnly: false, tagSet: new Set(),
  srcOn: { web: true, api: true, csv: true },   // filtro por fuente: las categorías siguen calculadas con el caso completo
  hidden: new Set(), isolate: null, forceShow: new Set(), selected: new Set(), hover: null,
  path: null, pathFrom: "", pathTo: "",
  emph: true,            // destacar coincidencias (recíprocos y comunes) atenuando el resto
  ego: null              // vista centrada: { id, mode: "mutual"|"common"|"all", set, snapshot, guides }
};
const EGO_MODES = { mutual: "Recíprocos (se siguen mutuamente)", common: "Comunes con otros objetivos", all: "Todas sus relaciones" };
const isCoincident = n => n.isTarget || n.category === "common" || n.mutualCount > 0;
const targetColor = new Map();
const imgCache = new Map();

/* =================== Carga =================== */
$("deleteCase").addEventListener("click", async () => {
  if (await RIR.deleteCurrentCase()) location.reload();
});

document.addEventListener("DOMContentLoaded", async () => {
  bindUI();
  resize();
  new ResizeObserver(resize).observe($("stage"));
  try { if (localStorage.getItem("rir_help_closed")) $("help").hidden = true; if (localStorage.getItem("rir_emph") === "0") { st.emph = false; $("emph").checked = false; } } catch { /* almacenamiento no disponible */ }
  await loadData(true);
  requestAnimationFrame(loop);
  handleHash();
  window.addEventListener("hashchange", handleHash);
  chrome.storage.onChanged.addListener(onStorageChange);
});

async function loadData(first = false) {
  const prev = new Map(N.map(n => [n.id, n]));
  DATA = await RIR.loadCase();
  M = DATA.model;
  const cm = DATA.caseMeta;
  $("caseChip").innerHTML = cm.caseRef ? `Caso <b>${esc(cm.caseRef)}</b>${cm.investigator ? ` · ${esc(cm.investigator)}` : ""}` : "Caso sin referencia";
  M.targetIds.forEach((id, i) => targetColor.set(id, TARGET_PALETTE[i % TARGET_PALETTE.length]));
  N = [...M.nodes.values()].map(n => {
    const p = prev.get(n.id);
    return p ? Object.assign(p, { n, adj: [] }) : { id: n.id, n, x: NaN, y: NaN, vx: 0, vy: 0, fx: null, fy: null, adj: [] };
  });
  byId = new Map(N.map(n => [n.id, n]));
  E = [...M.edges.values()].map(e => ({ s: byId.get(e.a), t: byId.get(e.b), e }));
  for (const ed of E) { ed.s.adj.push(ed); ed.t.adj.push(ed); }
  for (const id of [...st.selected]) if (!byId.has(id)) st.selected.delete(id);
  $("emptyGraph").hidden = N.length > 0;
  if (st.ego) {
    if (!byId.has(st.ego.id)) exitEgo(false);
    else { st.ego.set = egoSet(byId.get(st.ego.id), st.ego.mode); }
  }

  let saved = null;
  if (first) {
    saved = DATA.graphLayout;
    if (saved?.pos) for (const [id, [x, y, pin]] of Object.entries(saved.pos)) { const nd = byId.get(id); if (nd) { nd.x = x; nd.y = y; if (pin) { nd.fx = x; nd.fy = y; } } }
    if (saved?.hidden) saved.hidden.forEach(id => byId.has(id) && st.hidden.add(id));
    if (saved?.layout) setLayoutButton(saved.layout);
  }
  buildSidebar();
  applyFilters(false, false);
  const missing = visN.filter(n => !Number.isFinite(n.x));
  if (st.ego) { layoutEgo(); }
  else if (missing.length === visN.length) {           // primera vez: siembra ordenada y relajación
    layoutCluster(visN);
    if (st.layout === "rings") layoutRings(visN);
    if (st.layout === "force") reheat(0.6);
    fit(false);
  } else if (missing.length) {                   // datos nuevos: colocar cerca de sus objetivos
    for (const nd of missing) seedNear(nd);
    if (st.layout === "force") reheat(0.25); else relayout();
  } else if (first) { fit(false); if (st.layout === "force") reheat(0.05); }
  renderDetails();
  updateSimButton();
  dirty = true;
}

let storageTimer = null;
function onStorageChange(changes, area) {
  if (area !== "local") return;
  const keys = Object.keys(changes);
  // Fotos nuevas: se actualizan en sitio, sin recargar el caso.
  if (keys.some(k => k.startsWith("av_")) && M) {
    for (const id of RIR.applyAvatarChanges(changes, M)) imgCache.delete(id);
    dirty = true;
  }
  if (keys.some(k => k.startsWith("rows_") || k === "captures" || k === "targets" || k === "notes" || k === "case_meta")) {
    clearTimeout(storageTimer);
    storageTimer = setTimeout(() => loadData(false), keys.every(k => k === "notes") ? 2500 : 1200);
  }
}

/* =================== Filtros y apariencia =================== */
function visibleTest(nd) {
  const n = nd.n;
  if (st.forceShow.has(nd.id)) return true;
  if (st.ego) return st.ego.set.has(nd.id) && (nd.id === st.ego.id || (!st.hidden.has(nd.id) && st.catOn[n.category] && (n.isTarget || srcAllOn() || [...n.srcSet].some(k => st.srcOn[k]))));
  if (st.hidden.has(nd.id)) return false;
  if (st.isolate && !st.isolate.has(nd.id)) return false;
  if (!st.catOn[n.category]) return false;
  if (n.isTarget) return !st.targetOff.has(nd.id);
  let linked = false;
  for (const t of n.targets.keys()) if (!st.targetOff.has(t)) { linked = true; break; }
  if (!linked) return false;
  if (n.targetCount < st.minT) return false;
  if (!srcAllOn() && ![...n.srcSet].some(k => st.srcOn[k])) return false;
  if (st.verOnly && !n.verified) return false;
  if (st.taggedOnly && !n.tag) return false;
  if (st.tagSet.size && !st.tagSet.has(n.tag)) return false;
  return true;
}

const srcAllOn = () => Object.values(st.srcOn).every(Boolean);
const srcAny = set => { for (const k of set) if (st.srcOn[k]) return true; return false; };
function applyFilters(reheatSim = true, seed = true) {
  for (const nd of N) nd.vis = visibleTest(nd);
  visN = N.filter(n => n.vis);
  // Cada sentido se muestra si alguna de sus fuentes está activa: una sola flecha por relación dirigida.
  for (const ed of E) { ed.ab = ed.e.ab && srcAny(ed.e.srcAB); ed.ba = ed.e.ba && srcAny(ed.e.srcBA); ed.mut = ed.ab && ed.ba; }
  visE = E.filter(e => e.s.vis && e.t.vis && (e.ab || e.ba));
  for (const nd of N) nd.deg = 0;
  for (const e of visE) { e.s.deg += 1; e.t.deg += 1; }
  for (const nd of N) { nd.r = radiusOf(nd); nd.color = colorOf(nd); nd.charge = nd.n.isTarget ? -700 : -40 - nd.n.targetCount * 15; }
  for (const id of [...st.selected]) if (!byId.get(id)?.vis) st.selected.delete(id);
  if (seed) for (const nd of visN) if (!Number.isFinite(nd.x)) seedNear(nd);
  updateLegendCounts();
  updateStatus();
  if (reheatSim && st.layout === "force" && !st.ego) reheat(0.3);
  else if (reheatSim) relayout();
  dirty = true;
}

function radiusOf(nd) {
  const r = baseRadius(nd);
  if (st.ego && nd.id === st.ego.id) return Math.max(r, 30);
  if (st.emph && !st.ego && !isCoincident(nd.n) && !nd.n.tag) return r * 0.75;
  if (st.emph && nd.n.mutualCount > 0 && !nd.n.isTarget) return r * 1.25;
  return r;
}
function baseRadius(nd) {
  const n = nd.n;
  if (st.sizeBy === "uniform") return n.isTarget ? 16 : 6;
  if (st.sizeBy === "degree") return Math.min(n.isTarget ? 40 : 26, (n.isTarget ? 10 : 4) + 2.2 * Math.sqrt(nd.deg || 0));
  if (n.isTarget) return 22;
  if (n.category === "common") return 6 + 3.5 * (n.targetCount - 1);
  return n.category === "mutual" ? 5.5 : 4.5;
}

function colorOf(nd) {
  const n = nd.n;
  // En la vista centrada el color indica la relación con el perfil central.
  if (st.ego && nd.id !== st.ego.id && nd.egoRel && !n.isTarget) return CATEGORIES[nd.egoRel].color;
  if (st.colorBy === "target") {
    if (n.isTarget) return targetColor.get(nd.id);
    if (n.targetCount >= 2) return CATEGORIES.common.color;
    const t = [...n.targets.keys()][0];
    return targetColor.get(t) || "#8899cc";
  }
  return CATEGORIES[n.category].color;
}

/* =================== Disposiciones =================== */
function seedNear(nd) {
  const ts = [...nd.n.targets.keys()].map(t => byId.get(t)).filter(t => t && Number.isFinite(t.x));
  const cx = ts.length ? ts.reduce((s, t) => s + t.x, 0) / ts.length : 0, cy = ts.length ? ts.reduce((s, t) => s + t.y, 0) / ts.length : 0;
  const a = Math.random() * Math.PI * 2, r = (60 + Math.random() * 120) * st.spread;
  nd.x = cx + Math.cos(a) * r; nd.y = cy + Math.sin(a) * r; nd.vx = nd.vy = 0;
}

const GOLDEN = Math.PI * (3 - Math.sqrt(5));
function phyllo(list, cx, cy, r0, step) {
  const i0 = (r0 / step) ** 2;
  list.forEach((nd, i) => { const r = step * Math.sqrt(i + i0), a = (i + i0) * GOLDEN; place(nd, cx + Math.cos(a) * r, cy + Math.sin(a) * r); });
  return step * Math.sqrt(list.length + i0);
}
function place(nd, x, y) { nd.x = x; nd.y = y; nd.vx = nd.vy = 0; if (nd.fx != null) { nd.fx = x; nd.fy = y; } }
const catSort = (a, b) => CATEGORIES[a.n.category].order - CATEGORIES[b.n.category].order || b.n.targetCount - a.n.targetCount || a.id.localeCompare(b.id);

// Agrupada: cada objetivo en el centro de su nube (bandas por categoría); comunes entre sus objetivos.
function layoutCluster(nodes) {
  const step = 13 * st.spread;
  const targets = nodes.filter(n => n.n.isTarget);
  const groups = new Map();
  for (const nd of nodes) {
    if (nd.n.isTarget) continue;
    const key = [...nd.n.targets.keys()].filter(t => byId.get(t)?.vis).sort().join(",") || "_";
    (groups.get(key) || groups.set(key, []).get(key)).push(nd);
  }
  const T = targets.length;
  const clusterR = new Map(targets.map(t => [t.id, step * Math.sqrt((groups.get(t.id)?.length || 0) + ((t.r + 18) / step) ** 2)]));
  const commons = [...groups.entries()].filter(([k]) => k.includes(","));
  const commonTotal = commons.reduce((s, [, l]) => s + l.length, 0);
  const commonR = step * 1.3 * Math.sqrt(commonTotal + 1);
  const rs = targets.map(t => clusterR.get(t.id));
  let R = 0;
  if (T > 1) {
    for (let i = 0; i < T; i++) R = Math.max(R, (rs[i] + rs[(i + 1) % T] + 80 * st.spread) / (2 * Math.sin(Math.PI / T)));
    R = Math.max(R, Math.max(...rs) + commonR + 80 * st.spread);
  }
  targets.sort((a, b) => a.id.localeCompare(b.id)).forEach((t, i) => { const a = -Math.PI / 2 + i * 2 * Math.PI / Math.max(T, 1); place(t, T > 1 ? Math.cos(a) * R : 0, T > 1 ? Math.sin(a) * R : 0); });
  for (const t of targets) phyllo((groups.get(t.id) || []).sort(catSort), t.x, t.y, t.r + 18, step);
  // Comunes: cada combinación de objetivos en su centroide, atraída hacia el centro
  commons.sort((a, b) => b[1].length - a[1].length);
  const placedC = [];
  for (const [key, list] of commons) {
    const ts = key.split(",").map(id => byId.get(id));
    let cx = ts.reduce((s, t) => s + t.x, 0) / ts.length * 0.55, cy = ts.reduce((s, t) => s + t.y, 0) / ts.length * 0.55;
    const rr = step * 1.2 * Math.sqrt(list.length + 1);
    for (let it = 0; it < 60; it++) { // evitar solapes entre grupos de comunes
      const hit = placedC.find(p => Math.hypot(p.x - cx, p.y - cy) < p.r + rr + 10);
      if (!hit) break;
      const a = Math.atan2(cy - hit.y, cx - hit.x) || Math.random() * 6.28; cx = hit.x + Math.cos(a) * (hit.r + rr + 12); cy = hit.y + Math.sin(a) * (hit.r + rr + 12);
    }
    placedC.push({ x: cx, y: cy, r: rr });
    phyllo(list.sort(catSort), cx, cy, 0, step * 1.2);
  }
  for (const nd of groups.get("_") || []) seedNear(nd);
}

// Anillos: objetivos al centro y anillos concéntricos por categoría (comunes → recíprocos → seguidores → seguidos).
function layoutRings(nodes) {
  const targets = nodes.filter(n => n.n.isTarget).sort((a, b) => a.id.localeCompare(b.id));
  const T = targets.length, sp = st.spread;
  const tr = T > 1 ? Math.max(60, T * 60 / Math.PI) * sp : 0;
  targets.forEach((t, i) => { const a = -Math.PI / 2 + i * 2 * Math.PI / Math.max(T, 1); place(t, Math.cos(a) * tr, Math.sin(a) * tr); });
  let R = tr + 90 * sp;
  for (const cat of ["common", "mutual", "follower", "following"]) {
    const list = nodes.filter(n => !n.n.isTarget && n.n.category === cat).sort((a, b) => {
      const ta = [...a.n.targets.keys()][0] || "", tb = [...b.n.targets.keys()][0] || "";
      return ta.localeCompare(tb) || b.n.targetCount - a.n.targetCount || a.id.localeCompare(b.id);
    });
    if (!list.length) continue;
    const gap = (2 * Math.max(...list.map(n => n.r)) + 6) * sp;
    let i = 0;
    while (i < list.length) {
      const cap = Math.max(6, Math.floor(2 * Math.PI * R / gap));
      const chunk = list.slice(i, i + cap);
      chunk.forEach((nd, j) => { const a = -Math.PI / 2 + j * 2 * Math.PI / chunk.length; place(nd, Math.cos(a) * R, Math.sin(a) * R); });
      i += cap; R += gap;
    }
    R += 50 * sp;
  }
}

/* =================== Vista centrada (ego) =================== */
// Relación de cada vecino con el perfil central: mutual (⇄), follower (le sigue), following (lo sigue el central).
function egoSet(center, mode) {
  const set = new Set([center.id]);
  for (const nd of N) nd.egoRel = null;
  for (const ed of center.adj) {
    const o = ed.s === center ? ed.t : ed.s;
    const out = ed.e.a === center.id ? ed.e.ab : ed.e.ba, inn = ed.e.a === center.id ? ed.e.ba : ed.e.ab;
    const rel = out && inn ? "mutual" : inn ? "follower" : "following";
    if (mode === "mutual" && rel !== "mutual") continue;
    if (mode === "common" && !(o.n.category === "common" || o.n.isTarget)) continue;
    o.egoRel = rel;
    set.add(o.id);
  }
  return set;
}

function enterEgo(id, mode = "all") {
  const center = byId.get(id); if (!center) return;
  if (!st.ego) st.ego = { snapshot: new Map(N.map(n => [n.id, [n.x, n.y, n.fx, n.fy]])) };
  stopSim();
  Object.assign(st.ego, { id, mode, set: egoSet(center, mode) });
  st.path = null; st.isolate = null; st.forceShow.clear();
  st.selected.clear();
  $("egoMode").value = mode;
  applyFilters(false);
  layoutEgo();
  renderEgoBar(); renderDetails(); updateIsoInfo();
  fit(true);
  chrome.runtime.sendMessage({ type: "LOG", action: "vista_centrada", detail: { perfil: center.n.username, modo: mode, perfiles: visN.length - 1 } });
}

function exitEgo(refresh = true) {
  if (!st.ego) return;
  const snap = st.ego.snapshot;
  st.ego = null;
  for (const nd of N) {
    nd.egoRel = null;
    const p = snap.get(nd.id);
    if (p) { [nd.x, nd.y, nd.fx, nd.fy] = p; nd.vx = nd.vy = 0; }
  }
  if (!refresh) return;
  applyFilters(false);
  renderEgoBar(); renderDetails();
  if (st.layout === "force") reheat(0.05);
  fit(true);
}

// Disposición radial: el perfil central en el centro; recíprocos en los anillos interiores,
// «le siguen» en el semicírculo izquierdo y «sigue» en el derecho.
function layoutEgo() {
  const center = byId.get(st.ego.id); if (!center) return;
  place(center, 0, 0);
  const others = visN.filter(n => n !== center);
  const sortFn = (a, b) => (b.n.isTarget - a.n.isTarget) || (b.n.targetCount - a.n.targetCount) || (!!b.n.tag - !!a.n.tag) || a.id.localeCompare(b.id);
  const groups = { mutual: [], follower: [], following: [] };
  for (const nd of others) (groups[nd.egoRel] || groups.follower).push(nd);
  Object.values(groups).forEach(g => g.sort(sortFn));
  const sp = st.spread, guides = [];
  const gapOf = list => (2 * Math.max(6, ...list.map(n => n.r)) + 8) * sp;
  const arcs = (list, R, a0, a1) => {   // reparte en anillos dentro del arco [a0, a1]
    if (!list.length) return R;
    const gap = gapOf(list), span = a1 - a0, full = Math.abs(span - Math.PI * 2) < 1e-6;
    let i = 0;
    while (i < list.length) {
      const cap = Math.max(4, Math.floor(span * R / gap));
      const chunk = list.slice(i, i + cap);
      chunk.forEach((nd, j) => {
        const t = full ? j / chunk.length : (chunk.length === 1 ? 0.5 : j / (chunk.length - 1));
        const a = a0 + span * t;
        place(nd, Math.cos(a) * R, Math.sin(a) * R);
      });
      i += cap; if (i < list.length) R += gap;
    }
    return R;
  };
  let R = center.r + 70 * sp;
  if (groups.mutual.length) {
    const r0 = R;
    R = arcs(groups.mutual, R, -Math.PI / 2, Math.PI * 1.5);
    guides.push({ r0, r1: R, label: `⇄ Recíprocos · ${fmt(groups.mutual.length)}`, color: CATEGORIES.mutual.color, a: Math.PI / 2 });
    R += 70 * sp;
  }
  const rf = R;
  const Rl = arcs(groups.follower, R, Math.PI * 0.58, Math.PI * 1.42);
  const Rr = arcs(groups.following, R, -Math.PI * 0.42, Math.PI * 0.42);
  if (groups.follower.length) guides.push({ r0: rf, r1: Rl, label: `← Le siguen · ${fmt(groups.follower.length)}`, color: CATEGORIES.follower.color, a: Math.PI });
  if (groups.following.length) guides.push({ r0: rf, r1: Rr, label: `Sigue a → · ${fmt(groups.following.length)}`, color: CATEGORIES.following.color, a: 0 });
  st.ego.guides = guides;
  dirty = true;
}

function renderEgoBar() {
  const bar = $("egoBar");
  $("stage").classList.toggle("ego-on", !!st.ego);
  if (!st.ego) { bar.hidden = true; $("egoSel").value = ""; return; }
  const c = byId.get(st.ego.id), cnt = { mutual: 0, follower: 0, following: 0 };
  for (const ed of c.adj) { const out = ed.e.a === c.id ? ed.e.ab : ed.e.ba, inn = ed.e.a === c.id ? ed.e.ba : ed.e.ab; cnt[out && inn ? "mutual" : inn ? "follower" : "following"]++; }
  const commonN = c.adj.filter(ed => { const o = ed.s === c ? ed.t : ed.s; return o.n.category === "common" || o.n.isTarget; }).length;
  bar.innerHTML = `<span class="ego-who">${avatarHtml(c.n)}<b>@${esc(c.n.username)}</b></span>
    <div class="seg">${[["mutual", `⇄ Recíprocos <b>${fmt(cnt.mutual)}</b>`], ["common", `Comunes <b>${fmt(commonN)}</b>`], ["all", `Todas <b>${fmt(c.adj.length)}</b>`]].map(([m, l]) => `<button data-ego="${m}" class="${st.ego.mode === m ? "on" : ""}">${l}</button>`).join("")}</div>
    <span class="ego-legend"><i class="dot" style="background:${CATEGORIES.mutual.color}"></i>se siguen mutuamente <i class="dot" style="background:${CATEGORIES.follower.color}"></i>le sigue <i class="dot" style="background:${CATEGORIES.following.color}"></i>lo sigue</span>
    <button data-ego="exit" class="ghost" title="Salir de la vista centrada (Esc)">✕ Salir</button>`;
  bar.hidden = false;
  if ($("egoSel").querySelector(`option[value="${CSS.escape(c.id)}"]`)) $("egoSel").value = c.id;
}

function relayout() {
  stopSim();
  if (st.ego) { layoutEgo(); return; }
  if (st.layout === "cluster") layoutCluster(visN);
  else if (st.layout === "rings") layoutRings(visN);
  else { layoutCluster(visN); reheat(0.7); }
  dirty = true;
}

/* =================== Simulación de fuerzas (Barnes-Hut) =================== */
function reheat(a) { if (st.layout !== "force" || st.ego) return; st.alpha = Math.max(st.alpha, a); st.running = !st.paused; updateSimButton(); }
function stopSim() { st.running = false; st.alpha = 0; updateSimButton(); }

let qStack = [];
function buildQuad(nodes) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of nodes) { if (n.x < x0) x0 = n.x; if (n.y < y0) y0 = n.y; if (n.x > x1) x1 = n.x; if (n.y > y1) y1 = n.y; }
  const s = Math.max(x1 - x0, y1 - y0, 1) + 1;
  const root = { x0, y0, s, kids: null, bodies: [], c: 0, cx: 0, cy: 0 };
  for (const n of nodes) insertQ(root, n, 0);
  accumulate(root);
  return root;
}
function insertQ(q, n, depth) {
  while (true) {
    if (!q.kids) {
      if (!q.bodies.length || depth > 22) { q.bodies.push(n); return; }
      const old = q.bodies; q.bodies = []; const h = q.s / 2;
      q.kids = [0, 1, 2, 3].map(i => ({ x0: q.x0 + (i & 1) * h, y0: q.y0 + (i >> 1) * h, s: h, kids: null, bodies: [], c: 0, cx: 0, cy: 0 }));
      for (const o of old) insertQ(q.kids[quadIndex(q, o)], o, depth + 1);
    }
    q = q.kids[quadIndex(q, n)]; depth += 1;
  }
}
function quadIndex(q, n) { const h = q.s / 2; return (n.x >= q.x0 + h ? 1 : 0) | (n.y >= q.y0 + h ? 2 : 0); }
function accumulate(q) {
  let c = 0, wx = 0, wy = 0, w = 0;
  if (q.kids) for (const k of q.kids) { accumulate(k); if (k.c) { const a = Math.abs(k.c); c += k.c; wx += k.cx * a; wy += k.cy * a; w += a; } }
  else for (const b of q.bodies) { const a = Math.abs(b.charge); c += b.charge; wx += b.x * a; wy += b.y * a; w += a; }
  q.c = c; q.cx = w ? wx / w : 0; q.cy = w ? wy / w : 0;
}
function tick() {
  const alpha = st.alpha, nodes = visN, sp = st.spread, theta2 = 0.81, dmax2 = (2500 * sp) ** 2;
  if (!nodes.length) return;
  const root = buildQuad(nodes);
  for (const nd of nodes) {
    if (nd.fx != null) continue;
    qStack.length = 0; qStack.push(root);
    while (qStack.length) {
      const q = qStack.pop();
      if (!q.c) continue;
      let dx = q.cx - nd.x, dy = q.cy - nd.y, l = dx * dx + dy * dy;
      if (q.kids) {
        if (q.s * q.s / theta2 < l) { if (l < dmax2) { if (l < 1) l = 1; const f = q.c * sp * alpha / l; nd.vx += dx * f; nd.vy += dy * f; } continue; }
        for (const k of q.kids) qStack.push(k);
      } else {
        for (const b of q.bodies) {
          if (b === nd) continue;
          dx = b.x - nd.x; dy = b.y - nd.y; l = dx * dx + dy * dy;
          if (l === 0) { dx = (Math.random() - .5) * 1e-2; dy = (Math.random() - .5) * 1e-2; l = dx * dx + dy * dy; }
          if (l < 1) l = 1;
          const f = b.charge * sp * alpha / l; nd.vx += dx * f; nd.vy += dy * f;
        }
      }
    }
  }
  for (const ed of visE) {
    const s = ed.s, t = ed.t;
    const both = s.n.isTarget && t.n.isTarget;
    const dist = (both ? 260 : 28 + s.r + t.r + (s.n.category === "common" || t.n.category === "common" ? 40 : 0)) * sp;
    let x = t.x + t.vx - s.x - s.vx || 1e-3, y = t.y + t.vy - s.y - s.vy || 1e-3;
    let l = Math.sqrt(x * x + y * y);
    const strength = 1 / Math.max(1, Math.min(s.deg, t.deg));
    l = (l - dist) / l * alpha * strength; x *= l; y *= l;
    const bias = s.deg / (s.deg + t.deg || 1);
    t.vx -= x * bias; t.vy -= y * bias; s.vx += x * (1 - bias); s.vy += y * (1 - bias);
  }
  const g = 0.02 * alpha;
  for (const nd of nodes) {
    if (nd.fx != null) { nd.x = nd.fx; nd.y = nd.fy; nd.vx = nd.vy = 0; continue; }
    nd.vx -= nd.x * g; nd.vy -= nd.y * g;
    nd.vx *= 0.6; nd.vy *= 0.6;
    nd.x += nd.vx; nd.y += nd.vy;
  }
  st.alpha += (0 - st.alpha) * 0.0228;
  if (st.alpha < 0.004) { st.running = false; st.alpha = 0; updateSimButton(); autoSave(); }
}

/* =================== Bucle y dibujo =================== */
function loop() {
  if (tween) {
    const t = Math.min(1, (performance.now() - tween.t0) / tween.d), e = 1 - Math.pow(1 - t, 3);
    view.x = tween.a.x + (tween.b.x - tween.a.x) * e; view.y = tween.a.y + (tween.b.y - tween.a.y) * e; view.k = tween.a.k * Math.pow(tween.b.k / tween.a.k, e);
    if (t >= 1) tween = null;
    dirty = true;
  }
  if (st.running && !st.paused) {
    const t0 = performance.now();
    let n = 0;
    do { tick(); n++; } while (st.running && performance.now() - t0 < 10 && n < 6);
    dirty = true;
  }
  if (dirty) { draw(ctx, W, H, DPR, view); dirty = false; updateStatus(); }
  requestAnimationFrame(loop);
}

function resize() {
  const r = $("stage").getBoundingClientRect();
  DPR = window.devicePixelRatio || 1; W = r.width; H = r.height;
  cv.width = Math.round(W * DPR); cv.height = Math.round(H * DPR);
  dirty = true;
}

function focusSets() {
  let focus = null;
  if (st.path) return { focus: st.path.nodes, edges: st.path.edges };
  const src = st.hover ? [st.hover] : st.selected.size && st.selected.size <= 400 ? [...st.selected].map(id => byId.get(id)) : null;
  if (!src) return { focus: null, edges: null };
  focus = new Set(); const edges = new Set();
  for (const nd of src) { if (!nd) continue; focus.add(nd.id); for (const ed of nd.adj) if (ed.s.vis && ed.t.vis) { edges.add(ed); focus.add(ed.s.id); focus.add(ed.t.id); } }
  return { focus, edges };
}

function getImg(nd) {
  const src = nd.n.avatar;
  if (!src) return null;
  let im = imgCache.get(nd.id);
  if (!im) { im = new Image(); im.onload = () => { dirty = true; }; im.src = src; imgCache.set(nd.id, im); }
  return im.complete && im.naturalWidth ? im : null;
}

function draw(c, w, h, dpr, v, opts = {}) {
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, w, h);
  if (opts.bg) { const g = c.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, Math.max(w, h) * .7); g.addColorStop(0, "#0a1f6e"); g.addColorStop(.55, "#01104a"); g.addColorStop(1, "#000a35"); c.fillStyle = g; c.fillRect(0, 0, w, h); }
  const k = v.k;
  const wx0 = -v.x / k - 50, wy0 = -v.y / k - 50, wx1 = (w - v.x) / k + 50, wy1 = (h - v.y) / k + 50;
  const inView = n => n.x + n.r > wx0 && n.x - n.r < wx1 && n.y + n.r > wy0 && n.y - n.r < wy1;
  const { focus, edges: fEdges } = opts.noFocus ? { focus: null, edges: null } : focusSets();
  c.setTransform(dpr * k, 0, 0, dpr * k, dpr * v.x, dpr * v.y);

  // Guías de la vista centrada (bandas por tipo de relación)
  if (st.ego?.guides) {
    const ctr = byId.get(st.ego.id);
    for (const g of st.ego.guides) {
      c.beginPath(); c.arc(ctr.x, ctr.y, (g.r0 + g.r1) / 2, 0, Math.PI * 2);
      c.strokeStyle = hexA(g.color, 0.07); c.lineWidth = Math.max(g.r1 - g.r0 + 24, 24); c.stroke();
    }
  }

  // Aristas
  if (st.edgesOn) {
    const lw = 1 / k;
    const groups = { mutual: [], one: [], dim: [], hi: [] };
    for (const ed of visE) {
      const s = ed.s, t = ed.t;
      if ((s.x < wx0 && t.x < wx0) || (s.x > wx1 && t.x > wx1) || (s.y < wy0 && t.y < wy0) || (s.y > wy1 && t.y > wy1)) continue;
      if (fEdges) (fEdges.has(ed) ? groups.hi : groups.dim).push(ed);
      else (ed.mut ? groups.mutual : groups.one).push(ed);
    }
    const stroke = (list, color, width) => { if (!list.length) return; c.beginPath(); for (const ed of list) { c.moveTo(ed.s.x, ed.s.y); c.lineTo(ed.t.x, ed.t.y); } c.strokeStyle = color; c.lineWidth = width; c.stroke(); };
    const many = visE.length > 6000;
    stroke(groups.dim, "rgba(120,140,200,0.05)", lw);
    stroke(groups.one, many ? "rgba(140,160,230,0.10)" : "rgba(140,160,230,0.22)", lw);
    stroke(groups.mutual, many ? "rgba(0,236,250,0.18)" : "rgba(0,236,250,0.38)", lw * 1.2);
    if (groups.hi.length) {
      stroke(groups.hi.filter(e => !e.mut), st.path ? "rgba(255,255,255,0.95)" : "rgba(200,215,255,0.75)", lw * (st.path ? 3 : 1.6));
      stroke(groups.hi.filter(e => e.mut), st.path ? "rgba(255,255,255,0.95)" : "rgba(0,236,250,0.95)", lw * (st.path ? 3 : 2));
    }
    // Flechas de dirección (aristas no recíprocas)
    if (st.arrows) {
      const list = groups.hi.length ? groups.hi : (k > 0.45 && groups.one.length < 4000 ? groups.one : []);
      const as = 7 / k;
      c.beginPath();
      for (const ed of list) {
        if (ed.mut) continue;
        const [from, to] = ed.ab ? [ed.s, ed.t] : [ed.t, ed.s];   // ed.s corresponde siempre a e.a
        const dx = to.x - from.x, dy = to.y - from.y, L = Math.hypot(dx, dy); if (L < to.r + as) continue;
        const ux = dx / L, uy = dy / L, px = to.x - ux * (to.r + 1.5 / k), py = to.y - uy * (to.r + 1.5 / k);
        c.moveTo(px, py); c.lineTo(px - ux * as - uy * as * .45, py - uy * as + ux * as * .45); c.lineTo(px - ux * as + uy * as * .45, py - uy * as - ux * as * .45); c.closePath();
      }
      c.fillStyle = groups.hi.length ? "rgba(230,240,255,0.9)" : "rgba(160,180,240,0.55)"; c.fill();
    }
  }

  // Nodos: primero los normales agrupados por color, después objetivos y decorados
  const plain = new Map(), special = [];
  for (const nd of visN) {
    if (!inView(nd)) continue;
    const dim = focus && !focus.has(nd.id);
    const decorated = nd.n.isTarget || nd.n.tag || st.selected.has(nd.id) || nd.fx != null || (st.photos && nd.n.avatar && nd.r * k >= 9) || nd === st.hover;
    if (decorated && !dim) { special.push(nd); continue; }
    const soft = !dim && st.emph && !st.ego && !isCoincident(nd.n);
    const key = (dim ? "d" : soft ? "s" : "n") + nd.color;
    (plain.get(key) || plain.set(key, []).get(key)).push(nd);
  }
  for (const [key, list] of plain) {
    const mode = key[0];
    c.globalAlpha = mode === "d" ? 0.13 : mode === "s" ? 0.42 : 0.95;
    c.fillStyle = key.slice(1);
    c.beginPath();
    for (const nd of list) { c.moveTo(nd.x + nd.r, nd.y); c.arc(nd.x, nd.y, nd.r, 0, Math.PI * 2); }
    c.fill();
    // decoraciones atenuadas (etiqueta) en nodos atenuados
  }
  c.globalAlpha = 1;
  // Anillos de coincidencia: cian = recíproco con algún objetivo; ámbar = común a varios objetivos
  if (st.emph) {
    const ringM = [], ringC = [];
    for (const [key, list] of plain) if (key[0] === "n") for (const nd of list) { if (nd.n.mutualCount > 0 && nd.n.category !== "mutual") ringM.push(nd); else if (nd.n.category === "common") ringC.push(nd); }
    for (const [list, color] of [[ringM, CATEGORIES.mutual.color], [ringC, "rgba(255,194,51,0.55)"]]) {
      if (!list.length) continue;
      c.beginPath();
      for (const nd of list) { const rr = nd.r + Math.max(1.6 / k, nd.r * 0.28); c.moveTo(nd.x + rr, nd.y); c.arc(nd.x, nd.y, rr, 0, Math.PI * 2); }
      c.strokeStyle = color; c.lineWidth = Math.max(1.2 / k, 0.15 * 6); c.stroke();
    }
  }
  special.sort((a, b) => (a.n.isTarget - b.n.isTarget) || (st.selected.has(a.id) - st.selected.has(b.id)));
  for (const nd of special) drawNode(c, nd, k);

  // Selección por área
  if (drag?.mode === "box") {
    const [ax, ay] = toWorld(drag.sx, drag.sy), [bx, by] = toWorld(drag.lx, drag.ly);
    c.fillStyle = "rgba(0,236,250,0.08)"; c.strokeStyle = "rgba(0,236,250,0.8)"; c.lineWidth = 1 / k;
    c.fillRect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay)); c.strokeRect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay));
  }

  // Etiquetas (en coordenadas de pantalla)
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (st.ego?.guides) {
    const ctr = byId.get(st.ego.id);
    c.font = `700 ${12 * (opts.labelScale || 1)}px "Segoe UI", Arial, sans-serif`; c.textAlign = "center"; c.textBaseline = "middle"; c.lineJoin = "round";
    for (const g of st.ego.guides) {
      const rr = g.r1 + 34 * st.spread;
      const gx = (ctr.x + Math.cos(g.a) * rr) * k + v.x, gy = (ctr.y + Math.sin(g.a) * rr) * k + v.y;
      c.lineWidth = 4; c.strokeStyle = "rgba(0,8,40,0.9)"; c.strokeText(g.label, gx, gy);
      c.fillStyle = g.color; c.fillText(g.label, gx, gy);
    }
  }
  drawLabels(c, w, h, v, focus, inView, opts.labelScale || 1);
}

function drawNode(c, nd, k) {
  const { x, y, r } = nd, n = nd.n;
  if (n.isTarget) {
    c.beginPath(); c.arc(x, y, r + 7 / k + r * .25, 0, Math.PI * 2);
    c.fillStyle = hexA(nd.color, 0.18); c.fill();
  }
  const im = st.photos && nd.r * k >= 9 ? getImg(nd) : null;
  c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2);
  c.fillStyle = nd.color; c.fill();
  if (im) {
    c.save(); c.beginPath(); c.arc(x, y, r * 0.86, 0, Math.PI * 2); c.clip();
    c.drawImage(im, x - r * .86, y - r * .86, r * 1.72, r * 1.72); c.restore();
  }
  if (st.emph && !n.isTarget && n.mutualCount > 0 && n.category !== "mutual") { c.beginPath(); c.arc(x, y, r + Math.max(1.6 / k, r * .28), 0, Math.PI * 2); c.strokeStyle = CATEGORIES.mutual.color; c.lineWidth = Math.max(1.2 / k, r * .1); c.stroke(); }
  if (n.tag && TAGS[n.tag]) { c.beginPath(); c.arc(x, y, r + Math.max(2 / k, r * .18), 0, Math.PI * 2); c.strokeStyle = TAGS[n.tag].color; c.lineWidth = Math.max(2.5 / k, r * .22); c.stroke(); }
  if (st.selected.has(nd.id) || nd === st.hover) { c.beginPath(); c.arc(x, y, r + Math.max(5 / k, r * .4), 0, Math.PI * 2); c.strokeStyle = st.selected.has(nd.id) ? "#ffffff" : "rgba(255,255,255,.6)"; c.lineWidth = 2 / k; c.stroke(); }
  if (nd.fx != null) { c.beginPath(); c.arc(x + r * .75, y - r * .75, Math.max(2.5 / k, r * .22), 0, Math.PI * 2); c.fillStyle = "#fff"; c.fill(); }
}

function drawLabels(c, w, h, v, focus, inView, scale) {
  if (st.labels === "none") return;
  const k = v.k, cand = [];
  for (const nd of visN) {
    if (!inView(nd)) continue;
    const n = nd.n, sr = nd.r * k;
    let pri = -1;
    if (n.isTarget) pri = 100;
    else if (st.selected.has(nd.id) || nd === st.hover) pri = 90;
    else if (st.path?.nodes.has(nd.id)) pri = 85;
    else if (focus && focus.has(nd.id) && focus.size < 80) pri = 70;
    else if (focus) continue;
    else if (st.labels === "all") pri = 10 + sr;
    else if (st.ego && st.labels !== "key" && visN.length <= 600) pri = 30 + (n.category === "common" ? 10 : 0) + (nd.egoRel === "mutual" ? 5 : 0);
    else if (st.labels === "key") pri = n.category === "common" || n.tag ? 50 + n.targetCount : -1;
    else if (n.tag && k > 0.25) pri = 60;
    else if (n.category === "common" && k > 0.35) pri = 40 + n.targetCount;
    else if (st.emph && n.mutualCount > 0 && k > 0.6) pri = 35;
    else if (k > 1.3 && sr > 5) pri = 10 + sr;
    if (pri >= 0) cand.push([pri, nd]);
  }
  cand.sort((a, b) => b[0] - a[0]);
  const grid = new Set(), cw = 70, ch = 16, max = st.labels === "all" ? 4000 : 600;
  let drawn = 0;
  c.textAlign = "center"; c.textBaseline = "top"; c.lineJoin = "round";
  for (const [pri, nd] of cand) {
    if (drawn >= max) break;
    const sx = nd.x * k + v.x, sy = (nd.y + nd.r) * k + v.y + 3;
    const big = nd.n.isTarget;
    const fs = (big ? 13 : 11) * scale;
    c.font = `${big ? 700 : 600} ${fs}px "Segoe UI", Arial, sans-serif`;
    const text = (big ? "@" : "") + nd.n.username;
    const tw = c.measureText(text).width;
    const x0 = Math.floor((sx - tw / 2) / cw), x1 = Math.floor((sx + tw / 2) / cw), y0 = Math.floor(sy / ch), y1 = Math.floor((sy + fs) / ch);
    let clash = false;
    if (pri < 85) for (let gx = x0; gx <= x1 && !clash; gx++) for (let gy = y0; gy <= y1; gy++) if (grid.has(gx + ":" + gy)) { clash = true; break; }
    if (clash) continue;
    for (let gx = x0; gx <= x1; gx++) for (let gy = y0; gy <= y1; gy++) grid.add(gx + ":" + gy);
    c.lineWidth = 3.5 * scale; c.strokeStyle = "rgba(0,8,40,0.92)"; c.strokeText(text, sx, sy);
    c.fillStyle = big ? "#ffffff" : nd.n.tag ? TAGS[nd.n.tag].color : (st.selected.has(nd.id) ? "#ffffff" : nd.n.mutualCount > 0 && st.emph ? "#9ff6ff" : nd.n.category === "common" && st.emph ? "#ffe39a" : "#d6e4ff");
    c.fillText(text, sx, sy);
    drawn++;
  }
}

function hexA(hex, a) { const v = parseInt(hex.slice(1), 16); return `rgba(${v >> 16},${(v >> 8) & 255},${v & 255},${a})`; }

/* =================== Cámara =================== */
function toWorld(sx, sy) { return [(sx - view.x) / view.k, (sy - view.y) / view.k]; }
function animateTo(b, d = 380) { tween = { a: { ...view }, b, t0: performance.now(), d }; }
function boundsOf(list) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of list) { x0 = Math.min(x0, n.x - n.r); y0 = Math.min(y0, n.y - n.r); x1 = Math.max(x1, n.x + n.r); y1 = Math.max(y1, n.y + n.r); }
  return { x0, y0, x1, y1 };
}
function viewFor(list, w = W, h = H, pad = 60) {
  if (!list.length) return { x: w / 2, y: h / 2, k: 1 };
  const b = boundsOf(list);
  const k = Math.max(0.01, Math.min(3, Math.min((w - pad * 2) / Math.max(b.x1 - b.x0, 1), (h - pad * 2) / Math.max(b.y1 - b.y0, 1))));
  return { k, x: w / 2 - (b.x0 + b.x1) / 2 * k, y: h / 2 - (b.y0 + b.y1) / 2 * k };
}
function fit(anim = true, list = visN) { const v = viewFor(list); if (anim) animateTo(v); else Object.assign(view, v); dirty = true; }
function centerOn(nd, k = Math.max(view.k, 1.2)) { animateTo({ k, x: W / 2 - nd.x * k, y: H / 2 - nd.y * k }); }
function zoomBy(f, sx = W / 2, sy = H / 2) {
  const k = Math.max(0.01, Math.min(8, view.k * f));
  view.x = sx - (sx - view.x) * (k / view.k); view.y = sy - (sy - view.y) * (k / view.k); view.k = k; dirty = true;
}

/* =================== Interacción con el lienzo =================== */
let drag = null;
function hitTest(sx, sy) {
  const [x, y] = toWorld(sx, sy), tol = 4 / view.k;
  let best = null, bd = Infinity;
  for (let i = visN.length - 1; i >= 0; i--) {
    const nd = visN[i], d = Math.hypot(nd.x - x, nd.y - y) - nd.r;
    if (d < tol && (d < bd || (nd.n.isTarget && d < 0))) { if (nd.n.isTarget && d < 0) return nd; best = nd; bd = d; }
  }
  return best;
}
function localXY(e) { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }

cv.addEventListener("pointerdown", e => {
  hideCtx();
  if (e.button !== 0) return;
  const [sx, sy] = localXY(e);
  const nd = hitTest(sx, sy);
  cv.setPointerCapture(e.pointerId);
  if (nd) drag = { mode: "node", nd, sx, sy, lx: sx, ly: sy, moved: false, shift: e.shiftKey, wasPinned: nd.fx != null };
  else if (e.shiftKey) { drag = { mode: "box", sx, sy, lx: sx, ly: sy, moved: false }; cv.className = "box"; }
  else drag = { mode: "pan", sx, sy, lx: sx, ly: sy, vx: view.x, vy: view.y, moved: false };
});
cv.addEventListener("pointermove", e => {
  const [sx, sy] = localXY(e);
  if (drag) {
    if (Math.hypot(sx - drag.sx, sy - drag.sy) > 3) drag.moved = true;
    if (drag.mode === "pan") { view.x = drag.vx + sx - drag.sx; view.y = drag.vy + sy - drag.sy; cv.className = "drag"; }
    else if (drag.mode === "node" && drag.moved) {
      const [wx, wy] = toWorld(sx, sy);
      const dx = wx - drag.nd.x, dy = wy - drag.nd.y;
      const group = st.selected.has(drag.nd.id) && st.selected.size > 1 ? [...st.selected].map(id => byId.get(id)) : [drag.nd];
      for (const g of group) { g.fx = g.x = g.x + dx; g.fy = g.y = g.y + dy; }
      if (st.layout === "force") reheat(0.08);
      cv.className = "drag"; hideTip();
    }
    drag.lx = sx; drag.ly = sy; dirty = true;
    return;
  }
  const nd = hitTest(sx, sy);
  if (nd !== st.hover) { st.hover = nd; dirty = true; cv.className = nd ? "hover" : ""; }
  if (nd) showTip(nd, sx, sy); else hideTip();
});
cv.addEventListener("pointerup", e => {
  if (!drag) return;
  const d = drag; drag = null; cv.className = "";
  if (d.mode === "box") {
    const [ax, ay] = toWorld(d.sx, d.sy), [bx, by] = toWorld(d.lx, d.ly);
    const x0 = Math.min(ax, bx), x1 = Math.max(ax, bx), y0 = Math.min(ay, by), y1 = Math.max(ay, by);
    for (const nd of visN) if (nd.x >= x0 && nd.x <= x1 && nd.y >= y0 && nd.y <= y1) st.selected.add(nd.id);
    renderDetails();
  } else if (d.mode === "node" && !d.moved) {
    selectNode(d.nd, d.shift);
  } else if (d.mode === "node" && d.moved) { autoSave(); }
  else if (d.mode === "pan" && !d.moved) { if (st.selected.size || st.path) { st.selected.clear(); st.path = null; renderDetails(); } }
  dirty = true;
});
cv.addEventListener("pointerleave", () => { if (!drag && st.hover) { st.hover = null; dirty = true; } hideTip(); });
cv.addEventListener("wheel", e => { e.preventDefault(); tween = null; const [sx, sy] = localXY(e); zoomBy(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), sx, sy); }, { passive: false });
cv.addEventListener("dblclick", e => {
  const nd = hitTest(...localXY(e));
  if (nd) openProfile(nd); else fit();
});
cv.addEventListener("contextmenu", e => {
  e.preventDefault();
  const [sx, sy] = localXY(e);
  const nd = hitTest(sx, sy);
  if (nd && !st.selected.has(nd.id)) { st.selected.clear(); st.selected.add(nd.id); renderDetails(); dirty = true; }
  showCtx(nd, sx, sy);
});

function selectNode(nd, additive = false) {
  st.path = null;
  if (additive) { st.selected.has(nd.id) ? st.selected.delete(nd.id) : st.selected.add(nd.id); }
  else { st.selected.clear(); st.selected.add(nd.id); }
  renderDetails(); dirty = true;
}
function focusNode(id, select = true) {
  const nd = byId.get(id); if (!nd) return;
  if (st.ego && !st.ego.set.has(id)) exitEgo();
  if (!nd.vis) { st.forceShow.add(id); applyFilters(false); RIR.toast(`@${esc(nd.n.username)} estaba oculto por los filtros; se muestra temporalmente.`); }
  if (select) { st.selected.clear(); st.selected.add(id); st.path = null; renderDetails(); }
  centerOn(nd); dirty = true;
}
function openApi(username, mode) {
  const url = chrome.runtime.getURL(`api.html#owner=${encodeURIComponent(username)}&mode=${mode}`);
  chrome.windows.create({ url, type: "popup", width: 640, height: 820 }).catch(() => chrome.tabs.create({ url }));
}
function openProfile(nd) { window.open(`https://x.com/${encodeURIComponent(nd.n.username)}/`, "_blank", "noopener,noreferrer"); }

/* =================== Tooltip y menú contextual =================== */
const avatarHtml = (n, cls = "") => (n.avatar ? `<img src="${n.avatar}" alt="" class="${cls}">` : n.avatarUrl ? `<img src="${esc(n.avatarUrl)}" referrerpolicy="no-referrer" alt="" class="${cls}">` : `<span class="ph ${cls}">${esc(n.username[0].toUpperCase())}</span>`);
function showTip(nd, sx, sy) {
  const tip = $("tip"), n = nd.n, cat = CATEGORIES[n.category];
  tip.innerHTML = `${avatarHtml(n)}<b>${n.isTarget ? "@" : ""}${esc(n.username)}${n.verified ? " <span style='color:#00ecfa'>✔</span>" : ""}</b><small>${esc(n.displayName || "—")}</small><span><span class="pill" style="color:${cat.color}">${cat.label}</span>${n.tag ? ` <span class="pill" style="color:${TAGS[n.tag].color}">${TAGS[n.tag].label}</span>` : ""}</span>${n.isTarget ? `<div class="rel">Objetivo · ${fmt(nd.deg)} conexiones visibles</div>` : `<div class="rel">${esc(n.relationText)}</div><div class="rel">Fuentes: ${esc(RIR.srcText(n.srcSet) || "—")}${n.xid ? ` · ID ${esc(n.xid)}` : ""}</div>`}${n.note ? `<div class="rel">📝 ${esc(n.note.slice(0, 140))}</div>` : ""}`;
  tip.hidden = false;
  const tw = tip.offsetWidth, th = tip.offsetHeight;
  tip.style.left = Math.min(W - tw - 8, sx + 16) + "px";
  tip.style.top = Math.min(H - th - 8, sy + 16) + "px";
}
function hideTip() { $("tip").hidden = true; }

function showCtx(nd, sx, sy) {
  const m = $("ctxmenu");
  const sel = [...st.selected];
  let html = "";
  if (nd) {
    html += `<div class="hd">${sel.length > 1 ? `${fmt(sel.length)} perfiles seleccionados` : "@" + esc(nd.n.username)}</div>`;
    if (sel.length <= 1) html += `<button data-c="open">Abrir en X <kbd>doble clic</kbd></button><button data-c="copy">Copiar username</button><button data-c="copyurl">Copiar URL del perfil</button><button data-c="api">Ampliar desde API…</button><hr>`;
    if (sel.length <= 1) html += `<button data-c="ego:all">◎ Centrar vista en este perfil <kbd>E</kbd></button><button data-c="ego:mutual">◎ Solo sus recíprocos (coincidentes) <kbd>R</kbd></button>${nd.n.isTarget && M.targetIds.length > 1 ? `<button data-c="ego:common">◎ Solo comunes con otros objetivos</button>` : ""}<hr>`;
    html += `<button data-c="neigh">Seleccionar vecindario</button><button data-c="isolate">Aislar vecindario <kbd>N</kbd></button>${st.isolate ? `<button data-c="expand">Expandir vecinos en la vista aislada</button>` : ""}<button data-c="pin">${nd.fx != null ? "Soltar" : "Fijar"} posición <kbd>P</kbd></button><button data-c="hide">Ocultar <kbd>H</kbd></button><button data-c="hideOthers">Ocultar todo lo demás</button><hr>`;
    html += TAG_KEYS.map((t, i) => `<button data-c="tag:${t}"><span><i class="dot" style="background:${TAGS[t].color}"></i> ${TAGS[t].label}</span><kbd>${i + 1}</kbd></button>`).join("") + `<button data-c="tag:">Quitar etiqueta <kbd>0</kbd></button>`;
    if (sel.length <= 1) html += `<hr><button data-c="pathFrom">Ruta: marcar como origen</button><button data-c="pathTo">Ruta: calcular hasta aquí</button>`;
  } else {
    html += `<button data-c="fit">Encajar todo <kbd>F</kbd></button><button data-c="selAll">Seleccionar todos los visibles</button><button data-c="toggleSim">${st.paused || !st.running ? "Reanudar" : "Pausar"} disposición <kbd>Espacio</kbd></button><button data-c="unpinAll">Soltar todos los fijados</button>${st.hidden.size ? `<button data-c="unhide">Mostrar ${fmt(st.hidden.size)} ocultos</button>` : ""}${st.isolate ? `<button data-c="unisolate">Salir de la vista aislada</button>` : ""}${st.ego ? `<button data-c="unego">Salir de la vista centrada <kbd>Esc</kbd></button>` : ""}<hr><button data-c="png">Exportar imagen PNG</button><button data-c="report">Informe HTML de la vista</button>`;
  }
  m.innerHTML = html; m.hidden = false;
  m.style.left = Math.min(W - m.offsetWidth - 6, sx) + "px"; m.style.top = Math.min(H - m.offsetHeight - 6, sy) + "px";
  m.dataset.node = nd?.id || "";
}
function hideCtx() { $("ctxmenu").hidden = true; }
$("ctxmenu").addEventListener("click", e => {
  const b = e.target.closest("[data-c]"); if (!b) return;
  const nd = byId.get($("ctxmenu").dataset.node);
  hideCtx(); command(b.dataset.c, nd);
});

async function command(c, nd) {
  const sel = () => [...st.selected].map(id => byId.get(id)).filter(Boolean);
  const targets = sel().length ? sel() : nd ? [nd] : [];
  if (c === "open" && nd) openProfile(nd);
  else if (c === "copy" && nd) { navigator.clipboard.writeText(nd.n.username); RIR.toast("Username copiado"); }
  else if (c === "copyurl" && nd) { navigator.clipboard.writeText(`https://x.com/${nd.n.username}/`); RIR.toast("URL copiada"); }
  else if (c === "neigh") { for (const t of targets) for (const ed of t.adj) if (ed.s.vis && ed.t.vis) { st.selected.add(ed.s.id); st.selected.add(ed.t.id); } renderDetails(); }
  else if (c === "isolate") isolate(targets);
  else if (c === "expand") { for (const t of targets) for (const ed of t.adj) { st.isolate.add(ed.s.id); st.isolate.add(ed.t.id); } applyFilters(); updateIsoInfo(); }
  else if (c === "pin") { const pin = targets.some(t => t.fx == null); for (const t of targets) { if (pin) { t.fx = t.x; t.fy = t.y; } else { t.fx = t.fy = null; } } autoSave(); if (!pin) reheat(0.1); }
  else if (c === "hide") hideNodes(targets);
  else if (c === "hideOthers") { const keep = new Set(targets.map(t => t.id)); hideNodes(visN.filter(n => !keep.has(n.id) && !n.n.isTarget)); }
  else if (c.startsWith("tag:")) await tagNodes(targets, c.slice(4));
  else if (c === "pathFrom" && nd) { st.pathFrom = nd.id; renderDetails(); RIR.toast(`Origen de ruta: @${esc(nd.n.username)}. Ahora clic derecho en el destino → «Ruta: calcular hasta aquí».`); }
  else if (c === "pathTo" && nd) { st.pathTo = nd.id; findPath(st.pathFrom, nd.id); }
  else if (c === "fit") fit();
  else if (c === "selAll") { visN.forEach(n => st.selected.add(n.id)); renderDetails(); }
  else if (c === "toggleSim") toggleSim();
  else if (c === "unpinAll") { N.forEach(n => { n.fx = n.fy = null; }); reheat(0.2); autoSave(); }
  else if (c === "unhide") { st.hidden.clear(); st.forceShow.clear(); applyFilters(); updateHiddenInfo(); autoSave(); }
  else if (c === "unisolate") { st.isolate = null; applyFilters(); updateIsoInfo(); setTimeout(() => fit(), 30); }
  else if (c === "png") exportPng(false);
  else if (c === "report") doExport("report");
  else if (c.startsWith("ego:") && nd) enterEgo(nd.id, c.slice(4));
  else if (c === "unego") exitEgo();
  else if (c === "api" && nd) openApi(nd.n.username, "both");
  dirty = true;
}

function isolate(list) {
  if (st.ego) exitEgo(false);
  const set = new Set();
  for (const t of list) { set.add(t.id); for (const ed of t.adj) { set.add(ed.s.id); set.add(ed.t.id); } }
  st.isolate = set; applyFilters(); updateIsoInfo();
  setTimeout(() => fit(), 50);
}
function hideNodes(list) { for (const t of list) { st.hidden.add(t.id); st.selected.delete(t.id); st.forceShow.delete(t.id); } applyFilters(); updateHiddenInfo(); renderDetails(); autoSave(); }
async function tagNodes(list, tag) {
  if (!list.length) return;
  await chrome.runtime.sendMessage({ type: "SET_NOTE", usernames: list.map(n => n.id), tag });
  for (const n of list) n.n.tag = tag;
  RIR.toast(`${list.length > 1 ? fmt(list.length) + " perfiles" : "@" + esc(list[0].n.username)} → <b>${esc(TAGS[tag].label)}</b>`);
  applyFilters(false); renderDetails(); buildTagFilter();
}

/* =================== Ruta más corta (no dirigida) =================== */
function findPath(fromId, toId) {
  const a = byId.get(fromId), b = byId.get(toId);
  if (!a || !b) { RIR.toast("Indica origen y destino de la ruta."); return; }
  const prev = new Map([[a.id, null]]), q = [a];
  for (let head = 0; head < q.length; head++) {
    const cur = q[head];
    if (cur === b) break;
    for (const ed of cur.adj) { const o = ed.s === cur ? ed.t : ed.s; if (!prev.has(o.id)) { prev.set(o.id, [cur.id, ed]); q.push(o); } }
  }
  if (!prev.has(b.id)) { st.path = null; RIR.toast("No existe ninguna ruta entre esos perfiles con los datos capturados."); renderDetails(); return; }
  const nodes = new Set(), edges = new Set(), seq = [];
  let cur = b.id;
  while (cur) { nodes.add(cur); seq.push(cur); const p = prev.get(cur); if (!p) break; edges.add(p[1]); cur = p[0]; }
  seq.reverse();
  for (const id of nodes) if (!byId.get(id).vis) st.forceShow.add(id);
  applyFilters(false);
  st.path = { nodes, edges, seq }; st.selected.clear();
  renderDetails(); fit(true, seq.map(id => byId.get(id)));
  chrome.runtime.sendMessage({ type: "LOG", action: "ruta_grafo", detail: { origen: a.n.username, destino: b.n.username, saltos: seq.length - 1 } });
}

/* =================== Barra lateral =================== */
function buildSidebar() {
  // Leyenda
  $("legend").innerHTML = Object.entries(CATEGORIES).filter(([k]) => k !== "isolated").map(([k, c]) => `<div class="lg ${st.catOn[k] ? "" : "off"}" data-cat="${k}"><i class="dot" style="background:${c.color};color:${c.color}"></i><span>${c.label}</span><b id="lgc-${k}">0</b></div>`).join("");
  // Objetivos
  $("tcount").textContent = M.targetIds.length ? `(${M.targetIds.length})` : "";
  $("targetList").innerHTML = M.targetIds.map(id => {
    const n = M.nodes.get(id), col = targetColor.get(id), t = DATA.targets[id] || {};
    const cf = DATA.captures[`${id}|followers`], cg = DATA.captures[`${id}|following`];
    return `<div class="ti ${st.targetOff.has(id) ? "off" : ""}" data-t="${esc(id)}">${n.avatar ? `<img src="${n.avatar}" style="border-color:${col}" alt="">` : `<span class="ph" style="border-color:${col};color:${col}">${esc(n.username[0].toUpperCase())}</span>`}<div class="nm" data-focus="${esc(id)}"><b>@${esc(n.username)}</b><small>Sgd ${cf ? fmt(cf.count) : "—"}${t.followersDeclared ? "/" + fmt(t.followersDeclared) : ""} · Sig ${cg ? fmt(cg.count) : "—"}${t.followingDeclared ? "/" + fmt(t.followingDeclared) : ""}</small></div><button class="egob" data-egot="${esc(id)}" title="Vista centrada en @${esc(n.username)}">◎</button><input type="checkbox" ${st.targetOff.has(id) ? "" : "checked"} title="Mostrar/ocultar este objetivo y sus relaciones"></div>`;
  }).join("") || `<div style="color:#9db3e6;font-size:12px">Sin objetivos capturados.</div>`;
  const cur = st.ego?.id || $("egoSel").value;
  $("egoSel").innerHTML = `<option value="">— Elige el perfil investigado —</option>` + M.targetIds.map(id => `<option value="${esc(id)}">@${esc(M.nodes.get(id).username)}</option>`).join("");
  if (cur && M.targetIds.includes(cur)) $("egoSel").value = cur;
  let maxT = 1; for (const n of M.nodes.values()) if (n.targetCount > maxT) maxT = n.targetCount;
  $("minT").max = maxT; if (st.minT > maxT) st.minT = 1; $("minT").value = st.minT; $("minTVal").textContent = st.minT;
  $("minT").disabled = maxT < 2;
  buildTagFilter();
  buildSourceFilter();
}
function buildSourceFilter() {
  const cnt = { web: 0, api: 0, csv: 0 };
  for (const e of M.edges.values()) { if (e.ab) for (const k of e.srcAB) cnt[k]++; if (e.ba) for (const k of e.srcBA) cnt[k]++; }
  $("srcFilter").innerHTML = Object.entries(SOURCES).map(([k, s]) => `<label class="chk" title="${esc(s.label)}"><input type="checkbox" data-src="${k}" ${st.srcOn[k] ? "checked" : ""}><i class="dot" style="background:${s.color}"></i> ${esc(s.label)} <b style="margin-left:auto;color:var(--muted);font-weight:600">${fmt(cnt[k])}</b></label>`).join("");
}
function buildTagFilter() {
  $("tagFilter").innerHTML = TAG_KEYS.map(t => `<span class="pill ${st.tagSet.has(t) ? "on" : ""}" data-tag="${t}" style="color:${TAGS[t].color}">${TAGS[t].label} <b>${[...M.nodes.values()].filter(n => n.tag === t).length}</b></span>`).join("");
}
function updateLegendCounts() {
  const cnt = {}; for (const nd of visN) cnt[nd.n.category] = (cnt[nd.n.category] || 0) + 1;
  for (const k of Object.keys(CATEGORIES)) { const el = $("lgc-" + k); if (el) el.textContent = fmt(cnt[k] || 0); }
}
function updateHiddenInfo() { $("hiddenInfo").hidden = !st.hidden.size; $("hiddenTxt").textContent = `${fmt(st.hidden.size)} perfiles ocultos manualmente`; }
function updateIsoInfo() { $("isoInfo").hidden = !st.isolate; $("isoCount").textContent = st.isolate ? fmt(visN.length) : ""; }
function updateStatus() {
  $("status").innerHTML = `<b>${fmt(visN.length)}</b> perfiles · <b>${fmt(visE.length)}</b> relaciones visibles · zoom ${view.k.toFixed(2)}× · ${st.ego ? `vista centrada en @${esc(byId.get(st.ego.id)?.n.username || "")}` : st.layout === "force" ? (st.running && !st.paused ? "disposición en curso…" : "disposición estable") : st.layout === "cluster" ? "agrupada" : "anillos"}${st.selected.size ? ` · <b>${fmt(st.selected.size)}</b> seleccionados` : ""}${srcAllOn() ? "" : ` · fuentes: ${Object.keys(st.srcOn).filter(k => st.srcOn[k]).map(k => SOURCES[k].short).join(" + ") || "ninguna"}`}`;
}
function updateSimButton() { $("simToggle").textContent = st.running && !st.paused ? "⏸ Pausar" : "▶ Animar"; $("simToggle").disabled = st.layout !== "force"; }
function toggleSim() { if (st.layout !== "force") return; if (st.running && !st.paused) { st.paused = true; } else { st.paused = false; reheat(Math.max(st.alpha, 0.3)); } updateSimButton(); }
function setLayoutButton(l) { st.layout = l; document.querySelectorAll("#layoutSeg button").forEach(b => b.classList.toggle("on", b.dataset.layout === l)); updateSimButton(); }

/* =================== Panel de detalle / análisis =================== */
function renderDetails() {
  const box = $("details");
  const sel = [...st.selected].map(id => byId.get(id)).filter(Boolean);
  if (st.path) box.innerHTML = pathPanel();
  else if (sel.length === 1) box.innerHTML = nodePanel(sel[0]);
  else if (sel.length > 1) box.innerHTML = multiPanel(sel);
  else if (st.ego) box.innerHTML = egoPanel();
  else box.innerHTML = analysisPanel();
  updateStatus();
}

function nodePanel(nd) {
  const n = nd.n, cat = CATEGORIES[n.category];
  const border = n.tag ? TAGS[n.tag].color : nd.color;
  const neigh = nd.adj.map(ed => { const o = ed.s === nd ? ed.t : ed.s; const out = ed.e.a === nd.id ? ed.e.ab : ed.e.ba, inn = ed.e.a === nd.id ? ed.e.ba : ed.e.ab; return { o, out, inn, ed }; })
    .sort((a, b) => (b.o.n.isTarget - a.o.n.isTarget) || b.o.n.targetCount - a.o.n.targetCount || a.o.id.localeCompare(b.o.id));
  const arrow = (out, inn) => out && inn ? "⇄" : out ? "→" : "←";
  const arrowTitle = (out, inn, o) => out && inn ? "Se siguen mutuamente" : out ? `@${n.username} sigue a @${o}` : `@${o} sigue a @${n.username}`;
  const srcs = n.sources.slice(0, 12).map(s => `<span class="src" style="color:${SOURCES[s.source]?.color}">${esc(SOURCES[s.source]?.short || s.source)}</span> ${s.relation === "followers" ? "Seguidores" : "Seguidos"} de @${esc(s.owner)}${s.position && s.source === "web" ? ` (nº ${s.position})` : ""}${s.page ? ` · pág. ${s.page}` : ""}${s.source !== "web" ? ` · ${esc(s.provider)}` : ""}<br><small>${esc(s.capturedAt || "")} UTC</small>`).join("<br>") + (n.sources.length > 12 ? `<br><small>… y ${fmt(n.sources.length - 12)} observaciones más</small>` : "");
  const edSrc = (ed, forward) => RIR.srcText(forward ? ed.e.srcAB : ed.e.srcBA);
  return `<div class="d-card">
    <div class="d-head">${n.avatar ? `<img src="${n.avatar}" style="border-color:${border}" alt="">` : n.avatarUrl ? `<img src="${esc(n.avatarUrl)}" referrerpolicy="no-referrer" style="border-color:${border}" alt="">` : `<span class="ph" style="border-color:${border};color:${nd.color}">${esc(n.username[0].toUpperCase())}</span>`}
      <div class="u"><a href="https://x.com/${esc(n.username)}/" target="_blank" rel="noopener noreferrer">@${esc(n.username)}</a>${n.verified ? " <span style='color:#00ecfa' title='Verificado'>✔</span>" : ""}</div>
      <small>${esc(n.displayName || "Sin nombre visible")}</small>
      <span><span class="pill" style="color:${cat.color}">${cat.label}</span></span></div>
    <div class="kv"><span>Objetivos conectados</span><b>${n.isTarget ? "— (objetivo)" : n.targetCount}</b><span>Conexiones (grado)</span><b>${fmt(n.degree)}</b><span>Primera captura</span><b>${esc(fmtDate(n.firstSeen) || "—")}</b>${n.xid ? `<span>ID X</span><b>${esc(n.xid)}</b>` : ""}${n.conflict ? `<span>Conciliación</span><b style="color:#ffc233;font-weight:400">Mismo @usuario con IDs distintos: no se fusiona</b>` : ""}${n.aliases?.length ? `<span>Otros @usuario (mismo ID)</span><b style="font-weight:400">${n.aliases.map(esc).join(", ")}</b>` : ""}${!n.isTarget ? `<span>Observaciones</span><b style="font-weight:400">${srcs}</b>` : ""}${n.isTarget && DATA.targets[nd.id] ? targetKv(nd.id) : ""}</div>
    <div class="sec-title">Ampliar el caso desde @${esc(n.username)}</div>
    <div class="btns"><button data-d="expand" data-mode="followers">Capturar seguidores</button><button data-d="expand" data-mode="following">Capturar seguidos</button><button class="pri full" data-d="expand" data-mode="both">Capturar ambas listas en X</button></div>
    <div class="sec-title">Ampliar desde API</div>
    ${apiSummary(nd.id)}
    <div class="btns"><button data-d="api" data-mode="followers">Seguidores</button><button data-d="api" data-mode="following">Seguidos</button><button class="mag full" data-d="api" data-mode="both">Ampliar desde API · ambas listas</button></div>
    <div class="btns"><button class="pri" data-d="open">Abrir en X</button><button data-d="center">Centrar</button><button class="mag" data-d="egoAll" title="Este perfil en el centro con todas sus relaciones (E)">◎ Vista centrada</button><button class="mag" data-d="egoMutual" title="Solo los perfiles que le siguen y a los que sigue a la vez (R)">◎ Recíprocos${nd.n.isTarget ? ` (${fmt(M.targetStats.get(nd.id)?.mutual || 0)})` : ""}</button><button data-d="isolate">Aislar vecindario</button><button data-d="pin">${nd.fx != null ? "Soltar" : "Fijar"}</button><button data-d="hide">Ocultar</button><button data-d="pathFrom">${st.pathFrom === nd.id ? "✓ Origen de ruta" : "Origen de ruta"}</button>${st.pathFrom && st.pathFrom !== nd.id ? `<button class="full mag" data-d="pathTo">Ruta desde @${esc(byId.get(st.pathFrom)?.n.username || "")} hasta aquí</button>` : ""}</div>
    <div class="sec-title">Etiqueta</div>
    <select id="dTag">${Object.entries(TAGS).map(([k, t]) => `<option value="${k}" ${n.tag === k ? "selected" : ""}>${t.label}</option>`).join("")}</select>
    <div class="sec-title">Nota del investigador</div>
    <textarea id="dNote" placeholder="Observaciones, identificación, vínculos… (se guarda al salir del campo)">${esc(n.note)}</textarea>
  </div>
  <div class="d-card"><div class="sec-title">Relaciones (${fmt(neigh.length)})</div>
    <div class="rels list">${neigh.slice(0, 300).map(({ o, out, inn, ed }) => `<div class="relrow" data-focus="${esc(o.id)}" title="${esc(arrowTitle(out, inn, o.n.username))}"><span class="arrow">${arrow(out, inn)}</span><i class="dot" style="background:${o.color}"></i><span class="who">${o.n.isTarget ? "<b>@" + esc(o.n.username) + "</b>" : esc(o.n.username)} <small style="color:#9db3e6">${esc(o.n.displayName)}</small></span><small class="srcs">${esc([out ? "→ " + edSrc(ed, ed.e.a === nd.id) : "", inn ? "← " + edSrc(ed, ed.e.a !== nd.id) : ""].filter(Boolean).join(" · "))}</small></div>`).join("")}${neigh.length > 300 ? `<div style="color:#9db3e6;font-size:11px;padding:4px">… y ${fmt(neigh.length - 300)} más (usa la Tabla filtrando por objetivo)</div>` : ""}</div></div>`;
}
function apiSummary(id) {
  const rows = ["followers", "following"].map(rel => {
    const c = RIR.coverageInfo(DATA, id, rel), api = c.api_caps[0];
    if (!api && !c.union) return "";
    const st = api ? ({ collecting: "en curso", paused: "pausada", completed: "finalizada" }[api.status] || api.status) : "sin consultar";
    return `<div class="apirow"><b>${rel === "followers" ? "Seguidores" : "Seguidos"}</b> · X ${fmt(c.web)} · API ${fmt(c.api)} · añadidas ${fmt(c.added)}${c.declared != null ? ` · declarados ${fmt(c.declared)}` : ""}<br><small>${api ? `${esc(api.providerLabel)} ${st}${api.job ? ` · ${fmt(api.job.pages)} págs.` : ""}${api.reason ? ` · ${esc(api.reason)}` : ""}` : "API sin consultar"}<br>${esc(c.status)}</small></div>`;
  }).join("");
  return rows || `<div class="apirow"><small>Consulta una lista paginada del proveedor e incorpórala a este objetivo sin borrar la captura web. Antes de iniciar se indica qué proveedor recibirá el @usuario.</small></div>`;
}
function targetKv(id) {
  const t = DATA.targets[id], cf = DATA.captures[`${id}|followers`], cg = DATA.captures[`${id}|following`];
  const pc = (c, d) => c && d ? ` (${Math.round(c.count / d * 100)} %)` : "";
  return `<span>Seguidores</span><b>${cf ? fmt(cf.count) : "—"}${t.followersDeclared ? " / " + fmt(t.followersDeclared) + pc(cf, t.followersDeclared) : ""}</b><span>Seguidos</span><b>${cg ? fmt(cg.count) : "—"}${t.followingDeclared ? " / " + fmt(t.followingDeclared) + pc(cg, t.followingDeclared) : ""}</b>${t.isPrivate ? "<span>Cuenta</span><b>Privada</b>" : ""}`;
}

function multiPanel(sel) {
  // Vecinos comunes a todos los seleccionados
  let common = null;
  for (const nd of sel) {
    const s = new Set(nd.adj.map(ed => (ed.s === nd ? ed.t : ed.s).id));
    common = common ? new Set([...common].filter(x => s.has(x))) : s;
  }
  const cl = [...(common || [])].map(id => byId.get(id)).sort((a, b) => b.n.targetCount - a.n.targetCount || a.id.localeCompare(b.id));
  const cats = {}; sel.forEach(n => { cats[n.n.category] = (cats[n.n.category] || 0) + 1; });
  return `<div class="d-card"><div class="sec-title">${fmt(sel.length)} perfiles seleccionados</div>
    <div style="display:flex;flex-wrap:wrap;gap:4px">${Object.entries(cats).map(([k, v]) => `<span class="pill" style="color:${CATEGORIES[k].color}">${CATEGORIES[k].label}: ${fmt(v)}</span>`).join("")}</div>
    <div class="btns"><button data-d="isolateSel">Aislar vecindario</button><button data-d="hideSel">Ocultar</button><button data-d="pinSel">Fijar / soltar</button><button data-d="fitSel">Encajar selección</button><button data-d="tableSel" class="full">Ver selección en la Tabla</button><button data-d="csvSel" class="full">Exportar selección (CSV)</button></div>
    <select id="dTagMulti"><option value="">Etiquetar selección como…</option>${Object.entries(TAGS).map(([k, t]) => `<option value="${k || "__clear"}">${k ? t.label : "— Quitar etiqueta —"}</option>`).join("")}</select></div>
  <div class="d-card"><div class="sec-title">Vecinos comunes a todos los seleccionados (${fmt(cl.length)})</div>
    ${cl.length ? `<button data-d="selCommon">Seleccionar estos ${fmt(cl.length)}</button>` : `<div style="color:#9db3e6;font-size:12px">Ningún perfil conecta con todos los seleccionados.</div>`}
    <div class="list">${cl.slice(0, 200).map(liHtml).join("")}</div></div>
  <div class="d-card"><div class="sec-title">Seleccionados</div><div class="list">${sel.slice(0, 300).map(liHtml).join("")}</div></div>`;
}

function liHtml(nd) {
  const n = nd.n;
  const dots = n.isTarget ? "" : [...n.targets.keys()].map(t => `<i style="background:${targetColor.get(t)}" title="@${esc(byId.get(t)?.n.username || t)}"></i>`).join("");
  return `<div class="li" data-focus="${esc(nd.id)}">${n.avatar ? `<img src="${n.avatar}" alt="">` : `<span class="ph">${esc(n.username[0].toUpperCase())}</span>`}<span class="nm">${n.isTarget ? "<b>@" + esc(n.username) + "</b>" : esc(n.username)} <small style="color:#9db3e6">${esc(n.displayName)}</small></span>${n.tag ? `<i class="dot" style="background:${TAGS[n.tag].color}" title="${TAGS[n.tag].label}"></i>` : ""}<span class="tgts">${dots}</span>${n.targetCount >= 2 && !n.isTarget ? `<span class="badge">${n.targetCount}</span>` : ""}</div>`;
}

function analysisPanel() {
  const all = [...M.nodes.values()];
  const commons = N.filter(nd => nd.n.category === "common").sort((a, b) => b.n.targetCount - a.n.targetCount || b.n.degree - a.n.degree || a.id.localeCompare(b.id));
  const tt = E.filter(ed => ed.s.n.isTarget && ed.t.n.isTarget);
  const tagged = N.filter(nd => nd.n.tag || nd.n.note);
  const mutual = all.filter(n => !n.isTarget && n.mutualCount > 0).length;
  if (!N.length) return `<div class="d-card"><div class="sec-title">Análisis</div><div style="color:#9db3e6">Sin datos todavía.</div></div>`;
  return `<div class="d-card"><div class="sec-title">Resumen del caso</div>
    <div class="stats"><div><b>${fmt(M.targetIds.length)}</b><small>Objetivos</small></div><div><b>${fmt(all.length - M.targetIds.length)}</b><small>Perfiles relacionados</small></div><div><b style="color:#FFC233">${fmt(commons.length)}</b><small>Comunes a ≥2 objetivos</small></div><div><b style="color:#00ECFA">${fmt(mutual)}</b><small>Recíprocos</small></div></div></div>
  <div class="d-card"><div class="sec-title">Coincidencias por objetivo</div>
    <div style="font-size:11px;color:#9db3e6">⇄ Recíprocos: perfiles que el objetivo sigue y que a la vez le siguen. ◆ Comunes: compartidos con otros objetivos. Pulsa para verlos con el objetivo en el centro.</div>
    <div class="egoList">${M.targetIds.map(id => { const n = M.nodes.get(id), s = M.targetStats.get(id) || {}; return `<div class="egoRow"><span class="nm" data-focus="${esc(id)}"><i class="dot" style="background:${targetColor.get(id)}"></i>@${esc(n.username)}</span><button data-d="egoT" data-id="${esc(id)}" data-mode="mutual" title="Recíprocos">⇄ ${fmt(s.mutual)}</button>${M.targetIds.length > 1 ? `<button data-d="egoT" data-id="${esc(id)}" data-mode="common" title="Comunes con otros objetivos">◆ ${fmt(s.common)}</button>` : ""}<button data-d="egoT" data-id="${esc(id)}" data-mode="all" title="Todas sus relaciones">◎</button></div>`; }).join("")}</div>
    ${M.targetIds.length > 1 && commons.length ? `<button data-d="onlyCommon">Mostrar solo perfiles comunes (≥2 objetivos)</button>` : ""}</div>
  ${M.targetIds.length > 1 ? `<div class="d-card"><div class="sec-title">Vínculos directos entre objetivos (${tt.length})</div>${tt.length ? `<div class="rels">${tt.map(ed => `<div class="relrow" data-sel2="${esc(ed.s.id)},${esc(ed.t.id)}"><b>@${esc(ed.s.n.username)}</b><span class="arrow">${ed.e.mutual ? "⇄" : (ed.e.a === ed.s.id ? (ed.e.ab ? "→" : "←") : (ed.e.ab ? "←" : "→"))}</span><b>@${esc(ed.t.n.username)}</b></div>`).join("")}</div>` : `<div style="color:#9db3e6;font-size:12px">Ningún objetivo aparece en las listas capturadas de otro objetivo.</div>`}</div>` : ""}
  ${commons.length ? `<div class="d-card"><div class="sec-title">Perfiles comunes · prioridad de análisis</div><div class="list">${commons.slice(0, 150).map(liHtml).join("")}</div>${commons.length > 150 ? `<small style="color:#9db3e6">… ${fmt(commons.length - 150)} más</small>` : ""}</div>` : (M.targetIds.length === 1 ? `<div class="d-card"><div class="sec-title">Siguiente paso</div><div style="font-size:12px;color:#cfe0ff">Para descubrir perfiles en común, captura también las listas de otros perfiles de interés (por ejemplo, recíprocos o perfiles etiquetados). Se fusionan automáticamente en este grafo.</div></div>` : "")}
  ${tagged.length ? `<div class="d-card"><div class="sec-title">Etiquetados / con nota (${fmt(tagged.length)})</div><div class="list">${tagged.slice(0, 150).map(liHtml).join("")}</div></div>` : ""}
  <div class="d-card path"><div class="sec-title">Ruta más corta entre dos perfiles (ambos sentidos)</div>
    <div class="row"><input id="pFrom" list="usersDL" placeholder="Origen" value="${esc(byId.get(st.pathFrom)?.n.username || "")}"><input id="pTo" list="usersDL" placeholder="Destino" value="${esc(byId.get(st.pathTo)?.n.username || "")}"></div>
    <button data-d="pathGo" class="pri">Calcular ruta</button><datalist id="usersDL">${N.length < 20000 ? N.map(nd => `<option value="${esc(nd.n.username)}">`).join("") : ""}</datalist></div>`;
}

function egoPanel() {
  const c = byId.get(st.ego.id);
  const vis = visN.filter(n => n !== c);
  const grp = rel => vis.filter(n => n.egoRel === rel).sort((a, b) => (b.n.isTarget - a.n.isTarget) || b.n.targetCount - a.n.targetCount || (!!b.n.tag - !!a.n.tag) || a.id.localeCompare(b.id));
  const sec = (rel, title, color) => {
    const list = grp(rel);
    if (!list.length) return "";
    return `<div class="d-card"><div class="sec-title" style="color:${color}">${title} (${fmt(list.length)})</div><button data-d="egoSelect" data-rel="${rel}">Seleccionar estos ${fmt(list.length)}</button><div class="list">${list.slice(0, 300).map(liHtml).join("")}</div>${list.length > 300 ? `<small style="color:#9db3e6">… ${fmt(list.length - 300)} más</small>` : ""}</div>`;
  };
  const commons = vis.filter(n => n.n.category === "common").length;
  return `<div class="d-card"><div class="sec-title">Vista centrada</div>
    <div class="d-head">${avatarHtml(c.n)}<div class="u">@${esc(c.n.username)}</div><small>${esc(c.n.displayName || "")}</small><span><span class="pill" style="color:${CATEGORIES[c.n.category].color}">${CATEGORIES[c.n.category].label}</span></span></div>
    <div style="font-size:12px;color:#cfe0ff">${esc(EGO_MODES[st.ego.mode])} · <b>${fmt(vis.length)}</b> perfiles${commons ? ` · <b style="color:#FFC233">${fmt(commons)}</b> comunes con otros objetivos` : ""}</div>
    <div class="btns"><button data-d="egoSelect">Seleccionar todos</button><button data-d="egoExit">✕ Salir</button><button class="pri full" data-d="egoExport" data-kind="report">Informe HTML de esta vista</button><button data-d="egoExport" data-kind="xlsx">Excel de la vista</button><button data-d="egoExport" data-kind="zip">Paquete ZIP</button></div></div>
    ${sec("mutual", "⇄ Recíprocos · se siguen mutuamente", CATEGORIES.mutual.color)}${sec("follower", "← Le siguen (solo seguidores)", CATEGORIES.follower.color)}${sec("following", "Sigue a → (solo seguidos)", CATEGORIES.following.color)}`;
}

function pathPanel() {
  const seq = st.path.seq.map(id => byId.get(id));
  return `<div class="d-card"><div class="sec-title">Ruta más corta · ${seq.length - 1} saltos</div>
    <div class="list">${seq.map((nd, i) => { let rel = ""; if (i < seq.length - 1) { const nx = seq[i + 1]; const ed = nd.adj.find(e => e.s === nx || e.t === nx); const out = ed.e.a === nd.id ? ed.e.ab : ed.e.ba, inn = ed.e.a === nd.id ? ed.e.ba : ed.e.ab; rel = `<div style="padding-left:34px;color:#00ecfa;font-size:11px">${out && inn ? "⇅ se siguen mutuamente" : out ? "↓ sigue a" : "↑ es seguido por"}</div>`; } return liHtml(nd) + rel; }).join("")}</div>
    <div class="btns"><button data-d="pathSelect">Seleccionar ruta</button><button data-d="pathClear">Cerrar ruta</button></div></div>`;
}

$("details").addEventListener("click", async e => {
  const f = e.target.closest("[data-focus]");
  if (f && !e.target.closest("button")) { focusNode(f.dataset.focus); return; }
  const s2 = e.target.closest("[data-sel2]");
  if (s2) { st.selected = new Set(s2.dataset.sel2.split(",")); renderDetails(); fit(true, [...st.selected].map(id => byId.get(id))); dirty = true; return; }
  const b = e.target.closest("[data-d]"); if (!b) return;
  const sel = [...st.selected].map(id => byId.get(id)).filter(Boolean), nd = sel[0];
  switch (b.dataset.d) {
    case "expand": {
      b.disabled=true;
      try {
        const r=await chrome.runtime.sendMessage({type:"EXPAND",owner:nd.id,mode:b.dataset.mode});
        if (!r?.ok) throw new Error(r?.error || "No se pudo abrir la lista.");
      } catch (err) { RIR.toast(esc(err.message)); }
      finally { b.disabled=false; }
      break;
    }
    case "api": openApi(nd.n.username, b.dataset.mode); break;
    case "open": openProfile(nd); break;
    case "center": centerOn(nd); break;
    case "egoAll": enterEgo(nd.id, "all"); break;
    case "egoMutual": enterEgo(nd.id, "mutual"); break;
    case "egoT": enterEgo(b.dataset.id, b.dataset.mode || "mutual"); break;
    case "egoExit": exitEgo(); break;
    case "onlyCommon": st.minT = 2; $("minT").value = 2; $("minTVal").textContent = 2; applyFilters(); setTimeout(() => fit(), 30); break;
    case "egoSelect": st.selected = new Set([...st.ego.set].filter(id => id !== st.ego.id && byId.get(id)?.vis && (!b.dataset.rel || byId.get(id).egoRel === b.dataset.rel))); renderDetails(); break;
    case "egoExport": doExport(b.dataset.kind); break;
    case "isolate": case "isolateSel": isolate(sel); break;
    case "pin": case "pinSel": command("pin", nd); renderDetails(); break;
    case "hide": case "hideSel": hideNodes(sel); break;
    case "fitSel": fit(true, sel); break;
    case "pathFrom": st.pathFrom = nd.id; renderDetails(); break;
    case "pathTo": findPath(st.pathFrom, nd.id); break;
    case "selCommon": { let common = null; for (const n of sel) { const s = new Set(n.adj.map(ed => (ed.s === n ? ed.t : ed.s).id)); common = common ? new Set([...common].filter(x => s.has(x))) : s; } st.selected = common; renderDetails(); break; }
    case "tableSel": location.href = `results.html?ids=${encodeURIComponent(sel.slice(0, 2000).map(n => n.id).join(","))}`; break;
    case "csvSel": RIR.exportBlob(RIR.buildNodesCsv(sel.map(n => n.n), M), `${RIR.filePrefix(DATA.caseMeta)}_seleccion.csv`, { tipo: "csv_seleccion_grafo", perfiles: sel.length }); break;
    case "pathGo": {
      const find = v => { v = v.trim().replace(/^@/, "").toLowerCase(); return byId.has(v) ? v : ""; };
      const a = find($("pFrom").value), bb = find($("pTo").value);
      if (!a || !bb) { RIR.toast("Escribe dos usernames existentes en el grafo."); break; }
      st.pathFrom = a; st.pathTo = bb; findPath(a, bb); break;
    }
    case "pathSelect": st.selected = new Set(st.path.seq); st.path = null; renderDetails(); break;
    case "pathClear": st.path = null; renderDetails(); break;
  }
  dirty = true;
});
$("details").addEventListener("change", async e => {
  const nd = byId.get([...st.selected][0]);
  if (e.target.id === "dTag" && nd) await tagNodes([nd], e.target.value);
  if (e.target.id === "dTagMulti" && e.target.value) await tagNodes([...st.selected].map(id => byId.get(id)), e.target.value === "__clear" ? "" : e.target.value);
  if (e.target.id === "dNote" && nd) { nd.n.note = e.target.value; await chrome.runtime.sendMessage({ type: "SET_NOTE", usernames: [nd.id], note: nd.n.note }); RIR.toast("Nota guardada"); }
});

/* =================== Búsqueda =================== */
let sIdx = 0, sList = [];
function doSearch() {
  const q = $("search").value.trim().replace(/^@/, "").toLowerCase();
  const box = $("sresults");
  if (!q) { box.hidden = true; return; }
  sList = N.filter(nd => nd.id.includes(q) || nd.n.displayName.toLowerCase().includes(q) || nd.n.note.toLowerCase().includes(q))
    .sort((a, b) => (b.n.isTarget - a.n.isTarget) || (b.id.startsWith(q) - a.id.startsWith(q)) || b.n.targetCount - a.n.targetCount || a.id.localeCompare(b.id)).slice(0, 40);
  sIdx = 0;
  box.innerHTML = sList.length ? sList.map((nd, i) => `<div class="sres ${i === 0 ? "on" : ""}" data-i="${i}">${avatarHtml(nd.n)}<div><b>${esc(nd.n.username)}</b>${nd.vis ? "" : " <small style='display:inline'>(oculto)</small>"}<small>${esc(nd.n.displayName || "")} · ${CATEGORIES[nd.n.category].label}</small></div></div>`).join("") : `<div style="padding:8px;color:#9db3e6">Sin coincidencias</div>`;
  box.hidden = false;
}
function pickSearch(i) { const nd = sList[i]; if (!nd) return; $("sresults").hidden = true; $("search").blur(); focusNode(nd.id); }
$("search").addEventListener("input", doSearch);
$("search").addEventListener("focus", doSearch);
$("search").addEventListener("keydown", e => {
  const items = [...$("sresults").querySelectorAll(".sres")];
  if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); sIdx = Math.max(0, Math.min(items.length - 1, sIdx + (e.key === "ArrowDown" ? 1 : -1))); items.forEach((x, i) => x.classList.toggle("on", i === sIdx)); items[sIdx]?.scrollIntoView({ block: "nearest" }); }
  if (e.key === "Enter") pickSearch(sIdx);
  if (e.key === "Escape") { $("sresults").hidden = true; e.target.blur(); }
});
$("sresults").addEventListener("mousedown", e => { const r = e.target.closest(".sres"); if (r) { e.preventDefault(); pickSearch(Number(r.dataset.i)); } });
$("search").addEventListener("blur", () => setTimeout(() => { $("sresults").hidden = true; }, 150));

/* =================== Controles =================== */
function bindUI() {
  $("legend").addEventListener("click", e => { const it = e.target.closest("[data-cat]"); if (!it) return; const k = it.dataset.cat; st.catOn[k] = !st.catOn[k]; it.classList.toggle("off", !st.catOn[k]); applyFilters(); });
  $("legend").addEventListener("dblclick", e => { const it = e.target.closest("[data-cat]"); if (!it) return; for (const k of Object.keys(st.catOn)) st.catOn[k] = k === it.dataset.cat || k === "target"; buildSidebar(); applyFilters(); });
  $("targetList").addEventListener("change", e => { if (e.target.type !== "checkbox") return; const id = e.target.closest("[data-t]").dataset.t; e.target.checked ? st.targetOff.delete(id) : st.targetOff.add(id); e.target.closest(".ti").classList.toggle("off", !e.target.checked); applyFilters(); });
  $("targetList").addEventListener("click", e => { const eb = e.target.closest("[data-egot]"); if (eb) { enterEgo(eb.dataset.egot, $("egoMode").value || "mutual"); return; } const f = e.target.closest("[data-focus]"); if (f) focusNode(f.dataset.focus); });
  $("minT").addEventListener("input", e => { st.minT = Number(e.target.value); $("minTVal").textContent = st.minT; applyFilters(); });
  $("fVer").addEventListener("change", e => { st.verOnly = e.target.checked; applyFilters(); });
  $("fTagged").addEventListener("change", e => { st.taggedOnly = e.target.checked; applyFilters(); });
  $("srcFilter").addEventListener("change", e => { const k = e.target.dataset.src; if (!k) return; st.srcOn[k] = e.target.checked; if (st.ego) st.ego.set = egoSet(byId.get(st.ego.id), st.ego.mode); applyFilters(); });
  $("tagFilter").addEventListener("click", e => { const p = e.target.closest("[data-tag]"); if (!p) return; const t = p.dataset.tag; st.tagSet.has(t) ? st.tagSet.delete(t) : st.tagSet.add(t); p.classList.toggle("on"); applyFilters(); });
  $("unhide").onclick = () => command("unhide");
  $("unisolate").onclick = () => command("unisolate");
  $("layoutSeg").addEventListener("click", e => { const b = e.target.closest("[data-layout]"); if (!b) return; if (st.ego) exitEgo(false); setLayoutButton(b.dataset.layout); relayout(); setTimeout(() => fit(), 30); autoSave(); });
  $("spread").addEventListener("input", e => { st.spread = Number(e.target.value); $("spreadVal").textContent = st.spread.toFixed(1); });
  $("spread").addEventListener("change", () => { if (st.layout === "force") reheat(0.5); else { relayout(); fit(); } });
  $("simToggle").onclick = toggleSim;
  $("relayout").onclick = () => { if (st.ego) { layoutEgo(); fit(); return; } N.forEach(n => { n.fx = n.fy = null; }); relayout(); setTimeout(() => fit(), 30); };
  $("saveLayout").onclick = async () => { await saveLayout(); RIR.toast("Disposición guardada. Se restaurará al volver a abrir el grafo."); };
  $("labels").onchange = e => { st.labels = e.target.value; dirty = true; };
  $("sizeBy").onchange = e => { st.sizeBy = e.target.value; applyFilters(false); };
  $("colorBy").onchange = e => { st.colorBy = e.target.value; applyFilters(false); };
  $("photos").onchange = e => { st.photos = e.target.checked; dirty = true; };
  $("emph").onchange = e => { st.emph = e.target.checked; try { localStorage.setItem("rir_emph", st.emph ? "1" : "0"); } catch { /* sin almacenamiento */ } applyFilters(false); };
  $("egoSel").onchange = e => { if (e.target.value) enterEgo(e.target.value, $("egoMode").value); else exitEgo(); };
  $("egoMode").onchange = e => { if (st.ego) enterEgo(st.ego.id, e.target.value); else if ($("egoSel").value) enterEgo($("egoSel").value, e.target.value); };
  $("egoBar").addEventListener("click", e => { const b = e.target.closest("[data-ego]"); if (!b) return; if (b.dataset.ego === "exit") exitEgo(); else { $("egoMode").value = b.dataset.ego; enterEgo(st.ego.id, b.dataset.ego); } });
  $("arrows").onchange = e => { st.arrows = e.target.checked; dirty = true; };
  $("edgesOn").onchange = e => { st.edgesOn = e.target.checked; dirty = true; };
  $("zin").onclick = () => zoomBy(1.4); $("zout").onclick = () => zoomBy(1 / 1.4); $("zfit").onclick = () => fit();
  $("helpClose").onclick = () => { $("help").hidden = true; try { localStorage.setItem("rir_help_closed", "1"); } catch { /* sin almacenamiento */ } };
  $("reload").onclick = () => loadData(false);
  const menu = $("exportMenu");
  $("exportBtn").onclick = e => { e.stopPropagation(); menu.classList.toggle("open"); };
  document.addEventListener("click", e => { menu.classList.remove("open"); if (!e.target.closest("#ctxmenu")) hideCtx(); });
  menu.querySelector(".menu-list").addEventListener("click", e => { const b = e.target.closest("[data-exp]"); if (b) { menu.classList.remove("open"); doExport(b.dataset.exp); } });
  document.addEventListener("keydown", onKey);
  window.addEventListener("beforeunload", () => { saveLayout(); });
}

function onKey(e) {
  const tag = document.activeElement?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  const sel = [...st.selected].map(id => byId.get(id)).filter(Boolean);
  const k = e.key.toLowerCase();
  if (e.key === "/") { e.preventDefault(); $("search").focus(); }
  else if (k === "f") fit(true, sel.length ? sel : visN);
  else if (e.key === " ") { e.preventDefault(); toggleSim(); }
  else if (e.key === "Escape") { if (st.selected.size || st.path) { st.selected.clear(); st.path = null; } else if (st.ego) exitEgo(); else if (st.isolate) command("unisolate"); hideCtx(); renderDetails(); }
  else if (k === "e" && sel.length === 1) enterEgo(sel[0].id, "all");
  else if (k === "r" && sel.length === 1) enterEgo(sel[0].id, "mutual");
  else if (k === "n" && sel.length) isolate(sel);
  else if ((k === "h" || e.key === "Delete") && sel.length) hideNodes(sel);
  else if (k === "p" && sel.length) command("pin", sel[0]);
  else if (k === "l") { const order = ["auto", "all", "key", "none"]; st.labels = order[(order.indexOf(st.labels) + 1) % order.length]; $("labels").value = st.labels; RIR.toast(`Etiquetas: ${$("labels").selectedOptions[0].text}`, { timeout: 1500 }); }
  else if (k === "a" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); visN.forEach(n => st.selected.add(n.id)); renderDetails(); }
  else if (k === "o" && sel.length === 1) openProfile(sel[0]);
  else if (/^[0-5]$/.test(e.key) && sel.length) tagNodes(sel, e.key === "0" ? "" : TAG_KEYS[Number(e.key) - 1]);
  else if (e.key === "+" || e.key === "=") zoomBy(1.3);
  else if (e.key === "-") zoomBy(1 / 1.3);
  else return;
  dirty = true;
}

function handleHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  if (h.get("focus")) setTimeout(() => focusNode(h.get("focus").toLowerCase()), 300);
  if (h.get("ego")) setTimeout(() => { const id = h.get("ego").toLowerCase(); if (byId.has(id)) enterEgo(id, EGO_MODES[h.get("mode")] ? h.get("mode") : "all"); }, 300);
  if (h.get("select")) setTimeout(() => {
    const ids = h.get("select").split(",").map(s => s.toLowerCase()).filter(id => byId.has(id));
    ids.forEach(id => { if (!byId.get(id).vis) st.forceShow.add(id); });
    applyFilters(false);
    st.selected = new Set(ids); renderDetails(); fit(true, ids.map(id => byId.get(id)));
  }, 300);
}

/* =================== Persistencia de la disposición =================== */
let saveTimer = null;
function autoSave() { clearTimeout(saveTimer); saveTimer = setTimeout(saveLayout, 800); }
async function saveLayout() {
  const pos = {};
  for (const nd of N) {
    const [x, y, fx] = st.ego?.snapshot.get(nd.id) || [nd.x, nd.y, nd.fx];
    if (Number.isFinite(x)) pos[nd.id] = [Math.round(x * 10) / 10, Math.round(y * 10) / 10, fx != null ? 1 : 0];
  }
  await chrome.storage.local.set({ graph_layout: { pos, hidden: [...st.hidden], layout: st.layout, savedAt: new Date().toISOString() } });
}


/* =================== Exportación =================== */
function exportScope() {
  const ids = new Set(visN.map(n => n.id));
  const ego = st.ego ? byId.get(st.ego.id) : null;
  const suffix = ego ? `_centrado-${ego.n.username}-${st.ego.mode}` : "";
  const title = ego ? `Vista centrada en @${ego.n.username} · ${EGO_MODES[st.ego.mode]}` : (visN.length === N.length ? "Grafo completo" : "Perfiles visibles en el grafo (filtros aplicados)");
  return { ids, suffix, title, focusId: ego?.id || "", positions: new Map(visN.map(n => [n.id, { x: n.x, y: n.y }])) };
}

let exporting = false;
async function doExport(kind) {
  if (exporting) { RIR.toast("Hay una exportación en curso…"); return; }
  exporting = true;
  try {
    if (kind === "full-case") {
      const data = await RIR.loadCase();
      const pkg = await RIR.buildPackage(data,{title:"Caso completo"});
      await RIR.exportBlob(pkg.blob,pkg.name,{tipo:"paquete_completo",perfiles:data.model.nodes.size});
      return;
    }
    const prefix = RIR.filePrefix(DATA.caseMeta);
    const { ids, suffix, title, focusId, positions } = exportScope();
    const detail = { perfiles: ids.size, vista: title };
    if (kind === "png" || kind === "png-all") {
      const blob = await renderPng(kind === "png-all");
      await RIR.exportBlob(blob, `${prefix}_grafo${suffix}${kind === "png-all" ? "_completo" : ""}.png`, { tipo: kind === "png-all" ? "png_completo" : "png_vista", ...detail });
      return;
    }
    const scoped = ids.size !== DATA.model.nodes.size || !!st.ego;
    const viewData = scoped ? RIR.exportView(DATA, ids) : DATA;
    if (kind === "report") {
      RIR.toast("Generando informe…", { timeout: 2000 });
      const image = await RIR.blobToDataUrl(await renderPng(true, 2400, 1));
      await RIR.exportBlob(RIR.buildHtmlReport(viewData, { nodeFilter: n => ids.has(n.id), image, title, focusId }), `${prefix}_informe${suffix}.html`, { tipo: "informe_html", ...detail });
      return;
    }
    if (kind === "zip") {
      RIR.toast("Preparando paquete de evidencias…", { timeout: 2500 });
      const png = await renderPng(true, 3600), reportPng = await renderPng(true, 2400, 1);
      const pkg = await RIR.buildPackage(viewData, { ids: scoped ? ids : null, positions, png, reportPng, title, focusId });
      await RIR.exportBlob(pkg.blob, pkg.name.replace("_paquete.zip", `_paquete${suffix}.zip`), { tipo: "paquete_zip", ficheros: pkg.files.length, ...detail });
      return;
    }
    const map = {
      "xlsx": () => [RIR.buildExcel(viewData), `${prefix}_grafo${suffix}.xlsx`, { tipo: "excel_grafo_visible" }],
      "csv-nodes": () => [RIR.buildNodesCsv(visN.map(n => viewData.model.nodes.get(n.id)), viewData.model), `${prefix}_perfiles${suffix}.csv`, { tipo: "csv_perfiles_grafo" }],
      "csv-edges": () => [RIR.buildEdgesCsv(viewData.model, ids), `${prefix}_aristas${suffix}.csv`, { tipo: "csv_aristas_grafo" }],
      "gexf": () => [RIR.buildGexf(viewData.model, ids, positions, DATA.caseMeta), `${prefix}${suffix}.gexf`, { tipo: "gexf_posiciones" }],
      "graphml": () => [RIR.buildGraphml(viewData.model, ids), `${prefix}${suffix}.graphml`, { tipo: "graphml" }]
    };
    if (!map[kind]) return;
    const [blob, name, d] = map[kind]();
    await RIR.exportBlob(blob, name, { ...d, ...detail });
  } catch (err) {
    RIR.toast(`No se pudo exportar: ${esc(err.message)}`, { timeout: 8000 });
  } finally { exporting = false; }
}

// Imagen con cabecera del caso y leyenda. all = grafo visible completo; maxSide limita el tamaño (informes).
async function renderPng(all, maxSide = 4200, scale = 2) {
  let w = W, h = H, v = { ...view };
  if (all) {
    const b = boundsOf(visN.length ? visN : [{ x: 0, y: 0, r: 10 }]), bw = b.x1 - b.x0 + 200, bh = b.y1 - b.y0 + 200;
    const s = Math.min(1.6, maxSide / Math.max(bw, bh));
    w = Math.max(1200, Math.round(bw * s)); h = Math.max(800, Math.round(bh * s));
    v = { k: s, x: w / 2 - (b.x0 + b.x1) / 2 * s, y: h / 2 - (b.y0 + b.y1) / 2 * s };
  }
  const hs = all ? Math.max(1, w / 1500) : 1, header = Math.round(96 * hs);
  const out = document.createElement("canvas");
  out.width = Math.round(w * scale); out.height = Math.round((h + header) * scale);
  const c = out.getContext("2d");
  const g = document.createElement("canvas"); g.width = Math.round(w * scale); g.height = Math.round(h * scale);
  const savedHover = st.hover; st.hover = null;
  draw(g.getContext("2d"), w, h, scale, v, { bg: true, noFocus: all, labelScale: all ? Math.max(1, hs * 0.85) : 1 });
  st.hover = savedHover;
  c.fillStyle = "#000a35"; c.fillRect(0, 0, out.width, out.height);
  c.drawImage(g, 0, header * scale);
  // Cabecera con el logo y los datos del caso
  c.setTransform(scale * hs, 0, 0, scale * hs, 0, 0);
  const logo = await new Promise(r => { const im = new Image(); im.onload = () => r(im); im.onerror = () => r(null); im.src = "img/mark.png"; });
  if (logo) c.drawImage(logo, 16, 14, 68, 68);
  c.fillStyle = "#ffffff"; c.font = "800 22px Segoe UI, Arial"; c.fillText("RASTRO", 96, 40);
  c.fillStyle = "#4274b8"; c.font = "800 14px Segoe UI, Arial"; c.fillText("X-RELATIONS", 98, 60);
  const cm = DATA.caseMeta;
  c.fillStyle = "#cfe0ff"; c.font = "600 13px Segoe UI, Arial";
  const line1 = [cm.caseRef ? `Caso: ${cm.caseRef}` : "", cm.investigator ? `Investigador: ${cm.investigator}` : "", cm.unit || ""].filter(Boolean).join("   ·   ");
  c.fillText(line1 || "Caso sin referencia", 250, 36);
  c.fillStyle = "#9db3e6"; c.font = "12px Segoe UI, Arial";
  const { title } = exportScope();
  c.fillText(`${title} · Generado ${new Date().toLocaleString("es-ES")} · ${fmt(visN.length)} perfiles, ${fmt(visE.length)} relaciones visibles`, 250, 58);
  c.fillText("Datos observados en la interfaz web de X con la sesión del investigador. No certifica la totalidad de las listas.", 250, 76);
  c.strokeStyle = "#1d3a8a"; c.lineWidth = 1; c.beginPath(); c.moveTo(0, header / hs - .5); c.lineTo(w / hs, header / hs - .5); c.stroke();
  // Leyenda
  let lx = 16; const ly = (header + h) / hs - 16;
  c.font = "600 12px Segoe UI, Arial";
  const legend = st.ego
    ? [[CATEGORIES.target.color, "@" + byId.get(st.ego.id).n.username], [CATEGORIES.mutual.color, "Se siguen mutuamente"], [CATEGORIES.follower.color, "Le sigue"], [CATEGORIES.following.color, "Lo sigue"], ["#FFC233", "Anillo ámbar: común a varios objetivos"]]
    : st.colorBy === "target"
      ? [...M.targetIds.filter(id => byId.get(id).vis).map(id => [targetColor.get(id), "@" + byId.get(id).n.username]), [CATEGORIES.common.color, CATEGORIES.common.label]]
      : [...Object.entries(CATEGORIES).filter(([k]) => visN.some(n => n.n.category === k)).map(([, cat]) => [cat.color, cat.label]), ...(st.emph && visN.some(n => n.n.mutualCount && n.n.category !== "mutual") ? [[CATEGORIES.mutual.color, "Anillo cian: recíproco con algún objetivo"]] : [])];
  for (const [color, label] of legend) {
    c.fillStyle = color; c.beginPath(); c.arc(lx + 6, ly - 4, 6, 0, Math.PI * 2); c.fill();
    c.fillStyle = "#e6eeff"; c.fillText(label, lx + 16, ly); lx += c.measureText(label).width + 34;
  }
  return new Promise(r => out.toBlob(r, "image/png"));
}
const exportPng = all => doExport(all ? "png-all" : "png");
