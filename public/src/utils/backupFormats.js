// Turn the /api/backup JSON into readable Excel and PDF files, in the browser.
// Excel: one sheet per table with friendly column names. PDF: a printable
// report (summary, samples, results); the full activity log stays in Excel/JSON.

const fmt = v => (v ? new Date(v).toLocaleString() : "");

function readable(b) {
  const code = Object.fromEntries((b.samples || []).map(s => [s.id, s.sample_code]));
  const place = Object.fromEntries((b.storageLocations || []).map(l => [l.id, l.name]));
  const samples = (b.samples || []).map(s => ({
    "Sample code": s.sample_code, "Status": s.status, "Project / client": s.client_name, "Site": s.collection_site,
    "Source": s.source_type, "Tests": (() => { try { return JSON.parse(s.requested_tests || "[]").join(", "); } catch { return ""; } })(),
    "Collectors": s.assigned_collectors || "", "Collected by": s.collector, "Collected at": fmt(s.collected_at),
    "GPS": s.collection_lat && s.collection_lng ? `${s.collection_lat}, ${s.collection_lng}` : "",
    "Storage": place[s.storage_location_id] || "", "Analysts": s.assigned_to, "Target completion": fmt(s.due_at),
    "Approved by": s.reviewed_by || "", "Approved at": fmt(s.reviewed_at), "Retention": s.retention_status,
    "Registered by": s.received_by, "Registered at": fmt(s.created_at), "Notes": s.notes
  }));
  const results = (b.sampleResults || []).map(r => {
    let reps = []; try { reps = JSON.parse(r.replicates || "[]") || []; } catch {}
    return {
      "Sample code": code[r.sample_id] || r.sample_id, "Parameter": r.parameter, "Unit": r.unit, "Limit": r.limit,
      "R1": reps[0]?.value ?? "", "R2": reps[1]?.value ?? "", "R3": reps[2]?.value ?? "",
      "Average": r.avg ?? r.value, "SD": r.stddev ?? "", "Flag": r.flag,
      "Replicate analysts": [...new Set(reps.map(x => x?.analyst).filter(Boolean))].join(", "), "Entered by": r.analyst, "Entered at": fmt(r.entered_at)
    };
  });
  const custody = (b.chainOfCustody || []).map(c => ({
    "Sample code": code[c.sample_id] || c.sample_id, "When": fmt(c.at), "Who": c.by_name, "Action": c.action,
    "From": place[c.from_location_id] || "", "To": place[c.to_location_id] || "", "Note": c.note
  }));
  const files = (b.sampleFiles || []).map(f => ({
    "Sample code": code[f.sample_id] || f.sample_id, "Category": f.category, "File": f.original_name, "Size (KB)": Math.round((f.size_bytes || 0) / 1024),
    "GPS": f.lat && f.lng ? `${f.lat}, ${f.lng}` : "", "Taken at": fmt(f.taken_at), "Uploaded by": f.uploaded_by, "Uploaded at": fmt(f.uploaded_at)
  }));
  const users = (b.users || []).map(u => ({ "Name": u.name, "Email": u.email, "Role": u.role, "Active": u.active ? "Yes" : "No", "Status": u.approvalStatus }));
  const storage = (b.storageLocations || []).map(l => ({ "Location": l.name, "Type": l.type, "Full": l.is_full ? "Yes" : "No", "Active": l.active ? "Yes" : "No" }));
  const tests = (b.tests || []).map(t => ({ "Test": t.name, "Unit": t.unit, "Limit": t.limit, "Method": t.method }));
  const audit = (b.auditLog || []).map(a => ({ "When": fmt(a.at), "Who": a.user_name, "Action": a.action, "Detail": a.detail }));
  return { samples, results, custody, files, users, storage, tests, audit };
}

export function backupToXlsx(XLSX, b) {
  const t = readable(b);
  const wb = XLSX.utils.book_new();
  const add = (name, rows) => {
    const ws = XLSX.utils.json_to_sheet(rows.length ? rows : [{ "": "No rows" }]);
    const keys = Object.keys(rows[0] || {});
    ws["!cols"] = keys.map(k => ({ wch: Math.min(48, Math.max(k.length, ...rows.slice(0, 200).map(r => String(r[k] ?? "").length)) + 2) }));
    XLSX.utils.book_append_sheet(wb, ws, name);
  };
  add("Samples", t.samples); add("Results", t.results); add("Custody", t.custody); add("Files", t.files);
  add("Storage", t.storage); add("Tests", t.tests); add("Users", t.users); add("Activity log", t.audit);
  return XLSX.write(wb, { bookType: "xlsx", type: "array" });
}

export function backupToPdf(jsPDF, autoTable, b) {
  // Builds differ: some export autoTable(doc, opts), others only patch doc.autoTable(opts).
  if (typeof autoTable !== "function") autoTable = (d, o) => d.autoTable(o);
  const t = readable(b);
  const doc = new jsPDF({ orientation: "landscape", unit: "pt", format: "a4" });
  const m = b.meta || {};
  doc.setFontSize(16); doc.text("Plasma Lab LIMS: backup report", 40, 44);
  doc.setFontSize(10);
  doc.text(`Generated ${fmt(m.generatedAt)} by ${m.generatedBy || ""}  |  ${t.samples.length} samples, ${t.results.length} results, ${t.custody.length} custody entries, ${t.users.length} users`, 40, 62);
  const table = (title, rows, cols) => {
    const y = (doc.lastAutoTable ? doc.lastAutoTable.finalY : 70) + 24;
    doc.setFontSize(12); doc.text(title, 40, y);
    autoTable(doc, {
      startY: y + 8, head: [cols], body: rows.map(r => cols.map(c => String(r[c] ?? ""))),
      styles: { fontSize: 7, cellPadding: 3, overflow: "linebreak" }, headStyles: { fillColor: [31, 78, 121] },
      margin: { left: 40, right: 40 }
    });
  };
  table("Samples", t.samples, ["Sample code", "Status", "Project / client", "Site", "Collected by", "Collected at", "GPS", "Storage", "Analysts", "Approved by"]);
  table("Results", t.results, ["Sample code", "Parameter", "Unit", "Limit", "R1", "R2", "R3", "Average", "SD", "Flag", "Replicate analysts"]);
  table("Chain of custody", t.custody, ["Sample code", "When", "Who", "Action", "Note"]);
  doc.setFontSize(8);
  doc.text("The full activity log, files list and users are in the Excel and JSON backups.", 40, doc.internal.pageSize.getHeight() - 20);
  return doc.output("arraybuffer");
}
