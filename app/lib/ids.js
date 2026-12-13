// ULID (sortable, collision-free; ARCHITECTURE §3). 128 bits: 48-bit ms
// timestamp + 80 random bits, Crockford base32. Monotonic within a process:
// same-millisecond ids increment instead of racing on randomness, which is
// what makes signup FIFO order deterministic for near-simultaneous writes.

import { randomBytes } from 'node:crypto';

const A = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

let lastTime = -1;
let lastRandom = 0n;

function encode(time, rand10bytes) {
  let t = BigInt(time);
  let timePart = '';
  for (let i = 0; i < 10; i++) {
    timePart = A[Number(t & 31n)] + timePart;
    t >>= 5n;
  }
  let r = 0n;
  for (const b of rand10bytes) r = (r << 8n) | BigInt(b);
  let randPart = '';
  for (let i = 0; i < 16; i++) {
    randPart = A[Number(r & 31n)] + randPart;
    r >>= 5n;
  }
  return timePart + randPart;
}

export function ulid(seedTime = Date.now()) {
  if (seedTime === lastTime) {
    lastRandom += 1n; // monotonic tie-break within the same millisecond
    // rebuild 10 bytes big-endian from lastRandom
    const bytes = new Uint8Array(10);
    let x = lastRandom;
    for (let i = 9; i >= 0; i--) {
      bytes[i] = Number(x & 255n);
      x >>= 8n;
    }
    return encode(seedTime, bytes);
  }
  lastTime = seedTime;
  lastRandom = 0n;
  return encode(seedTime, randomBytes(10));
}
