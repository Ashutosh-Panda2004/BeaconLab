const baseUrl = process.env.BASE_URL ?? "http://127.0.0.1:3000";
const workers = Number(process.env.WORKERS ?? 20);
const updatesPerWorker = Number(process.env.UPDATES_PER_WORKER ?? 5);
if (!Number.isInteger(workers) || workers < 1 || workers > 200 || !Number.isInteger(updatesPerWorker) || updatesPerWorker < 1 || updatesPerWorker > 100) {
  console.error("WORKERS must be 1-200 and UPDATES_PER_WORKER 1-100");
  process.exit(1);
}
const latencies = [];

async function request(path, options = {}) {
  const started = performance.now();
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers ?? {}) },
  });
  latencies.push(performance.now() - started);
  const body = await response.json();
  if (!response.ok) {
    throw new Error(`${path} failed with ${response.status}: ${JSON.stringify(body)}`);
  }
  return body;
}

async function worker(id) {
  const device = await request("/api/devices", {
    method: "POST",
    body: JSON.stringify({ ownerId: `load-${id}`, name: `Load device ${id}` }),
  });
  for (let update = 0; update < updatesPerWorker; update += 1) {
    await request(`/api/devices/${device.id}/location`, {
      method: "POST",
      headers: { "x-api-key": device.apiKey },
      body: JSON.stringify({
        latitude: 12.97 + update / 100_000,
        longitude: 77.59 + update / 100_000,
        accuracyMeters: 10,
        recordedAt: new Date(Date.now() + update * 1_000).toISOString(),
      }),
    });
    await request(`/api/devices/${device.id}/location`, {
      headers: { "x-api-key": device.apiKey },
    });
  }
}

await Promise.all(Array.from({ length: workers }, (_, id) => worker(id)));
latencies.sort((a, b) => a - b);
const percentile = (value) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * value))];
console.log(JSON.stringify({
  workers,
  updatesPerWorker,
  requests: latencies.length,
  p50Ms: Number(percentile(0.5).toFixed(2)),
  p95Ms: Number(percentile(0.95).toFixed(2)),
  maxMs: Number(latencies.at(-1).toFixed(2)),
}, null, 2));
