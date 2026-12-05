import assert from "node:assert/strict";
import { test } from "node:test";

import {
  isOneOffCalendarId,
  isOwnPlansCalendarId,
  newCalendarId,
  newOneOffCalendarId,
  ownPlansCalendarId,
} from "../dist/ids.js";
import { parsePictureRef } from "../dist/pictures.js";

// The id is the whole of what makes a calendar a one-off event's (decision
// 50): the server refuses a link for one and takes invites by name for one,
// and the phone keeps one out of every list of calendars. Each of those is a
// test of the id and nothing stored, so the three kinds must never overlap.

test("a one-off event's calendar is told by its id, and each is new", () => {
  const a = newOneOffCalendarId();
  const b = newOneOffCalendarId();
  assert.equal(isOneOffCalendarId(a), true);
  assert.notEqual(a, b);
});

test("the three kinds of calendar id are never mistaken for each other", () => {
  const mine = ownPlansCalendarId("01JC0USERJAMES0000000000A");
  for (let i = 0; i < 200; i += 1) {
    const ordinary = newCalendarId();
    const oneOff = newOneOffCalendarId();
    assert.equal(isOneOffCalendarId(ordinary), false);
    assert.equal(isOwnPlansCalendarId(oneOff), false);
  }
  assert.equal(isOneOffCalendarId(mine), false);
});

test("a one-off event can have a photo: its calendar id fits a picture's reference", () => {
  // The event's photo is `pic:{calendarId}/…`, and a reference that did not
  // parse would be refused by the edit that sets it.
  const calendarId = newOneOffCalendarId();
  const ref = parsePictureRef(`pic:${calendarId}/${newCalendarId()}.jpg`);
  assert.equal(ref?.calendarId, calendarId);
});
