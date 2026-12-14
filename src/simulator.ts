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
  const random = seededRandom(options.seed);
  const fault = options.fault ?? "none";
  const fixes: SimulatedFix[] = [];
  for (let i = 0; i < options.count; i += 1) {
    let latitude = options.startLatitude + i * 0.0001 + (random() - 0.5) * 0.00002;
    let longitude = options.startLongitude + i * 0.0001 + (random() - 0.5) * 0.00002;
    let accuracyMeters = 5 + Math.floor(random() * 10);
    let recordedAt = new Date(options.startTime.getTime() + i * 10_000);
    if (fault === "drift") latitude += i * 0.001;
    if (fault === "jump" && i === Math.floor(options.count / 2)) latitude += 0.05;
    if (fault === "stale") recordedAt = new Date(options.startTime.getTime() - 60_000);
    if (fault === "inaccurate") accuracyMeters = 5000;
    fixes.push({ latitude, longitude, accuracyMeters, recordedAt: recordedAt.toISOString() });
  }
  return fixes;
}
