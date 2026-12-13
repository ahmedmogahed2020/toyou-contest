/* TOYOU Contest Analyzer — scoring engine + import parsing (same rules as app/analyzer.py). */
(function (root) {
  "use strict";
  const STATUS_LABELS = {
    final: "فائز نهائي",
    tie: "تعادل - لم يتم اختيار فائز تلقائيًا",
    incomplete: "نتيجة مبدئية - لا يمكن إعلان فائز نهائي",
    no_data: "لا توجد منشن صحيحة",
  };
  const R_NO_AUTHOR = "معرف صاحب الكومنت غير متاح";
  const R_TEXT_ONLY = "لا توجد بيانات منشن مؤكدة (نص فقط) - قد يحتوي على أسماء مكتوبة";
  const R_MENTION_NO_ID = "منشن بدون معرف للشخص المشار إليه";
  const R_MENTION_PAGE = "منشن لصفحة وليس لشخص";
  const R_SUSPECT_ID = "معرف غير موثوق (قد يكون Excel حوّله لرقم علمي)";
  const X_NO_MENTION = "كومنت بدون منشن";
  const X_SELF = "منشن للنفس";
  const X_HOST_PAGE_MENTION = "منشن لصفحة المسابقة نفسها";
  const X_HOST_PAGE_COMMENT = "كومنت من صفحة المسابقة نفسها";
  const X_REPLY_DISABLED = "رد على كومنت (احتساب الردود معطل)";
  const X_DUP_COMMENT = "كومنت مكرر (نفس معرف الكومنت)";
  const X_EMPTY = "كومنت فارغ";

  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const fold = (s) => String(s || "").toLowerCase();

  function cleanId(v) {
    if (v === null || v === undefined) return null;
    const s = String(v).trim();
    if (!s || ["nan", "none", "null"].includes(s.toLowerCase())) return null;
    return s;
  }
  function isSuspect(v) {
    if (!v) return false;
    const s = v.toLowerCase();
    return s.includes("e+") || s.endsWith(".0");
  }

  function row(c, cid, extra) {
    return Object.assign({
      comment_id: cid, parent_id: cleanId(c.parent_id), author_id: cleanId(c.author_id),
      author_name: String(c.author_name || "").trim(), created_time: c.created_time || "",
      message: c.message || "",
    }, extra || {});
  }

  function analyze(comments, opts) {
    opts = opts || {};
    const host = cleanId(opts.host_page_id);
    const includeReplies = opts.include_replies !== false;
    const expected = opts.expected_total ?? null;
    const sourceComplete = opts.source_complete === undefined ? null : opts.source_complete;
    const fetchErrors = (opts.fetch_errors || []).slice();

    const ordered = comments.map((c, i) => [i, c]).sort((a, b) =>
      cmp(String(a[1].created_time || ""), String(b[1].created_time || "")) || a[0] - b[0]);

    const seen = new Set();
    const valid = [], duplicates = [], review = [], excluded = [], processed = [];
    const cMentions = new Map(), cNames = new Map(), cComments = new Map(), pending = new Map();
    let unattributed = 0;
    const st = {rows: 0, duplicate_comment_ids: 0, top_level: 0, replies: 0};
    const addPending = (a, n) => pending.set(a, (pending.get(a) || 0) + n);

    for (const [, c] of ordered) {
      st.rows++;
      let cid = cleanId(c.comment_id);
      if (cid === null) cid = "row-" + st.rows;
      if (seen.has(cid)) { st.duplicate_comment_ids++; excluded.push(row(c, cid, {reason: X_DUP_COMMENT})); continue; }
      seen.add(cid); processed.push(c);
      const aid = cleanId(c.author_id);
      const name = String(c.author_name || "").trim();
      const isReply = !!cleanId(c.parent_id);
      isReply ? st.replies++ : st.top_level++;
      if (host && aid === host) { excluded.push(row(c, cid, {reason: X_HOST_PAGE_COMMENT})); continue; }
      if (isReply && !includeReplies) { excluded.push(row(c, cid, {reason: X_REPLY_DISABLED})); continue; }
      const mentions = c.mentions || [];
      const known = !!c.mentions_known;
      const message = String(c.message || "").trim();
      if (aid && isSuspect(aid)) { review.push(row(c, cid, {reason: R_SUSPECT_ID + " (صاحب الكومنت)"})); unattributed++; continue; }
      if (aid === null) {
        if (mentions.length || (!known && message)) { review.push(row(c, cid, {reason: R_NO_AUTHOR})); unattributed++; }
        else excluded.push(row(c, cid, {reason: message ? X_NO_MENTION : X_EMPTY}));
        continue;
      }
      if (!cNames.has(aid)) cNames.set(aid, []);
      if (name && !cNames.get(aid).includes(name)) cNames.get(aid).push(name);
      if (!cComments.has(aid)) cComments.set(aid, []);
      cComments.get(aid).push(cid);
      if (!mentions.length) {
        if (known) excluded.push(row(c, cid, {reason: message ? X_NO_MENTION : X_EMPTY}));
        else if (message) { review.push(row(c, cid, {reason: R_TEXT_ONLY})); pending.set(aid, Infinity); }
        else excluded.push(row(c, cid, {reason: X_EMPTY}));
        continue;
      }
      if (!cMentions.has(aid)) cMentions.set(aid, new Map());
      const mine = cMentions.get(aid);
      for (const m of mentions) {
        const mid = cleanId(m.id), mname = String(m.name || "").trim(), mtype = String(m.type || "").trim().toLowerCase();
        const base = row(c, cid, {mentioned_id: mid, mentioned_name: mname});
        if (mid === null) { review.push(Object.assign({}, base, {reason: R_MENTION_NO_ID})); addPending(aid, 1); continue; }
        if (isSuspect(mid)) { review.push(Object.assign({}, base, {reason: R_SUSPECT_ID})); addPending(aid, 1); continue; }
        if (mid === aid) { excluded.push(Object.assign({}, base, {reason: X_SELF})); continue; }
        if (host && mid === host) { excluded.push(Object.assign({}, base, {reason: X_HOST_PAGE_MENTION})); continue; }
        if (mtype === "page") { review.push(Object.assign({}, base, {reason: R_MENTION_PAGE})); addPending(aid, 1); continue; }
        const first = mine.get(mid);
        if (first) {
          duplicates.push(Object.assign({}, base, {reason: "منشن مكرر لنفس الشخص",
            first_comment_id: first.comment_id, first_created_time: first.created_time}));
          continue;
        }
        mine.set(mid, base); valid.push(base);
      }
    }

    const nameToIds = new Map();
    for (const [aid, names] of cNames) for (const n of names) {
      const k = fold(n); if (!nameToIds.has(k)) nameToIds.set(k, new Set()); nameToIds.get(k).add(aid);
    }
    const dupBy = new Map(), revBy = new Map();
    for (const d of duplicates) dupBy.set(d.author_id, (dupBy.get(d.author_id) || 0) + 1);
    for (const r of review) if (r.author_id) revBy.set(r.author_id, (revBy.get(r.author_id) || 0) + 1);

    const rows = [];
    for (const [aid, list] of cComments) {
      if (host && aid === host) continue;
      const names = (cNames.get(aid) || []).length ? cNames.get(aid) : [""];
      const notes = [];
      if (names.length > 1) notes.push("ظهر بأكثر من اسم: " + names.join(" / "));
      const same = new Set();
      for (const n of names) for (const x of (nameToIds.get(fold(n)) || [])) same.add(x);
      same.delete(aid);
      if (same.size) notes.push(`تشابه أسماء مع ${same.size} حساب آخر (لم يتم الدمج)`);
      rows.push({
        author_id: aid, author_name: names[names.length - 1],
        score: cMentions.has(aid) ? cMentions.get(aid).size : 0, comments: list.length,
        duplicates: dupBy.get(aid) || 0, review_items: revBy.get(aid) || 0,
        pending_unknown: pending.get(aid) === Infinity, notes: notes.join("؛ "),
      });
    }
    rows.sort((a, b) => (b.score - a.score) || cmp(fold(a.author_name), fold(b.author_name)) || cmp(a.author_id, b.author_id));
    let rank = 0, prev = null;
    rows.forEach((r, i) => { if (r.score !== prev) { rank = i + 1; prev = r.score; } r.rank = rank; });

    const blockers = [];
    const pc = processed.length;
    if (fetchErrors.length) blockers.push("حدثت أخطاء أثناء استخراج البيانات: " + fetchErrors.slice(0, 3).join(" | "));
    if (expected) { if (pc < expected) blockers.push(`عدد الكومنتات المستخرجة (${pc}) أقل من العدد المتوقع (${expected})`); }
    else if (sourceComplete !== true) blockers.push("لا يمكن التحقق من اكتمال البيانات: أدخل العدد المتوقع للكومنتات");
    if (sourceComplete === false) blockers.push("مصدر البيانات أشار إلى أن الاستخراج غير مكتمل");
    if (unattributed) blockers.push(`${unattributed} كومنت بدون معرف موثوق لصاحبه قد يؤثر على الترتيب`);
    const top = rows.length ? rows[0].score : 0;
    const topGroup = rows.filter((r) => r.score === top && top > 0);
    for (const r of rows) {
      const p = pending.get(r.author_id) || 0;
      if (!p) continue;
      const inTop = topGroup.includes(r);
      if ((!inTop && r.score + p >= top) || (inTop && topGroup.length > 1)) {
        blockers.push("بيانات تحتاج مراجعة قد تغيّر الترتيب الأول"); break;
      }
    }
    let status;
    if (top === 0) status = blockers.length ? "incomplete" : "no_data";
    else if (blockers.length) status = "incomplete";
    else if (topGroup.length > 1) status = "tie";
    else status = "final";

    const summary = {
      source: opts.source_label || "", rows_received: st.rows, comments_extracted: pc,
      duplicate_comment_ids: st.duplicate_comment_ids, top_level: st.top_level, replies: st.replies,
      expected_total: expected, contestants: rows.filter((r) => r.score > 0).length, commenters: rows.length,
      valid_mentions: valid.length, duplicate_mentions: duplicates.length, review_items: review.length,
      review_comments: new Set(review.map((r) => r.comment_id)).size, excluded_items: excluded.length,
      status, status_label: STATUS_LABELS[status], blockers: [...new Set(blockers)], top_score: top,
      leaders: topGroup.map((r) => ({author_id: r.author_id, author_name: r.author_name, score: r.score})),
      winner: status === "final" ? {author_id: topGroup[0].author_id, author_name: topGroup[0].author_name, score: top} : null,
    };
    return {summary, ranking: rows, valid, duplicates, review, excluded};
  }

  function contestantDetails(result, aid) {
    const pick = (k) => result[k].filter((r) => r.author_id === aid);
    const info = result.ranking.find((r) => r.author_id === aid) || null;
    const comments = new Map();
    for (const k of ["valid", "duplicates", "review", "excluded"]) for (const r of pick(k))
      if (!comments.has(r.comment_id)) comments.set(r.comment_id, {comment_id: r.comment_id, created_time: r.created_time, message: r.message, parent_id: r.parent_id});
    return {info, valid: pick("valid"), duplicates: pick("duplicates"), review: pick("review"), excluded: pick("excluded"),
      comments: [...comments.values()].sort((a, b) => cmp(String(a.created_time), String(b.created_time)))};
  }

  // ------------------------------------------------------------------ import
  const FIELDS = {
    comment_id: "معرف الكومنت", parent_id: "معرف الكومنت الأصلي (للردود)", author_id: "معرف صاحب الكومنت",
    author_url: "رابط حساب صاحب الكومنت", author_name: "اسم صاحب الكومنت", message: "نص الكومنت",
    created_time: "تاريخ الكومنت", mentions: "الأشخاص المشار إليهم (منشن)",
  };
  const KEYWORDS = [
    ["parent_id", ["parent", "reply to", "replyto", "in reply", "رد على", "الكومنت الأصلي", "parent id"]],
    ["comment_id", ["comment id", "comment_id", "commentid", "معرف الكومنت", "معرف التعليق", "id الكومنت", "id التعليق", "comment link", "comment url", "رابط الكومنت"]],
    ["mentions", ["mention", "tagged", "tags", "message_tags", "منشن", "المشار", "الإشارات", "اشارة", "إشارة"]],
    ["author_url", ["profile url", "profile link", "profile_url", "author url", "user url", "رابط الحساب", "رابط البروفايل", "رابط الملف", "link to profile"]],
    ["author_id", ["profile id", "profile_id", "author id", "author_id", "user id", "user_id", "from id", "from_id", "fb id", "facebook id", "uid", "معرف الحساب", "معرف المستخدم", "معرف صاحب", "id صاحب"]],
    ["created_time", ["date", "time", "created", "timestamp", "التاريخ", "تاريخ", "الوقت", "وقت"]],
    ["message", ["comment", "message", "text", "content", "body", "التعليق", "الكومنت", "نص", "تعليق", "كومنت"]],
    ["author_name", ["name", "author", "user", "from", "commenter", "الاسم", "اسم", "المستخدم", "صاحب"]],
  ];
  const norm = (s) => String(s || "").trim().toLowerCase().replace(/[_-]/g, " ").replace(/\s+/g, " ");

  function guessMapping(columns) {
    const m = {}; Object.keys(FIELDS).forEach((f) => (m[f] = null));
    const used = new Set();
    for (const [field, words] of KEYWORDS) {
      for (const col of columns) {
        if (used.has(col)) continue;
        const n = norm(col);
        if (words.some((w) => norm(w) === n || n.includes(norm(w)))) { m[field] = col; used.add(col); break; }
      }
    }
    if (!m.author_id) for (const col of columns) if (!used.has(col) && ["id", "معرف"].includes(norm(col))) { m.author_id = col; used.add(col); break; }
    return m;
  }

  function findHeaderRow(grid) {
    let best = 0, bestScore = -1;
    for (let i = 0; i < Math.min(15, grid.length); i++) {
      const cells = grid[i].filter((c) => String(c).trim());
      if (!cells.length) continue;
      const mp = guessMapping(cells.map(String));
      const sc = Object.values(mp).filter(Boolean).length;
      if (sc > bestScore) { best = i; bestScore = sc; }
    }
    return best;
  }

  /** grid: array of rows (arrays of strings) -> {columns, rows: [{col: val}]} */
  function tableFromGrid(grid) {
    grid = grid.map((r) => r.map((v) => (v === null || v === undefined ? "" : String(v))));
    if (!grid.length) return {columns: [], rows: []};
    const h = findHeaderRow(grid);
    const seen = {};
    const width = Math.max(...grid.map((r) => r.length));
    const columns = [];
    for (let i = 0; i < width; i++) {
      let name = String(grid[h][i] || "").trim() || `عمود ${i + 1}`;
      if (seen[name]) { seen[name]++; name = `${name} (${seen[name]})`; } else seen[name] = 1;
      columns.push(name);
    }
    const rows = [];
    for (const r of grid.slice(h + 1)) {
      if (!r.some((v) => String(v).trim())) continue;
      const o = {}; columns.forEach((c, i) => (o[c] = r[i] === undefined ? "" : r[i])); rows.push(o);
    }
    return {columns, rows};
  }

  function inspectTable(t) {
    const mapping = guessMapping(t.columns);
    const profile = t.columns.map((col) => {
      const vals = t.rows.map((r) => String(r[col])).filter((v) => v.trim());
      return {column: col, filled: vals.length, unique: new Set(vals).size, sample: vals.slice(0, 3),
        scientific_ids: vals.filter((v) => /^\d(\.\d+)?[eE]\+\d+$/.test(v)).length};
    });
    const warnings = [];
    if (!mapping.author_id && !mapping.author_url) warnings.push("لم يتم العثور على عمود لمعرف/رابط صاحب الكومنت: لن يمكن تجميع الكومنتات حسب الحساب وستذهب للمراجعة.");
    if (!mapping.mentions) warnings.push("لا يوجد عمود منشن منظم: الأسماء داخل نص الكومنت لا تعتبر منشن مؤكدًا، وستذهب الكومنتات لقائمة المراجعة (إلا إذا احتوت على صيغة @[ID:Name]).");
    if (profile.some((p) => p.scientific_ids)) warnings.push("بعض المعرفات محفوظة بصيغة رقم علمي (مثل 1.0001E+14) بواسطة Excel وفقدت دقتها: لن تعتمد كمعرفات مؤكدة.");
    return {rows: t.rows.length, columns: t.columns, mapping, profile, warnings, fields: FIELDS};
  }

  function idFromProfileUrl(value) {
    let v = String(value || "").trim();
    if (!v) return null;
    if (/^\d{5,}$/.test(v)) return v;
    if (!v.includes("facebook.com") && !v.includes("fb.com")) return null;
    if (!/^https?:/.test(v)) v = "https://" + v;
    let u; try { u = new URL(v); } catch { return null; }
    const id = u.searchParams.get("id");
    if (id && /^\d+$/.test(id)) return id;
    let m = u.pathname.match(/\/people\/[^/]+\/(\d+)/) || u.pathname.match(/\/profile\/(\d+)/);
    if (m) return m[1];
    m = u.pathname.match(/^\/([A-Za-z0-9.\-_]+)\/?$/);
    if (m && !["profile.php", "people", "groups", "pages", "watch", "reel"].includes(m[1].toLowerCase())) return "u:" + m[1].toLowerCase();
    return null;
  }

  const MARKUP = /@\[(\d+):(?:\d+:)?([^\]]*)\]/g;

  function parseToken(tok) {
    const t = tok.trim().replace(/^@+/, "").trim();
    if (!t) return null;
    let pid = idFromProfileUrl(t);
    if (pid) return {id: pid, name: "", type: ""};
    let m = t.match(/^(.+?)\s*[([]\s*(\d{5,})\s*[)\]]$/);
    if (m) return {id: m[2], name: m[1].trim(), type: ""};
    m = t.match(/^(\d{5,})\s*[:|]\s*(.+)$/);
    if (m) return {id: m[1], name: m[2].trim(), type: ""};
    m = t.match(/^(.+?)\s*[:|]\s*(\d{5,})$/);
    if (m) return {id: m[2], name: m[1].trim(), type: ""};
    m = t.match(/^(.+?)\s+(https?:\/\/\S+)$/);
    if (m) return {id: idFromProfileUrl(m[2]), name: m[1].trim(), type: ""};
    return {id: null, name: t, type: ""};
  }

  function parseMentionsCell(value) {
    const s = String(value || "").trim();
    if (!s) return [];
    if (s.startsWith("[") || s.startsWith("{")) {
      try {
        let data = JSON.parse(s); if (!Array.isArray(data)) data = [data];
        return data.map((d) => (d && typeof d === "object") ? {id: d.id ? String(d.id) : null, name: d.name || "", type: d.type || ""} : parseToken(String(d))).filter(Boolean);
      } catch { /* fall through */ }
    }
    const out = [...s.matchAll(MARKUP)].map((m) => ({id: m[1], name: m[2], type: ""}));
    const rest = s.replace(MARKUP, "");
    let tokens = rest.split(/[\n;،,]+/);
    if (tokens.length === 1 && rest.includes("|") && !/\d{5,}/.test(rest)) tokens = rest.split("|");
    for (const tok of tokens) { const m = parseToken(tok); if (m) out.push(m); }
    return out;
  }

  function rowsToComments(rows, mapping) {
    const col = (f) => mapping[f] || null;
    const hasMent = !!col("mentions");
    return rows.map((r, i) => {
      const get = (f) => (col(f) && col(f) in r ? String(r[col(f)]).trim() : "");
      let aid = null;
      if (col("author_id")) { const v = get("author_id"); aid = v ? (idFromProfileUrl(v) || v) : null; }
      if (!aid && col("author_url")) aid = idFromProfileUrl(get("author_url"));
      const message = get("message");
      const mentions = hasMent ? parseMentionsCell(get("mentions")) : [];
      for (const m of message.matchAll(MARKUP)) if (!mentions.some((x) => x.id === m[1])) mentions.push({id: m[1], name: m[2], type: ""});
      return {comment_id: get("comment_id") || `row-${i + 1}`, parent_id: get("parent_id") || null, author_id: aid,
        author_name: get("author_name"), message, created_time: get("created_time"), mentions_known: hasMent,
        mentions, source_row: i + 1};
    });
  }

  function parseCsv(text) {
    const lines = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 50);
    const score = (d) => { const c = lines.map((l) => l.split(d).length - 1).sort((a, b) => a - b); return c.length ? c[Math.floor(c.length / 2)] : 0; };
    const delim = [",", ";", "\t", "|"].reduce((b, d) => (score(d) > score(b) ? d : b), ",");
    const rows = []; let row = [], cell = "", q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
      if (ch === '"' && cell === "") q = true;
      else if (ch === delim) { row.push(cell); cell = ""; }
      else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
      else cell += ch;
    }
    if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
    return rows.filter((r) => r.some((v) => v.trim()) || r.length > 1);
  }

  // ------------------------------------------------------------------ facebook links
  function parseFacebookUrl(url, pageId) {
    url = String(url || "").trim();
    const out = {kind: "unknown", candidates: [], pfbid: null, needs_redirect: false};
    if (!url) return out;
    if (/^\d+(_\d+)?$/.test(url)) { out.kind = "id"; out.candidates.push(url); return out; }
    if (!/^https?:\/\//i.test(url)) url = "https://" + url;
    let u; try { u = new URL(url); } catch { out.kind = "not_facebook"; return out; }
    const host = u.hostname.toLowerCase();
    if (!host.includes("facebook.com") && !host.includes("fb.watch") && !host.includes("fb.com")) { out.kind = "not_facebook"; return out; }
    const path = u.pathname, q = u.searchParams;
    const add = (x) => { if (x && !out.candidates.includes(x)) out.candidates.push(x); };
    if (host.includes("fb.watch") || /^\/share\//.test(path)) { out.kind = "share"; out.needs_redirect = true; return out; }
    let m = path.match(/\/(?:reel|reels)\/(\d+)/); if (m) { out.kind = "reel"; add(m[1]); }
    m = path.match(/\/videos\/(?:[^/]+\/)?(\d+)/); if (m) { out.kind = "video"; add(m[1]); }
    if (/^\d+$/.test(q.get("v") || "")) { out.kind = "video"; add(q.get("v")); }
    const sid = q.get("story_fbid"), owner = q.get("id") || pageId;
    if (sid) { out.kind = "post"; if (sid.startsWith("pfbid")) out.pfbid = sid; else { if (owner) add(`${owner}_${sid}`); add(sid); } }
    m = path.match(/\/(?:posts|permalink)\/(pfbid\w+|\d+)/);
    if (m) { out.kind = "post"; if (m[1].startsWith("pfbid")) out.pfbid = m[1]; else { if (pageId) add(`${pageId}_${m[1]}`); add(m[1]); } }
    const fbid = q.get("fbid"); if (fbid && /^\d+$/.test(fbid)) { out.kind = "photo"; add(fbid); }
    m = path.match(/\/photos\/[^/]+\/(\d+)/); if (m) { out.kind = "photo"; add(m[1]); }
    return out;
  }

  function normalizeApiComment(raw) {
    const frm = raw.from || {};
    return {comment_id: raw.id, parent_id: (raw.parent || {}).id || null, author_id: frm.id || null,
      author_name: frm.name || "", message: raw.message || "", created_time: raw.created_time || "",
      mentions_known: true, mentions: (raw.message_tags || []).map((t) => ({id: t.id || null, name: t.name || "", type: t.type || ""})),
      permalink_url: raw.permalink_url || ""};
  }

  function redact(s) {
    return String(s == null ? "" : s)
      .replace(/(access_token=|client_secret=|input_token=|appsecret_proof=)[^&\s"']+/gi, "$1***")
      .replace(/\bEAA[A-Za-z0-9]{20,}/g, "***");
  }

  const api = {analyze, contestantDetails, guessMapping, tableFromGrid, inspectTable, idFromProfileUrl,
    parseMentionsCell, rowsToComments, parseCsv, parseFacebookUrl, normalizeApiComment, redact, FIELDS, STATUS_LABELS};
  if (typeof module === "object" && module.exports) module.exports = api; else root.Engine = api;
})(typeof self !== "undefined" ? self : this);
