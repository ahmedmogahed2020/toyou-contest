/* TOYOU Contest Analyzer — mobile web app controller. */
{
  "use strict";
  const $ = (s) => document.querySelector(s);
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
  const fmt = (n) => Number(n || 0).toLocaleString("ar-EG");
  const DEFAULTS = {page_id: "331308718157553", page_name: "ToYou Cosmetics", graph_version: "v24.0", app_id: "", include_replies: true};
  const LS = {get(k, d) { try { const v = localStorage.getItem("toyou." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem("toyou." + k, JSON.stringify(v)); } catch { /* private mode */ } },
    del(k) { try { localStorage.removeItem("toyou." + k); } catch { /* ignore */ } }};
  let settings = Object.assign({}, DEFAULTS, LS.get("settings", {}));
  let session = {token: null, page: null};   // page token lives in memory only
  let current = null;   // {contest, normalized, result}
  let shown = 100;

  // ------------------------------------------------------------ ui helpers
  function toast(msg, err = false, ms = 6000) {
    const t = $("#toast"); t.textContent = msg; t.className = "toast" + (err ? " err" : "");
    clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add("hidden"), ms);
  }
  function openSheet(html) { $("#sheetBody").innerHTML = html; $("#sheet").classList.remove("hidden"); }
  function closeSheet() { $("#sheet").classList.add("hidden"); $("#sheetBody").innerHTML = ""; }
  $("#sheet").addEventListener("click", (e) => { if (e.target.id === "sheet") closeSheet(); });
  function ask(title, {type = "text", placeholder = "", confirmText = "تأكيد", danger = false} = {}) {
    return new Promise((resolve) => {
      openSheet(`<h2>${esc(title)}</h2>${type === "none" ? "" : `<input id="askIn" type="${type}" inputmode="${type === "password" ? "numeric" : "text"}" placeholder="${esc(placeholder)}" autocomplete="off">`}
        <button class="btn ${danger ? "d" : "p"}" id="askOk" type="button">${esc(confirmText)}</button><button class="btn" id="askNo" type="button">إلغاء</button>`);
      const inp = $("#askIn"); if (inp) inp.focus();
      $("#askOk").onclick = () => { const v = inp ? inp.value : true; closeSheet(); resolve(v); };
      $("#askNo").onclick = () => { closeSheet(); resolve(null); };
    });
  }
  function go(view) {
    document.querySelectorAll(".view").forEach((v) => v.classList.toggle("on", v.id === "v-" + view));
    document.querySelectorAll("nav button").forEach((b) => b.classList.toggle("on", b.dataset.v === view));
    if (view === "saved") renderSaved();
    window.scrollTo(0, 0);
  }
  document.querySelectorAll("nav button").forEach((b) => (b.onclick = () => go(b.dataset.v)));
  function busy(btn, on) { if (btn) btn.disabled = on; }

  // ------------------------------------------------------------ storage (IndexedDB)
  const DB = {
    db: null,
    open() {
      if (this.db) return Promise.resolve(this.db);
      return new Promise((res, rej) => {
        const r = indexedDB.open("toyou_contests", 1);
        r.onupgradeneeded = () => { const d = r.result; d.createObjectStore("contests", {keyPath: "id", autoIncrement: true}); d.createObjectStore("data"); };
        r.onsuccess = () => { this.db = r.result; res(this.db); };
        r.onerror = () => rej(r.error);
      });
    },
    async tx(stores, mode, fn) {
      const d = await this.open();
      return new Promise((res, rej) => {
        const t = d.transaction(stores, mode); let out;
        Promise.resolve(fn(t)).then((v) => (out = v));
        t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
      });
    },
    req: (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }),
    async create(contest, data) {
      return this.tx(["contests", "data"], "readwrite", async (t) => {
        const id = await this.req(t.objectStore("contests").add(contest));
        t.objectStore("data").add(data, id);   // add() never overwrites: original data stays untouched
        return id;
      });
    },
    list() { return this.tx(["contests"], "readonly", (t) => this.req(t.objectStore("contests").getAll())); },
    get(id) { return this.tx(["contests", "data"], "readonly", async (t) => ({contest: await this.req(t.objectStore("contests").get(id)), data: await this.req(t.objectStore("data").get(id))})); },
    update(contest) { return this.tx(["contests"], "readwrite", (t) => this.req(t.objectStore("contests").put(contest))); },
    remove(id) { return this.tx(["contests", "data"], "readwrite", (t) => { t.objectStore("contests").delete(id); t.objectStore("data").delete(id); }); },
  };

  // ------------------------------------------------------------ token vault (PIN + AES-GCM)
  const enc = new TextEncoder(), dec = new TextDecoder();
  const b64 = (u8) => btoa(String.fromCharCode(...new Uint8Array(u8)));
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  async function keyFrom(pin, salt) {
    const base = await crypto.subtle.importKey("raw", enc.encode(pin), "PBKDF2", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({name: "PBKDF2", salt, iterations: 310000, hash: "SHA-256"}, base, {name: "AES-GCM", length: 256}, false, ["encrypt", "decrypt"]);
  }
  async function vaultSave(pin, payload) {
    const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({name: "AES-GCM", iv}, await keyFrom(pin, salt), enc.encode(JSON.stringify(payload)));
    LS.set("vault", {salt: b64(salt), iv: b64(iv), ct: b64(ct)});
  }
  async function vaultOpen(pin) {
    const v = LS.get("vault", null); if (!v) return null;
    const pt = await crypto.subtle.decrypt({name: "AES-GCM", iv: unb64(v.iv)}, await keyFrom(pin, unb64(v.salt)), unb64(v.ct));
    return JSON.parse(dec.decode(pt));
  }

  // ------------------------------------------------------------ connection
  function renderConn() {
    const on = !!session.token;
    $("#connBadge").textContent = on ? "متصل ●" : (LS.get("vault", null) ? "مقفل 🔒" : "غير متصل");
    $("#connInfo").innerHTML = on ? `✅ متصل بصفحة <b>${esc(session.page.name)}</b>` : (LS.get("vault", null) ? "🔒 يوجد ربط محفوظ ومشفّر: اضغط الزر أعلى الشاشة لفتحه بالرقم السري." : "⚪ غير متصل");
    $("#appId").value = settings.app_id || ""; $("#pageId").value = settings.page_id; $("#graphVersion").value = settings.graph_version;
    $("#includeReplies").checked = settings.include_replies !== false;
    $("#redirectUri").textContent = location.origin + location.pathname;
  }
  async function finishConnect(token) {
    const r = await FB.connect(token, settings.graph_version, settings.page_id);
    session = {token: r.pageToken, page: r.page};
    settings.page_name = r.page.name; LS.set("settings", settings);
    if ($("#remember").checked) {
      const pin = await ask("اختر رقمًا سريًا لحماية الربط على هذا الموبايل (6 أرقام على الأقل)", {type: "password", confirmText: "حفظ مشفّرًا"});
      if (pin && pin.length >= 6) { await vaultSave(pin, session); toast("تم حفظ الربط مشفّرًا على هذا الموبايل"); }
      else if (pin !== null) toast("الرقم السري قصير: لم يتم الحفظ، الربط صالح حتى إغلاق التطبيق", true);
    }
    let m = `تم ربط صفحة ${r.page.name}`;
    if (r.missing.length) m += ` — صلاحيات ناقصة: ${r.missing.join(", ")}`;
    if (r.warning) m += ` — ${r.warning}`;
    toast(m, !!(r.missing.length || r.warning), 9000);
    renderConn();
  }
  $("#btnToken").onclick = async (e) => {
    const t = $("#tokenInput").value.trim(); if (!t) return toast("الصق رمز الوصول أولًا", true);
    busy(e.target, true);
    try { await finishConnect(t); $("#tokenInput").value = ""; } catch (err) { toast(err.arabic ? err.arabic() : err.message, true, 10000); }
    busy(e.target, false);
  };
  $("#appId").addEventListener("input", () => {
    const v = $("#appId").value.trim();
    if (/^EAA/i.test(v) || (v.length > 20 && !/^\d+$/.test(v))) {   // a token pasted in the wrong field
      $("#tokenInput").value = v; $("#appId").value = "";
      $("#tokenInput").scrollIntoView({block: "center"});
      toast("ده رمز وصول وليس App ID: تم نقله لخانة «لصق رمز الوصول»، اضغط «ربط بالرمز»", false, 8000);
    }
  });
  $("#btnLogin").onclick = () => {
    const appId = $("#appId").value.trim(); if (!/^\d+$/.test(appId)) return toast("أدخل App ID صحيح", true);
    settings.app_id = appId; LS.set("settings", settings);
    const state = crypto.getRandomValues(new Uint32Array(4)).join("-");
    sessionStorage.setItem("toyou.oauth", JSON.stringify({state, remember: $("#remember").checked}));
    location.href = FB.oauthUrl(appId, location.origin + location.pathname, state, settings.graph_version);
  };
  async function handleOAuthReturn() {
    if (!location.hash.includes("access_token") && !location.hash.includes("error")) return;
    const h = new URLSearchParams(location.hash.slice(1));
    history.replaceState(null, "", location.pathname);      // remove the token from the address bar
    let saved = null; try { saved = JSON.parse(sessionStorage.getItem("toyou.oauth")); } catch { /* none */ }
    sessionStorage.removeItem("toyou.oauth");
    if (h.get("error")) return toast("تم إلغاء تسجيل الدخول", true);
    if (!saved || saved.state !== h.get("state")) return toast("طلب تسجيل دخول غير متوقع، حاول مرة أخرى", true);
    $("#remember").checked = !!saved.remember;
    try { await finishConnect(h.get("access_token")); } catch (err) { toast(err.arabic ? err.arabic() : err.message, true, 10000); }
  }
  $("#connBadge").onclick = async () => {
    if (!session.token && LS.get("vault", null)) {
      const pin = await ask("أدخل الرقم السري لفتح الربط المحفوظ", {type: "password", confirmText: "فتح"});
      if (!pin) return;
      try { session = await vaultOpen(pin); renderConn(); toast(`متصل بصفحة ${session.page.name}`); }
      catch { toast("الرقم السري غير صحيح", true); }
      return;
    }
    go("set");
  };
  $("#btnDisconnect").onclick = async () => {
    if (!(await ask("فصل الصفحة ومسح الرمز من هذا الموبايل؟", {type: "none", confirmText: "فصل", danger: true}))) return;
    session = {token: null, page: null}; LS.del("vault"); renderConn(); toast("تم الفصل");
  };
  $("#btnSaveSet").onclick = () => {
    settings.page_id = $("#pageId").value.trim() || DEFAULTS.page_id;
    settings.graph_version = $("#graphVersion").value.trim() || DEFAULTS.graph_version;
    LS.set("settings", settings); toast("تم الحفظ");
  };
  $("#includeReplies").onchange = () => { settings.include_replies = $("#includeReplies").checked; LS.set("settings", settings); };
  function graph() {
    if (!session.token) throw new Error(LS.get("vault", null) ? "الربط مقفل: اضغط «مقفل 🔒» أعلى الشاشة وأدخل الرقم السري" : "اربط صفحة فيسبوك أولًا من الإعدادات");
    return new FB.Graph(session.token, settings.graph_version);
  }

  // ------------------------------------------------------------ facebook extraction
  const icon = (ok) => (ok === true ? "✅" : ok === false ? "❌" : "⚠️");
  function renderChecks(objectId, pre) {
    const ul = $("#checks"); ul.classList.remove("hidden");
    ul.innerHTML = `<li><b>معرف المنشور:</b> <code>${esc(objectId)}</code></li>` +
      pre.checks.map((c) => `<li>${icon(c.ok)} ${esc(c.name)}${c.detail ? " — " + esc(c.detail) : ""}</li>`).join("") +
      `<li><b style="color:${pre.ok ? "var(--ok)" : "var(--bad)"}">${pre.ok ? "جاهز للاستخراج" : "لا يمكن الاستخراج قبل حل المشكلة"}</b></li>`;
  }
  async function targetId(g) {
    const picked = $("#postUrl").dataset.objectId; if (picked) return picked;
    const url = $("#postUrl").value.trim(); if (!url) throw new Error("الصق رابط المنشور أولًا");
    return (await g.resolve(url, settings.page_id)).object_id;
  }
  $("#postUrl").oninput = () => delete $("#postUrl").dataset.objectId;
  $("#btnCheck").onclick = async (e) => {
    busy(e.target, true); $("#checks").classList.remove("hidden"); $("#checks").innerHTML = "<li>جارٍ الفحص…</li>";
    try { const g = graph(); const id = await targetId(g); renderChecks(id, await g.preflight(id)); }
    catch (err) { $("#checks").innerHTML = `<li>❌ ${esc(err.arabic ? err.arabic() : err.message)}</li>`; }
    busy(e.target, false);
  };
  function progress(pct, text) { $("#prog").classList.remove("hidden"); $("#progBar").style.width = pct + "%"; $("#progText").textContent = text; }
  $("#btnExtract").onclick = async (e) => {
    busy(e.target, true);
    try {
      const g = graph();
      progress(3, "جارٍ التعرف على المنشور…");
      const id = await targetId(g);
      progress(6, "جارٍ فحص الصلاحيات…");
      const pre = await g.preflight(id); renderChecks(id, pre);
      if (!pre.ok) throw new Error("فشل فحص الوصول: راجع البنود أعلاه");
      const res = await g.fetchComments(id, (done, total) => progress(total ? Math.min(95, Math.round(done * 95 / total)) : 50,
        `تم استخراج ${fmt(done)}${total != null ? " من " + fmt(total) : ""} كومنت…`));
      progress(97, "جارٍ الحفظ والتحليل…");
      const normalized = res.comments.map(Engine.normalizeApiComment);
      const contest = {name: $("#contestName").value.trim() || `مسابقة ${new Date().toLocaleString("en-GB")}`, source_type: "api",
        source_ref: Engine.redact($("#postUrl").value.trim() || id), object_id: id, page_id: settings.page_id, expected_total: null,
        include_replies: $("#includeReplies").checked, created_at: new Date().toISOString(), n: normalized.length,
        meta: {total_count: res.total_count, pages: res.pages, errors: res.errors, complete: res.complete, api_calls: g.calls, graph_version: settings.graph_version}};
      const cid = await DB.create(contest, {raw: res.comments, normalized});
      progress(100, "اكتمل ✔"); setTimeout(() => $("#prog").classList.add("hidden"), 2500);
      toast(`تم استخراج ${fmt(normalized.length)} كومنت` + (res.total_count != null ? ` من إجمالي ${fmt(res.total_count)} حسب فيسبوك` : ""), res.errors.length > 0, 9000);
      await openContest(cid);
    } catch (err) { $("#prog").classList.add("hidden"); toast(err.arabic ? err.arabic() : err.message, true, 10000); }
    busy(e.target, false);
  };
  $("#btnPick").onclick = async () => {
    openSheet("<h2>منشورات الصفحة الأخيرة</h2><p class='muted'>جارٍ التحميل…</p>");
    try {
      const items = (await graph().recentPageItems(settings.page_id, 2)).slice(0, 100);
      $("#sheetBody").innerHTML = "<h2>منشورات الصفحة الأخيرة</h2>" + (items.map((it, i) => `<div class="contest" data-i="${i}">
        <b>${it.kind === "video" ? "🎬 فيديو/ريلز" : "📝 منشور"}</b> <small>${esc(it.created_time.slice(0, 16).replace("T", " "))}</small>
        <div class="small msg">${esc(it.text) || "<span class='muted'>بدون نص</span>"}</div></div>`).join("") || "<p class='muted'>لا توجد منشورات</p>");
      $("#sheetBody").querySelectorAll("[data-i]").forEach((el) => (el.onclick = () => {
        const it = items[+el.dataset.i]; $("#postUrl").value = it.permalink_url || it.id; $("#postUrl").dataset.objectId = it.id;
        closeSheet(); toast("تم اختيار المنشور: اضغط «استخراج الكومنتات»");
      }));
    } catch (err) { $("#sheetBody").innerHTML = `<h2>منشورات الصفحة</h2><p style="color:var(--bad)">${esc(err.arabic ? err.arabic() : err.message)}</p>`; }
  };

  // ------------------------------------------------------------ file import
  let imp = null;
  async function sha256(buf) { try { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))].map((b) => b.toString(16).padStart(2, "0")).join(""); } catch { return null; } }
  async function loadGrid(buf, name, sheet) {
    if (/\.(csv|txt)$/i.test(name)) {
      let text; try { text = new TextDecoder("utf-8", {fatal: true}).decode(buf); } catch { text = new TextDecoder("windows-1256").decode(buf); }
      return {grid: Engine.parseCsv(text.replace(/^﻿/, "")), sheets: [], sheet: null};
    }
    if (/\.xls$/i.test(name)) throw new Error("ملفات xls القديمة غير مدعومة على الموبايل: احفظ الملف بصيغة xlsx أو CSV");
    const wb = await XLSX.readXlsx(buf);
    let use = sheet;
    if (!use) {   // pick the sheet with the most rows
      let best = -1;
      for (const s of wb.sheetNames) { const g = await wb.sheet(s); if (g.length > best) { best = g.length; use = s; } }
    }
    return {grid: await wb.sheet(use), sheets: wb.sheetNames, sheet: use};
  }
  $("#fileInput").onchange = async (e) => {
    const f = e.target.files[0]; e.target.value = ""; if (!f) return;
    try { const buf = await f.arrayBuffer(); imp = {name: f.name, buf}; await showImport(); }
    catch (err) { toast("تعذر قراءة الملف: " + err.message, true, 10000); }
  };
  async function showImport(sheet) {
    const {grid, sheets, sheet: used} = await loadGrid(imp.buf, imp.name, sheet);
    const table = Engine.tableFromGrid(grid); const info = Engine.inspectTable(table);
    Object.assign(imp, {table, info, sheet: used});
    const opts = (sel) => `<option value="">— غير موجود —</option>` + info.columns.map((c) => `<option ${c === sel ? "selected" : ""} value="${esc(c)}">${esc(c)}</option>`).join("");
    openSheet(`<h2>استيراد: ${esc(imp.name)}</h2>
      ${info.warnings.map((w) => `<div class="warnbox">⚠️ ${esc(w)}</div>`).join("")}
      ${sheets.length > 1 ? `<label for="impSheet">الورقة</label><select id="impSheet">${sheets.map((s) => `<option ${s === used ? "selected" : ""}>${esc(s)}</option>`).join("")}</select>` : ""}
      <label for="impName">اسم المسابقة</label><input id="impName" value="${esc(imp.name.replace(/\.[^.]+$/, ""))}">
      <label for="impExp">العدد المتوقع للكومنتات</label><input id="impExp" type="number" inputmode="numeric" placeholder="مثال 1300">
      <h3>ربط الأعمدة (تم التعرف تلقائيًا — راجعها)</h3>
      <div class="map">${Object.entries(info.fields).map(([k, l]) => `<label>${esc(l)}</label><select data-f="${k}">${opts(info.mapping[k])}</select>`).join("")}</div>
      <h3>معاينة (${fmt(info.rows)} صف)</h3>
      <div class="preview"><table><tr>${info.columns.map((c) => `<th>${esc(c)}</th>`).join("")}</tr>
      ${table.rows.slice(0, 6).map((r) => `<tr>${info.columns.map((c) => `<td>${esc(String(r[c]).slice(0, 60))}</td>`).join("")}</tr>`).join("")}</table></div>
      <button class="btn p" id="impGo" type="button">استيراد وتحليل</button><button class="btn" id="impNo" type="button">إلغاء</button>`);
    if ($("#impSheet")) $("#impSheet").onchange = () => showImport($("#impSheet").value).catch((err) => toast(err.message, true));
    $("#impNo").onclick = closeSheet;
    $("#impGo").onclick = async () => {
      const mapping = {}; document.querySelectorAll("#sheetBody select[data-f]").forEach((s) => (mapping[s.dataset.f] = s.value || null));
      const name = $("#impName").value.trim() || imp.name; const exp = parseInt($("#impExp").value, 10);
      closeSheet();
      try {
        progress(40, "جارٍ التحليل…"); go("new");
        const normalized = Engine.rowsToComments(imp.table.rows, mapping);
        const contest = {name, source_type: "file", source_ref: imp.name, object_id: null, page_id: settings.page_id,
          expected_total: exp > 0 ? exp : null, include_replies: $("#includeReplies").checked, created_at: new Date().toISOString(),
          n: normalized.length, meta: {mapping, sheet: imp.sheet, rows: imp.table.rows.length, original_sha256: await sha256(imp.buf)}};
        const cid = await DB.create(contest, {raw: imp.table.rows, normalized, original_file: imp.buf, original_name: imp.name});
        progress(100, "اكتمل ✔"); setTimeout(() => $("#prog").classList.add("hidden"), 2000);
        toast(`تم استيراد ${fmt(normalized.length)} صف`); imp = null;
        await openContest(cid);
      } catch (err) { $("#prog").classList.add("hidden"); toast(err.message, true, 10000); }
    };
  }

  // ------------------------------------------------------------ results
  function analyzeContest(contest, normalized) {
    const m = contest.meta || {};
    return Engine.analyze(normalized, {host_page_id: contest.page_id || settings.page_id, include_replies: contest.include_replies !== false,
      expected_total: contest.expected_total || m.total_count || null, source_complete: contest.source_type === "api" ? m.complete : null,
      fetch_errors: m.errors || [], source_label: contest.source_type});
  }
  async function openContest(id) {
    const {contest, data} = await DB.get(id);
    if (!contest) return toast("المسابقة غير موجودة", true);
    current = {contest, normalized: data.normalized, result: analyzeContest(contest, data.normalized)};
    LS.set("last", id); shown = 100; renderResults(); go("res");
  }
  const names = (ls, withScore) => ls.slice(0, 5).map((l) => esc(l.author_name) + (withScore ? ` (${fmt(l.score)})` : "")).join("، ") +
    (ls.length > 5 ? ` و${fmt(ls.length - 5)} آخرين` : "");
  const when = (t) => esc(String(t || "").slice(0, 16).replace("T", " "));
  function renderResults() {
    const has = !!current; $("#resEmpty").classList.toggle("hidden", has); $("#resBody").classList.toggle("hidden", !has);
    if (!has) return;
    const {contest, result} = current, s = result.summary, m = contest.meta || {};
    $("#resTitle").textContent = contest.name;
    $("#sC").textContent = fmt(s.comments_extracted); $("#sP").textContent = fmt(s.contestants);
    $("#sV").textContent = fmt(s.valid_mentions); $("#sD").textContent = fmt(s.duplicate_mentions); $("#sR").textContent = fmt(s.review_comments);
    $("#expected").value = contest.expected_total ?? ""; $("#expected").placeholder = m.total_count != null ? `فيسبوك: ${m.total_count}` : "مثال 1300";
    const b = $("#banner"); b.className = "banner " + s.status;
    let h;
    if (s.status === "final") h = `🏆 الفائز النهائي: ${esc(s.winner.author_name)} — ${fmt(s.winner.score)} منشن صحيحة`;
    else if (s.status === "tie") h = `⚖️ تعادل في المركز الأول (${fmt(s.top_score)} منشن) بين ${fmt(s.leaders.length)} متسابقين: ${names(s.leaders)} — لم يتم اختيار فائز تلقائيًا`;
    else if (s.status === "no_data") h = "لا توجد منشن صحيحة محتسبة";
    else h = `⚠️ ${esc(s.status_label)}` + (s.leaders.length ? `<br>المتصدر حاليًا (مبدئيًا): ${names(s.leaders, true)}` : "");
    if (s.blockers.length) h += `<ul>${s.blockers.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>`;
    b.innerHTML = h;
    renderRanking();
    $("#revList").innerHTML = result.review.slice(0, 500).map((r) => `<div class="rev"><b>${esc(r.reason)}</b><br>
      ${esc(r.author_name)} <span class="muted small">${esc(r.author_id || "بدون معرف")}</span>${r.mentioned_name ? ` ← ${esc(r.mentioned_name)}` : ""}
      <div class="msg small muted">${esc(r.message)}</div></div>`).join("") + (result.review.length > 500 ? `<p class="muted">… و${fmt(result.review.length - 500)} عنصر آخر في تقرير Excel</p>` : "") || "<p class='muted'>لا توجد بيانات تحتاج مراجعة 👍</p>";
    const rows = [["المصدر", contest.source_type === "api" ? "Facebook Graph API" : "ملف Excel/CSV"], ["المرجع", contest.source_ref],
      ["معرف المنشور", contest.object_id || "—"], ["إجمالي الكومنتات حسب فيسبوك", m.total_count ?? "غير متاح"],
      ["العدد المتوقع المعتمد", s.expected_total ?? "غير محدد"], ["الصفوف المستلمة", fmt(s.rows_received)],
      ["الكومنتات بعد إزالة التكرار", fmt(s.comments_extracted)], ["كومنتات مكررة بنفس المعرف", fmt(s.duplicate_comment_ids)],
      ["كومنتات رئيسية / ردود", `${fmt(s.top_level)} / ${fmt(s.replies)}`], ["عدد المعلقين", fmt(s.commenters)],
      ["اكتمال ترقيم الصفحات (API)", m.complete == null ? "—" : (m.complete ? "نعم" : "لا")],
      ["أخطاء الاستخراج", (m.errors || []).join(" | ") || "لا يوجد"], ["بصمة الملف الأصلي", m.original_sha256 || "—"]];
    $("#infoList").innerHTML = rows.map(([k, v]) => `<div class="rev"><span class="muted small">${esc(k)}</span><div class="msg">${esc(v)}</div></div>`).join("");
  }
  function renderRanking() {
    const q = $("#search").value.trim().toLowerCase();
    const rows = current.result.ranking.filter((r) => !q || r.author_name.toLowerCase().includes(q) || r.author_id.includes(q));
    $("#rankList").innerHTML = rows.slice(0, shown).map((r) => `<li class="item" data-a="${esc(r.author_id)}">
      <span class="rank ${r.rank === 1 && r.score > 0 ? "first" : ""}">${r.rank}</span>
      <span class="who"><b>${esc(r.author_name)}</b><small>${esc(r.author_id)}</small>
        ${r.duplicates || r.review_items ? `<span class="note"> • مكرر ${fmt(r.duplicates)} • مراجعة ${r.pending_unknown ? "؟" : ""}${fmt(r.review_items)}</span>` : ""}
        ${r.notes ? `<div class="note">${esc(r.notes)}</div>` : ""}</span>
      <span class="score">${fmt(r.score)}<small>منشن</small></span></li>`).join("") || "<li class='muted'>لا توجد نتائج</li>";
    $("#btnMore").classList.toggle("hidden", rows.length <= shown);
    $("#rankList").querySelectorAll("[data-a]").forEach((li) => (li.onclick = () => showContestant(li.dataset.a)));
  }
  $("#search").oninput = () => { shown = 100; renderRanking(); };
  $("#btnMore").onclick = () => { shown += 200; renderRanking(); };
  document.querySelectorAll(".seg button").forEach((b) => (b.onclick = () => {
    document.querySelectorAll(".seg button").forEach((x) => x.classList.toggle("on", x === b));
    ["rank", "review", "info"].forEach((t) => $("#t-" + t).classList.toggle("hidden", t !== b.dataset.t));
  }));
  function showContestant(aid) {
    const d = Engine.contestantDetails(current.result, aid), i = d.info;
    const chip = (m, cls = "") => `<span class="${cls}">${esc(m.mentioned_name || "؟")}</span>`;
    openSheet(`<h2>${esc(i.author_name)}</h2>
      <p class="muted small">المركز ${i.rank} • ${fmt(i.score)} منشن صحيحة • ${fmt(i.comments)} كومنت<br>المعرف: <code>${esc(i.author_id)}</code>${i.notes ? "<br>" + esc(i.notes) : ""}</p>
      <h3>الأشخاص المحتسبون (${d.valid.length})</h3><div class="chips">${d.valid.map((m) => chip(m)).join("") || "—"}</div>
      <h3>منشن مكررة مستبعدة (${d.duplicates.length})</h3><div class="chips">${d.duplicates.map((m) => chip(m, "dup")).join("") || "—"}</div>
      <h3>تحتاج مراجعة (${d.review.length})</h3><div class="chips">${d.review.map((m) => `<span>${esc(m.mentioned_name || m.reason)}</span>`).join("") || "—"}</div>
      <h3>كومنتات المتسابق</h3>
      ${d.comments.map((c) => {
        const v = d.valid.filter((x) => x.comment_id === c.comment_id), du = d.duplicates.filter((x) => x.comment_id === c.comment_id);
        const o = [...d.review, ...d.excluded].filter((x) => x.comment_id === c.comment_id);
        return `<div class="rev"><span class="muted small">${when(c.created_time)}${c.parent_id ? " • رد" : ""}</span>
          <div class="msg">${esc(c.message)}</div>
          ${v.length ? `<div class="small" style="color:var(--ok)">✔ ${v.map((x) => esc(x.mentioned_name)).join("، ")}</div>` : ""}
          ${du.length ? `<div class="small" style="color:var(--warn)">↺ مكرر: ${du.map((x) => esc(x.mentioned_name)).join("، ")}</div>` : ""}
          ${o.length ? `<div class="small" style="color:var(--bad)">${o.map((x) => esc(x.reason)).join("<br>")}</div>` : ""}</div>`;
      }).join("")}
      <button class="btn" id="ctClose" type="button">إغلاق</button>`);
    $("#ctClose").onclick = closeSheet;
  }
  $("#btnExpected").onclick = async () => {
    const v = parseInt($("#expected").value, 10);
    current.contest.expected_total = v > 0 ? v : null; await DB.update(current.contest);
    current.result = analyzeContest(current.contest, current.normalized); renderResults(); toast("تم التحديث وإعادة التحليل");
  };
  $("#btnReport").onclick = async () => {
    const bytes = Report.buildReport(current.contest, current.result, current.normalized);
    const name = `TOYOU_${current.contest.name.replace(/[\\/:*?"<>|]/g, "").slice(0, 50)}.xlsx`;
    const blob = new Blob([bytes], {type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"});
    const file = new File([blob], name, {type: blob.type});
    if (navigator.canShare && navigator.canShare({files: [file]})) {
      try { await navigator.share({files: [file], title: name}); return; } catch (e) { if (e.name === "AbortError") return; }
    }
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    toast("تم تجهيز التقرير: " + name);
  };

  // ------------------------------------------------------------ saved contests
  async function renderSaved() {
    let list = [];
    try { list = (await DB.list()).sort((a, b) => b.id - a.id); } catch { /* storage unavailable */ }
    $("#savedList").innerHTML = list.map((c) => `<div class="contest" data-id="${c.id}"><b>${esc(c.name)}</b>
      <small>${c.source_type === "api" ? "فيسبوك" : "ملف"} • ${fmt(c.n)} كومنت • ${esc(new Date(c.created_at).toLocaleString("en-GB"))}</small>
      <div class="row2"><button class="btn" data-open="${c.id}" type="button">فتح</button><button class="btn d" data-del="${c.id}" type="button">حذف</button></div></div>`).join("")
      || "<p class='muted'>لا توجد مسابقات محفوظة بعد.</p>";
    $("#savedList").querySelectorAll("[data-open]").forEach((b) => (b.onclick = () => openContest(+b.dataset.open)));
    $("#savedList").querySelectorAll("[data-del]").forEach((b) => (b.onclick = async () => {
      if (!(await ask("حذف هذه المسابقة وبياناتها من الموبايل نهائيًا؟", {type: "none", confirmText: "حذف", danger: true}))) return;
      const id = +b.dataset.del; await DB.remove(id);
      if (current && current.contest.id === id) { current = null; renderResults(); }
      renderSaved(); toast("تم الحذف");
    }));
  }

  // ------------------------------------------------------------ start
  renderConn(); renderResults();
  handleOAuthReturn();
  const last = LS.get("last", null);
  if (last) DB.get(last).then(({contest, data}) => {
    if (contest) { current = {contest, normalized: data.normalized, result: analyzeContest(contest, data.normalized)}; renderResults(); }
  }).catch(() => {});
  if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
}
