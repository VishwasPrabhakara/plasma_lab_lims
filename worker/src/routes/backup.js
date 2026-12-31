// Backups (admin only). The whole lab dataset as one readable JSON file:
//   GET  /api/backup            download it now
//   POST /api/exports/run       save a daily/weekly copy into R2 (exports/)
//   GET  /api/exports/:file     download a saved copy (signed URL or admin)
// Password hashes, OTPs and inline photo bytes are never included; photos
// stay in R2 and the archive ZIP export carries them.

import { json, now, httpError } from "../lib/http.js";
import { addAudit, rowToPublicUser } from "../lib/db.js";
import { requireRole } from "../lib/perms.js";

const EXPORT_NAME = /^(daily|weekly)-\d{4}-\d{2}-\d{2}\.json$/;

export async function buildBackup(env, user) {
  const all = sql => env.DB.prepare(sql).all().then(r => r.results || []);
  const [samples, results, files, custody, storage, tests, people, users, audit] = await Promise.all([
    all("SELECT * FROM samples ORDER BY created_at"),
    all("SELECT * FROM sample_results"),
    all("SELECT * FROM sample_files"),
    all("SELECT * FROM chain_of_custody ORDER BY at"),
    all("SELECT * FROM storage_locations"),
    all("SELECT * FROM tests"),
    all("SELECT * FROM people"),
    all("SELECT * FROM users"),
    all("SELECT * FROM audit_log ORDER BY at")
  ]);
  return {
    meta: { app: "Plasma Lab LIMS", generatedAt: now(), generatedBy: user?.name || "scheduled", counts: { samples: samples.length, results: results.length, files: files.length, users: users.length, audit: audit.length } },
    samples, sampleResults: results,
    sampleFiles: files.map(({ data_url, ...f }) => f),   // metadata only; bytes live in R2
    chainOfCustody: custody, storageLocations: storage, tests, people,
    users: users.map(rowToPublicUser),                    // no password hashes
    auditLog: audit
  };
}

export async function tryBackup(request, env, ctx, { path, method, user }) {
  if (method === "GET" && path.join("/") === "api/backup") {
    requireRole(user, "admin");
    const body = JSON.stringify(await buildBackup(env, user), null, 2);
    await addAudit(env, user, "Backup downloaded", "system", "", `${body.length} bytes`);
    return new Response(body, { headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="plasma-lab-backup-${now().slice(0, 10)}.json"`,
      "Cache-Control": "no-store"
    } });
  }

  if (method === "POST" && path.join("/") === "api/exports/run") {
    requireRole(user, "admin");
    if (!env.MEDIA) throw httpError("File storage (R2) is not configured", 500);
    const body = await request.json().catch(() => ({}));
    const period = body.period === "weekly" ? "weekly" : "daily";
    const file = `${period}-${now().slice(0, 10)}.json`;
    await env.MEDIA.put(`exports/${file}`, JSON.stringify(await buildBackup(env, user)), {
      httpMetadata: { contentType: "application/json" }
    });
    await addAudit(env, user, "Export created", "system", "", file);
    return json({ file });
  }

  if (method === "GET" && path[0] === "api" && path[1] === "exports" && path[2] && path.length === 3) {
    if (user) requireRole(user, "admin");          // no user = valid signed URL, ACL checked at signing
    const file = decodeURIComponent(path[2]);
    if (!EXPORT_NAME.test(file) || !env.MEDIA) throw httpError("Export not found", 404);
    const obj = await env.MEDIA.get(`exports/${file}`);
    if (!obj) throw httpError("Export not found", 404);
    return new Response(obj.body, { headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${file}"`,
      "Cache-Control": "no-store"
    } });
  }
  return null;
}

// Saved exports for the Backup page (admin bootstrap).
export async function listExports(env) {
  if (!env.MEDIA) return [];
  const out = await env.MEDIA.list({ prefix: "exports/", limit: 200 });
  return (out.objects || []).map(o => {
    const file = o.key.slice("exports/".length);
    return { file, type: file.split("-")[0], modifiedAt: o.uploaded, size: o.size };
  }).sort((a, b) => String(b.modifiedAt).localeCompare(String(a.modifiedAt)));
}
