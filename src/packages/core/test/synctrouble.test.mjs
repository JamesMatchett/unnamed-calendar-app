import assert from "node:assert/strict";
import { test } from "node:test";

import { syncRetryDelayMs, syncTrouble } from "../dist/sync.js";

const T0 = 1_000_000;
const state = (over = {}) => ({
  pending: 1,
  signedIn: true,
  failures: 4,
  failingSince: T0,
  now: T0 + 5 * 60_000,
  ...over,
});

test("nothing waiting is nothing to explain, however badly sync is going", () => {
  assert.equal(syncTrouble(state({ pending: 0 })), null);
});

test("an attempt that has not failed gives no reason", () => {
  assert.equal(syncTrouble(state({ failures: 0, failingSince: null })), null);
});

test("the first minute of failing is just a count", () => {
  assert.equal(syncTrouble(state({ now: T0 + 59_999 })), null);
  assert.equal(syncTrouble(state({ now: T0 + 59_999, signedIn: false })), null);
  assert.equal(syncTrouble(state({ now: T0 + 60_000 })), "unreachable");
});

test("one or two failures are not yet trouble, even a long time apart", () => {
  assert.equal(syncTrouble(state({ failures: 1 })), null);
  assert.equal(syncTrouble(state({ failures: 2 })), null);
  assert.equal(syncTrouble(state({ failures: 3 })), "unreachable");
});

test("signed out needs only the minute, because nothing retries it", () => {
  assert.equal(syncTrouble(state({ signedIn: false, failures: 1 })), "signed_out");
});

test("not yet knowing whether there is a session is not being signed out", () => {
  assert.equal(syncTrouble(state({ signedIn: null })), "unreachable");
  assert.equal(syncTrouble(state({ signedIn: null, failures: 1 })), null);
});

test("retries back off and then settle at two minutes", () => {
  assert.deepEqual([1, 2, 3, 4, 9].map(syncRetryDelayMs), [5_000, 15_000, 45_000, 120_000, 120_000]);
  assert.equal(syncRetryDelayMs(0), 5_000);
});

test("the fourth attempt is the first that can show a reason", () => {
  // Attempts at 0s, 5s, 20s and 65s: three failures arrive inside the minute.
  let at = 0;
  const times = [0];
  for (let failures = 1; failures <= 3; failures += 1) {
    at += syncRetryDelayMs(failures);
    times.push(at);
  }
  const shown = times.map((t, i) => syncTrouble(state({ failures: i + 1, now: T0 + t })));
  assert.deepEqual(shown, [null, null, null, "unreachable"]);
});
