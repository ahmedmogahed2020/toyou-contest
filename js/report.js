/* Builds the Excel report sheets (same layout as the desktop app/report.py). */
(function (root) {
  "use strict";
  const E = typeof module === "object" ? require("./engine.js") : root.Engine;
  const X = typeof module === "object" ? require("./xlsx.js") : root.XLSX;
  const safe = (v) => (typeof v === "number" || typeof v === "boolean" || v == null) ? v : E.redact(v);
  const mtext = (ms) => (ms || []).map((m) => `${m.name || "؟"} [${m.id || "بدون معرف"}]`).join(" ، ");

  function buildReport(contest, result, normalized) {
    const s = result.summary;
    let note = `الحالة: ${s.status_label}`;
    if (s.winner) note += ` — الفائز: ${s.winner.author_name} (${s.winner.score} منشن)`;
    else if (s.leaders.length && s.top_score) note += " — المتصدرون: " + s.leaders.map((l) => `${l.author_name} (${l.score})`).join("، ");
    const rh = ["الترتيب", "اسم المتسابق", "معرف الحساب", "عدد المنشن الصحيحة", "عدد الكومنتات", "منشن مكررة", "عناصر تحتاج مراجعة", "ملاحظات"];
    const rw = [9, 28, 22, 16, 12, 12, 16, 40];
    const rr = result.ranking.map((r) => [r.rank, r.author_name, r.author_id, r.score, r.comments, r.duplicates, r.review_items, r.notes]);
    const top = rr.filter((_, i) => result.ranking[i].rank <= 10 && result.ranking[i].score > 0);
    const mh = ["اسم المتسابق", "معرف المتسابق", "اسم الشخص المشار إليه", "معرف الشخص المشار إليه", "معرف الكومنت", "التاريخ", "نص الكومنت"];
    const mw = [24, 22, 24, 22, 26, 20, 60];
    const xh = ["اسم صاحب الكومنت", "معرف صاحب الكومنت", "الاسم المشار إليه", "المعرف المشار إليه", "معرف الكومنت", "التاريخ", "نص الكومنت"];
    const xrow = (r) => [r.reason, r.author_name, r.author_id, r.mentioned_name || "", r.mentioned_id || "", r.comment_id, r.created_time, r.message];
    const meta = contest.meta || {};
    const comp = [
      ["اسم المسابقة", contest.name], ["مصدر البيانات", contest.source_type === "api" ? "Facebook Graph API" : "ملف Excel/CSV"],
      ["المرجع", contest.source_ref], ["معرف المنشور", contest.object_id], ["تاريخ الاستخراج/الاستيراد", contest.created_at],
      ["إجمالي الكومنتات حسب فيسبوك", meta.total_count], ["العدد المتوقع المعتمد", s.expected_total],
      ["عدد الصفوف المستلمة", s.rows_received], ["عدد الكومنتات بعد إزالة التكرار", s.comments_extracted],
      ["كومنتات مكررة بنفس المعرف (حُذفت)", s.duplicate_comment_ids], ["كومنتات رئيسية", s.top_level], ["ردود", s.replies],
      ["عدد المعلقين", s.commenters], ["عدد المتسابقين (لديهم منشن صحيحة)", s.contestants], ["المنشن الصحيحة", s.valid_mentions],
      ["المنشن المكررة", s.duplicate_mentions], ["عناصر تحتاج مراجعة", s.review_items], ["كومنتات تحتاج مراجعة", s.review_comments],
      ["عناصر مستبعدة أخرى", s.excluded_items], ["صفحات API المقروءة", meta.pages],
      ["اكتمل الاستخراج حسب ترقيم الصفحات", meta.complete], ["بصمة الملف الأصلي SHA-256", meta.original_sha256],
      ["الحالة", s.status_label], ...s.blockers.map((b) => ["سبب عدم إعلان فائز نهائي", b]),
      ["وقت إنشاء التقرير", new Date().toLocaleString("en-GB")],
    ];
    const sheets = [
      {name: "ترتيب المتسابقين", headers: rh, rows: rr, widths: rw, note},
      {name: "أعلى 10 متسابقين", headers: rh, rows: top, widths: rw, note: note + (top.length > 10 ? "  (يشمل المتعادلين في المركز العاشر)" : "")},
      {name: "جميع الكومنتات الأصلية", headers: ["#", "معرف الكومنت", "رد على", "اسم صاحب الكومنت", "معرف صاحب الكومنت", "التاريخ", "نص الكومنت", "المنشن (الاسم [المعرف])"],
        rows: normalized.map((c, i) => [i + 1, c.comment_id, c.parent_id, c.author_name, c.author_id, c.created_time, c.message, mtext(c.mentions)]),
        widths: [6, 26, 26, 24, 22, 20, 60, 50], note: "البيانات كما تم استلامها دون تعديل"},
      {name: "المنشن الصحيحة", headers: mh, widths: mw,
        rows: result.valid.map((v) => [v.author_name, v.author_id, v.mentioned_name, v.mentioned_id, v.comment_id, v.created_time, v.message])},
      {name: "المنشن المكررة المستبعدة", headers: [...mh, "أول ظهور (معرف الكومنت)", "تاريخ أول ظهور"], widths: [...mw, 26, 20],
        rows: result.duplicates.map((d) => [d.author_name, d.author_id, d.mentioned_name, d.mentioned_id, d.comment_id, d.created_time, d.message, d.first_comment_id, d.first_created_time])},
      {name: "تحتاج مراجعة", headers: ["سبب المراجعة", ...xh], widths: [40, 24, 22, 24, 22, 26, 20, 60],
        rows: result.review.map(xrow), note: "بيانات غير مؤكدة لم تُحتسب ولم يتم تخمين أي قيمة مفقودة"},
      {name: "تقرير اكتمال البيانات", headers: ["البند", "القيمة"], widths: [42, 80], rows: comp},
      {name: "استبعادات أخرى", headers: ["سبب الاستبعاد", ...xh], widths: [30, 24, 22, 24, 22, 26, 20, 60], rows: result.excluded.map(xrow)},
    ];
    for (const sh of sheets) { sh.rows = sh.rows.map((r) => r.map(safe)); if (sh.note) sh.note = safe(sh.note); }
    return X.writeXlsx(sheets);
  }

  const api = {buildReport};
  if (typeof module === "object" && module.exports) module.exports = api; else root.Report = api;
})(typeof self !== "undefined" ? self : this);
