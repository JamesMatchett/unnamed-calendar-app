import assert from "node:assert/strict";
import { test } from "node:test";

import {
  canDeleteCalendar,
  canLeaveCalendar,
  calendarTimeline,
  canRemoveMember,
  deleteStep,
  isPastCalendar,
} from "../dist/lifecycle.js";

test("in a shared calendar an event is called off before it is removed", () => {
  assert.equal(deleteStep({ status: "active", solo: false, allowed: true }), "cancel_first");
  assert.equal(deleteStep({ status: "cancelled", solo: false, allowed: true }), "delete");
});

test("in a calendar of one there is nobody to warn, so removing is one step", () => {
  assert.equal(deleteStep({ status: "active", solo: true, allowed: true }), "delete");
});

test("no permission, no step", () => {
  assert.equal(deleteStep({ status: "cancelled", solo: true, allowed: false }), "none");
});

test("a member may leave; the last owner may not", () => {
  assert.deepEqual(canLeaveCalendar({ role: "member", ownerCount: 1, memberCount: 3 }), { ok: true });
  assert.deepEqual(canLeaveCalendar({ role: "owner", ownerCount: 2, memberCount: 3 }), { ok: true });
  assert.deepEqual(
    canLeaveCalendar({ role: "owner", ownerCount: 1, memberCount: 3 }),
    { ok: false, reason: "last_owner" },
  );
});

test("you do not leave a calendar you are alone in", () => {
  assert.deepEqual(
    canLeaveCalendar({ role: "owner", ownerCount: 1, memberCount: 1 }),
    { ok: false, reason: "alone" },
  );
  assert.deepEqual(
    canLeaveCalendar({ role: null, ownerCount: 1, memberCount: 4 }),
    { ok: false, reason: "not_member" },
  );
});

test("owners remove members, never owners, never themselves", () => {
  assert.equal(canRemoveMember({ myRole: "owner", theirRole: "member", isSelf: false }), true);
  assert.equal(canRemoveMember({ myRole: "owner", theirRole: "owner", isSelf: false }), false);
  assert.equal(canRemoveMember({ myRole: "member", theirRole: "member", isSelf: false }), false);
  assert.equal(canRemoveMember({ myRole: "owner", theirRole: "member", isSelf: true }), false);
});

test("only an owner deletes a calendar, and never their own plans", () => {
  assert.equal(canDeleteCalendar({ role: "owner", isOwnPlans: false }), true);
  assert.equal(canDeleteCalendar({ role: "owner", isOwnPlans: true }), false);
  assert.equal(canDeleteCalendar({ role: "member", isOwnPlans: false }), false);
});

// --- past calendars ----------------------------------------------------------

const TODAY = "2026-10-25";
const NOW = "2026-10-25T12:00:00.000Z";
const over = { mode: "bounded", endDate: "2026-10-01", eventCount: 3, lastEventEnd: "2026-10-01T22:00:00.000Z" };

test("a bounded calendar is past once its dates and its events are both behind us", () => {
  assert.equal(isPastCalendar(over, TODAY, NOW), true);
});

test("a calendar with no events is never past, however old its dates", () => {
  assert.equal(isPastCalendar({ ...over, eventCount: 0, lastEventEnd: null }, TODAY, NOW), false);
});

test("dates passed but an event still to come is not past", () => {
  // The late flight home, the all-day travel event, the photos added after.
  assert.equal(isPastCalendar({ ...over, lastEventEnd: "2026-11-01T09:00:00.000Z" }, TODAY, NOW), false);
});

test("events passed but the dates have not is not past", () => {
  assert.equal(isPastCalendar({ ...over, endDate: "2026-10-30" }, TODAY, NOW), false);
  // Ending today is still today.
  assert.equal(isPastCalendar({ ...over, endDate: TODAY }, TODAY, NOW), false);
});

test("continuous calendars and calendars without an end date are never past", () => {
  assert.equal(isPastCalendar({ ...over, mode: "continuous" }, TODAY, NOW), false);
  assert.equal(isPastCalendar({ ...over, endDate: null }, TODAY, NOW), false);
});

// --- the Calendars list as a timeline ---------------------------------------

const LIST_DAY = "2026-12-05";
const LIST_NOW = "2026-12-05T10:00:00.000Z";
const trip = (name, startDate, endDate, extra = {}) => ({
  name, mode: "bounded", startDate, endDate, eventCount: 0, lastEventEnd: null, ...extra,
});
const ongoing = (name) => ({
  name, mode: "continuous", startDate: null, endDate: null, eventCount: 0, lastEventEnd: null,
});
const finished = { eventCount: 2, lastEventEnd: "2026-01-01T00:00:00.000Z" };
const names = (list) => list.map((c) => c.name);

test("the calendars list runs oldest to newest and opens on the trip under way", () => {
  const timeline = calendarTimeline(
    [
      trip("Lisbon next spring", "2027-04-01", "2027-04-08"),
      ongoing("My own plans"),
      trip("Berlin", "2026-12-05", "2026-12-12"),
      trip("Porto last year", "2025-06-01", "2025-06-08", finished),
      trip("New Year", "2026-12-30", "2027-01-02"),
      trip("Rome in spring", "2026-03-01", "2026-03-05", finished),
    ],
    LIST_DAY,
    LIST_NOW,
  );

  assert.deepEqual(names(timeline.earlier), ["Porto last year", "Rome in spring"]);
  // Berlin began today, so it comes before the calendar that has no dates.
  assert.deepEqual(names(timeline.current), ["Berlin", "My own plans"]);
  assert.deepEqual(names(timeline.upcoming), ["New Year", "Lisbon next spring"]);
  assert.equal(timeline.anchor.name, "Berlin");
});

test("with no trip under way the list opens on the calendar with no dates", () => {
  const timeline = calendarTimeline(
    [
      trip("New Year", "2026-12-30", "2027-01-02"),
      ongoing("My own plans"),
      trip("Rome in spring", "2026-03-01", "2026-03-05", finished),
    ],
    LIST_DAY,
    LIST_NOW,
  );
  assert.equal(timeline.anchor.name, "My own plans");
});

test("a trip whose dates have gone but which is empty is not what the list opens on", () => {
  // Not past by isPastCalendar, because it has nothing in it, so it stays with
  // what is current. It is not under way either.
  const timeline = calendarTimeline(
    [trip("Never happened", "2026-02-01", "2026-02-03"), trip("New Year", "2026-12-30", "2027-01-02")],
    LIST_DAY,
    LIST_NOW,
  );
  assert.deepEqual(names(timeline.current), ["Never happened"]);
  assert.equal(timeline.anchor.name, "New Year");
});

test("the latest-started of two trips under way is the one the list opens on", () => {
  const timeline = calendarTimeline(
    [trip("Long stay", "2026-11-01", "2026-12-20"), trip("Berlin", "2026-12-04", "2026-12-12")],
    LIST_DAY,
    LIST_NOW,
  );
  assert.equal(timeline.anchor.name, "Berlin");
});

test("no calendars is no anchor", () => {
  assert.equal(calendarTimeline([], LIST_DAY, LIST_NOW).anchor, null);
});
