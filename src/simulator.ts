export type GpsFault = "none" | "drift" | "jump" | "stale" | "inaccurate";

export interface SimulatedFix {
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  recordedAt: string;
}

/** Deterministic PRNG so simulator runs are reproducible in tests. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

export function simulateFixes(options: {
  seed: number;
  count: number;
  startLatitude: number;
  startLongitude: number;
  startTime: Date;
  fault?: GpsFault;
}): SimulatedFix[] {
  if (!Number.isInteger(options.count) || options.count < 0 || options.count > 10_000) {
    throw new RangeError("count must be an integer between 0 and 10000");
  }
  if (!Number.isFinite(options.seed)) throw new RangeError("seed must be a finite number");
  if (!(options.startLatitude >= -90 && options.startLatitude <= 90)) throw new RangeError("startLatitude out of range");
  if (!(options.startLongitude >= -180 && options.startLongitude <= 180)) throw new RangeError("startLongitude out of range");
  const random = seededRandom(options.seed);
  const fault = options.fault ?? "none";
  if (!["none", "drift", "jump", "stale", "inaccurate"].includes(fault)) throw new RangeError("unknown fault");
  if (Number.isNaN(options.startTime.getTime())) throw new RangeError("startTime must be a valid date");
  const fixes: SimulatedFix[] = [];
  for (let i = 0; i < options.count; i += 1) {
    let latitude = options.startLatitude + i * 0.0001 + (random() - 0.5) * 0.00002;
    let longitude = options.startLongitude + i * 0.0001 + (random() - 0.5) * 0.00002;
    let accuracyMeters = 5 + Math.floor(random() * 10);
    let recordedAt = new Date(options.startTime.getTime() + i * 10_000);
    if (fault === "drift") latitude += i * 0.001;
    if (fault === "jump" && i === Math.floor(options.count / 2)) latitude += 0.05;
    if (fault === "stale") recordedAt = new Date(options.startTime.getTime() - 20 * 60_000 + i * 10_000);
    if (fault === "inaccurate") accuracyMeters = 5000;
    latitude = Math.min(90, Math.max(-90, latitude));
    longitude = ((longitude + 540) % 360) - 180;
    fixes.push({ latitude, longitude, accuracyMeters, recordedAt: recordedAt.toISOString() });
  }
  return fixes;
}
