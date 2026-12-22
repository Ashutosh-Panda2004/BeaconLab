import assert from "node:assert/strict";
import test from "node:test";
import {
  apiKeyMatches,
  applyPrecision,
  coarseAccuracyMeters,
  coarseCoordinate,
  coarseTimestamp,
  distanceMeters,
  hashApiKey,
  isShareActive,
  locationFreshness,
  parseLocationInput,
} from "../src/domain.js";
import { simulateFixes } from "../src/simulator.js";
import { createRateLimiter } from "../src/rate-limit.js";

const now = new Date("2026-12-11T00:00:00.000Z");

test("coarse precision rounds coordinates and normalizes negative zero", () => {
  assert.equal(coarseCoordinate(12.971598), 12.97);
  assert.equal(coarseCoordinate(-0.001), 0);
  assert.deepEqual(applyPrecision(12.971598, 77.594566, "coarse"), {
    latitude: 12.97,
    longitude: 77.59,
  });
  assert.deepEqual(applyPrecision(12.971598, 77.594566, "exact"), {
    latitude: 12.971598,
    longitude: 77.594566,
  });
});

test("coarse precision behaves at rounding boundaries", () => {
  // Either side of a halfway boundary, a few metres apart on the ground,
  // rounds to grid points a full step apart.
  assert.equal(coarseCoordinate(12.9749), 12.97);
  assert.equal(coarseCoordinate(12.975), 12.98);
  // Halfway values round toward positive infinity, not away from zero.
  assert.equal(coarseCoordinate(0.005), 0.01);
  assert.equal(coarseCoordinate(-0.005), 0);
  assert.equal(coarseCoordinate(-0.0051), -0.01);
  // Equator and prime meridian crossings stay on the zero grid line.
  assert.deepEqual(applyPrecision(-0.0049, -0.0049, "coarse"), {
    latitude: 0,
    longitude: 0,
  });
  // High latitudes round onto the pole, where longitude has no meaning.
  assert.deepEqual(applyPrecision(89.999, 45.123, "coarse"), {
    latitude: 90,
    longitude: 45.12,
  });
  assert.deepEqual(applyPrecision(-89.999, 45.123, "coarse"), {
    latitude: -90,
    longitude: 45.12,
  });
  // The antimeridian is one meridian written with opposite signs.
  assert.equal(coarseCoordinate(179.999), 180);
  assert.equal(coarseCoordinate(-179.999), -180);
  assert.equal(coarseCoordinate(180), 180);
  assert.equal(coarseCoordinate(-180), -180);
});

test("API keys are hashed and compared safely", () => {
  const hash = hashApiKey("secret-key");
  assert.notEqual(hash, "secret-key");
  assert.equal(apiKeyMatches("secret-key", hash), true);
  assert.equal(apiKeyMatches("wrong-key", hash), false);
});

test("location validation rejects impossible and stale coordinates", () => {
  assert.equal(parseLocationInput({ latitude: 91, longitude: 77 }, now).ok, false);
  assert.equal(parseLocationInput({ latitude: 12, longitude: 181 }, now).ok, false);
  assert.equal(
    parseLocationInput(
      { latitude: 12, longitude: 77, recordedAt: "2026-12-09T00:00:00.000Z" },
      now,
    ).ok,
    false,
  );
  assert.equal(
    parseLocationInput(
      { latitude: 12, longitude: 77, recordedAt: "2026-12-11T00:10:00.000Z" },
      now,
    ).ok,
    false,
  );
});

test("share activity respects expiry and revocation", () => {
  assert.equal(isShareActive("2026-12-11T01:00:00.000Z", null, now), true);
  assert.equal(isShareActive("2026-12-10T23:59:59.000Z", null, now), false);
  assert.equal(
    isShareActive("2026-12-11T01:00:00.000Z", "2026-12-10T23:00:00.000Z", now),
    false,
  );
});

test("coarse metadata is bucketed", () => {
  assert.equal(coarseAccuracyMeters(8), 1000);
  assert.equal(coarseAccuracyMeters(1500), 2000);
  assert.equal(coarseTimestamp("2026-12-11T00:37:42.123Z"), "2026-12-11T00:00:00.000Z");
});

test("freshness reports age and staleness, bucketed when coarse", () => {
  const later = new Date("2026-12-11T01:20:30.000Z");
  assert.deepEqual(locationFreshness("2026-12-11T01:00:00.000Z", later, "exact"), { ageSeconds: 1230, stale: true });
  assert.deepEqual(locationFreshness("2026-12-11T01:00:00.000Z", later, "coarse"), { ageSeconds: 0, stale: false });
  // The coarse transition happens on the hour boundary, not at the exact
  // recorded second, so polling cannot recover sub-hour timing.
  const recorded = "2026-12-11T00:37:42.000Z";
  assert.deepEqual(locationFreshness(recorded, new Date("2026-12-11T01:37:41.000Z"), "coarse"), { ageSeconds: 3600, stale: true });
  assert.deepEqual(locationFreshness(recorded, new Date("2026-12-11T00:59:59.000Z"), "coarse"), { ageSeconds: 0, stale: false });
});

test("distanceMeters matches a known city pair", () => {
  const d = distanceMeters(12.9716, 77.5946, 13.0827, 80.2707);
  assert.ok(d > 280_000 && d < 300_000, String(d));
  assert.equal(distanceMeters(0, 0, 0, 0), 0);
});

test("gps simulator is deterministic and injects faults", () => {
  const base = { seed: 42, count: 5, startLatitude: 12.97, startLongitude: 77.59, startTime: now };
  assert.deepEqual(simulateFixes(base), simulateFixes(base));
  assert.equal(simulateFixes({ ...base, fault: "inaccurate" })[0].accuracyMeters, 5000);
  assert.ok(simulateFixes({ ...base, fault: "jump" })[2].latitude > 13);
});

test("location validation rejects unknown fields", () => {
  const result = parseLocationInput({ latitude: 12, longitude: 77, altitude: 900 }, now);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /unknown field: altitude/);
});

test("gps simulator validates inputs and keeps coordinates in range", () => {
  assert.throws(() => simulateFixes({ seed: 1, count: 2.5, startLatitude: 0, startLongitude: 0, startTime: now }), RangeError);
  assert.throws(() => simulateFixes({ seed: Number.NaN, count: 1, startLatitude: 0, startLongitude: 0, startTime: now }), RangeError);
  const fixes = simulateFixes({ seed: 1, count: 5, startLatitude: 89.9999, startLongitude: 179.9999, startTime: now, fault: "jump" });
  for (const fix of fixes) {
    assert.ok(fix.latitude >= -90 && fix.latitude <= 90);
    assert.ok(fix.longitude >= -180 && fix.longitude <= 180);
  }
});


test("rate limiter removes expired buckets instead of keeping them", () => {
  const limiter = createRateLimiter({ windowMs: 60_000, maxBuckets: 10 });
  assert.equal(limiter.check("a", 5, 0).allowed, true);
  assert.equal(limiter.check("b", 5, 0).allowed, true);
  assert.equal(limiter.size(), 2);
  // Both buckets expired a minute ago; the next check sweeps them.
  assert.equal(limiter.check("c", 5, 121_000).allowed, true);
  assert.equal(limiter.size(), 1);
});

test("rate limiter memory stays bounded and new callers share overflow", () => {
  const limiter = createRateLimiter({ windowMs: 60_000, maxBuckets: 3 });
  assert.equal(limiter.check("a", 1, 0).allowed, true);
  assert.equal(limiter.check("b", 1, 0).allowed, true);
  assert.equal(limiter.check("c", 1, 0).allowed, true);
  // The table is full, so a fourth caller lands in the shared overflow
  // bucket and is limited there instead of growing the table.
  assert.equal(limiter.check("d", 1, 0).allowed, false);
  for (let i = 0; i < 100; i += 1) limiter.check(`caller-${i}`, 1, 0);
  assert.ok(limiter.size() <= 3);
  // Existing buckets are never evicted to make room.
  assert.equal(limiter.check("a", 1, 0).allowed, false);
});

test("rate limiter window resets after expiry", () => {
  const limiter = createRateLimiter({ windowMs: 60_000, maxBuckets: 10 });
  assert.equal(limiter.check("a", 1, 0).allowed, true);
  const denied = limiter.check("a", 1, 1_000);
  assert.equal(denied.allowed, false);
  assert.equal(denied.resetAt, 60_000);
  assert.equal(limiter.check("a", 1, 60_000).allowed, true);
});
