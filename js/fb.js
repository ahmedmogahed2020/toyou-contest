/* Facebook Graph API from the browser (official API only, CORS). */
(function (root) {
  "use strict";
  const E = typeof module === "object" ? require("./engine.js") : root.Engine;
  const GRAPH = "https://graph.facebook.com";
  const FIELDS = "id,from{id,name},message,message_tags,created_time,parent{id},comment_count,permalink_url";
  const TRANSIENT = new Set([1, 2, 4, 17, 32, 341, 613, 80001]);
  const PERMS = ["pages_show_list", "pages_read_engagement", "pages_read_user_content"];
  const HINTS = {
    190: "رمز الدخول (Access Token) منتهي أو غير صالح - أعد ربط الصفحة.",
    10: "الصلاحية غير ممنوحة للتطبيق. تأكد من صلاحية pages_read_user_content.",
    200: "لا توجد صلاحية كافية. يلزم Page Access Token للصفحة صاحبة المنشور.",
    100: "المعرّف غير موجود أو لا يمكن الوصول إليه بهذا الرمز.",
    803: "المعرّف غير موجود أو لا يمكن الوصول إليه بهذا الرمز.",
    4: "تم تجاوز حد الطلبات المسموح مؤقتًا. حاول بعد قليل.",
    17: "تم تجاوز حد الطلبات المسموح مؤقتًا. حاول بعد قليل.",
    32: "تم تجاوز حد طلبات الصفحة مؤقتًا. حاول بعد قليل.",
  };

  class GraphError extends Error {
    constructor(msg, code) { super(E.redact(msg)); this.code = code; }
    arabic() { const h = HINTS[this.code]; return h ? `${h} (كود ${this.code}: ${this.message})` : (this.code ? `خطأ من فيسبوك (كود ${this.code}): ${this.message}` : this.message); }
  }

  class Graph {
    constructor(token, version, opts = {}) {
      this.token = token; this.version = version || "v24.0";
      this.fetch = opts.fetch || ((...a) => fetch(...a)); this.sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
      this.calls = 0;
    }
    async get(path, params = {}) {
      const q = new URLSearchParams({...params, access_token: this.token});
      const url = `${GRAPH}/${this.version}/${path.replace(/^\//, "")}?${q}`;
      let delay = 2000;
      for (let attempt = 0; attempt <= 5; attempt++) {
        this.calls++;
        let resp, data = {};
        try { resp = await this.fetch(url); } catch (e) {
          if (attempt < 5) { await this.sleep(delay); delay = Math.min(delay * 2, 60000); continue; }
          throw new GraphError("تعذر الاتصال بفيسبوك. تأكد من الإنترنت.");
        }
        try { data = await resp.json(); } catch { data = {}; }
        const err = data && data.error;
        if (resp.status >= 500 || (err && TRANSIENT.has(err.code))) {
          if (attempt < 5) { await this.sleep(delay); delay = Math.min(delay * 2, 120000); continue; }
        }
        if (err || resp.status >= 400) throw new GraphError((err && err.message) || `HTTP ${resp.status}`, err && err.code);
        return data;
      }
      throw new GraphError("فشل الطلب بعد عدة محاولات");
    }
    me() { return this.get("me", {fields: "id,name"}); }
    async permissions() { try { return (await this.get("me/permissions")).data || []; } catch { return null; } }
    async userPages() {
      const pages = []; let after = null;
      for (;;) {
        const p = {fields: "id,name,access_token,tasks", limit: 100}; if (after) p.after = after;
        const d = await this.get("me/accounts", p); pages.push(...(d.data || []));
        after = ((d.paging || {}).cursors || {}).after;
        if (!(d.paging || {}).next || !after) return pages;
      }
    }
    async recentPageItems(pageId, limitPages = 2) {
      const items = [];
      for (const [edge, fields, kind] of [["posts", "id,message,created_time,permalink_url", "post"], ["videos", "id,description,created_time,permalink_url", "video"]]) {
        let after = null;
        for (let i = 0; i < limitPages; i++) {
          const p = {fields, limit: 100}; if (after) p.after = after;
          let d; try { d = await this.get(`${pageId}/${edge}`, p); } catch { break; }
          for (const it of d.data || []) items.push({id: it.id, kind, text: (it.message || it.description || "").slice(0, 140), created_time: it.created_time || "", permalink_url: it.permalink_url || ""});
          after = ((d.paging || {}).cursors || {}).after; if (!(d.paging || {}).next || !after) break;
        }
      }
      return items.sort((a, b) => (a.created_time < b.created_time ? 1 : -1));
    }
    async resolve(url, pageId) {
      const info = E.parseFacebookUrl(url, pageId);
      if (info.kind === "not_facebook") throw new GraphError("الرابط ليس رابط فيسبوك");
      if (info.needs_redirect) throw new GraphError("رابط مشاركة مختصر: افتحه في المتصفح وانسخ الرابط الكامل، أو اختر المنشور من «منشورات الصفحة».");
      const tried = [];
      for (const c of info.candidates) {
        try { const o = await this.get(c, {fields: "id"}); return {object_id: o.id || c, kind: info.kind}; } catch (e) { tried.push(`${c}: ${e.message}`); }
      }
      const key = info.pfbid || info.candidates[info.candidates.length - 1];
      if (pageId && key) for (const it of await this.recentPageItems(pageId, 5))
        if ((it.permalink_url || "").includes(key) || it.id === key || it.id.endsWith("_" + key)) return {object_id: it.id, kind: it.kind};
      throw new GraphError("لم يتم العثور على المنشور عبر الواجهة الرسمية. " + tried.slice(0, 2).join(" | ") + " — اختر المنشور من «منشورات الصفحة».");
    }
    async preflight(objectId) {
      const checks = [], res = {ok: false, checks, total_count: null};
      try { await this.get(objectId, {fields: "id"}); checks.push({name: "الوصول للمنشور", ok: true}); }
      catch (e) { checks.push({name: "الوصول للمنشور", ok: false, detail: e.arabic()}); return res; }
      let d;
      try { d = await this.get(`${objectId}/comments`, {fields: "id,from{id,name},message_tags", filter: "stream", summary: "true", limit: 25}); }
      catch (e) { checks.push({name: "قراءة الكومنتات", ok: false, detail: e.arabic()}); return res; }
      checks.push({name: "قراءة الكومنتات", ok: true});
      const total = (d.summary || {}).total_count; res.total_count = total ?? null;
      const rows = d.data || [];
      const withFrom = rows.filter((r) => (r.from || {}).id).length;
      checks.push({name: "بيانات صاحب الكومنت (المعرّف)", ok: rows.length ? withFrom === rows.length : null,
        detail: (rows.length ? `${withFrom} من ${rows.length} في العينة` : "لا توجد كومنتات في العينة") + (rows.length && withFrom !== rows.length ? " — فيسبوك يُخفي هوية المعلّقين: غالبًا تطبيق Meta في وضع التطوير أو بدون Advanced Access لصلاحية pages_read_user_content" : "")});
      const tagged = rows.filter((r) => (r.message_tags || []).length).length;
      checks.push({name: "بيانات المنشن (message_tags)", ok: rows.length ? tagged > 0 : null, detail: `${tagged} كومنت بها منشن مُعرّف في عينة من ${rows.length}`});
      checks.push({name: "إجمالي الكومنتات حسب فيسبوك", ok: total != null, detail: total != null ? String(total) : "غير متاح"});
      res.ok = checks.every((c) => c.ok !== false);
      return res;
    }
    async fetchComments(objectId, progress) {
      const comments = [], errors = []; let total = null, after = null, pages = 0, complete = false;
      for (;;) {
        const p = {fields: FIELDS, filter: "stream", order: "chronological", summary: "true", limit: 100};
        if (after) p.after = after;
        let d;
        try { d = await this.get(`${objectId}/comments`, p); } catch (e) { errors.push(e.arabic()); break; }
        pages++;
        if (total === null) total = (d.summary || {}).total_count ?? null;
        for (const c of d.data || []) comments.push(c);  // raw objects only, never paging URLs (they contain the token)
        if (progress) progress(comments.length, total);
        const pg = d.paging || {}, nx = (pg.cursors || {}).after;
        if (!pg.next || !nx || nx === after) { complete = true; break; }
        after = nx;
      }
      return {comments, total_count: total, pages, errors, complete: complete && !errors.length};
    }
  }

  function oauthUrl(appId, redirectUri, state, version) {
    return `https://www.facebook.com/${version}/dialog/oauth?` + new URLSearchParams({client_id: appId, redirect_uri: redirectUri, state, response_type: "token", scope: PERMS.join(",")});
  }

  /** Accept a user or page token and end with the page token of pageId. */
  async function connect(token, version, pageId, opts) {
    const g = new Graph(token, version, opts);
    const me = await g.me();
    const perms = await g.permissions();
    if (perms !== null) {
      const granted = new Set(perms.filter((p) => p.status === "granted").map((p) => p.permission));
      const missing = PERMS.filter((p) => !granted.has(p));
      if (missing.length) throw new GraphError("الرمز ينقصه صلاحيات: " + missing.join("، ") + " — أعد إنشاء الرمز ووافق عليها كلها.");
      let pages = [];
      try { pages = await g.userPages(); } catch { pages = []; }
      let chosen = pages.find((p) => p.id === pageId);
      if (!chosen) {
        // Pages reached through a Business portfolio are not always listed in me/accounts:
        // ask for the page directly (works when the user has a task on it).
        try {
          const direct = await g.get(pageId, {fields: "id,name,access_token"});
          if (direct.access_token) chosen = direct;
        } catch { /* handled below */ }
      }
      if (!chosen) {
        throw new GraphError(pages.length
          ? `صفحة ToYou Cosmetics (${pageId}) لم تُمنح لهذا الرمز. الصفحات الممنوحة: ` + pages.map((p) => `${p.name} (${p.id})`).join("، ") + " — أعد إنشاء الرمز واختر الصفحة في خطوة «اختيار الصفحات»."
          : "فيسبوك لم يمنح هذا الرمز أي صفحة. أعد إنشاء الرمز من Graph API Explorer، وفي نافذة الموافقة اضغط «تعديل الإعدادات» وعلّم على صفحة ToYou Cosmetics.");
      }
      return {pageToken: chosen.access_token, page: {id: chosen.id, name: chosen.name}, user: me.name, missing};
    }
    const res = {pageToken: token, page: {id: me.id, name: me.name}, user: null, missing: []};
    if (me.id !== pageId) res.warning = `هذا الرمز خاص بصفحة ${me.name} وليس الصفحة المحددة في الإعدادات`;
    return res;
  }

  const api = {Graph, GraphError, connect, oauthUrl, PERMS};
  if (typeof module === "object" && module.exports) module.exports = api; else root.FB = api;
})(typeof self !== "undefined" ? self : this);
