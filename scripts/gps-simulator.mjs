import { simulateFixes } from "../dist/src/simulator.js";

const seed = Number(process.env.SEED ?? 42);
const count = Number(process.env.COUNT ?? 10);
const fault = process.env.FAULT ?? "none";
if (!Number.isFinite(seed) || !Number.isInteger(count) || count < 0 || count > 10000 || !["none","drift","jump","stale","inaccurate"].includes(fault)) {
  console.error("SEED must be a number, COUNT an integer 0-10000, FAULT one of none, drift, jump, stale, inaccurate");
  process.exit(1);
}
const fixes = simulateFixes({
  seed,
  count,
  startLatitude: 12.9716,
  startLongitude: 77.5946,
  startTime: new Date(),
  fault,
});
console.log(JSON.stringify({ seed, count, fault, fixes }, null, 2));
