// Place name ("Mugalur, Bengaluru Urban, Karnataka") from GPS, used to fill a
// blank sampling site. OpenStreetMap Nominatim: free, needs an identifying
// User-Agent and at most ~1 request/second, which a lab's collections never hit.
// Returns "" on any failure so collection never blocks on the lookup.
export async function placeNameFromGps(lat, lng) {
  const la = Number(lat), lo = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) return "";
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=14&addressdetails=1&lat=${la}&lon=${lo}`;
    const r = await fetch(url, {
      headers: { "User-Agent": "PlasmaLabLIMS/1.0 (IISc CST lab sample tracking)", "Accept-Language": "en" },
      signal: AbortSignal.timeout(4000)
    });
    if (!r.ok) return "";
    const a = (await r.json())?.address || {};
    const parts = [a.village || a.hamlet || a.suburb || a.town || a.city || a.neighbourhood, a.state_district || a.county, a.state];
    return [...new Set(parts.filter(Boolean))].join(", ").slice(0, 120);
  } catch { return ""; }
}
