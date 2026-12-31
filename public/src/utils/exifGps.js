// Read GPS position and capture time from a JPEG's EXIF block, in the browser,
// before compression (canvas re-encoding drops EXIF). Returns
// { lat, lng, takenAt } with lat/lng as 6-decimal strings, or null.
// shortcut: JPEG only; HEIC/PNG photos fall back to device geolocation.
export async function readExifGps(file) {
  try {
    if (!file || !/jpe?g$/i.test(file.type || file.name || "")) return null;
    return parseExifGps(await file.slice(0, 256 * 1024).arrayBuffer());
  } catch { return null; }
}

export function parseExifGps(buf) {
  const v = new DataView(buf);
  if (v.byteLength < 4 || v.getUint16(0) !== 0xFFD8) return null;
  let p = 2;
  while (p + 4 <= v.byteLength) {
    const marker = v.getUint16(p);
    if ((marker & 0xFF00) !== 0xFF00 || marker === 0xFFDA) return null; // start of scan: no EXIF
    const len = v.getUint16(p + 2);
    if (marker === 0xFFE1 && v.getUint32(p + 4) === 0x45786966) return readTiff(v, p + 10, len - 8);
    p += 2 + len;
  }
  return null;
}

function readTiff(v, t, size) {
  const end = Math.min(v.byteLength, t + size);
  const le = v.getUint16(t) === 0x4949;
  const u16 = o => v.getUint16(t + o, le), u32 = o => v.getUint32(t + o, le);
  const ok = o => o >= 0 && t + o + 2 <= end;
  const entries = ifd => {
    const out = {};
    if (!ok(ifd)) return out;
    const n = u16(ifd);
    for (let i = 0; i < n; i++) {
      const e = ifd + 2 + i * 12;
      if (!ok(e + 10)) break;
      out[u16(e)] = { type: u16(e + 2), count: u32(e + 4), at: e + 8 };
    }
    return out;
  };
  const valOff = en => (en.type === 2 && en.count <= 4) ? en.at : u32(en.at);
  const ascii = en => { let s = "", o = valOff(en); for (let i = 0; i < en.count && ok(o + i); i++) { const c = v.getUint8(t + o + i); if (!c) break; s += String.fromCharCode(c); } return s; };
  const rationals = en => { const o = u32(en.at), r = []; for (let i = 0; i < 3; i++) { if (!ok(o + i * 8 + 6)) return null; const d = u32(o + i * 8 + 4); r.push(d ? u32(o + i * 8) / d : 0); } return r; };

  const ifd0 = entries(u32(4));
  let takenAt = null;
  if (ifd0[0x8769]) {
    const ex = entries(u32(ifd0[0x8769].at));
    const dt = ex[0x9003] && ascii(ex[0x9003]); // "YYYY:MM:DD HH:MM:SS" in the camera's local time
    const m = dt && dt.match(/^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)/);
    if (m) takenAt = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).toISOString();
  }
  if (!ifd0[0x8825]) return null;
  const g = entries(u32(ifd0[0x8825].at));
  if (!g[2] || !g[4]) return null;
  const la = rationals(g[2]), lo = rationals(g[4]);
  if (!la || !lo) return null;
  let lat = la[0] + la[1] / 60 + la[2] / 3600, lng = lo[0] + lo[1] / 60 + lo[2] / 3600;
  if (g[1] && ascii(g[1]).toUpperCase() === "S") lat = -lat;
  if (g[3] && ascii(g[3]).toUpperCase() === "W") lng = -lng;
  if (!lat && !lng) return null; // 0,0 means no fix
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat: lat.toFixed(6), lng: lng.toFixed(6), takenAt };
}
