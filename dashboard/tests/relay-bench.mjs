// Same 16-byte routing prefix as the host. No network, capture or display time is included.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
const prefix = randomBytes(16), id = prefix.toString("hex");
const packets = Array.from({ length: 64 }, (_, i) => {
  const bytes = Buffer.alloc(8192);
  prefix.copy(bytes);
  if (i === 0) bytes[15] ^= 1;
  return bytes;
});
const methods = [
  ["hex", bytes => bytes.subarray(0, 16).toString("hex") === id],
  ["binary", bytes => bytes.compare(prefix, 0, 16, 0, 16) === 0],
];
for (const [label, matches] of methods) {
  const results = [];
  for (let trial = 0; trial < 8; trial++) {
    let count = 0;
    const start = performance.now();
    for (let i = 0; i < 1_000_000; i++) if (matches(packets[i & 63])) count++;
    const elapsed = performance.now() - start;
    assert.equal(count, 984375);
    if (trial) results.push(elapsed);
  }
  console.log(label, results.sort((a,b) => a-b)[3].toFixed(2), "median ms per million checks");
}
