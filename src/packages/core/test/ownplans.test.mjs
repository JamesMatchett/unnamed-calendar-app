import assert from "node:assert/strict";
import { test } from "node:test";

import { isDeviceOnlyCover } from "../dist/entities.js";
import { isOwnPlansCalendarId, newCalendarId, ownPlansCalendarId } from "../dist/ids.js";

test("one account always asks for the same own-plans calendar", () => {
  const user = "01JC0USERJAMES0000000000A";
  assert.equal(ownPlansCalendarId(user), ownPlansCalendarId(user));
  assert.notEqual(ownPlansCalendarId(user), ownPlansCalendarId("01JC0USERSARAH0000000000B"));
  assert.equal(isOwnPlansCalendarId(ownPlansCalendarId(user)), true);
});

test("a minted calendar id is never mistaken for an own-plans one", () => {
  for (let i = 0; i < 200; i += 1) {
    assert.equal(isOwnPlansCalendarId(newCalendarId()), false);
  }
});

test("a path into one phone's storage is not a cover anybody else can open", () => {
  assert.equal(isDeviceOnlyCover("file:///var/mobile/Containers/Data/x/ImagePicker/a.jpg"), true);
  assert.equal(isDeviceOnlyCover("ph://ABC-123/L0/001"), true);
  assert.equal(isDeviceOnlyCover("content://media/external/images/1"), true);
  assert.equal(isDeviceOnlyCover("/var/mobile/a.jpg"), true);
  // Plain http is refused too: iOS will not load it, so it is not a cover.
  assert.equal(isDeviceOnlyCover("http://example.com/a.jpg"), true);

  assert.equal(isDeviceOnlyCover("https://example.com/a.jpg"), false);
  assert.equal(isDeviceOnlyCover("beach"), false);
});
