import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createBeaconLabServer } from "../src/server.js";

async function startTestServer(rateLimitPerMinute = 1_000, metricsToken?: string) {
  let current = new Date("2026-12-11T00:00:00.000Z");
  const { server, db } = createBeaconLabServer({
    dbPath: ":memory:",
    now: () => current,
    rateLimitPerMinute,
    metricsToken,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    advanceMinutes(minutes: number) {
      current = new Date(current.getTime() + minutes * 60_000);
    },
    async close() {
      server.close();
      await once(server, "close");
      db.close();
    },
  };
}

async function jsonRequest(
  baseUrl: string,
  path: string,
  options: RequestInit = {},
): Promise<{ status: number; body: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers ?? {}) },
  });
  return { status: response.status, body: await response.json() };
}

test("privacy flow: register, update, coarse share, expiry, and revocation", async () => {
  const app = await startTestServer();
  try {
    const health = await jsonRequest(app.baseUrl, "/health");
    assert.equal(health.status, 200);
    assert.equal(health.body.status, "ok");

    const registered = await jsonRequest(app.baseUrl, "/api/devices", {
      method: "POST",
      body: JSON.stringify({ ownerId: "ashutosh", name: "Travel phone" }),
    });
    assert.equal(registered.status, 201);
    assert.equal(typeof registered.body.apiKey, "string");
    const deviceId = registered.body.id as string;
    const ownerHeaders = { "x-api-key": registered.body.apiKey as string };

    const deniedUpdate = await jsonRequest(app.baseUrl, `/api/devices/${deviceId}/location`, {
      method: "POST",
      headers: { "x-api-key": "wrong" },
      body: JSON.stringify({ latitude: 12.971598, longitude: 77.594566 }),
    });
    assert.equal(deniedUpdate.status, 401);

    const update = await jsonRequest(app.baseUrl, `/api/devices/${deviceId}/location`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        latitude: 12.971598,
        longitude: 77.594566,
        accuracyMeters: 8,
        recordedAt: "2026-12-11T00:00:00.000Z",
      }),
    });
    assert.equal(update.status, 202);

    const stale = await jsonRequest(app.baseUrl, `/api/devices/${deviceId}/location`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        latitude: 12.98,
        longitude: 77.6,
        recordedAt: "2026-12-10T23:59:59.000Z",
      }),
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, "stale_location");

    const unshared = await jsonRequest(
      app.baseUrl,
      `/api/devices/${deviceId}/location?viewerId=family`,
    );
    assert.equal(unshared.status, 403);

    const share = await jsonRequest(app.baseUrl, `/api/devices/${deviceId}/shares`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ viewerId: "family", precision: "coarse", expiresInMinutes: 30 }),
    });
    assert.equal(share.status, 201);

    const noToken = await jsonRequest(app.baseUrl, `/api/devices/${deviceId}/location?viewerId=family`);
    assert.equal(noToken.status, 403);
    const shared = await jsonRequest(
      app.baseUrl,
      `/api/devices/${deviceId}/location?viewerId=family`,
      { headers: { "x-share-token": share.body.shareToken } },
    );
    assert.equal(shared.status, 200);
    assert.equal(shared.body.latitude, 12.97);
    assert.equal(shared.body.longitude, 77.59);
    assert.equal(shared.body.precisionApplied, "coarse");
    assert.equal(shared.body.accuracyMeters, 1000);
    assert.equal(shared.body.recordedAt, "2026-12-11T00:00:00.000Z");

    const ownerView = await jsonRequest(app.baseUrl, `/api/devices/${deviceId}/location`, {
      headers: ownerHeaders,
    });
    assert.equal(ownerView.body.latitude, 12.971598);
    assert.equal(ownerView.body.precisionApplied, "exact");

    app.advanceMinutes(31);
    const expired = await jsonRequest(
      app.baseUrl,
      `/api/devices/${deviceId}/location?viewerId=family`,
      { headers: { "x-share-token": share.body.shareToken } },
    );
    assert.equal(expired.status, 403);

    const secondShare = await jsonRequest(app.baseUrl, `/api/devices/${deviceId}/shares`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ viewerId: "friend", precision: "exact", expiresInMinutes: 60 }),
    });
    const revoked = await jsonRequest(
      app.baseUrl,
      `/api/devices/${deviceId}/shares/${secondShare.body.id}`,
      { method: "DELETE", headers: ownerHeaders },
    );
    assert.equal(revoked.status, 200);
    const afterRevoke = await jsonRequest(
      app.baseUrl,
      `/api/devices/${deviceId}/location?viewerId=friend`,
      { headers: { "x-share-token": secondShare.body.shareToken } },
    );
    assert.equal(afterRevoke.status, 403);
  } finally {
    await app.close();
  }
});

test("validation and not-found contracts stay stable", async () => {
  const app = await startTestServer();
  try {
    const missing = await jsonRequest(app.baseUrl, "/api/devices/not-real/location");
    assert.equal(missing.status, 403);
    assert.deepEqual(missing.body, { error: "location_not_shared" });

    const invalidDevice = await jsonRequest(app.baseUrl, "/api/devices", {
      method: "POST",
      body: JSON.stringify({ ownerId: "", name: "" }),
    });
    assert.equal(invalidDevice.status, 400);

    const registered = await jsonRequest(app.baseUrl, "/api/devices", {
      method: "POST",
      body: JSON.stringify({ ownerId: "owner", name: "Phone" }),
    });
    const invalidLocation = await jsonRequest(
      app.baseUrl,
      `/api/devices/${registered.body.id}/location`,
      {
        method: "POST",
        headers: { "x-api-key": registered.body.apiKey },
        body: JSON.stringify({ latitude: 100, longitude: 77 }),
      },
    );
    assert.equal(invalidLocation.status, 400);
    assert.match(invalidLocation.body.error, /latitude/);
  } finally {
    await app.close();
  }
});

test("revoking the newest share does not fall back to an older share", async () => {
  const app = await startTestServer();
  try {
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o", name: "P" }) });
    const h = { "x-api-key": reg.body.apiKey };
    await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location`, { method: "POST", headers: h, body: JSON.stringify({ latitude: 12.97, longitude: 77.59 }) });
    await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/shares`, { method: "POST", headers: h, body: JSON.stringify({ viewerId: "v", precision: "exact", expiresInMinutes: 60 }) });
    const newer = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/shares`, { method: "POST", headers: h, body: JSON.stringify({ viewerId: "v", precision: "coarse", expiresInMinutes: 60 }) });
    const before = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location?viewerId=v`, { headers: { "x-share-token": newer.body.shareToken } });
    assert.equal(before.body.precisionApplied, "coarse");
    await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/shares/${newer.body.id}`, { method: "DELETE", headers: h });
    const after = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location?viewerId=v`, { headers: { "x-share-token": newer.body.shareToken } });
    assert.equal(after.status, 403);
  } finally { await app.close(); }
});

test("rate limited responses carry retry headers", async () => {
  const app = await startTestServer(2);
  try {
    await fetch(`${app.baseUrl}/metrics`);
    await fetch(`${app.baseUrl}/metrics`);
    const limited = await fetch(`${app.baseUrl}/metrics`);
    assert.equal((await fetch(`${app.baseUrl}/health`)).status, 200);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("x-ratelimit-limit"), "2");
    assert.equal(limited.headers.get("x-ratelimit-remaining"), "0");
    assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  } finally { await app.close(); }
});

test("metrics require the configured token", async () => {
  const app = await startTestServer(1_000, "s3cret");
  try {
    assert.equal((await jsonRequest(app.baseUrl, "/metrics")).status, 401);
    const ok = await jsonRequest(app.baseUrl, "/metrics", { headers: { "x-metrics-token": "s3cret" } });
    assert.equal(ok.status, 200);
    assert.equal(typeof ok.body.requests, "number");
  } finally { await app.close(); }
});

test("api key rotation invalidates the old key", async () => {
  const app = await startTestServer();
  try {
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o", name: "P" }) });
    const rotated = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/api-key/rotate`, { method: "POST", headers: { "x-api-key": reg.body.apiKey } });
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.body.apiKey, reg.body.apiKey);
    const oldKey = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location`, { method: "POST", headers: { "x-api-key": reg.body.apiKey }, body: JSON.stringify({ latitude: 1, longitude: 2 }) });
    assert.equal(oldKey.status, 401);
    const newKey = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location`, { method: "POST", headers: { "x-api-key": rotated.body.apiKey }, body: JSON.stringify({ latitude: 1, longitude: 2 }) });
    assert.equal(newKey.status, 202);
  } finally { await app.close(); }
});

test("owner can rename a device, others cannot", async () => {
  const app = await startTestServer();
  try {
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o", name: "Old" }) });
    const denied = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}`, { method: "PATCH", headers: { "x-api-key": "wrong" }, body: JSON.stringify({ name: "New" }) });
    assert.equal(denied.status, 401);
    const renamed = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}`, { method: "PATCH", headers: { "x-api-key": reg.body.apiKey }, body: JSON.stringify({ name: "  New name  " }) });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.name, "New name");
  } finally { await app.close(); }
});

test("owner can list shares with active flags", async () => {
  const app = await startTestServer();
  try {
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o", name: "P" }) });
    const h = { "x-api-key": reg.body.apiKey };
    await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/shares`, { method: "POST", headers: h, body: JSON.stringify({ viewerId: "a", expiresInMinutes: 30 }) });
    const list = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/shares`, { headers: h });
    assert.equal(list.status, 200);
    assert.equal(list.body.shares.length, 1);
    assert.equal(list.body.shares[0].active, true);
    assert.equal((await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/shares`)).status, 401);
  } finally { await app.close(); }
});

test("deleting a device removes its location and shares", async () => {
  const app = await startTestServer();
  try {
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o", name: "P" }) });
    const h = { "x-api-key": reg.body.apiKey };
    await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location`, { method: "POST", headers: h, body: JSON.stringify({ latitude: 1, longitude: 2 }) });
    await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/shares`, { method: "POST", headers: h, body: JSON.stringify({ viewerId: "v" }) });
    assert.equal((await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}`, { method: "DELETE", headers: h })).status, 200);
    assert.equal((await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location?viewerId=v`)).status, 403);
  } finally { await app.close(); }
});

test("owner export contains device data but no key material", async () => {
  const app = await startTestServer();
  try {
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o", name: "P" }) });
    const h = { "x-api-key": reg.body.apiKey };
    await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location`, { method: "POST", headers: h, body: JSON.stringify({ latitude: 1, longitude: 2 }) });
    const exported = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/export`, { headers: h });
    assert.equal(exported.status, 200);
    assert.equal(exported.body.location.latitude, 1);
    assert.equal(JSON.stringify(exported.body).includes("api_key"), false);
    assert.equal((await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/export`)).status, 401);
  } finally { await app.close(); }
});

test("owner can delete the stored location", async () => {
  const app = await startTestServer();
  try {
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o", name: "P" }) });
    const h = { "x-api-key": reg.body.apiKey };
    await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location`, { method: "POST", headers: h, body: JSON.stringify({ latitude: 1, longitude: 2 }) });
    const deleted = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location`, { method: "DELETE", headers: h });
    assert.deepEqual(deleted.body, { deleted: true });
    assert.equal((await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location`, { headers: h })).status, 404);
  } finally { await app.close(); }
});

test("owner can read the audit trail with a limit", async () => {
  const app = await startTestServer();
  try {
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o", name: "P" }) });
    const h = { "x-api-key": reg.body.apiKey };
    await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location`, { method: "POST", headers: h, body: JSON.stringify({ latitude: 1, longitude: 2 }) });
    const audit = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/audit?limit=1`, { headers: h });
    assert.equal(audit.status, 200);
    assert.equal(audit.body.events.length, 1);
    assert.equal(audit.body.events[0].eventType, "location_updated");
  } finally { await app.close(); }
});

test("responses carry a request id and echo a valid incoming one", async () => {
  const app = await startTestServer();
  try {
    const generated = await fetch(`${app.baseUrl}/health`);
    assert.ok((generated.headers.get("x-request-id") ?? "").length > 0);
    const echoed = await fetch(`${app.baseUrl}/health`, { headers: { "x-request-id": "trace-123" } });
    assert.equal(echoed.headers.get("x-request-id"), "trace-123");
    const invalid = await fetch(`${app.baseUrl}/health`, { headers: { "x-request-id": "bad id with spaces" } });
    assert.notEqual(invalid.headers.get("x-request-id"), "bad id with spaces");
  } finally { await app.close(); }
});

test("JSON and HTML responses carry security headers", async () => {
  const app = await startTestServer();
  try {
    for (const path of ["/health", "/"]) {
      const res = await fetch(`${app.baseUrl}${path}`);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
      assert.equal(res.headers.get("x-frame-options"), "DENY");
      await res.text();
    }
  } finally { await app.close(); }
});

test("non-JSON request bodies are rejected with 415", async () => {
  const app = await startTestServer();
  try {
    const res = await fetch(`${app.baseUrl}/api/devices`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "ownerId=o",
    });
    assert.equal(res.status, 415);
    assert.deepEqual(await res.json(), { error: "unsupported_media_type" });
  } finally { await app.close(); }
});

test("known paths with wrong methods return 405 and Allow", async () => {
  const app = await startTestServer();
  try {
    const res = await fetch(`${app.baseUrl}/health`, { method: "POST" });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "GET");
    assert.equal((await jsonRequest(app.baseUrl, "/nope")).status, 404);
  } finally { await app.close(); }
});

test("geofence evaluation reports inside and distance", async () => {
  const app = await startTestServer();
  try {
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o", name: "P" }) });
    const h = { "x-api-key": reg.body.apiKey };
    await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location`, { method: "POST", headers: h, body: JSON.stringify({ latitude: 12.9716, longitude: 77.5946 }) });
    const inside = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/geofence/evaluate`, { method: "POST", headers: h, body: JSON.stringify({ latitude: 12.972, longitude: 77.595, radiusMeters: 500 }) });
    assert.equal(inside.body.inside, true);
    const outside = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/geofence/evaluate`, { method: "POST", headers: h, body: JSON.stringify({ latitude: 13.0827, longitude: 80.2707, radiusMeters: 500 }) });
    assert.equal(outside.body.inside, false);
  } finally { await app.close(); }
});

test("owner and viewer IDs reject spaces and control characters", async () => {
  const app = await startTestServer();
  try {
    const bad = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "bad id", name: "P" }) });
    assert.equal(bad.status, 400);
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "good-id_1", name: "P" }) });
    assert.equal(reg.status, 201);
    const badShare = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/shares`, { method: "POST", headers: { "x-api-key": reg.body.apiKey }, body: JSON.stringify({ viewerId: "bad viewer" }) });
    assert.equal(badShare.status, 400);
  } finally { await app.close(); }
});

test("exact shares are capped at 24 hours, coarse are not", async () => {
  const app = await startTestServer();
  try {
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o", name: "P" }) });
    const h = { "x-api-key": reg.body.apiKey };
    const exact = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/shares`, { method: "POST", headers: h, body: JSON.stringify({ viewerId: "v", precision: "exact", expiresInMinutes: 1441 }) });
    assert.equal(exact.status, 400);
    const coarse = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/shares`, { method: "POST", headers: h, body: JSON.stringify({ viewerId: "v", precision: "coarse", expiresInMinutes: 10080 }) });
    assert.equal(coarse.status, 201);
  } finally { await app.close(); }
});

test("owner can read location history newest first", async () => {
  const app = await startTestServer();
  try {
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o", name: "P" }) });
    const h = { "x-api-key": reg.body.apiKey };
    await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location`, { method: "POST", headers: h, body: JSON.stringify({ latitude: 1, longitude: 2, recordedAt: "2026-12-10T23:59:00.000Z" }) });
    await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location`, { method: "POST", headers: h, body: JSON.stringify({ latitude: 3, longitude: 4, recordedAt: "2026-12-11T00:00:00.000Z" }) });
    const history = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location/history`, { headers: h });
    assert.equal(history.body.history.length, 2);
    assert.equal(history.body.history[0].latitude, 3);
    assert.equal((await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location/history`)).status, 401);
  } finally { await app.close(); }
});

test("openapi document lists the main routes", async () => {
  const app = await startTestServer();
  try {
    const doc = await jsonRequest(app.baseUrl, "/openapi.json");
    assert.equal(doc.status, 200);
    assert.equal(doc.body.openapi, "3.1.0");
    assert.ok(doc.body.paths["/api/devices/{id}/location"]);
    assert.ok(doc.body.paths["/api/devices/{id}/shares"]);
  } finally { await app.close(); }
});

test("web UI call helper keeps content-type when caller passes headers", async () => {
  const app = await startTestServer();
  try {
    const page = await fetch(`${app.baseUrl}/`);
    const html = await page.text();
    assert.ok(html.includes("signal: AbortSignal.timeout(15000), headers: { 'content-type': 'application/json', ...(options.headers || {}) }"));
    assert.ok(!html.includes("...(options.headers || {}) }, ...options"));
  } finally { await app.close(); }
});

test("deleting location also purges history, export is complete and camelCase", async () => {
  const app = await startTestServer();
  try {
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o", name: "P" }) });
    const h = { "x-api-key": reg.body.apiKey };
    await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location`, { method: "POST", headers: h, body: JSON.stringify({ latitude: 1, longitude: 2 }) });
    const exported = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/export`, { headers: h });
    assert.equal(exported.body.location.accuracyMeters, 10);
    assert.equal(exported.body.history.length, 1);
    assert.ok(exported.body.auditEvents.length >= 1);
    assert.equal(JSON.stringify(exported.body).includes("accuracy_meters"), false);
    const deleted = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location`, { method: "DELETE", headers: h });
    assert.equal(deleted.body.deleted, true);
    const history = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location/history`, { headers: h });
    assert.equal(history.body.history.length, 0);
  } finally { await app.close(); }
});

test("strict validation rejects unknown fields, null defaults and loose content types", async () => {
  const app = await startTestServer();
  try {
    assert.equal((await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o", name: "P", admin: true }) })).status, 400);
    assert.equal((await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify([1]) })).status, 400);
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o", name: "P" }) });
    const h = { "x-api-key": reg.body.apiKey };
    assert.equal((await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location`, { method: "POST", headers: h, body: JSON.stringify({ latitude: 1, longitude: 2, accuracyMeters: null }) })).status, 400);
    assert.equal((await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location`, { method: "POST", headers: h, body: JSON.stringify({ latitude: 1, longitude: 2, recordedAt: "Dec 11 2026" }) })).status, 400);
    assert.equal((await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/shares`, { method: "POST", headers: h, body: JSON.stringify({ viewerId: "v", precision: null }) })).status, 400);
    const loose = await fetch(`${app.baseUrl}/api/devices/${reg.body.id}/location`, { method: "POST", headers: { ...h, "content-type": "application/json-evil" }, body: JSON.stringify({ latitude: 1, longitude: 2 }) });
    assert.equal(loose.status, 415);
  } finally { await app.close(); }
});

test("wrong methods on known routes return 405 with exact Allow", async () => {
  const app = await startTestServer();
  try {
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o", name: "P" }) });
    for (const [path, method, allow] of [
      [`/api/devices/${reg.body.id}/location/history`, "POST", "GET"],
      [`/api/devices/${reg.body.id}/geofence/evaluate`, "GET", "POST"],
      [`/api/devices/${reg.body.id}/export`, "POST", "GET"],
      [`/api/devices/${reg.body.id}/api-key/rotate`, "GET", "POST"],
      ["/openapi.json", "DELETE", "GET"],
    ] as const) {
      const res = await fetch(`${app.baseUrl}${path}`, { method });
      assert.equal(res.status, 405, path);
      assert.equal(res.headers.get("allow"), allow, path);
    }
  } finally { await app.close(); }
});

test("denied traffic cannot evict genuine audit history and actor comes from the credential", async () => {
  const app = await startTestServer(100_000);
  try {
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o1", name: "Phone" }) });
    const h = { "x-api-key": reg.body.apiKey as string };
    await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location`, { method: "POST", headers: h, body: JSON.stringify({ latitude: 1, longitude: 2 }) });
    for (let i = 0; i < 150; i += 1) {
      await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location?viewerId=attacker${i}`, { headers: { "x-share-token": "wrong" } });
    }
    await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/export`, { headers: { "x-api-key": "wrong" } });
    const own = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location?viewerId=spoofedViewer`, { headers: h });
    assert.equal(own.status, 200);
    const exported = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/export`, { headers: h });
    const types = exported.body.auditEvents.map((e: any) => e.eventType);
    assert.ok(types.includes("device_registered"));
    assert.ok(types.includes("location_updated"));
    assert.ok(types.includes("owner_auth_denied"));
    assert.equal(types[0], "data_exported");
    const read = exported.body.auditEvents.find((e: any) => e.eventType === "location_read");
    assert.equal(read.actorId, "o1");
    const denied = exported.body.auditEvents.filter((e: any) => e.eventType.endsWith("_denied"));
    assert.ok(denied.length <= 100);
  } finally { await app.close(); }
});

test("share lifecycle: supersede, location delete and key rotation revoke tokens", async () => {
  const app = await startTestServer();
  try {
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o1", name: "Phone" }) });
    const h = { "x-api-key": reg.body.apiKey as string };
    const id = reg.body.id as string;
    await jsonRequest(app.baseUrl, `/api/devices/${id}/location`, { method: "POST", headers: h, body: JSON.stringify({ latitude: 1, longitude: 2 }) });
    const first = await jsonRequest(app.baseUrl, `/api/devices/${id}/shares`, { method: "POST", headers: h, body: JSON.stringify({ viewerId: "fam", precision: "coarse", expiresInMinutes: 10080 }) });
    const second = await jsonRequest(app.baseUrl, `/api/devices/${id}/shares`, { method: "POST", headers: h, body: JSON.stringify({ viewerId: "fam", precision: "exact", expiresInMinutes: 60 }) });
    const list = await jsonRequest(app.baseUrl, `/api/devices/${id}/shares`, { headers: h });
    assert.equal(list.body.shares.find((s: any) => s.id === first.body.id).active, false);
    assert.equal(list.body.shares.find((s: any) => s.id === second.body.id).active, true);
    await jsonRequest(app.baseUrl, `/api/devices/${id}/location`, { method: "DELETE", headers: h });
    app.advanceMinutes(2);
    await jsonRequest(app.baseUrl, `/api/devices/${id}/location`, { method: "POST", headers: h, body: JSON.stringify({ latitude: 3, longitude: 4 }) });
    const revived = await jsonRequest(app.baseUrl, `/api/devices/${id}/location?viewerId=fam`, { headers: { "x-share-token": second.body.shareToken } });
    assert.equal(revived.status, 403);
    const third = await jsonRequest(app.baseUrl, `/api/devices/${id}/shares`, { method: "POST", headers: h, body: JSON.stringify({ viewerId: "fam", precision: "exact", expiresInMinutes: 60 }) });
    await jsonRequest(app.baseUrl, `/api/devices/${id}/api-key/rotate`, { method: "POST", headers: h });
    const afterRotate = await jsonRequest(app.baseUrl, `/api/devices/${id}/location?viewerId=fam`, { headers: { "x-share-token": third.body.shareToken } });
    assert.equal(afterRotate.status, 403);
  } finally { await app.close(); }
});

test("device existence is not confirmable before authentication", async () => {
  const app = await startTestServer();
  try {
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o1", name: "Phone" }) });
    for (const path of ["export", "audit", "shares", "location/history"]) {
      const real = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/${path}`);
      const fake = await jsonRequest(app.baseUrl, `/api/devices/00000000-0000-4000-8000-000000000000/${path}`);
      assert.equal(real.status, fake.status, path);
      assert.deepEqual(real.body, fake.body, path);
    }
  } finally { await app.close(); }
});

test("strict calendar dates, control characters, pagination and future lockout", async () => {
  const app = await startTestServer();
  try {
    const badName = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o1", name: "a\u0000b" }) });
    assert.equal(badName.status, 400);
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o1", name: "Phone" }) });
    const h = { "x-api-key": reg.body.apiKey as string };
    const id = reg.body.id as string;
    const badDate = await jsonRequest(app.baseUrl, `/api/devices/${id}/location`, { method: "POST", headers: h, body: JSON.stringify({ latitude: 1, longitude: 2, recordedAt: "2026-12-11T24:00:00Z" }) });
    assert.equal(badDate.status, 400);
    const future = await jsonRequest(app.baseUrl, `/api/devices/${id}/location`, { method: "POST", headers: h, body: JSON.stringify({ latitude: 1, longitude: 2, recordedAt: "2026-12-11T00:05:00.000Z" }) });
    assert.equal(future.status, 202);
    const present = await jsonRequest(app.baseUrl, `/api/devices/${id}/location`, { method: "POST", headers: h, body: JSON.stringify({ latitude: 3, longitude: 4, recordedAt: "2026-12-11T00:00:00.000Z" }) });
    assert.equal(present.status, 202);
    const page = await jsonRequest(app.baseUrl, `/api/devices/${id}/location/history?limit=1&offset=1`, { headers: h });
    assert.equal(page.body.history.length, 1);
    assert.equal(page.body.total, 2);
    assert.equal(page.body.truncated, false);
    const auditPage = await jsonRequest(app.baseUrl, `/api/devices/${id}/audit?limit=1`, { headers: h });
    assert.equal(auditPage.body.truncated, true);
    assert.ok(auditPage.body.total > 1);
  } finally { await app.close(); }
});

test("slow share creation cannot outlive key rotation", async () => {
  const app = await startTestServer();
  try {
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o1", name: "Phone" }) });
    const h = { "x-api-key": reg.body.apiKey as string };
    await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/location`, { method: "POST", headers: h, body: JSON.stringify({ latitude: 1, longitude: 2 }) });
    const body = JSON.stringify({ viewerId: "fam", precision: "exact", expiresInMinutes: 60 });
    const url = new URL(`${app.baseUrl}/api/devices/${reg.body.id}/shares`);
    const { request } = await import("node:http");
    const slow = new Promise<{ status: number }>((resolve, reject) => {
      const req = request({ hostname: url.hostname, port: url.port, path: url.pathname, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), "x-api-key": reg.body.apiKey } }, (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
      });
      req.on("error", reject);
      req.write(body.slice(0, 10));
      setTimeout(() => {
        void jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/api-key/rotate`, { method: "POST", headers: h })
          .then(() => req.end(body.slice(10)));
      }, 50);
    });
    assert.equal((await slow).status, 401);
  } finally { await app.close(); }
});

test("duplicate keys, format characters and lenient pagination are rejected", async () => {
  const app = await startTestServer();
  try {
    const dup = await fetch(`${app.baseUrl}/api/devices`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"ownerId":"a","ownerId":"b","name":"x"}' });
    assert.equal(dup.status, 400);
    const bidi = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o1", name: "a\u202egnp.exe" }) });
    assert.equal(bidi.status, 400);
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o1", name: "Phone" }) });
    const h = { "x-api-key": reg.body.apiKey as string };
    assert.equal((await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/audit?limit=`, { headers: h })).status, 400);
    assert.equal((await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/audit?limit=0x10`, { headers: h })).status, 400);
    assert.equal((await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/audit?limit=5`, { headers: h })).status, 200);
    const head = await fetch(`${app.baseUrl}/health`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    const emptyText = await fetch(`${app.baseUrl}/api/devices`, { method: "POST", headers: { "content-type": "text/plain" }, body: "" });
    assert.equal(emptyText.status, 415);
  } finally { await app.close(); }
});

test("share list shows which share is effective for each viewer", async () => {
  const app = await startTestServer();
  try {
    const reg = await jsonRequest(app.baseUrl, "/api/devices", { method: "POST", body: JSON.stringify({ ownerId: "o", name: "P" }) });
    const h = { "x-api-key": reg.body.apiKey };
    const exact = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/shares`, { method: "POST", headers: h, body: JSON.stringify({ viewerId: "v", precision: "exact", expiresInMinutes: 60 }) });
    // Same injected timestamp: the later creation still governs.
    const coarse = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/shares`, { method: "POST", headers: h, body: JSON.stringify({ viewerId: "v", precision: "coarse", expiresInMinutes: 30 }) });
    const other = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/shares`, { method: "POST", headers: h, body: JSON.stringify({ viewerId: "w", precision: "exact", expiresInMinutes: 60 }) });

    let list = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/shares`, { headers: h });
    const byId = (id: string) => list.body.shares.find((s: any) => s.id === id);
    assert.equal(byId(coarse.body.id).effective, true);
    assert.equal(byId(coarse.body.id).precision, "coarse");
    assert.equal(byId(exact.body.id).effective, false);
    assert.equal(byId(other.body.id).effective, true);

    // Revoking the effective share leaves the viewer with nothing. The
    // older exact share must not become effective again.
    await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/shares/${coarse.body.id}`, { method: "DELETE", headers: h });
    list = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/shares`, { headers: h });
    assert.equal(byId(coarse.body.id).effective, false);
    assert.equal(byId(exact.body.id).effective, false);
    assert.equal(byId(other.body.id).effective, true);

    // An expired share is never effective.
    app.advanceMinutes(61);
    list = await jsonRequest(app.baseUrl, `/api/devices/${reg.body.id}/shares`, { headers: h });
    assert.equal(byId(other.body.id).effective, false);
    assert.equal(byId(other.body.id).active, false);
  } finally { await app.close(); }
});

test("changing device ids in the path does not reset the rate limit", async () => {
  const app = await startTestServer(2);
  try {
    assert.notEqual((await fetch(`${app.baseUrl}/api/devices/aaa/location`)).status, 429);
    assert.notEqual((await fetch(`${app.baseUrl}/api/devices/bbb/location`)).status, 429);
    assert.equal((await fetch(`${app.baseUrl}/api/devices/ccc/location`)).status, 429);
  } finally { await app.close(); }
});

test("registration is limited more strictly than normal requests", async () => {
  const app = await startTestServer();
  try {
    let lastStatus = 0;
    let lastLimit: string | null = null;
    for (let i = 0; i < 21; i += 1) {
      const response = await fetch(`${app.baseUrl}/api/devices`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ownerId: `owner-${i}`, name: "Phone" }),
      });
      lastStatus = response.status;
      lastLimit = response.headers.get("x-ratelimit-limit");
      await response.text();
      if (i < 20) assert.equal(lastStatus, 201);
    }
    assert.equal(lastStatus, 429);
    assert.equal(lastLimit, "20");
  } finally { await app.close(); }
});
