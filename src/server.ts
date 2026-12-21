import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";
import { chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  apiKeyMatches,
  applyPrecision,
  coarseAccuracyMeters,
  coarseTimestamp,
  distanceMeters,
  hashApiKey,
  isShareActive,
  locationFreshness,
  parseLocationInput,
  type Precision,
} from "./domain.js";

export interface BeaconLabOptions {
  dbPath?: string;
  now?: () => Date;
  rateLimitPerMinute?: number;
  metricsToken?: string;
}

interface DeviceRow {
  id: string;
  owner_id: string;
  name: string;
  api_key_hash: string;
  created_at: string;
  shares_invalidated_at: string | null;
}

interface LocationRow {
  device_id: string;
  latitude: number;
  longitude: number;
  accuracy_meters: number;
  recorded_at: string;
}

interface ShareRow {
  id: string;
  device_id: string;
  viewer_id: string;
  precision: Precision;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
  token_hash: string | null;
}

const MAX_BODY_BYTES = 64 * 1024;

function sendJson(response: ServerResponse, status: number, body: unknown, extraHeaders: Record<string,string> = {}): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "cross-origin-resource-policy": "same-origin",
    ...extraHeaders,
  });
  response.end(payload);
}

function hasDuplicateTopLevelKeys(text: string): boolean {
  const seen = new Set<string>();
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      let raw = "";
      while (j < text.length && text[j] !== '"') {
        if (text[j] === "\\") { raw += text[j] + (text[j + 1] ?? ""); j += 2; }
        else { raw += text[j]; j += 1; }
      }
      if (depth === 1) {
        let k = j + 1;
        while (k < text.length && /\s/.test(text[k])) k += 1;
        if (text[k] === ":") {
          let key: string;
          try { key = JSON.parse('"' + raw + '"') as string; } catch { key = raw; }
          if (seen.has(key)) return true;
          seen.add(key);
        }
      }
      i = j + 1;
      continue;
    }
    if (ch === "{" || ch === "[") depth += 1;
    if (ch === "}" || ch === "]") depth -= 1;
    i += 1;
  }
  return false;
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const contentType = request.headers["content-type"] ?? "";
  const [mediaType, ...params] = contentType.split(";").map((part) => part.trim().toLowerCase());
  const charsetParams = params.filter((part) => part.startsWith("charset="));
  const charset = charsetParams[0]?.slice("charset=".length).replace(/^"|"$/g, "");
  if (charsetParams.length > 1 || params.some((part) => part !== "" && !part.startsWith("charset="))) {
    throw new Error("unsupported media type");
  }
  const encoding = request.headers["content-encoding"]?.trim().toLowerCase();
  if (mediaType !== "application/json" || (charset !== undefined && charset !== "utf-8" && charset !== "utf8") ||
      (encoding !== undefined && encoding !== "identity")) {
    throw new Error("unsupported media type");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new Error("request body too large");
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) {
    return {};
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (hasDuplicateTopLevelKeys(text)) {
    throw new Error("JSON object body is required");
  }
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("JSON object body is required");
  }
  return parsed;
}

function requiredId(body: Record<string, unknown>, field: string): string | null {
  const value = requiredString(body, field);
  return value && /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/.test(value) ? value : null;
}

function requiredString(body: Record<string, unknown>, field: string): string | null {
  const value = body[field];
  if (typeof value !== "string") return null;
  const normalized = value.normalize("NFC");
  const hasLoneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(normalized);
  return normalized.trim().length > 0 && normalized.trim().length <= 120 &&
      !/[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/.test(normalized) &&
      !hasLoneSurrogate
    ? normalized.trim()
    : null;
}

function unknownField(body: Record<string, unknown>, allowed: string[]): string | null {
  const set = new Set(allowed);
  return Object.keys(body).find((key) => !set.has(key)) ?? null;
}

export function createBeaconLabServer(options: BeaconLabOptions = {}): {
  server: Server;
  db: DatabaseSync;
} {
  const now = options.now ?? (() => new Date());
  const dbPath = options.dbPath ?? process.env.DB_PATH ?? "./beaconlab.db";
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ":memory:") {
    for (const suffix of ["", "-wal", "-shm"]) {
      try { chmodSync(dbPath + suffix, 0o600); } catch { /* file may not exist yet */ }
    }
  }
  const rateLimit = options.rateLimitPerMinute ?? 300;
  const buckets = new Map<string, { count: number; resetAt: number }>();
  const metrics = { requests: 0, errors: 0, locationUpdates: 0, locationReads: 0 };

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA secure_delete = ON;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL,
      api_key_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS locations (
      device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
      latitude REAL NOT NULL,
      longitude REAL NOT NULL,
      accuracy_meters REAL NOT NULL,
      recorded_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS shares (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
      viewer_id TEXT NOT NULL,
      precision TEXT NOT NULL CHECK (precision IN ('exact', 'coarse')),
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      created_at TEXT NOT NULL,
      token_hash TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_shares_device_viewer
      ON shares(device_id, viewer_id, expires_at);
    CREATE TABLE IF NOT EXISTS location_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
      latitude REAL NOT NULL,
      longitude REAL NOT NULL,
      accuracy_meters REAL NOT NULL,
      recorded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_location_history_device
      ON location_history(device_id, recorded_at DESC);
    CREATE TABLE IF NOT EXISTS audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT,
      event_type TEXT NOT NULL,
      actor_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_device ON audit_events(device_id, id);
  `);

  const deviceColumns = db.prepare("PRAGMA table_info(devices)").all() as Array<{ name: string }>;
  if (!deviceColumns.some((c) => c.name === "shares_invalidated_at")) {
    db.exec("ALTER TABLE devices ADD COLUMN shares_invalidated_at TEXT");
  }
  const shareColumns = db.prepare("PRAGMA table_info(shares)").all() as Array<{ name: string }>;
  if (!shareColumns.some((c) => c.name === "token_hash")) {
    db.exec("ALTER TABLE shares ADD COLUMN token_hash TEXT");
  }
  db.exec("UPDATE shares SET revoked_at = created_at WHERE token_hash IS NULL AND revoked_at IS NULL");

  const requestContext = new AsyncLocalStorage<{ headOnly: boolean }>();
  const audit = (deviceId: string | null, eventType: string, actorId: string | null): void => {
    if (requestContext.getStore()?.headOnly) return;
    db.prepare(
      "INSERT INTO audit_events(device_id, event_type, actor_id, created_at) VALUES (?, ?, ?, ?)",
    ).run(deviceId, eventType, actorId, now().toISOString());
    if (deviceId) {
      // Denied unauthenticated traffic gets its own small retention bucket so
      // it can never evict genuine audit history.
      const category = eventType.endsWith("_denied") ? "denied"
        : ["location_read", "history_read", "geofence_evaluated", "data_exported", "location_updated"].includes(eventType) ? "read" : "genuine";
      const cap = category === "genuine" ? 1000 : 100;
      const filter = category === "denied" ? "substr(event_type, -7) = '_denied'"
        : category === "read" ? "event_type IN ('location_read', 'history_read', 'geofence_evaluated', 'data_exported', 'location_updated')"
        : "substr(event_type, -7) <> '_denied' AND event_type NOT IN ('location_read', 'history_read', 'geofence_evaluated', 'data_exported', 'location_updated')";
      db.prepare(
        `DELETE FROM audit_events WHERE device_id = ? AND ${filter} AND id NOT IN (SELECT id FROM audit_events WHERE device_id = ? AND ${filter} ORDER BY id DESC LIMIT ${cap})`,
      ).run(deviceId, deviceId);
    }
  };

  const tx = <T,>(fn: () => T): T => {
    db.exec("BEGIN");
    try { const result = fn(); db.exec("COMMIT"); return result; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  };

  const pageParams = (url: URL, maxLimit: number): { limit: number; offset: number } | null => {
    if (url.searchParams.getAll("limit").length > 1 || url.searchParams.getAll("offset").length > 1) return null;
    const rawLimit = url.searchParams.get("limit");
    const rawOffset = url.searchParams.get("offset");
    if (rawLimit !== null && !/^[0-9]+$/.test(rawLimit)) return null;
    if (rawOffset !== null && !/^[0-9]+$/.test(rawOffset)) return null;
    return {
      limit: Math.min(maxLimit, Math.max(1, rawLimit === null ? 50 : Number(rawLimit))),
      offset: Math.min(100_000, rawOffset === null ? 0 : Number(rawOffset)),
    };
  };

  const getDevice = (id: string): DeviceRow | undefined =>
    db.prepare("SELECT * FROM devices WHERE id = ?").get(id) as DeviceRow | undefined;

  const isOwner = (request: IncomingMessage, device: DeviceRow): boolean => {
    const apiKey = request.headers["x-api-key"];
    return typeof apiKey === "string" && apiKeyMatches(apiKey, device.api_key_hash);
  };

  // Authorization is checked before the body is read, so a slow body could
  // otherwise outlive a rotation, deletion or share invalidation that
  // happened while it was in flight. Re-verify against fresh state.
  const reverifyOwner = (request: IncomingMessage, deviceId: string, invalidatedAtSnapshot: string | null): DeviceRow | null => {
    const fresh = getDevice(deviceId);
    if (!fresh || !isOwner(request, fresh)) return null;
    if (fresh.shares_invalidated_at !== invalidatedAtSnapshot) return null;
    return fresh;
  };

  const server = createServer((request, response) => requestContext.run({ headOnly: request.method === "HEAD" }, () => handleRequest(request, response)));
  const handleRequest = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    metrics.requests += 1;
    const incomingId = request.headers["x-request-id"];
    const requestId =
      typeof incomingId === "string" && /^[A-Za-z0-9._-]{1,80}$/.test(incomingId)
        ? incomingId
        : randomUUID();
    response.setHeader("x-request-id", requestId);
    response.on("finish", () => { if (response.statusCode >= 400) metrics.errors += 1; });
    const rawTarget = request.url ?? "/";
    if (!rawTarget.startsWith("/") || rawTarget.startsWith("//") || rawTarget.includes("\\") ||
        rawTarget.includes("#") || /(^|\/)\.\.?($|\/|\?)/.test(rawTarget) || /%2e/i.test(rawTarget)) {
      sendJson(response, 400, { error: "invalid_request" });
      return;
    }
    const singletonHeaders = ["content-type", "x-api-key", "x-share-token", "x-metrics-token"];
    const rawHeaderNames = request.rawHeaders.filter((_, i) => i % 2 === 0).map((h) => h.toLowerCase());
    if (singletonHeaders.some((h) => rawHeaderNames.filter((n) => n === h).length > 1)) {
      sendJson(response, 400, { error: "invalid_request" });
      return;
    }
    try { decodeURIComponent(rawTarget); } catch {
      sendJson(response, 400, { error: "invalid_request" });
      return;
    }
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://localhost");
    } catch {
      sendJson(response, 400, { error: "invalid_request" });
      return;
    }
    const headOnly = request.method === "HEAD";
    const method = headOnly ? "GET" : (request.method ?? "GET");
    const hasBody = Number(request.headers["content-length"] ?? 0) > 0 || request.headers["transfer-encoding"] !== undefined;
    if (hasBody && (method === "DELETE" || url.pathname.endsWith("/api-key/rotate"))) {
      sendJson(response, 400, { error: "invalid_request" });
      return;
    }
    if (headOnly) {
      const originalEnd = response.end.bind(response);
      response.end = ((chunk?: unknown) => originalEnd()) as typeof response.end;
    }

    const currentTime = now().getTime();
    const probe = url.pathname === "/health" || url.pathname === "/ready";
    const knownRoute = /^(\/|\/openapi\.json|\/health|\/ready|\/metrics|\/api\/devices|\/api\/devices\/[^/]+(\/(location(\/history)?|shares(\/[^/]+)?|api-key\/rotate|export|audit|geofence\/evaluate))?)$/.test(url.pathname);
    const routeKey = knownRoute
      ? url.pathname.replace(/^\/api\/devices\/[^/]+/, "/api/devices/:id").replace(/\/shares\/[^/]+$/, "/shares/:shareId")
      : "unmatched";
    const bucketKey = `${request.socket.remoteAddress ?? "unknown"}:${routeKey}`;
    const bucket = probe ? undefined : buckets.get(bucketKey);
    if (!probe && (!bucket || bucket.resetAt <= currentTime)) {
      if (buckets.size >= 10_000) {
        for (const [key, value] of buckets) if (value.resetAt <= currentTime) buckets.delete(key);
        // Never evict an active bucket to make room; that would let a
        // caller flush their own limit. New callers share an overflow
        // bucket until space frees up.
      }
      const effectiveKey = buckets.size >= 10_000 ? "overflow" : bucketKey;
      const overflow = buckets.get(effectiveKey);
      if (overflow && overflow.resetAt > currentTime) {
        overflow.count += 1;
        if (overflow.count > rateLimit) {
          sendJson(response, 429, { error: "rate_limited" }, { "retry-after": String(Math.max(1, Math.ceil((overflow.resetAt - currentTime) / 1000))), "x-ratelimit-limit": String(rateLimit), "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.ceil(overflow.resetAt / 1000)) });
          return;
        }
      } else {
        buckets.set(effectiveKey, { count: 1, resetAt: currentTime + 60_000 });
      }
    } else if (bucket) {
      bucket.count += 1;
      if (bucket.count > rateLimit) {
        const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - currentTime) / 1000));
        sendJson(response, 429, { error: "rate_limited" }, {
          "retry-after": String(retryAfter),
          "x-ratelimit-limit": String(rateLimit),
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.ceil(bucket.resetAt / 1000)),
        });
        return;
      }
    }

    try {
      if (method === "GET" && url.pathname === "/") {
        response.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "x-frame-options": "DENY",
        });
        response.end(webUi);
        return;
      }

      if (method === "GET" && url.pathname === "/openapi.json") {
        sendJson(response, 200, openApiDocument);
        return;
      }

      if (method === "GET" && url.pathname === "/health") {
        sendJson(response, 200, { status: "ok", service: "beaconlab" });
        return;
      }

      if (method === "GET" && url.pathname === "/ready") {
        db.prepare("SELECT id FROM devices LIMIT 1").get();
        sendJson(response, 200, { status: "ready", database: "sqlite" });
        return;
      }

      if (method === "GET" && url.pathname === "/metrics") {
        const token = options.metricsToken ?? process.env.METRICS_TOKEN;
        const remote = request.socket.remoteAddress ?? "";
        const loopback = remote.startsWith("127.") || remote === "::1" || remote.startsWith("::ffff:127.");
        // Counters reveal when devices publish and are read, so without a
        // configured token only loopback callers may see them.
        if ((token && !(typeof request.headers["x-metrics-token"] === "string" && apiKeyMatches(request.headers["x-metrics-token"], hashApiKey(token)))) || (!token && !loopback)) {
          sendJson(response, 401, { error: "metrics_unauthorized" });
          return;
        }
        sendJson(response, 200, metrics);
        return;
      }

      if (method === "POST" && url.pathname === "/api/devices") {
        const body = (await readJson(request)) as Record<string, unknown>;
        if (unknownField(body, ["ownerId", "name"])) { sendJson(response, 400, { error: "unknown field" }); return; }
        const ownerId = requiredId(body, "ownerId");
        const name = requiredString(body, "name");
        if (!ownerId || !name) {
          sendJson(response, 400, { error: "ownerId and name are required" });
          return;
        }
        const id = randomUUID();
        const apiKey = randomBytes(24).toString("base64url");
        const createdAt = now().toISOString();
        tx(() => {
  db.prepare(
            "INSERT INTO devices(id, owner_id, name, api_key_hash, created_at) VALUES (?, ?, ?, ?, ?)",
          ).run(id, ownerId, name, hashApiKey(apiKey), createdAt);
          audit(id, "device_registered", ownerId);
        });
        sendJson(response, 201, { id, ownerId, name, apiKey, createdAt });
        return;
      }

      const deviceMatch = url.pathname.match(/^\/api\/devices\/([^/]+)$/);
      if (deviceMatch && method === "PATCH") {
        const device = getDevice(decodeURIComponent(deviceMatch[1]));
        if (!device) { sendJson(response, 401, { error: "invalid_api_key" }); return; }
        if (!isOwner(request, device)) { audit(device.id, "owner_auth_denied", null); sendJson(response, 401, { error: "invalid_api_key" }); return; }
        const authCheckedAt = device.shares_invalidated_at;
        const body = (await readJson(request)) as Record<string, unknown>;
        if (!reverifyOwner(request, device.id, authCheckedAt)) { sendJson(response, 401, { error: "invalid_api_key" }); return; }
        if (unknownField(body, ["name"])) { sendJson(response, 400, { error: "unknown field" }); return; }
        const name = requiredString(body, "name");
        if (!name) { sendJson(response, 400, { error: "name is required" }); return; }
        const renamed = tx(() => {
          const result = db.prepare("UPDATE devices SET name = ? WHERE id = ?").run(name, device.id);
          if (result.changes > 0) audit(device.id, "device_renamed", device.owner_id);
          return result;
        });
        if (renamed.changes === 0) { sendJson(response, 401, { error: "invalid_api_key" }); return; }
        sendJson(response, 200, { id: device.id, ownerId: device.owner_id, name });
        return;
      }

      if (deviceMatch && method === "DELETE") {
        const device = getDevice(decodeURIComponent(deviceMatch[1]));
        if (!device) { sendJson(response, 401, { error: "invalid_api_key" }); return; }
        if (!isOwner(request, device)) { audit(device.id, "owner_auth_denied", null); sendJson(response, 401, { error: "invalid_api_key" }); return; }
        tx(() => {
  db.prepare("DELETE FROM devices WHERE id = ?").run(device.id);
          db.prepare("DELETE FROM audit_events WHERE device_id = ?").run(device.id);
        });
        try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch { /* in-memory databases have no WAL */ }
        sendJson(response, 200, { deleted: true });
        return;
      }

      const rotateMatch = url.pathname.match(/^\/api\/devices\/([^/]+)\/api-key\/rotate$/);
      if (rotateMatch && method === "POST") {
        const device = getDevice(decodeURIComponent(rotateMatch[1]));
        if (!device) { sendJson(response, 401, { error: "invalid_api_key" }); return; }
        if (!isOwner(request, device)) { audit(device.id, "owner_auth_denied", null); sendJson(response, 401, { error: "invalid_api_key" }); return; }
        const apiKey = randomBytes(24).toString("base64url");
        tx(() => {
          db.prepare("UPDATE devices SET api_key_hash = ?, shares_invalidated_at = ? WHERE id = ?").run(hashApiKey(apiKey), now().toISOString(), device.id);
          // Rotation is the compromise response, so outstanding share tokens die with the old key.
          db.prepare("UPDATE shares SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL").run(now().toISOString(), device.id);
          audit(device.id, "api_key_rotated", device.owner_id);
        });
        sendJson(response, 200, { id: device.id, apiKey });
        return;
      }

      const auditMatch = url.pathname.match(/^\/api\/devices\/([^/]+)\/audit$/);
      if (auditMatch && method === "GET") {
        const device = getDevice(decodeURIComponent(auditMatch[1]));
        if (!device) { sendJson(response, 401, { error: "invalid_api_key" }); return; }
        if (!isOwner(request, device)) { audit(device.id, "owner_auth_denied", null); sendJson(response, 401, { error: "invalid_api_key" }); return; }
        const page = pageParams(url, 200);
        if (!page) { sendJson(response, 400, { error: "invalid_request" }); return; }
        const { limit, offset } = page;
        const total = (db.prepare("SELECT COUNT(*) AS c FROM audit_events WHERE device_id = ?").get(device.id) as { c: number }).c;
        const rows = db.prepare(
          "SELECT event_type, actor_id, created_at FROM audit_events WHERE device_id = ? ORDER BY id DESC LIMIT ? OFFSET ?",
        ).all(device.id, limit, offset) as Array<{ event_type: string; actor_id: string | null; created_at: string }>;
        sendJson(response, 200, { events: rows.map((e) => ({ eventType: e.event_type, actorId: e.actor_id, createdAt: e.created_at })), total, truncated: offset + rows.length < total });
        return;
      }

      const exportMatch = url.pathname.match(/^\/api\/devices\/([^/]+)\/export$/);
      if (exportMatch && method === "GET") {
        const device = getDevice(decodeURIComponent(exportMatch[1]));
        if (!device) { sendJson(response, 401, { error: "invalid_api_key" }); return; }
        if (!isOwner(request, device)) { audit(device.id, "owner_auth_denied", null); sendJson(response, 401, { error: "invalid_api_key" }); return; }
        audit(device.id, "data_exported", device.owner_id);
        const loc = db.prepare("SELECT latitude, longitude, accuracy_meters, recorded_at FROM locations WHERE device_id = ?").get(device.id) as { latitude: number; longitude: number; accuracy_meters: number; recorded_at: string } | undefined;
        const shareRows = db.prepare("SELECT id, viewer_id, precision, expires_at, revoked_at, created_at FROM shares WHERE device_id = ? ORDER BY created_at DESC, rowid DESC").all(device.id) as Array<{ id: string; viewer_id: string; precision: Precision; expires_at: string; revoked_at: string | null; created_at: string }>;
        const historyRows = db.prepare("SELECT latitude, longitude, accuracy_meters, recorded_at FROM location_history WHERE device_id = ? ORDER BY recorded_at DESC, id DESC").all(device.id) as Array<{ latitude: number; longitude: number; accuracy_meters: number; recorded_at: string }>;
        const auditRows = db.prepare("SELECT event_type, actor_id, created_at FROM audit_events WHERE device_id = ? ORDER BY id DESC").all(device.id) as Array<{ event_type: string; actor_id: string | null; created_at: string }>;
        sendJson(response, 200, {
          device: { id: device.id, ownerId: device.owner_id, name: device.name, createdAt: device.created_at },
          location: loc ? { latitude: loc.latitude, longitude: loc.longitude, accuracyMeters: loc.accuracy_meters, recordedAt: loc.recorded_at } : null,
          history: historyRows.map((h) => ({ latitude: h.latitude, longitude: h.longitude, accuracyMeters: h.accuracy_meters, recordedAt: h.recorded_at })),
          shares: shareRows.map((sh) => ({ id: sh.id, viewerId: sh.viewer_id, precision: sh.precision, expiresAt: sh.expires_at, revokedAt: sh.revoked_at, createdAt: sh.created_at })),
          auditEvents: auditRows.map((e) => ({ eventType: e.event_type, actorId: e.actor_id, createdAt: e.created_at })),
          counts: { history: historyRows.length, shares: shareRows.length, auditEvents: auditRows.length },
          exportedAt: now().toISOString(),
        });
        return;
      }

      const locationMatch = url.pathname.match(/^\/api\/devices\/([^/]+)\/location$/);
      if (locationMatch && method === "POST") {
        const device = getDevice(decodeURIComponent(locationMatch[1]));
        if (!device) {
          sendJson(response, 401, { error: "invalid_api_key" });
          return;
        }
        if (!isOwner(request, device)) {
          audit(device.id, "location_update_denied", null);
          sendJson(response, 401, { error: "invalid_api_key" });
          return;
        }
        const authCheckedAt = device.shares_invalidated_at;
        const parsed = parseLocationInput(await readJson(request), now());
        if (!reverifyOwner(request, device.id, authCheckedAt)) { sendJson(response, 401, { error: "invalid_api_key" }); return; }
        if (!parsed.ok) {
          sendJson(response, 400, { error: parsed.error });
          return;
        }
        const existing = db
          .prepare("SELECT recorded_at FROM locations WHERE device_id = ?")
          .get(device.id) as { recorded_at: string } | undefined;
        const futureLockout = existing && new Date(existing.recorded_at).getTime() > now().getTime() &&
          new Date(parsed.value.recordedAt).getTime() >= now().getTime() - 60_000;
        if (existing && existing.recorded_at >= parsed.value.recordedAt && !futureLockout) {
          sendJson(response, 409, { error: "stale_location" });
          return;
        }
        tx(() => {
  db.prepare(
            `INSERT INTO locations(device_id, latitude, longitude, accuracy_meters, recorded_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(device_id) DO UPDATE SET
               latitude = excluded.latitude,
               longitude = excluded.longitude,
               accuracy_meters = excluded.accuracy_meters,
               recorded_at = excluded.recorded_at`,
          ).run(
            device.id,
            parsed.value.latitude,
            parsed.value.longitude,
            parsed.value.accuracyMeters,
            parsed.value.recordedAt,
          );
          db.prepare(
            "INSERT INTO location_history(device_id, latitude, longitude, accuracy_meters, recorded_at) VALUES (?, ?, ?, ?, ?)",
          ).run(device.id, parsed.value.latitude, parsed.value.longitude, parsed.value.accuracyMeters, parsed.value.recordedAt);
          db.prepare(
            "DELETE FROM location_history WHERE device_id = ? AND id NOT IN (SELECT id FROM location_history WHERE device_id = ? ORDER BY id DESC LIMIT 1000)",
          ).run(device.id, device.id);
          audit(device.id, "location_updated", device.owner_id);
        });
        metrics.locationUpdates += 1;
        sendJson(response, 202, { accepted: true, recordedAt: parsed.value.recordedAt });
        return;
      }

      if (locationMatch && method === "GET") {
        const device = getDevice(decodeURIComponent(locationMatch[1]));
        if (!device) {
          sendJson(response, 403, { error: "location_not_shared" });
          return;
        }
        const ownerRead = isOwner(request, device);
        let precision: Precision | null = ownerRead ? "exact" : null;
        if (url.searchParams.getAll("viewerId").length > 1) { sendJson(response, 400, { error: "invalid_request" }); return; }
        const rawViewerId = url.searchParams.get("viewerId")?.trim() ?? null;
        const viewerId = rawViewerId && /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/.test(rawViewerId) ? rawViewerId : null;
        if (!precision && viewerId) {
          const shares = db
            .prepare(
              "SELECT * FROM shares WHERE device_id = ? AND viewer_id = ? ORDER BY created_at DESC, rowid DESC",
            )
            .all(device.id, viewerId) as unknown as ShareRow[];
          // The newest share for a viewer governs. Revoking or expiring it
          // must not silently fall back to an older, wider share.
          const latest = shares[0];
          const shareToken = request.headers["x-share-token"];
          precision =
            latest && isShareActive(latest.expires_at, latest.revoked_at, now()) &&
            typeof shareToken === "string" && latest.token_hash !== null &&
            apiKeyMatches(shareToken, latest.token_hash)
              ? latest.precision
              : null;
        }
        if (!precision) {
          audit(device.id, "location_read_denied", null);
          sendJson(response, 403, { error: "location_not_shared" });
          return;
        }
        const location = db
          .prepare("SELECT * FROM locations WHERE device_id = ?")
          .get(device.id) as LocationRow | undefined;
        if (!location) {
          sendJson(response, 404, { error: "location_not_available" });
          return;
        }
        const coordinates = applyPrecision(location.latitude, location.longitude, precision);
        if (!headOnly) metrics.locationReads += 1;
        audit(device.id, "location_read", ownerRead ? device.owner_id : viewerId);
        sendJson(response, 200, {
          deviceId: device.id,
          ...coordinates,
          accuracyMeters:
            precision === "coarse"
              ? coarseAccuracyMeters(location.accuracy_meters)
              : location.accuracy_meters,
          recordedAt:
            precision === "coarse" ? coarseTimestamp(location.recorded_at) : location.recorded_at,
          precisionApplied: precision,
          ...locationFreshness(location.recorded_at, now(), precision),
        });
        return;
      }

      if (locationMatch && method === "DELETE") {
        const device = getDevice(decodeURIComponent(locationMatch[1]));
        if (!device) { sendJson(response, 401, { error: "invalid_api_key" }); return; }
        if (!isOwner(request, device)) { audit(device.id, "owner_auth_denied", null); sendJson(response, 401, { error: "invalid_api_key" }); return; }
        const { result, historyResult } = tx(() => {
          const result = db.prepare("DELETE FROM locations WHERE device_id = ?").run(device.id);
          const historyResult = db.prepare("DELETE FROM location_history WHERE device_id = ?").run(device.id);
          // Deleting the location ends sharing too; an old token must not
          // silently revive when a new fix is published later.
          db.prepare("UPDATE shares SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL").run(now().toISOString(), device.id);
          db.prepare("UPDATE devices SET shares_invalidated_at = ? WHERE id = ?").run(now().toISOString(), device.id);
          audit(device.id, "location_deleted", device.owner_id);
          return { result, historyResult };
        });
        try { db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get(); } catch { /* best effort */ }
        sendJson(response, 200, { deleted: result.changes > 0 || historyResult.changes > 0 });
        return;
      }

      const historyMatch = url.pathname.match(/^\/api\/devices\/([^/]+)\/location\/history$/);
      if (historyMatch && method === "GET") {
        const device = getDevice(decodeURIComponent(historyMatch[1]));
        if (!device) { sendJson(response, 401, { error: "invalid_api_key" }); return; }
        if (!isOwner(request, device)) { audit(device.id, "owner_auth_denied", null); sendJson(response, 401, { error: "invalid_api_key" }); return; }
        const page = pageParams(url, 500);
        if (!page) { sendJson(response, 400, { error: "invalid_request" }); return; }
        const { limit, offset } = page;
        const total = (db.prepare("SELECT COUNT(*) AS c FROM location_history WHERE device_id = ?").get(device.id) as { c: number }).c;
        const rows = db.prepare(
          "SELECT latitude, longitude, accuracy_meters, recorded_at FROM location_history WHERE device_id = ? ORDER BY recorded_at DESC, id DESC LIMIT ? OFFSET ?",
        ).all(device.id, limit, offset) as Array<{ latitude: number; longitude: number; accuracy_meters: number; recorded_at: string }>;
        audit(device.id, "history_read", device.owner_id);
        sendJson(response, 200, { history: rows.map((h) => ({ latitude: h.latitude, longitude: h.longitude, accuracyMeters: h.accuracy_meters, recordedAt: h.recorded_at })), total, truncated: offset + rows.length < total });
        return;
      }

      const geofenceMatch = url.pathname.match(/^\/api\/devices\/([^/]+)\/geofence\/evaluate$/);
      if (geofenceMatch && method === "POST") {
        const device = getDevice(decodeURIComponent(geofenceMatch[1]));
        if (!device) { sendJson(response, 401, { error: "invalid_api_key" }); return; }
        if (!isOwner(request, device)) { audit(device.id, "owner_auth_denied", null); sendJson(response, 401, { error: "invalid_api_key" }); return; }
        const authCheckedAt = device.shares_invalidated_at;
        const body = (await readJson(request)) as Record<string, unknown>;
        if (!reverifyOwner(request, device.id, authCheckedAt)) { sendJson(response, 401, { error: "invalid_api_key" }); return; }
        if (unknownField(body, ["latitude", "longitude", "radiusMeters"])) { sendJson(response, 400, { error: "unknown field" }); return; }
        const { latitude, longitude, radiusMeters } = body;
        if (
          typeof latitude !== "number" || !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
          typeof longitude !== "number" || !Number.isFinite(longitude) || longitude < -180 || longitude > 180 ||
          typeof radiusMeters !== "number" || !Number.isFinite(radiusMeters) || radiusMeters <= 0 || radiusMeters > 100_000
        ) { sendJson(response, 400, { error: "latitude, longitude and radiusMeters are required" }); return; }
        const location = db.prepare("SELECT * FROM locations WHERE device_id = ?").get(device.id) as LocationRow | undefined;
        if (!location) { sendJson(response, 404, { error: "location_not_available" }); return; }
        const distance = distanceMeters(location.latitude, location.longitude, latitude, longitude);
        audit(device.id, "geofence_evaluated", device.owner_id);
        sendJson(response, 200, { inside: distance <= radiusMeters, distanceMeters: Math.round(distance * 10) / 10, radiusMeters });
        return;
      }

      const sharesMatch = url.pathname.match(/^\/api\/devices\/([^/]+)\/shares$/);
      if (sharesMatch && method === "GET") {
        const device = getDevice(decodeURIComponent(sharesMatch[1]));
        if (!device) { sendJson(response, 401, { error: "invalid_api_key" }); return; }
        if (!isOwner(request, device)) { audit(device.id, "owner_auth_denied", null); sendJson(response, 401, { error: "invalid_api_key" }); return; }
        const rows = db.prepare("SELECT * FROM shares WHERE device_id = ? ORDER BY created_at DESC, rowid DESC").all(device.id) as unknown as ShareRow[];
        // The newest share for a viewer governs access, so the first row
        // seen per viewer is the only one that can be effective. Revoking
        // or expiring it leaves the viewer with nothing; an older share
        // never becomes effective again. The flag lets the owner see the
        // effective precision per viewer before revoking anything.
        const governing = new Set<string>();
        sendJson(response, 200, { shares: rows.map((share) => {
          const isGoverning = !governing.has(share.viewer_id);
          governing.add(share.viewer_id);
          const active = isShareActive(share.expires_at, share.revoked_at, now());
          return {
            id: share.id, viewerId: share.viewer_id, precision: share.precision,
            expiresAt: share.expires_at, revokedAt: share.revoked_at, createdAt: share.created_at,
            active,
            effective: isGoverning && active,
          };
        }) });
        return;
      }

      if (sharesMatch && method === "POST") {
        const device = getDevice(decodeURIComponent(sharesMatch[1]));
        if (!device) {
          sendJson(response, 401, { error: "invalid_api_key" });
          return;
        }
        if (!isOwner(request, device)) {
          audit(device.id, "owner_auth_denied", null);
          sendJson(response, 401, { error: "invalid_api_key" });
          return;
        }
        const authCheckedAt = device.shares_invalidated_at;
        const body = (await readJson(request)) as Record<string, unknown>;
        if (!reverifyOwner(request, device.id, authCheckedAt)) { sendJson(response, 401, { error: "invalid_api_key" }); return; }
        if (unknownField(body, ["viewerId", "precision", "expiresInMinutes"])) { sendJson(response, 400, { error: "unknown field" }); return; }
        const viewerId = requiredId(body, "viewerId");
        const precision = body.precision === undefined ? "coarse" : body.precision;
        const expiresInMinutes = body.expiresInMinutes === undefined ? 60 : body.expiresInMinutes;
        if (!viewerId) {
          sendJson(response, 400, { error: "viewerId is required" });
          return;
        }
        if (precision !== "exact" && precision !== "coarse") {
          sendJson(response, 400, { error: "precision must be exact or coarse" });
          return;
        }
        if (
          typeof expiresInMinutes !== "number" ||
          !Number.isInteger(expiresInMinutes) ||
          expiresInMinutes < 1 ||
          expiresInMinutes > 10_080
        ) {
          sendJson(response, 400, { error: "expiresInMinutes must be between 1 and 10080" });
          return;
        }
        if (precision === "exact" && expiresInMinutes > 24 * 60) {
          sendJson(response, 400, { error: "exact shares cannot exceed 1440 minutes" });
          return;
        }
        const id = randomUUID();
        const shareToken = randomBytes(24).toString("base64url");
        const createdAt = now();
        const expiresAt = new Date(createdAt.getTime() + expiresInMinutes * 60_000);
        const activeShareCount = (db.prepare("SELECT COUNT(*) AS c FROM shares WHERE device_id = ? AND viewer_id <> ? AND revoked_at IS NULL AND expires_at > ?").get(device.id, viewerId, now().toISOString()) as { c: number }).c;
        if (activeShareCount >= 1000) { sendJson(response, 409, { error: "too_many_shares" }); return; }
        tx(() => {
          db.prepare("DELETE FROM shares WHERE device_id = ? AND revoked_at IS NOT NULL AND id NOT IN (SELECT id FROM shares WHERE device_id = ? AND revoked_at IS NOT NULL ORDER BY rowid DESC LIMIT 100)")
            .run(device.id, device.id);
          db.prepare("DELETE FROM shares WHERE device_id = ? AND revoked_at IS NULL AND expires_at <= ? AND id NOT IN (SELECT id FROM shares WHERE device_id = ? AND revoked_at IS NULL AND expires_at <= ? ORDER BY rowid DESC LIMIT 100)")
            .run(device.id, now().toISOString(), device.id, now().toISOString());
          // The newest share for a viewer governs, so supersede the old ones
          // visibly instead of leaving them listed active but unusable.
          db.prepare("UPDATE shares SET revoked_at = ? WHERE device_id = ? AND viewer_id = ? AND revoked_at IS NULL").run(createdAt.toISOString(), device.id, viewerId);
          db.prepare(
            `INSERT INTO shares(id, device_id, viewer_id, precision, expires_at, revoked_at, created_at, token_hash)
             VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
          ).run(id, device.id, viewerId, precision, expiresAt.toISOString(), createdAt.toISOString(), hashApiKey(shareToken));
          audit(device.id, "share_created", device.owner_id);
        });
        sendJson(response, 201, {
          id,
          deviceId: device.id,
          viewerId,
          precision,
          expiresAt: expiresAt.toISOString(),
          shareToken,
        });
        return;
      }

      const revokeMatch = url.pathname.match(/^\/api\/devices\/([^/]+)\/shares\/([^/]+)$/);
      if (revokeMatch && method === "DELETE") {
        const device = getDevice(decodeURIComponent(revokeMatch[1]));
        if (!device) {
          sendJson(response, 401, { error: "invalid_api_key" });
          return;
        }
        if (!isOwner(request, device)) {
          audit(device.id, "owner_auth_denied", null);
          sendJson(response, 401, { error: "invalid_api_key" });
          return;
        }
        const result = tx(() => {
          const update = db
            .prepare("UPDATE shares SET revoked_at = ? WHERE id = ? AND device_id = ? AND revoked_at IS NULL")
            .run(now().toISOString(), decodeURIComponent(revokeMatch[2]), device.id);
          if (update.changes > 0) audit(device.id, "share_revoked", device.owner_id);
          return update;
        });
        if (result.changes === 0) {
          sendJson(response, 404, { error: "share_not_found" });
          return;
        }
        sendJson(response, 200, { revoked: true });
        return;
      }

      const knownRoutes: Array<[RegExp, string]> = [
        [/^\/$/, "GET"],
        [/^\/openapi\.json$/, "GET"],
        [/^\/(health|ready|metrics)$/, "GET"],
        [/^\/api\/devices$/, "POST"],
        [/^\/api\/devices\/[^/]+$/, "PATCH, DELETE"],
        [/^\/api\/devices\/[^/]+\/location$/, "GET, POST, DELETE"],
        [/^\/api\/devices\/[^/]+\/location\/history$/, "GET"],
        [/^\/api\/devices\/[^/]+\/geofence\/evaluate$/, "POST"],
        [/^\/api\/devices\/[^/]+\/shares$/, "GET, POST"],
        [/^\/api\/devices\/[^/]+\/shares\/[^/]+$/, "DELETE"],
        [/^\/api\/devices\/[^/]+\/api-key\/rotate$/, "POST"],
        [/^\/api\/devices\/[^/]+\/(export|audit)$/, "GET"],
      ];
      const known = knownRoutes.find(([pattern]) => pattern.test(url.pathname));
      if (known) {
        sendJson(response, 405, { error: "method_not_allowed" }, { allow: known[1] });
        return;
      }
      sendJson(response, 404, { error: "not_found" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "internal_error";
      if (message === "aborted" || message === "ECONNRESET") { response.destroy(); return; }
      const known = message === "request body too large" || message === "unsupported media type" ||
        message === "JSON object body is required" || error instanceof SyntaxError;
      const status =
        message === "request body too large" ? 413 : message === "unsupported media type" ? 415 : known ? 400 : 500;
      if (status === 500) console.error(JSON.stringify({ service: "beaconlab", status: "internal_error", message }));
      sendJson(response, status, {
        error: status === 400 ? "invalid_request" : status === 500 ? "internal_error" : message.replaceAll(" ", "_"),
      });
    }
  };

  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxConnections = 1000;
  server.maxHeadersCount = 100;
  server.on("clientError", (_error, socket) => {
    if (socket.writable) {
      socket.end("HTTP/1.1 400 Bad Request\r\ncontent-type: application/json\r\ncache-control: no-store\r\nx-content-type-options: nosniff\r\nreferrer-policy: no-referrer\r\nx-frame-options: DENY\r\ncross-origin-resource-policy: same-origin\r\nconnection: close\r\n\r\n{\"error\":\"invalid_request\"}");
    } else {
      socket.destroy();
    }
  });
  return { server, db };
}

const jsonResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: { type: "object" } } },
});
const ok = jsonResponse("Success");
const badRequest = jsonResponse("Invalid request");
const unauthorized = jsonResponse("Invalid or missing credentials");
const idParam = { name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } };
const limitParams = [
  { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1 } },
  { name: "offset", in: "query", required: false, schema: { type: "integer", minimum: 0 } },
];
const bodyOf = (properties: Record<string, unknown>, required: string[]) => ({
  required: true,
  content: { "application/json": { schema: { type: "object", properties, required, additionalProperties: false } } },
});
const ownerSecurity = [{ apiKey: [] }];

const openApiDocument = {
  openapi: "3.1.0",
  info: { title: "BeaconLab", version: "1.0.0", description: "Privacy-first location sharing with expiring, precision-aware shares." },
  components: {
    securitySchemes: {
      apiKey: { type: "apiKey", in: "header", name: "x-api-key" },
      shareToken: { type: "apiKey", in: "header", name: "x-share-token" },
      metricsToken: { type: "apiKey", in: "header", name: "x-metrics-token" },
    },
  },
  paths: {
    "/": { get: { summary: "Web UI", responses: { "200": { description: "HTML page", content: { "text/html": { schema: { type: "string" } } } } } } },
    "/openapi.json": { get: { summary: "This OpenAPI document", responses: { "200": ok } } },
    "/health": { get: { summary: "Liveness check", responses: { "200": ok } } },
    "/ready": { get: { summary: "Readiness check including database access", responses: { "200": ok } } },
    "/metrics": { get: { summary: "Counters. Token required when configured, loopback only otherwise.", security: [{ metricsToken: [] }], responses: { "200": ok, "401": unauthorized } } },
    "/api/devices": { post: { summary: "Register a device", requestBody: bodyOf({ ownerId: { type: "string" }, name: { type: "string" } }, ["ownerId", "name"]), responses: { "201": ok, "400": badRequest } } },
    "/api/devices/{id}": {
      patch: { summary: "Rename a device", parameters: [idParam], security: ownerSecurity, requestBody: bodyOf({ name: { type: "string" } }, ["name"]), responses: { "200": ok, "400": badRequest, "401": unauthorized } },
      delete: { summary: "Delete a device and its data", parameters: [idParam], security: ownerSecurity, responses: { "200": ok, "401": unauthorized } },
    },
    "/api/devices/{id}/location": {
      get: { summary: "Read location as owner or viewer", parameters: [idParam, { name: "viewerId", in: "query", required: false, schema: { type: "string" } }], security: [{ apiKey: [] }, { shareToken: [] }], responses: { "200": ok, "403": jsonResponse("Location not shared"), "404": jsonResponse("No location stored") } },
      post: { summary: "Publish a location", parameters: [idParam], security: ownerSecurity, requestBody: bodyOf({ latitude: { type: "number", minimum: -90, maximum: 90 }, longitude: { type: "number", minimum: -180, maximum: 180 }, accuracyMeters: { type: "number", minimum: 0, maximum: 100000 }, recordedAt: { type: "string", format: "date-time" } }, ["latitude", "longitude"]), responses: { "202": ok, "400": badRequest, "401": unauthorized, "409": jsonResponse("Stale location") } },
      delete: { summary: "Delete the stored location, history and shares", parameters: [idParam], security: ownerSecurity, responses: { "200": ok, "401": unauthorized } },
    },
    "/api/devices/{id}/location/history": { get: { summary: "Owner location history", parameters: [idParam, ...limitParams], security: ownerSecurity, responses: { "200": ok, "401": unauthorized } } },
    "/api/devices/{id}/shares": {
      get: { summary: "List shares. effective marks the one share per viewer that currently governs access.", parameters: [idParam], security: ownerSecurity, responses: { "200": ok, "401": unauthorized } },
      post: { summary: "Create a share. Supersedes earlier shares for the same viewer.", parameters: [idParam], security: ownerSecurity, requestBody: bodyOf({ viewerId: { type: "string" }, precision: { type: "string", enum: ["exact", "coarse"] }, expiresInMinutes: { type: "integer", minimum: 1, maximum: 10080 } }, ["viewerId"]), responses: { "201": ok, "400": badRequest, "401": unauthorized, "409": jsonResponse("Too many active shares") } },
    },
    "/api/devices/{id}/shares/{shareId}": { delete: { summary: "Revoke a share", parameters: [idParam, { name: "shareId", in: "path", required: true, schema: { type: "string", format: "uuid" } }], security: ownerSecurity, responses: { "200": ok, "401": unauthorized, "404": jsonResponse("Share not found") } } },
    "/api/devices/{id}/api-key/rotate": { post: { summary: "Rotate the API key and revoke all shares", parameters: [idParam], security: ownerSecurity, responses: { "200": ok, "401": unauthorized } } },
    "/api/devices/{id}/export": { get: { summary: "Export owner data", parameters: [idParam], security: ownerSecurity, responses: { "200": ok, "401": unauthorized } } },
    "/api/devices/{id}/audit": { get: { summary: "Owner audit trail", parameters: [idParam, ...limitParams], security: ownerSecurity, responses: { "200": ok, "401": unauthorized } } },
    "/api/devices/{id}/geofence/evaluate": { post: { summary: "Evaluate a geofence", parameters: [idParam], security: ownerSecurity, requestBody: bodyOf({ latitude: { type: "number", minimum: -90, maximum: 90 }, longitude: { type: "number", minimum: -180, maximum: 180 }, radiusMeters: { type: "number", exclusiveMinimum: 0, maximum: 100000 } }, ["latitude", "longitude", "radiusMeters"]), responses: { "200": ok, "400": badRequest, "401": unauthorized, "404": jsonResponse("No location stored") } } },
  },
};

const webUi = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>BeaconLab</title>
  <link rel="icon" href="data:,">
  <style>
    * { box-sizing: border-box; }
    body { font-family: system-ui, sans-serif; margin: 2rem auto; max-width: 760px; padding: 0 1rem; color: #17202a; }
    section { border: 1px solid #d5dbdb; border-radius: 16px; padding: 1rem 1.25rem; margin: 1rem 0; }
    label { display: block; font-weight: 650; margin: .75rem 0 .25rem; }
    input, select, button { font: inherit; padding: .65rem .8rem; border-radius: 10px; }
    input, select { width: min(100%, 420px); border: 1px solid #5f6f72; }
    button { border: 0; background: #14532d; color: white; cursor: pointer; margin-top: 1rem; min-height: 44px; }
    button:disabled { opacity: .55; cursor: wait; }
    pre { background: #f4f6f7; padding: 1rem; border-radius: 12px; overflow: auto; min-height: 3rem; white-space: pre-wrap; word-break: break-word; }
    .hint { color: #44565b; font-size: .92rem; }
    #shareList p { overflow-wrap: anywhere; }
    #shareList button { max-width: 100%; overflow-wrap: anywhere; }
  </style>
</head>
<body>
  <main>
    <h1>BeaconLab</h1>
    <p>Privacy-first location sharing with expiring, precision-aware access.</p>

    <section aria-labelledby="register-heading">
      <h2 id="register-heading">Register a device</h2>
      <label for="ownerId">Owner ID</label>
      <input id="ownerId" placeholder="your-owner-id" autocomplete="off" autocapitalize="off" autocorrect="off" required>
      <label for="deviceName">Device name</label>
      <input id="deviceName" placeholder="Travel phone" autocomplete="off" required>
      <br><button id="registerButton" type="button">Register device</button>
      <p class="hint">Your API key is shown once after registering. Save it somewhere safe; it is kept only in this tab.</p>
      <label for="savedDeviceId">Saved device ID</label>
      <input id="savedDeviceId" autocomplete="off" autocapitalize="off" autocorrect="off" placeholder="Paste a saved device ID">
      <label for="savedApiKey">Saved API key</label>
      <input id="savedApiKey" type="password" autocomplete="off" placeholder="Paste the saved API key">
      <br><button id="restoreButton" type="button">Use saved device</button>
    </section>

    <section aria-labelledby="share-heading">
      <h2 id="share-heading">Send and share location</h2>
      <label for="latitude">Latitude</label>
      <input id="latitude" type="number" step="any" min="-90" max="90" inputmode="decimal" placeholder="12.971598" required>
      <label for="longitude">Longitude</label>
      <input id="longitude" type="number" step="any" min="-180" max="180" inputmode="decimal" placeholder="77.594566" required>
      <label for="viewerId">Viewer ID</label>
      <input id="viewerId" placeholder="family" autocomplete="off" autocapitalize="off" autocorrect="off" required>
      <label for="precision">Sharing precision</label>
      <select id="precision"><option value="coarse">Coarse (about 1 km)</option><option value="exact">Exact</option></select>
      <label for="expiry">Share expires after</label>
      <select id="expiry"><option value="15">15 minutes</option><option value="60" selected>1 hour</option><option value="360">6 hours</option><option value="1440">24 hours</option></select>
      <p class="hint" id="precisionHint">Coarse shares round your location to about 1 km.</p>
      <br><button id="shareButton" type="button">Send location and create share</button>
      <button id="listSharesButton" type="button">List my shares</button>
      <div id="shareList"></div>
    </section>

    <section aria-labelledby="view-heading">
      <h2 id="view-heading">View a shared location</h2>
      <label for="viewDeviceId">Device ID</label>
      <input id="viewDeviceId" autocomplete="off" autocapitalize="off" autocorrect="off" placeholder="Device ID from the owner">
      <label for="viewViewerId">Your viewer ID</label>
      <input id="viewViewerId" autocomplete="off" autocapitalize="off" autocorrect="off" placeholder="Your viewer ID">
      <label for="viewToken">Share token</label>
      <input id="viewToken" type="password" autocomplete="off" autocapitalize="off" autocorrect="off" placeholder="Token from the owner">
      <br><button id="viewButton" type="button">View shared location</button>
    </section>

    <h2>Result</h2>
    <pre id="result" role="status" aria-live="polite">Register a device to begin.</pre>
  </main>
  <script>
    let device;
    let lastShare;
    let busy = false;
    const result = document.querySelector('#result');
    const show = (value) => { result.removeAttribute('role'); result.setAttribute('role', 'status'); result.textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2); result.scrollIntoView({ block: 'nearest' }); };
    const showError = (message) => { result.removeAttribute('role'); result.setAttribute('role', 'alert'); result.textContent = message; result.scrollIntoView({ block: 'nearest' }); };
    const friendly = {
      location_not_shared: 'No active share matches that viewer ID and token. Check both, or ask the owner for a new share.',
      share_not_found: 'That share no longer exists. It may already be revoked.',
      invalid_api_key: 'That API key was rejected. Check the device ID and key and try again.',
      stale_location: 'A newer location is already stored for this device.',
      rate_limited: 'Too many requests. Wait a minute and try again.',
      too_many_shares: 'This device already has the maximum number of active shares. Revoke one first.',
      internal_error: 'The server hit an internal error. Try again; if it keeps happening, check the server logs.',
    };
    async function call(path, options = {}) {
      let response;
      try {
        response = await fetch(path, { ...options, signal: AbortSignal.timeout(15000), headers: { 'content-type': 'application/json', ...(options.headers || {}) } });
      } catch {
        throw new Error('Could not reach the server. Check your connection and try again.');
      }
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(friendly[body.error] || body.error || ('Request failed with status ' + response.status));
      return body;
    }
    async function guard(button, fn) {
      if (busy) return;
      busy = true;
      const buttons = document.querySelectorAll('button');
      buttons.forEach((b) => { b.disabled = true; });
      result.setAttribute('aria-busy', 'true');
      try { await fn(); }
      catch (error) { showError(error.message); }
      finally {
        busy = false;
        buttons.forEach((b) => { b.disabled = false; });
        if (document.activeElement === document.body && button && document.contains(button)) button.focus();
        result.removeAttribute('aria-busy');
      }
    }
    const idPattern = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
    document.querySelector('#precision').addEventListener('change', (event) => {
      document.querySelector('#precisionHint').textContent = event.target.value === 'exact'
        ? 'Exact shares reveal your precise location until they expire or you revoke them.'
        : 'Coarse shares round your location to about 1 km.';
    });
    document.querySelector('#registerButton').addEventListener('click', (event) => guard(event.target, async () => {
      const ownerId = document.querySelector('#ownerId').value.trim();
      const name = document.querySelector('#deviceName').value.trim();
      if (!idPattern.test(ownerId)) throw new Error('Owner ID must start with a letter or number and use only letters, numbers, dot, underscore, @ or hyphen.');
      if (!name) throw new Error('Enter a device name.');
      if (name.length > 120) throw new Error('Device name must be 120 characters or fewer.');
      device = await call('/api/devices', { method: 'POST', body: JSON.stringify({ ownerId, name }) });
      lastShare = undefined;
      document.querySelector('#shareList').innerHTML = '';
      document.querySelector('#viewDeviceId').value = '';
      document.querySelector('#viewViewerId').value = '';
      document.querySelector('#viewToken').value = '';
      document.querySelector('#savedDeviceId').value = device.id;
      document.querySelector('#savedApiKey').value = '';
      show({ deviceId: device.id, name: device.name, apiKey: device.apiKey, note: 'Save this API key now. It is shown once and kept only in this tab.' });
    }));
    document.querySelector('#restoreButton').addEventListener('click', (event) => guard(event.target, async () => {
      const id = document.querySelector('#savedDeviceId').value.trim();
      const apiKey = document.querySelector('#savedApiKey').value.trim();
      if (!id || !apiKey) throw new Error('Enter the saved device ID and API key.');
      try {
        await call('/api/devices/' + encodeURIComponent(id) + '/shares', { headers: { 'x-api-key': apiKey } });
      } catch (error) {
        device = undefined;
        lastShare = undefined;
        document.querySelector('#shareList').innerHTML = '';
        document.querySelector('#viewDeviceId').value = '';
        document.querySelector('#viewViewerId').value = '';
        document.querySelector('#viewToken').value = '';
        throw new Error('Restore failed: ' + error.message + ' No device is active now.');
      }
      device = { id, apiKey };
      lastShare = undefined;
      document.querySelector('#shareList').innerHTML = '';
      show('Saved device restored. You can send a location, list shares and revoke them.');
    }));
    document.querySelector('#shareButton').addEventListener('click', (event) => guard(event.target, async () => {
      if (!device) throw new Error('Register a device first');
      const latText = document.querySelector('#latitude').value;
      const lngText = document.querySelector('#longitude').value;
      const lat = Number(latText);
      const lng = Number(lngText);
      if (latText.trim() === '' || lngText.trim() === '' || !(lat >= -90 && lat <= 90) || !(lng >= -180 && lng <= 180)) throw new Error('Enter a valid latitude and longitude');
      const viewerId = document.querySelector('#viewerId').value.trim();
      if (!idPattern.test(viewerId)) throw new Error('Viewer ID must start with a letter or number and use only letters, numbers, dot, underscore, @ or hyphen.');
      await call('/api/devices/' + device.id + '/location', { method: 'POST', headers: { 'x-api-key': device.apiKey }, body: JSON.stringify({ latitude: lat, longitude: lng, accuracyMeters: 8 }) });
      let share;
      try {
        share = await call('/api/devices/' + device.id + '/shares', { method: 'POST', headers: { 'x-api-key': device.apiKey }, body: JSON.stringify({ viewerId, precision: document.querySelector('#precision').value, expiresInMinutes: Number(document.querySelector('#expiry').value) }) });
      } catch (error) {
        throw new Error('Your location was saved, but the share was not created: ' + error.message + ' Fix the problem and press the share button again.');
      }
      lastShare = share;
      document.querySelector('#viewDeviceId').value = device.id;
      document.querySelector('#viewViewerId').value = viewerId;
      document.querySelector('#viewToken').value = share.shareToken;
      show({ ...share, note: 'Send the device ID, viewer ID and share token to your viewer. The token is shown once.' });
    }));
    document.querySelector('#viewButton').addEventListener('click', (event) => guard(event.target, async () => {
      const deviceId = document.querySelector('#viewDeviceId').value.trim();
      const viewerId = document.querySelector('#viewViewerId').value.trim();
      const token = document.querySelector('#viewToken').value.trim();
      if (!deviceId || !viewerId || !token) throw new Error('Enter the device ID, viewer ID and share token from the owner.');
      show(await call('/api/devices/' + encodeURIComponent(deviceId) + '/location?viewerId=' + encodeURIComponent(viewerId), { headers: { 'x-share-token': token } }));
    }));
    async function renderShares() {
      const data = await call('/api/devices/' + device.id + '/shares', { headers: { 'x-api-key': device.apiKey } });
      const list = document.querySelector('#shareList');
      list.innerHTML = '';
      if (!data.shares.length) { list.textContent = 'No shares yet.'; return; }
      const sorted = [...data.shares].sort((a, b) => Number(b.active) - Number(a.active));
      for (const share of sorted.slice(0, 50)) {
        const row = document.createElement('p');
        row.textContent = share.viewerId + ' - ' + share.precision + ' - ' + (share.effective ? 'effective now' : share.active ? 'active but not effective' : 'inactive') + ' - expires ' + share.expiresAt + ' ';
        if (share.active) {
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = 'Revoke share for ' + share.viewerId;
          button.addEventListener('click', (event) => guard(event.target, async () => {
            await call('/api/devices/' + device.id + '/shares/' + share.id, { method: 'DELETE', headers: { 'x-api-key': device.apiKey } });
            if (lastShare && lastShare.id === share.id) lastShare = undefined;
            show('Share for ' + share.viewerId + ' revoked.');
            try { await renderShares(); } catch { show('Share for ' + share.viewerId + ' revoked. The list could not be refreshed; press List my shares to reload it.'); }
          }));
          row.appendChild(button);
        }
        list.appendChild(row);
      }
      if (sorted.length > 50) { const note = document.createElement('p'); note.textContent = 'Showing 50 of ' + sorted.length + ' shares, active first.'; list.appendChild(note); }
    }
    document.querySelector('#listSharesButton').addEventListener('click', (event) => guard(event.target, async () => {
      if (!device) throw new Error('Register a device first');
      await renderShares();
      show('Shares listed above. Each active share has its own revoke button.');
    }));
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.target.tagName !== 'INPUT') return;
      const byField = { savedDeviceId: '#restoreButton', savedApiKey: '#restoreButton', ownerId: '#registerButton', deviceName: '#registerButton', latitude: '#shareButton', longitude: '#shareButton', viewerId: '#shareButton', viewDeviceId: '#viewButton', viewViewerId: '#viewButton', viewToken: '#viewButton' };
      const button = document.querySelector(byField[event.target.id] || 'button');
      if (button) { event.preventDefault(); button.click(); }
    });
  </script>
</body>
</html>
`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = process.env.PORT === undefined || process.env.PORT === "" ? 3000 : /^[0-9]+$/.test(process.env.PORT) ? Number(process.env.PORT) : Number.NaN;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    console.error(JSON.stringify({ service: "beaconlab", status: "invalid_port", port: process.env.PORT }));
    process.exit(1);
  }
  if (process.env.DB_PATH === "") {
    console.error(JSON.stringify({ service: "beaconlab", status: "invalid_db_path" }));
    process.exit(1);
  }
  let server: Server;
  let db: DatabaseSync;
  try {
    ({ server, db } = createBeaconLabServer());
  } catch (error) {
    console.error(JSON.stringify({ service: "beaconlab", status: "startup_failed", message: error instanceof Error ? error.message : String(error) }));
    process.exit(1);
  }
  server.on("error", (error) => {
    console.error(JSON.stringify({ service: "beaconlab", status: "listen_failed", message: error.message }));
    process.exit(1);
  });
  server.listen(port, process.env.HOST, () => {
    const address = server.address();
    console.log(JSON.stringify({ service: "beaconlab", status: "listening", port: typeof address === "object" && address ? address.port : port }));
  });
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      server.close(() => { db.close(); process.exit(0); });
      setTimeout(() => { try { db.close(); } catch { /* already closed */ } process.exit(0); }, 25_000).unref();
    });
  }
}
