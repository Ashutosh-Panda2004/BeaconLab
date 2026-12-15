import { createHash, timingSafeEqual } from "node:crypto";

export type Precision = "exact" | "coarse";

export interface LocationInput {
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  recordedAt: string;
}

export function hashApiKey(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex");
}

export function apiKeyMatches(apiKey: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashApiKey(apiKey), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Round to roughly 1.1 km at the equator for coarse sharing. */
export function coarseCoordinate(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function applyPrecision(
  latitude: number,
  longitude: number,
  precision: Precision,
): { latitude: number; longitude: number } {
  if (precision === "exact") {
    return { latitude, longitude };
  }
  return {
    latitude: coarseCoordinate(latitude),
    longitude: coarseCoordinate(longitude),
  };
}

export function parseLocationInput(
  value: unknown,
  now: Date,
): { ok: true; value: LocationInput } | { ok: false; error: string } {
  if (!value || typeof value !== "object") {
    return { ok: false, error: "JSON object body is required" };
  }

  const body = value as Record<string, unknown>;
  const allowed = new Set(["latitude", "longitude", "accuracyMeters", "recordedAt"]);
  const unknown = Object.keys(body).find((key) => !allowed.has(key));
  if (unknown) {
    return { ok: false, error: `unknown field: ${unknown}` };
  }
  const latitude = body.latitude;
  const longitude = body.longitude;
  const accuracyMeters = body.accuracyMeters === undefined ? 10 : body.accuracyMeters;
  const recordedAt = body.recordedAt === undefined ? now.toISOString() : body.recordedAt;

  if (typeof latitude !== "number" || !Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    return { ok: false, error: "latitude must be a number between -90 and 90" };
  }
  if (typeof longitude !== "number" || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    return { ok: false, error: "longitude must be a number between -180 and 180" };
  }
  if (
    typeof accuracyMeters !== "number" ||
    !Number.isFinite(accuracyMeters) ||
    accuracyMeters < 0 ||
    accuracyMeters > 100_000
  ) {
    return { ok: false, error: "accuracyMeters must be between 0 and 100000" };
  }
  if (typeof recordedAt !== "string") {
    return { ok: false, error: "recordedAt must be an ISO-8601 timestamp" };
  }

  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.test(recordedAt)) {
    return { ok: false, error: "recordedAt must be an ISO-8601 timestamp" };
  }
  const recorded = new Date(recordedAt);
  if (Number.isNaN(recorded.getTime())) {
    return { ok: false, error: "recordedAt must be an ISO-8601 timestamp" };
  }
  // Date parsing rolls nonexistent dates over (Feb 30 becomes Mar 2), so
  // verify the calendar components round-trip in the stated offset.
  const parts = recordedAt.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/)!;
  const offsetMinutes = parts[8] === "Z" ? 0 : (parts[8][0] === "-" ? -1 : 1) * (Number(parts[8].slice(1, 3)) * 60 + Number(parts[8].slice(4, 6)));
  if (Math.abs(offsetMinutes) > 14 * 60) {
    return { ok: false, error: "recordedAt must be an ISO-8601 timestamp" };
  }
  const local = new Date(recorded.getTime() + offsetMinutes * 60_000);
  if (
    local.getUTCFullYear() !== Number(parts[1]) || local.getUTCMonth() + 1 !== Number(parts[2]) ||
    local.getUTCDate() !== Number(parts[3]) || local.getUTCHours() !== Number(parts[4]) ||
    local.getUTCMinutes() !== Number(parts[5]) || local.getUTCSeconds() !== Number(parts[6])
  ) {
    return { ok: false, error: "recordedAt must be an ISO-8601 timestamp" };
  }
  if (recorded.getTime() > now.getTime() + 5 * 60_000) {
    return { ok: false, error: "recordedAt cannot be more than five minutes in the future" };
  }
  if (recorded.getTime() < now.getTime() - 24 * 60 * 60_000) {
    return { ok: false, error: "recordedAt cannot be older than 24 hours" };
  }

  return {
    ok: true,
    value: {
      latitude,
      longitude,
      accuracyMeters,
      recordedAt: recorded.toISOString(),
    },
  };
}

export function isShareActive(expiresAt: string, revokedAt: string | null, now: Date): boolean {
  return revokedAt === null && new Date(expiresAt).getTime() > now.getTime();
}

/** Coarse shares must not leak exact accuracy or timestamp metadata. */
export function coarseAccuracyMeters(value: number): number {
  return Math.max(1000, Math.ceil(value / 1000) * 1000);
}

export function coarseTimestamp(value: string): string {
  const date = new Date(value);
  date.setUTCMinutes(0, 0, 0);
  return date.toISOString();
}

/** Freshness for a location read. Coarse ages are bucketed to whole hours. */
export function locationFreshness(recordedAt: string, now: Date, precision: Precision): { ageSeconds: number; stale: boolean } {
  // Coarse freshness derives from the hour-truncated timestamp the viewer
  // already sees, so polling the age/stale transition cannot reveal the
  // exact recorded second.
  const basis = precision === "coarse" ? new Date(coarseTimestamp(recordedAt)).getTime() : new Date(recordedAt).getTime();
  const rawAge = Math.max(0, Math.floor((now.getTime() - basis) / 1000));
  const ageSeconds = precision === "coarse" ? Math.floor(rawAge / 3600) * 3600 : rawAge;
  return { ageSeconds, stale: ageSeconds > 15 * 60 };
}

/** Great-circle distance in metres between two coordinates. */
export function distanceMeters(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = rad(bLat - aLat);
  const dLng = rad(bLng - aLng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 6_371_000 * 2 * Math.asin(Math.sqrt(h));
}
