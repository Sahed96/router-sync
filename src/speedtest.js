// Internet speed test against Cloudflare's public test endpoints
// (speed.cloudflare.com). Measures the path from this phone, over the
// WiFi it is currently connected to, to the internet.
// onProgress callbacks receive a smoothed live Mbps value for the gauge.
const DOWN_URL = 'https://speed.cloudflare.com/__down';
const UP_URL = 'https://speed.cloudflare.com/__up';

function mbps(bytes, seconds) {
  if (!seconds) return 0;
  return (bytes * 8) / 1e6 / seconds;
}

export async function pingInternet(samples = 5) {
  const times = [];
  for (let i = 0; i < samples; i += 1) {
    const t0 = Date.now();
    try {
      const res = await fetch(`${DOWN_URL}?bytes=0&r=${Math.random()}`);
      await res.arrayBuffer();
      times.push(Date.now() - t0);
    } catch { /* skip failed sample */ }
  }
  if (!times.length) return null;
  return Math.min(...times);
}

export async function testDownload(durationMs = 8000, onProgress) {
  const chunkBytes = 10000000; // 10 MB per request
  let total = 0;
  let ema = 0;
  const t0 = Date.now();
  while (Date.now() - t0 < durationMs) {
    const c0 = Date.now();
    const res = await fetch(`${DOWN_URL}?bytes=${chunkBytes}&r=${Math.random()}`);
    const buf = await res.arrayBuffer();
    const dt = (Date.now() - c0) / 1000;
    total += buf.byteLength;
    if (buf.byteLength === 0) break;
    if (dt > 0 && onProgress) {
      const inst = mbps(buf.byteLength, dt);
      ema = ema ? ema * 0.6 + inst * 0.4 : inst;
      onProgress(ema);
    }
  }
  return mbps(total, (Date.now() - t0) / 1000);
}

export async function testUpload(durationMs = 6000, onProgress) {
  const size = 2000000; // 2 MB per request
  const payload = new Uint8Array(size);
  let total = 0;
  let ema = 0;
  const t0 = Date.now();
  while (Date.now() - t0 < durationMs) {
    const c0 = Date.now();
    const res = await fetch(UP_URL, { method: 'POST', body: payload.buffer });
    await res.arrayBuffer();
    const dt = (Date.now() - c0) / 1000;
    total += size;
    if (dt > 0 && onProgress) {
      const inst = mbps(size, dt);
      ema = ema ? ema * 0.5 + inst * 0.5 : inst;
      onProgress(ema);
    }
  }
  return mbps(total, (Date.now() - t0) / 1000);
}
