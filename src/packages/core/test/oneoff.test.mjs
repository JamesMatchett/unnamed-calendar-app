import assert from "node:assert/strict";
import { test } from "node:test";

import {
  isAskableCalendarId,
  isMintedId,
  isOneOffCalendarId,
  isOwnPlansCalendarId,
  newCalendarId,
  newEventId,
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

// An invite by name shows a calendar's id to somebody outside the calendar,
// whose phone puts it in the path of their answer (decision 57). The server
// takes whatever id a calendar is made with, so this is what stands between
// a made-up id and somebody else's request going to another route.

test("every id the app mints is one somebody can be asked to", () => {
  for (let i = 0; i < 200; i += 1) {
    assert.equal(isAskableCalendarId(newCalendarId()), true);
    assert.equal(isAskableCalendarId(newOneOffCalendarId()), true);
  }
  // A person's own plans is refused for what it is, not for its shape.
  assert.equal(isAskableCalendarId(ownPlansCalendarId(newCalendarId())), true);
});

test("an id that could leave its place in a path, or not fit in a key, is not", () => {
  const id = newCalendarId();
  for (const odd of [
    "",
    "short",
    `../friends/${id}`,
    `${id}/x`,
    `${id}?x=1`,
    `${id}#x`,
    `${id}%2F`,
    `${id} `,
    `${id}\n`,
    id.toLowerCase(),
    `ONE${"0".repeat(1000)}`,
    undefined,
    null,
    42,
    [id],
  ]) {
    assert.equal(isAskableCalendarId(odd), false, String(odd).slice(0, 40));
    // The same shape is asked of an event's id, which is also the phone's
    // to make and also put in other people's paths.
    assert.equal(isMintedId(odd), false, String(odd).slice(0, 40));
  }
  for (let i = 0; i < 200; i += 1) assert.equal(isMintedId(newEventId()), true);
});
