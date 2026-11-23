/* RASTRO X-RELATIONS · script de contenido (x.com)
 * Captura únicamente lo que la página ya tiene cargado. No desplaza ni navega por sí mismo:
 * el investigador desplaza la lista y la extensión registra lo que aparece.
 */
(() => {
  // Permite reinyectar tras actualizar la extensión: la instancia nueva sustituye a la antigua.
  const TOKEN = Math.random().toString(36).slice(2);
  window.__rastroXToken = TOKEN;
  const alive = () => { try { return window.__rastroXToken === TOKEN && !!chrome.runtime?.id; } catch { return false; } };
  document.getElementById("rastro-x-relations-panel")?.remove();

  const RESERVED = new Set("home explore notifications messages i settings compose search jobs premium login logout signup tos privacy about intent share download communities hashtag grok bookmarks lists connect_people verified_followers".split(" "));
  const REL_TXT = { followers: "Seguidores", following: "Seguidos" };

  const ui = { root: null, host: null, hidden: false, auto: true, busy: false, lastMsg: "", lastAt: 0, status: null, endReached: false, marker: null };
  // Usernames ya guardados en la sesión actual: no se reenvían en cada desplazamiento.


  chrome.storage.local.get(["ui_auto", "ui_hidden"]).then(v => { ui.auto = v.ui_auto !== false; ui.hidden = !!v.ui_hidden; refreshStatus(); });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!alive()) return;
    const run = (p) => { p.then(sendResponse).catch(error => sendResponse({ ok: false, error: error.message })); return true; };
    switch (message?.type) {
      case "SAVE_PROFILE": return run(saveProfile());
      case "GET_CONTEXT": { const list = findScrollableList(); sendResponse({ ok: true, ...context(), listOpen: !!list }); return; }
      case "DIAGNOSE": sendResponse({ ok: true, report: diagnose() }); return;
      case "START_CAPTURE": return run(startCapture(message));
      case "CAPTURE_VISIBLE": return run(captureVisible(false, message));
      case "SHORTCUT_CAPTURE": return run((sessionMatches() ? captureVisible(false) : startCapture({})).catch(err => { flash(err.message); throw err; }));
      case "FINISH_CAPTURE": return run(finishCapture());
      case "TOGGLE_PANEL": ui.hidden = !ui.hidden; chrome.storage.local.set({ ui_hidden: ui.hidden }); render(); sendResponse({ ok: true }); return;
    }
  });

  // El popup o la tabla pueden cambiar la sesión: el panel se actualiza sin recargar.
  let changeTimer = null;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (!alive() || area !== "local") return;
    if (!("session" in changes || "captures" in changes || "targets" in changes || "case_meta" in changes)) return;
    clearTimeout(changeTimer);
    changeTimer = setTimeout(refreshStatus, 250);
  });

  // Mensaje al service worker con tiempo máximo: nunca deja el panel bloqueado.
  async function send(msg, ms = 15000) {
    let timer;
    try {
      return await Promise.race([
        chrome.runtime.sendMessage(msg),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("La extensión no respondió. Recarga la pestaña (F5).")), ms); })
      ]);
    } catch (err) {
      if (/context invalidated|Extension context|undefined/i.test(err?.message || "")) throw new Error("La extensión se ha actualizado. Recarga la pestaña (F5).");
      throw err;
    } finally { clearTimeout(timer); }
  }

  /* ---------- Contexto de la página ---------- */
  function context() {
    const match = location.pathname.match(/^\/([a-z0-9_]{1,15})(?:\/(followers|following))?\/?$/i);
    if (!match || RESERVED.has(match[1].toLowerCase())) return {owner:"", relation:""};
    return {owner:match[1], relation:match[2] || ""};
  }

  async function startCapture(msg = {}) {
    const ctx = context();
    if (!ctx.owner) throw new Error("No identifico el perfil. Entra en x.com/<usuario>/ y abre su lista.");
    if (!ctx.relation) throw new Error("Abre la lista de Seguidores o Seguidos del perfil.");
    const container = findScrollableList();
    if (!container) throw new Error("No encuentro la lista abierta. Abre Seguidores o Seguidos en X.");
    ui.boundary=null;
    const initial = collectVisible(container,ctx).rows;
    const reply = await send({ type: "START_SESSION", owner: ctx.owner, relation: ctx.relation, replace: !!msg.replace, url: location.href, target: null });
    if (!reply?.ok) throw new Error(reply?.error || "No se pudo iniciar la captura.");
    ui.endReached = false; ui.boundary = null;

    queue = {token:reply.session.token,pending:new Map(initial.map(r=>[r.username.toLowerCase(),r])),saved:new Set(),running:null};
    flash(msg.replace ? "Captura reiniciada" : (reply.capture?.count ? `Captura reanudada (${reply.capture.count.toLocaleString("es-ES")} previos)` : "Captura iniciada"));
    await refreshStatus();
    const result = await captureVisible(false, msg);
    return { ...result, session: reply.session };
  }

  // Fotografía cada cambio antes de esperar a que termine la escritura anterior.
  let queue = null;
  function captureVisible(auto = false) {
    const ctx = context(), token = ui.status?.session?.token;
    if (!sessionMatches()) return Promise.reject(new Error("Inicia la captura en esta pestaña."));
    const list = findScrollableList();
    if (!queue || queue.token !== token) queue = {token,pending:new Map(),saved:new Set(),running:null};
    const batch = queue;
    if (list) {
      const {rows,endReached} = collectVisible(list,ctx,batch.saved);
      ui.endReached = endReached;
      for (const row of rows) batch.pending.set(row.username.toLowerCase(),row);
    }
    if (!batch.running && !batch.pending.size) return Promise.resolve({ok:true,added:0,count:ui.status?.capture?.count || 0});
    if (!batch.running) {
      const url = location.origin+location.pathname;
      batch.running = (async () => {
        let added = 0, count = ui.status?.capture?.count || 0;
        while (batch.pending.size) {
          const rows = Array.from(batch.pending.values()).slice(0,400);
          const r = await send({type:"APPEND",owner:ctx.owner,relation:ctx.relation,token,url,rows,auto});
          if (!r?.ok) throw new Error(r?.error || "No se pudo guardar el bloque.");
          count = r.count; added += r.added;
          if (queue !== batch) break;
          for (const row of rows) {
            const id = row.username.toLowerCase();
            batch.pending.delete(id);
            if (!r.limitReached) batch.saved.add(id);
          }
          if (ui.status?.capture && sessionMatches()) ui.status.capture.count=count;
          if (r.limitReached) {flash("Límite por lista alcanzado. Puedes ampliarlo en Ajustes.");break;}
        }
        if (added) flash(`+${added} nuevos · total ${count.toLocaleString("es-ES")}`);
        return {ok:true,added,count,endReached:ui.endReached};
      })().finally(()=>{batch.running=null;});
    }
    return batch.running;
  }

  async function finishCapture() {
    const token = ui.status?.session?.token;
    if (!sessionMatches()) throw new Error("Abre la lista que tiene la captura activa.");
    await captureVisible(false);
    const reply = await send({ type: "FINISH_SESSION", token });
    if (!reply?.ok) throw new Error(reply?.error || "Error al finalizar");
    flash("Captura finalizada");
    await refreshStatus();
    return reply;
  }

  /* ---------- Lectura de filas ---------- */
  function primary() {
    return document.querySelector('[data-testid="primaryColumn"]') || document.querySelector('main');
  }

  function findScrollableList() {
    if (!context().relation) return null;
    const root = primary();
    if (!root) return null;
    return root.querySelector('[data-testid="UserCell"],[data-testid="cellInnerDiv"]') ? root : null;
  }

  function candidateCells(container) {
    return [...container.querySelectorAll('[data-testid="UserCell"],[data-testid="cellInnerDiv"]')].filter(cell =>
      !cell.querySelector('article,[data-testid="UserCell"]') && !cell.closest('aside,article,[data-testid="sidebarColumn"],[hidden],[aria-hidden="true"]'));
  }

  function collectVisible(container, ctx, skip) {

    const rows = [], seen = new Set();
    const marker = [...container.querySelectorAll('h2,h3,[role="heading"]')].find(el =>
      !el.closest('aside,article,[data-testid="sidebarColumn"]') && /^(?:who to follow|you might like|a qui[eé]n seguir|tal vez te guste|personas que quiz[aá]s conozcas|sugerencias|suggested for you)$/i.test(el.textContent.trim()));
    const path = location.pathname.toLowerCase();
    if (ui.boundaryPath !== path) { ui.boundary = null; ui.boundaryPath = path; }
    if (marker) ui.boundary = marker.getBoundingClientRect().top + scrollY;
    const boundary = ui.boundary;

    for (const cell of candidateCells(container)) {
      if (marker && (marker.compareDocumentPosition(cell) & Node.DOCUMENT_POSITION_FOLLOWING)) break;
      if (!marker && boundary != null && cell.getBoundingClientRect().top + scrollY >= boundary) continue;
      const region = cell.closest('[role="region"],[aria-label^="Timeline:"],[aria-label^="Cronología:"]');
      const label = region?.getAttribute("aria-label") || "";
      if (/suggest|recomenda|who to follow|a qui[eé]n seguir/i.test(label)) continue;
      if (ctx.relation === "followers" && /\b(following|seguidos|siguiendo)\b/i.test(label)) continue;
      if (ctx.relation === "following" && /\b(followers|seguidores)\b/i.test(label)) continue;
      const links = [...cell.querySelectorAll('a[href]')];
      // Exige que el enlace de identidad contenga el mismo @usuario que su ruta.
      const avatar = cell.querySelector('[data-testid^="UserAvatar-Container-"]');
      const avatarId = avatar?.dataset.testid.slice("UserAvatar-Container-".length) || "";
      const rawText = cell.innerText.replace(/[\u200b-\u200f\ufeff]/g,"");
      const avatarUser = /^[a-z0-9_]{1,15}$/i.test(avatarId) && rawText.toLowerCase().includes("@"+avatarId.toLowerCase()) ? avatarId : "";
      const avatarLink = links.find(a => a.querySelector('img[src*="pbs.twimg.com"]'));
      const linkedUser = avatarLink?.origin === location.origin ? avatarLink.pathname.split("/")[1] : "";
      if (avatarUser && linkedUser && avatarUser.toLowerCase() !== linkedUser.toLowerCase()) continue;
      let username = avatarUser || linkedUser;
      if (!username) {
        if (cell.dataset.testid !== "UserCell" && !links.some(a=>a.origin===location.origin && a.querySelector("img"))) continue;
        const identity = links.find(a => {
          if (a.origin !== location.origin || !/^\/[\w]{1,15}\/?$/.test(a.pathname)) return false;
          const handle = "@" + a.pathname.split("/")[1].toLowerCase();
          return [a,...a.querySelectorAll("span")].some(el => el.textContent.trim().toLowerCase() === handle);
        });
        username = identity?.pathname.split("/")[1];
        if (!username && cell.dataset.testid === "UserCell") {
          const headerLines = rawText.trim().split(/\n+/).slice(0,2);
          username = headerLines.map(t=>t.trim().match(/^@([a-z0-9_]{1,15})$/i)?.[1]).find(Boolean);
        }
      }
      if (!username || !/^[a-z0-9_]{1,15}$/i.test(username)) continue;
      const key = username.toLowerCase();
      const lines = cell.innerText.split("\n").map(t=>t.trim()).filter(Boolean);
      const index = lines.findIndex(t=>t.toLowerCase() === "@"+key);
      const visibleText = rawText;
      const handle = new RegExp("@"+key+"(?![a-z0-9_])","i");
      if ((!handle.test(visibleText) && !(avatarUser && linkedUser)) || skip?.has(key) || seen.has(key) || key === ctx.owner.toLowerCase()) continue;
      // Sin avatar atribuible, exige que la primera identidad de la tarjeta coincida con el enlace.
      if (!avatarUser && !linkedUser && visibleText.match(/@[a-z0-9_]{1,15}/i)?.[0].toLowerCase() !== "@"+key) continue;
      const displayName = index > 0 ? lines[index - 1] : (lines[0] || "").split("@")[0].trim();
      const image = avatar?.querySelector("img") || avatarLink?.querySelector("img");
      seen.add(key);
      rows.push({username, displayName, avatarUrl:image?.currentSrc || image?.src || "", verified:!!cell.querySelector('[data-testid="icon-verified"]')});
    }
    return {rows, endReached:!!marker};
  }

  function exactCount(link) {
    if (!link) return null;
    const values = [link.title, link.querySelector('[title]')?.title, link.getAttribute('aria-label'), link.innerText];
    for (const text of values) {
      const match = (text || "").trim().match(/^([\d.,\s\u202f]+)(?:\s*(?:followers|following|seguidores|seguidos|siguiendo))?$/i);
      if (match && /^\d+(?:[.,\s]\d{3})*$/.test(match[1].trim())) return Number(match[1].replace(/\D/g,""));
    }
    return null;
  }

  async function saveProfile() {
    const {owner, relation} = context(), root = primary();
    const header = root?.querySelector('[data-testid="UserName"]');
    const parts = header?.innerText.split("\n").map(t=>t.trim()).filter(Boolean) || [];
    if (!owner || relation || !parts.some(t=>t.toLowerCase()==="@"+owner.toLowerCase())) throw new Error("Espera a que X muestre la cabecera del perfil y vuelve a guardar la ficha.");
    const field = id => root.querySelector('[data-testid="'+id+'"]');
    const targetLinks = [...root.querySelectorAll('a[href]')].filter(a=>!a.closest('article,[data-testid="UserCell"]'));
    const pathLink = path => targetLinks.find(a=>a.pathname.toLowerCase()===("/"+owner+"/"+path).toLowerCase());
    const website = field("UserUrl");
    const reply = await send({type:"SAVE_PROFILE",owner,url:location.href,target:{
      displayName:parts.find(t=>!t.startsWith("@")) || "", bio:field("UserDescription")?.innerText || "",
      location:field("UserLocation")?.innerText || "", website:website?.title || website?.innerText || "",
      joined:field("UserJoinDate")?.innerText || "", avatarUrl:root.querySelector('[data-testid="UserAvatar-Container-'+owner+'" i] img')?.src || "",
      followersDeclared:exactCount(pathLink("followers") || pathLink("verified_followers")),followingDeclared:exactCount(pathLink("following")),
      verified:!!header.querySelector('[data-testid="icon-verified"]'),isPrivate:!!header.querySelector('[data-testid="icon-lock"],[aria-label="Protected account"],[aria-label="Cuenta protegida"]')
    }});
    if (!reply?.ok) throw new Error(reply?.error || "No se pudo guardar la ficha.");
    flash("Ficha guardada. Puedes consultarla en Tabla · Exportar.");
    return {ok:true};
  }

  function diagnose() {
    const list = findScrollableList();
    return {url:location.href,...context(), listaDetectada:!!list, tarjetas:list ? candidateCells(list).length : 0, identidades:list ? collectVisible(list,context()).rows.length : 0};
  }

  /* ---------- Captura continua (el usuario desplaza; la extensión registra) ---------- */
  // Captura mientras se desplaza (como mucho cada 1,2 s) y una última vez al detenerse.
  let autoTimer = null, lastAuto = 0;
  document.addEventListener("scroll", () => {
    if (!alive() || !ui.auto || !sessionMatches() || atLimit()) return;
    const run = () => { lastAuto = Date.now(); captureVisible(true).catch(err => flash(err.message)); };
    clearTimeout(autoTimer);
    if (Date.now() - lastAuto > 1200) run();
    autoTimer = setTimeout(run, 600);
  }, true);

  // Las listas virtualizadas también se actualizan después de detener el desplazamiento.
  const listObserver = new MutationObserver(records => {
    if (!alive()) { listObserver.disconnect(); return; }
    if (!ui.auto || !sessionMatches() || atLimit()) return;
    const root = primary();
    if (root && records.some(r=>root.contains(r.target))) captureVisible(true).catch(err=>flash(err.message));
  });
  listObserver.observe(document.body,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:["href","data-testid"]});

  function atLimit() {
    const cap = ui.status?.capture;
    return cap && cap.count >= cap.maxRecords;
  }

  function sessionMatches() {
    const ctx = context(), s = ui.status?.session;
    return !!(s?.token && s.tabId === ui.status?.tabId && ctx.owner && s.owner.toLowerCase() === ctx.owner.toLowerCase() && s.relation === ctx.relation);
  }

  /* ---------- Panel flotante ---------- */
  async function refreshStatus() {
    if (!alive()) return;
    try {
      const ctx = context();
      const st = await send({ type: "GET_STATUS", owner: ctx.owner });
      if (!st?.ok || ctx.owner !== context().owner || ctx.relation !== context().relation) return;
      const key = ctx.owner && ctx.relation ? `${ctx.owner.toLowerCase()}|${ctx.relation}` : "";
      ui.status = { flow: st.flow, tabId: st.tabId, session: st.session, captures: st.captures, capture: key ? st.captures[key] : null, target: ctx.owner ? st.targets[ctx.owner.toLowerCase()] : null, caseMeta: st.caseMeta };
    } catch { /* extensión recargada */ }
    render();
  }

  let lastSig = "";
  function tick() {
    if (!alive()) { clearInterval(tickTimer); ui.host?.remove(); return; }
    const sig = location.pathname;
    if (sig !== lastSig) { lastSig = sig; ui.endReached = false; ui.boundary = null; refreshStatus(); }
  }
  const tickTimer = setInterval(tick, 800);

  function ensurePanel() {
    if (ui.root) return;
    ui.host = document.createElement("div");
    ui.host.id = "rastro-x-relations-panel";
    ui.host.style.cssText = "position:fixed;z-index:2147483646;right:16px;bottom:16px;";
    ui.root = ui.host.attachShadow({ mode: "open" });
    ui.root.innerHTML = `<style>
      :host{all:initial}
      .p{width:310px;background:#01104a;color:#eef6ff;border:1px solid #1d3a8a;border-radius:14px;box-shadow:0 14px 40px #000a;font:12px/1.4 Segoe UI,Arial,sans-serif;overflow:hidden}
      .h{display:flex;align-items:center;gap:8px;padding:9px 10px;background:#00093a;border-bottom:1px solid #1d3a8a;cursor:default}
      .h img{width:26px;height:26px;border-radius:6px}.h b{letter-spacing:.12em;font-size:11px}.h b i{font-style:normal;color:#4274b8}
      .h button{margin-left:auto;background:none;border:0;color:#8fb4ff;font-size:16px;cursor:pointer;padding:0 4px}
      .b{padding:10px 12px;display:grid;gap:8px}
      .ctx{font-size:12px}.ctx strong{color:#00ecfa}
      .live{display:inline-flex;align-items:center;gap:5px;color:#ffd0fe;font-weight:700;font-size:11px}
      .bar{height:7px;background:#0b1f66;border-radius:4px;overflow:hidden}.bar i{display:block;height:100%;background:linear-gradient(90deg,#00ecfa,#4274b8);transition:width .3s}
      .num{display:flex;justify-content:space-between;color:#b8c8f0;font-size:11px}.num b{color:#fff;font-size:13px}
      .btns{display:grid;grid-template-columns:1fr 1fr;gap:6px}
      button.a{border-radius:8px;padding:8px;font-weight:700;cursor:pointer;border:1px solid #2a4fb0;background:#0b1f66;color:#e8f0ff;font-size:12px}
      button.a:hover{border-color:#00ecfa}
      button.a.pri{background:#00ecfa;color:#01104a;border-color:#00ecfa;grid-column:1/-1}
      button.a.mag{background:#4274b8;border-color:#4274b8;color:#fff}
      button.a.full{grid-column:1/-1}
      button.a:disabled{opacity:.45;cursor:not-allowed}
      label{display:flex;align-items:center;gap:6px;color:#cfe0ff;cursor:pointer}
      .msg{min-height:16px;color:#9fe9ff;font-size:11px}
      .muted{color:#8ea3d6;font-size:11px}
      .step{background:#020d3d;border:1px solid #13307a;border-radius:8px;padding:7px 9px;color:#cfe0ff;font-size:11.5px}
      .step b{color:#00ecfa}
      .warn{background:#3a2a05;border:1px solid #8a6a15;border-radius:8px;padding:7px 9px;color:#ffe3a3;font-size:11.5px}
      .ok{background:#04301f;border:1px solid #1d7a55;border-radius:8px;padding:7px 9px;color:#b6ffdf;font-size:11.5px}
      .lists{display:flex;gap:6px;font-size:11px;color:#9db3e6}.lists span{border:1px solid #1d3a8a;border-radius:10px;padding:1px 7px}.lists span.done{border-color:#2ee6a8;color:#b6ffdf}
      kbd{background:#0b1f66;border:1px solid #2a4fb0;border-radius:4px;padding:0 4px;font-size:10px;color:#e8f0ff;font-family:inherit}
      button.pri kbd{background:#01104a;color:#00ecfa;border-color:#01104a;margin-left:4px}
      .mini{display:flex;align-items:center;gap:8px;background:#01104a;border:1px solid #1d3a8a;border-radius:24px;padding:5px 12px 5px 5px;color:#eef6ff;font:12px Segoe UI,Arial,sans-serif;cursor:pointer;box-shadow:0 8px 24px #0008}
      .mini img{width:26px;height:26px;border-radius:50%}
      .dot{width:8px;height:8px;border-radius:50%;background:#4274b8;animation:pl 1.2s infinite;display:inline-block}@keyframes pl{50%{opacity:.3}}
    </style><div id="w"></div>`;
    document.documentElement.appendChild(ui.host);
    ui.root.addEventListener("click", onPanelClick);
    ui.root.addEventListener("change", e => { if (e.target.id === "auto") { ui.auto = e.target.checked; chrome.storage.local.set({ ui_auto: ui.auto }); flash(ui.auto ? "Captura continua activada: desplaza la lista" : "Captura continua desactivada: usa «Capturar visibles» o Alt+Shift+C"); } });
  }

  async function onPanelClick(e) {
    const btn = e.target.closest("[data-act]");
    const id = btn?.dataset.act;
    if (!id || ui.busy) return;
    if (id === "min") { ui.hidden = true; chrome.storage.local.set({ ui_hidden: true }); render(); return; }
    if (id === "open") { ui.hidden = false; chrome.storage.local.set({ ui_hidden: false }); render(); return; }
    ui.busy = true; render();
    try {
      if (id === "profile") await saveProfile();
      else if (id === "start") await startCapture({ replace: false });
      else if (id === "restart") { if (confirm("Se borrará la captura previa de esta lista y comenzará de cero. ¿Continuar?")) await startCapture({ replace: true }); }
      else if (id === "advance") {
        const r = await send({type:"ADVANCE",...context()});
        if (!r?.ok) throw new Error(r?.error || "No se pudo continuar.");
      }
      else if (id === "cap") await captureVisible(false);
      else if (id === "fin") await finishCapture();
      else if (id === "graph") await send({ type: "OPEN_PAGE", page: "graph.html", hash: `ego=${encodeURIComponent(context().owner.toLowerCase())}` });
      else if (id === "table") await send({ type: "OPEN_PAGE", page: "results.html" });
      else if (id === "api") await send({ type: "OPEN_PAGE", page: "api.html", hash: `owner=${encodeURIComponent(context().owner)}&mode=${context().relation || "both"}` });
    } catch (err) { flash(err.message); }
    finally { ui.busy = false; render(); }
  }

  function flash(text) { ui.lastMsg = text; ui.lastAt = Date.now(); render(); }

  function render() {
    if (!alive()) return;
    const ctx = context();
    const show = ctx.owner;
    if (!show) { if (ui.host) ui.host.style.display = "none"; return; }
    ensurePanel();
    ui.host.style.display = "block";
    const w = ui.root.getElementById("w");
    const logo = chrome.runtime.getURL("img/mark.png");
    const sessionOn = sessionMatches();
    if (ui.hidden && !ui.status?.flow) {
      w.innerHTML = `<div class="mini" data-act="open" title="Mostrar panel (Alt+Shift+R)"><img src="${logo}" alt=""><span>RASTRO${sessionOn && ui.status?.capture ? ` · ${ui.status.capture.count.toLocaleString("es-ES")}` : ""}</span>${sessionOn ? '<span class="dot"></span>' : ""}</div>`;
      return;
    }
    const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    const cap = ui.status?.capture, tgt = ui.status?.target, other = ui.status?.session && !sessionOn ? ui.status.session : null;
    const declared = ctx.relation === "followers" ? tgt?.followersDeclared : ctx.relation === "following" ? tgt?.followingDeclared : null;
    const count = cap?.count || 0;
    const pct = declared ? Math.min(100, Math.round(count / declared * 100)) : null;
    const relTxt = REL_TXT[ctx.relation] || "—";
    const caps = ui.status?.captures || {};
    const ownerKey = ctx.owner.toLowerCase();
    const listChip = rel => { const c = caps[`${ownerKey}|${rel}`]; const api = Object.entries(caps).filter(([k, v]) => k.startsWith(`${ownerKey}|${rel}|`) && v.source === "api").map(([, v]) => v)[0]; return `<span class="${c?.status === "completed" ? "done" : ""}">${REL_TXT[rel]}: ${c ? c.count.toLocaleString("es-ES") + (c.status === "completed" ? " ✓" : "") : "—"}${api ? ` · API ${api.count.toLocaleString("es-ES")}${api.status === "collecting" ? "…" : ""}` : ""}</span>`; };
    let body = `<div class="ctx">Objetivo <strong>@${esc(ctx.owner)}</strong>${ctx.relation ? ` · ${relTxt}` : ""} ${sessionOn ? '<span class="live"><span class="dot"></span>capturando</span>' : ""}${ui.status?.caseMeta?.caseRef ? `<br><span class="muted">Caso ${esc(ui.status.caseMeta.caseRef)}</span>` : `<br><span class="muted">Sin referencia de caso (defínela en el popup)</span>`}</div>`;
    body += `<div class="lists">${listChip("followers")}${listChip("following")}</div>`;
    const flow = ui.status?.flow;
    if (flow?.owner.toLowerCase() === ownerKey && flow.lists[flow.step] === ctx.relation) {
      body += `<div class="step">Ampliando el grafo · Lista ${flow.step+1} de ${flow.lists.length}: <b>${relTxt}</b>. Inicia la captura, desplaza la lista y pulsa Finalizar.</div>`;
      if (cap?.status === "completed") body += `<button class="a pri" data-act="advance">${flow.step+1 < flow.lists.length ? "Continuar con seguidos →" : "Volver al grafo del caso →"}</button>`;
    }
    if (!ctx.relation) {
      body += `<div class="btns"><button data-act="profile" class="a pri">Guardar ficha del perfil</button><a class="a" href="/${esc(ctx.owner)}/followers">Ver seguidores</a><a class="a" href="/${esc(ctx.owner)}/following">Ver seguidos</a></div>`;
      body += `<div class="step"><b>Paso 1.</b> Pulsa en <b>seguidores</b> o <b>seguidos</b> del perfil para abrir la lista.</div>`;
      body += `<div class="btns"><button class="a full" data-act="api" title="Obtener listas paginadas de un proveedor externo. Antes de iniciar se indica qué proveedor recibirá el @usuario.">Ampliar desde API…</button></div>`;
      if (Object.keys(caps).length) body += `<div class="btns"><button class="a mag full" data-act="graph">Ver @${esc(ctx.owner)} en el grafo</button></div>`;
    } else {
      body += `<div class="num"><span>Capturados <b>${count.toLocaleString("es-ES")}</b>${declared ? ` / ${declared.toLocaleString("es-ES")} declarados` : ""}</span><span>${pct != null ? pct + " %" : ""}</span></div>`;
      body += `<div class="bar"><i style="width:${pct ?? 0}%"></i></div>`;
      if (ui.endReached && pct != null && pct < 98) body += `<div class="btns"><button class="a full" data-act="api">Ampliar esta lista desde API…</button></div>`;
      if (cap && cap.maxRecords && count >= cap.maxRecords) body += `<div class="warn">Límite de ${cap.maxRecords.toLocaleString("es-ES")} cuentas alcanzado. Para seguir, amplía el límite de perfiles por lista en Ajustes.</div>`;
      if (other) body += `<div class="muted">Hay otra captura abierta (@${esc(other.owner)} · ${REL_TXT[other.relation]}). Al iniciar aquí se pausará.</div>`;
      if (sessionOn) {
        if (ui.endReached) body += pct != null && pct < 98
          ? `<div class="warn">X ha llegado al final de la lista con ${pct} % de cobertura. Puede que no muestre todos los perfiles; deja constancia de la diferencia y pulsa <b>Finalizar</b>.</div>`
          : `<div class="ok">Final de la lista alcanzado. Pulsa <b>Finalizar</b> y abre la otra lista o el grafo.</div>`;
        else body += `<div class="step"><b>Paso 2.</b> ${ui.auto ? "Desplaza la lista hacia abajo hasta el final: se registra sola." : "Desplaza la lista y pulsa «Capturar visibles» (o <kbd>Alt+Shift+C</kbd>)."}</div>`;
        body += `<div class="btns"><button class="a ${ui.auto ? "" : "pri"}" data-act="cap" ${ui.busy ? "disabled" : ""} ${ui.auto ? 'style="grid-column:1/-1"' : ""}>Capturar visibles <kbd>Alt+Shift+C</kbd></button><button class="a ${ui.endReached ? "mag" : ""}" data-act="fin">Finalizar</button><button class="a" data-act="restart">Reiniciar</button></div>`;
        body += `<label><input type="checkbox" id="auto" ${ui.auto ? "checked" : ""}> Captura continua al desplazar</label>`;
      } else {
        const done = cap?.status === "completed";
        if (done) body += `<div class="ok">Lista finalizada. ${ctx.relation === "followers" ? "Abre ahora <b>Seguidos</b>" : "Abre ahora <b>Seguidores</b>"} o consulta el grafo.</div>`;
        body += `<div class="btns"><button class="a pri" data-act="start" ${ui.busy ? "disabled" : ""}>${count ? `Continuar captura (${count.toLocaleString("es-ES")})` : "Iniciar captura"} <kbd>Alt+Shift+C</kbd></button>${count ? '<button class="a" data-act="restart">Reiniciar</button><button class="a mag" data-act="graph">Ver en grafo</button>' : ""}</div>`;
      }
    }
    const msg = Date.now() - ui.lastAt < 15000 ? ui.lastMsg : "";
    body += `<div class="msg">${esc(msg)}</div>`;
    w.innerHTML = `<div class="p"><div class="h"><img src="${logo}" alt=""><b>RASTRO <i>X-RELATIONS</i></b><button data-act="min" title="Minimizar (Alt+Shift+R)">–</button></div><div class="b">${body}</div></div>`;
  }
})();
