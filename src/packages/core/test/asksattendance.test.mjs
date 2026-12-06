import assert from "node:assert/strict";
import { test } from "node:test";

import { asksAttendance } from "../dist/rsvp.js";

const shared = { ownPlans: false, oneOff: false };

test("a calendar with somebody else in it always asks", () => {
  assert.equal(asksAttendance({ members: 2, ...shared }), true);
  assert.equal(asksAttendance({ members: 2, ownPlans: false, oneOff: true }), true);
});

test("a calendar made to share asks even before anybody has joined", () => {
  assert.equal(asksAttendance({ members: 1, ...shared }), true);
  assert.equal(asksAttendance({ members: 0, ...shared }), true);
});

test("own plans never ask their one member", () => {
  assert.equal(asksAttendance({ members: 1, ownPlans: true, oneOff: false }), false);
});

test("a one-off event does not ask its host until somebody has accepted", () => {
  assert.equal(asksAttendance({ members: 1, ownPlans: false, oneOff: true }), false);
});
