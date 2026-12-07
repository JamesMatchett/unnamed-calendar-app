import assert from "node:assert/strict";
import { test } from "node:test";

import { ACTIVITY_KEEP_DAYS, activityForEvent } from "../dist/activity.js";

const NOW = "2026-12-07T12:00:00.000Z";
const event = (over = {}) => ({
  status: "active",
  startUtc: "2026-12-20T19:00:00.000Z",
  endUtc: "2026-12-20T22:00:00.000Z",
  localWall: "2026-12-20T19:00",
  precision: "time",
  locationName: "The Crown",
  ...over,
});
const change = (over = {}) => ({
  me: "me",
  actorId: "sam",
  serverTs: "2026-12-07T11:59:00.000Z",
  now: NOW,
  history: false,
  ownPlans: false,
  before: null,
  after: event(),
  myAnswer: null,
  ...over,
});

test("an event somebody else adds is news", () => {
  assert.equal(activityForEvent(change()), "event_added");
});

test("an event I added myself is not", () => {
  assert.equal(activityForEvent(change({ actorId: "me" })), null);
});

test("an event first heard of already cancelled is nothing to say", () => {
  assert.equal(activityForEvent(change({ after: event({ status: "cancelled" }) })), null);
});

test("a calendar's history is not news while it first arrives", () => {
  assert.equal(activityForEvent(change({ history: true })), null);
  assert.equal(
    activityForEvent(
      change({ history: true, before: event(), after: event({ status: "cancelled" }) }),
    ),
    null,
  );
});

test("nothing among my own plans is news, a cancellation included", () => {
  assert.equal(activityForEvent(change({ ownPlans: true })), null);
  assert.equal(
    activityForEvent(
      change({ ownPlans: true, before: event(), after: event({ status: "cancelled" }) }),
    ),
    null,
  );
});

test("a cancellation is news, whatever I answered", () => {
  const cancelled = { before: event(), after: event({ status: "cancelled" }) };
  assert.equal(activityForEvent(change(cancelled)), "event_cancelled");
  assert.equal(activityForEvent(change({ ...cancelled, myAnswer: "going" })), "event_cancelled");
  assert.equal(
    activityForEvent(change({ ...cancelled, myAnswer: "not_going" })),
    "event_cancelled",
  );
});

test("my own cancellation is not", () => {
  assert.equal(
    activityForEvent(
      change({ actorId: "me", before: event(), after: event({ status: "cancelled" }) }),
    ),
    null,
  );
});

test("a cancelled event changed again says nothing more", () => {
  const gone = event({ status: "cancelled" });
  assert.equal(
    activityForEvent(change({ before: gone, after: { ...gone, locationName: "Elsewhere" } })),
    null,
  );
});

test("a new time is news", () => {
  const later = event({
    startUtc: "2026-12-21T19:00:00.000Z",
    endUtc: "2026-12-21T22:00:00.000Z",
    localWall: "2026-12-21T19:00",
  });
  assert.equal(activityForEvent(change({ before: event(), after: later })), "event_changed");
});

test("a new end alone is news", () => {
  assert.equal(
    activityForEvent(
      change({ before: event(), after: event({ endUtc: "2026-12-20T23:30:00.000Z" }) }),
    ),
    "event_changed",
  );
});

test("a time added to a day is news", () => {
  assert.equal(
    activityForEvent(change({ before: event({ precision: "day" }), after: event() })),
    "event_changed",
  );
});

test("a new place is news, and so is a place given or taken away", () => {
  assert.equal(
    activityForEvent(change({ before: event(), after: event({ locationName: "The Swan" }) })),
    "event_changed",
  );
  assert.equal(
    activityForEvent(change({ before: event({ locationName: null }), after: event() })),
    "event_changed",
  );
  assert.equal(
    activityForEvent(change({ before: event(), after: event({ locationName: null }) })),
    "event_changed",
  );
});

test("an edit that moves nothing is not news", () => {
  assert.equal(activityForEvent(change({ before: event(), after: event() })), null);
});

test("a move is kept from somebody who said they cannot go", () => {
  const moved = { before: event(), after: event({ locationName: "The Swan" }) };
  assert.equal(activityForEvent(change({ ...moved, myAnswer: "not_going" })), null);
  assert.equal(activityForEvent(change({ ...moved, myAnswer: "going" })), "event_changed");
  assert.equal(activityForEvent(change({ ...moved, myAnswer: "maybe" })), "event_changed");
});

test("a move I made myself is not news", () => {
  assert.equal(
    activityForEvent(
      change({ actorId: "me", before: event(), after: event({ locationName: "The Swan" }) }),
    ),
    null,
  );
});

test("a change older than Activity keeps things is not news", () => {
  const day = 24 * 60 * 60 * 1000;
  const at = (ms) => new Date(Date.parse(NOW) - ms).toISOString();
  assert.equal(
    activityForEvent(change({ serverTs: at(ACTIVITY_KEEP_DAYS * day - 1000) })),
    "event_added",
  );
  assert.equal(activityForEvent(change({ serverTs: at(ACTIVITY_KEEP_DAYS * day) })), null);
});

test("a change with no readable time is not news", () => {
  assert.equal(activityForEvent(change({ serverTs: "" })), null);
});
