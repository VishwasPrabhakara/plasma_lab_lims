// Best-effort device position for field collection. A single
// getCurrentPosition often returns a cached or coarse Wi-Fi fix, so watch the
// position for a few seconds with no cache and keep the most accurate reading.
// Resolves { lat, lng, accuracy } (lat/lng 6-decimal strings, accuracy in m) or null.
export function getBestPosition({ maxWaitMs = 12000, goodEnoughM = 20, onUpdate } = {}) {
  return new Promise(resolve => {
    if (!('geolocation' in navigator)) return resolve(null);
    let best = null, done = false;
    const finish = () => {
      if (done) return; done = true;
      navigator.geolocation.clearWatch(id); clearTimeout(timer);
      resolve(best && { lat: best.latitude.toFixed(6), lng: best.longitude.toFixed(6), accuracy: Math.round(best.accuracy) });
    };
    const id = navigator.geolocation.watchPosition(
      pos => {
        if (!best || pos.coords.accuracy < best.accuracy) best = pos.coords;
        onUpdate?.(Math.round(best.accuracy));
        if (best.accuracy <= goodEnoughM) finish();
      },
      () => { if (!best) finish(); }, // denied/unavailable: stop now; otherwise keep the best so far
      { enableHighAccuracy: true, maximumAge: 0, timeout: maxWaitMs }
    );
    const timer = setTimeout(finish, maxWaitMs);
  });
}
