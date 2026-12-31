// Permission checks that run inside route handlers. These never read from
// D1 — they take the already-fetched user and sample rows.

import { httpError } from "./http.js";

export function requireRole(user, ...roles) {
  if (!roles.includes(user.role)) throw httpError("Not allowed", 403);
}

export const ROLES = ["admin", "analyst", "collector"];

export function canReadSample(user, sample) {
  if (user.role === "admin") return true;
  if (user.role === "analyst" || user.role === "collector") return sample.active !== false && !sample.archived_at;
  return false;
}

// Field steps (photo + GPS collect, first logging into storage), only while the
// bottle is still in the field phase. If the admin chose collectors for the
// sample (up to 3), only they may do it; otherwise any collector or analyst,
// so the team shares the trips. Custody rows record who actually did it.
export const FIELD_STEPS = ["Bottle Ready", "Sample Collected"];
export function collectorNames(sample) {
  return String(sample?.assigned_collectors ?? sample?.assignedCollectors ?? "")
    .split(",").map(s => s.trim()).filter(Boolean);
}
export function canCollect(user, sample) {
  if (user.role === "admin") return true;
  if (!FIELD_STEPS.includes(sample?.status)) return false;
  const chosen = collectorNames(sample);
  if (chosen.length) return chosen.includes(user.name);
  return user.role === "collector" || user.role === "analyst";
}

// Validate incoming assignedCollectors: trim, dedupe, cap at 3.
export function normalizeCollectors(v) {
  const unique = [...new Set(String(v || "").split(",").map(x => x.trim()).filter(Boolean))];
  if (unique.length > 3) throw httpError("At most 3 collectors can be chosen for a sample", 400);
  return unique.join(", ");
}

// assignedTo may hold two analyst names, comma-separated
// ("Amrutha Shanbhag, Anshika M"). An analyst can work on the sample if
// their name appears in the list — this is the lab's two-person replicate
// flow: 2 replicates by one analyst, 1 by another.
export function assignedNames(sample) {
  return String(sample?.assigned_to || sample?.assignedTo || "")
    .split(",").map(s => s.trim()).filter(Boolean);
}

export function canWorkOnSample(user, sample) {
  if (user.role === "admin") return true;
  if (user.role === "analyst") return assignedNames(sample).includes(user.name);
  return false;
}

// Validate incoming assignedTo string: trim, dedupe, cap at 2 analysts.
export function normalizeAssignedTo(v) {
  const names = String(v || "").split(",").map(x => x.trim()).filter(Boolean);
  const unique = [...new Set(names)];
  if (unique.length > 2) {
    throw httpError("At most 2 analysts can be assigned to a sample", 400);
  }
  return unique.join(", ");
}

// Everyone who produced a sample's results: assigned analysts, whoever saved
// result rows, and per-replicate analysts. Used by the four-eyes approval rule.
export function resultProducers(sample, resultRows) {
  const names = new Set(assignedNames(sample));
  for (const r of resultRows || []) {
    if (r.analyst) names.add(r.analyst);
    try { (JSON.parse(r.replicates || "[]") || []).forEach(x => x?.analyst && names.add(x.analyst)); } catch { /* legacy row */ }
  }
  return names;
}
