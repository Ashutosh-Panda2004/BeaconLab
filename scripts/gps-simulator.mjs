import { simulateFixes } from "../dist/src/simulator.js";

const seed = Number(process.env.SEED ?? 42);
const count = Number(process.env.COUNT ?? 10);
const fault = process.env.FAULT ?? "none";
const fixes = simulateFixes({
  seed,
  count,
  startLatitude: 12.9716,
  startLongitude: 77.5946,
  startTime: new Date(),
  fault,
});
console.log(JSON.stringify({ seed, count, fault, fixes }, null, 2));
