import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { PutCommand } from "@aws-sdk/lib-dynamodb";
import {
  PICTURE_MAX_BYTES,
  SK,
  calendarPk,
  incomingPictureKey,
  parsePictureRef,
  pictureKey,
  userPk,
} from "@calder/core";
import { TABLE, freshTable } from "./table.mjs";

/**
 * Cover pictures, against a real table and a bucket made of a Map.
 *
 * The bucket is faked because what is under test is not S3. It is the three
 * decisions this code makes around it: who is handed somewhere to send a
 * picture, what a file must be before a calendar may show it, and who is
 * handed a link to read it. Each has a way of being wrong that nothing else
 * would catch, and the last is the one a person would mind most.
 */

const {
  coverLink,
  createCalendar,
  createEvent,
  deleteCalendar,
  deleteEvent,
  editCalendar,
  editEvent,
  eventPhotoLink,
  startCoverUpload,
  startEventPhotoUpload,
} = await import("../dist/index.mjs");

const JAMES = "01USERJAMES00000000000000";
const SARAH = "01USERSARAH00000000000000";
const LUKE = "01USERLUKE000000000000000";
const PRIYA = "01USERPRIYA00000000000000";
const TRIP = "01CALTRIP0000000000000000";
const OTHER = "01CALOTHER000000000000000";
const DINNER = "01EVDINNER000000000000000";
const NOW = "2026-12-05T12:00:00.000Z";

const NEW = {
  name: "Berlin",
  mode: "bounded",
  defaultTz: "Europe/London",
  collectAvailability: true,
  allowMemberEvents: true,
  travelMode: "plane",
};

const NEW_EVENT = {
  title: "Dinner",
  startUtc: "2026-12-12T19:30:00.000Z",
  tz: "Europe/Berlin",
  localWall: "2026-12-12T20:30",
  precision: "datetime",
  ticketsRequired: false,
};

const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const HTML = new TextEncoder().encode("<!doctype html><script>");

/** A bucket: key to bytes, with the size said separately so 6 MB costs nothing. */
function fakeBucket() {
  const files = new Map();
  const forms = [];
  return {
    files,
    forms,
    put: (key, head, size = head.length) => files.set(key, { head, size }),
    store: {
      async uploadForm(key, type, maxBytes) {
        forms.push({ key, type, maxBytes });
        return { url: "https://bucket.test/", fields: { key, "Content-Type": type } };
      },
      async copy(from, to) {
        if (!files.has(from)) return false;
        files.set(to, files.get(from));
        return true;
      },
      async peek(key) {
        return files.get(key) ?? null;
      },
      async downloadLink(key, type) {
        return `https://bucket.test/${key}?signed&type=${encodeURIComponent(type)}`;
      },
      async remove(key) {
        files.delete(key);
      },
    },
  };
}

let db;
let close;
let bucket;

beforeEach(async () => {
  ({ db, close } = await freshTable());
  bucket = fakeBucket();
  await createCalendar(TABLE, TRIP, JAMES, "James", NEW, NOW, db);
});

afterEach(() => {
  db?.destroy?.();
  close?.();
});

async function join(calendarId, userId, status = "active") {
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: calendarPk(calendarId), SK: SK.member(userId),
        GSI1PK: userPk(userId), GSI1SK: calendarPk(calendarId),
        entityType: "membership", calendarId, userId,
        role: "member", status, displayName: "Somebody",
        joinedAt: NOW, wasRemoved: status !== "active", lastSeenSeq: 0, notifyMuted: false,
      },
    }),
  );
}

/** Ask for an upload, "send" these bytes, and set the result as the cover. */
async function setCover(bytes, { type = "image/jpeg", size = bytes.length, version = 1 } = {}) {
  const started = await startCoverUpload(
    TABLE, TRIP, JAMES, { contentType: type, size: bytes.length }, bucket.store, db,
  );
  assert.equal(started.ok, true);
  bucket.put(incomingPictureKey(parsePictureRef(started.ref)), bytes, size);
  const edited = await editCalendar(
    TABLE, TRIP, JAMES, { coverImage: started.ref, version }, NOW, db, bucket.store,
  );
  return { ref: started.ref, edited };
}

// --- asking ------------------------------------------------------------------

test("an owner is handed a form for one file in the calendar's own folder", async () => {
  const started = await startCoverUpload(
    TABLE, TRIP, JAMES, { contentType: "image/jpeg", size: 240_000 }, bucket.store, db,
  );
  assert.equal(started.ok, true);

  const ref = parsePictureRef(started.ref);
  assert.equal(ref.calendarId, TRIP);
  assert.equal(ref.extension, "jpg");
  assert.equal(started.maxBytes, PICTURE_MAX_BYTES);
  // What S3 was asked to enforce, which is the half the sender cannot talk round.
  // Not the folder pictures are served from: see the test about re-sending.
  assert.deepEqual(bucket.forms, [
    { key: `incoming/${TRIP}/${ref.pictureId}.jpg`, type: "image/jpeg", maxBytes: PICTURE_MAX_BYTES },
  ]);
});

test("a type or a size outside the rules is refused before anything is signed", async () => {
  const ask = (request) => startCoverUpload(TABLE, TRIP, JAMES, request, bucket.store, db);

  for (const contentType of ["image/gif", "image/svg+xml", "image/heic", "text/html", "", undefined, 7]) {
    const refused = await ask({ contentType, size: 1000 });
    assert.equal(refused.status, 400, String(contentType));
  }
  for (const size of [PICTURE_MAX_BYTES + 1, 0, -1, 1.5, "1000", undefined]) {
    const refused = await ask({ contentType: "image/jpeg", size });
    assert.equal(refused.status, 400, String(size));
  }
  assert.equal((await ask({ contentType: "image/png", size: PICTURE_MAX_BYTES })).ok, true);
  assert.equal(bucket.forms.length, 1);
});

test("only an owner may upload a cover", async () => {
  await join(TRIP, LUKE);
  const member = await startCoverUpload(
    TABLE, TRIP, LUKE, { contentType: "image/jpeg", size: 1000 }, bucket.store, db,
  );
  assert.equal(member.status, 403);

  const stranger = await startCoverUpload(
    TABLE, TRIP, SARAH, { contentType: "image/jpeg", size: 1000 }, bucket.store, db,
  );
  assert.equal(stranger.status, 404);
  assert.equal(bucket.forms.length, 0);
});

// --- setting -----------------------------------------------------------------

test("a picture that arrived as it said becomes the cover", async () => {
  const { ref, edited } = await setCover(JPEG);
  assert.equal(edited.ok, true);
  assert.equal(edited.calendar.coverImageUrl, ref);
  assert.equal(edited.calendar.version, 2);
  // Moved, not copied and left: the upload is gone from where it landed.
  assert.deepEqual([...bucket.files.keys()], [pictureKey(parsePictureRef(ref))]);
});

test("sending another file through the same form does not change a checked picture", async () => {
  // A signed form is not used up by being used. Until it lapses it will take
  // another file for the same key, so the key it writes to must not be the
  // one members are handed links for.
  const { ref } = await setCover(JPEG);
  const parsed = parsePictureRef(ref);
  const [form] = bucket.forms;

  bucket.put(form.key, HTML);

  assert.deepEqual(bucket.files.get(pictureKey(parsed)).head, JPEG);
  const link = await coverLink(TABLE, TRIP, JAMES, bucket.store, db);
  assert.ok(link.url.includes(pictureKey(parsed)));
  assert.ok(!link.url.includes(form.key));
});

test("an old reference cannot be set again", async () => {
  // Its picture is still in the bucket, but its upload is not, and the upload
  // is what an edit takes in. Otherwise whoever came to own a calendar's id
  // later could point it back at a picture from before their time.
  const first = await setCover(JPEG);
  await editCalendar(TABLE, TRIP, JAMES, { coverImage: "beach", version: 2 }, NOW, db, {
    ...bucket.store,
    // The tidy-up fails, as it may: the old picture stays in the bucket.
    remove: async () => {
      throw new Error("storage is having a moment");
    },
  });
  assert.equal(bucket.files.size, 1);

  const again = await editCalendar(
    TABLE, TRIP, JAMES, { coverImage: first.ref, version: 3 }, NOW, db, bucket.store,
  );
  assert.equal(again.status, 400);
});

test("setting the cover a calendar already has is not an upload", async () => {
  const { ref } = await setCover(JPEG);
  const same = await editCalendar(
    TABLE, TRIP, JAMES, { coverImage: ref, name: "Berlin again", version: 2 }, NOW, db, bucket.store,
  );
  assert.equal(same.ok, true);
  assert.equal(same.calendar.coverImageUrl, ref);
  assert.equal(bucket.files.size, 1);
});

test("a picture taken in for an edit that loses the race is not left behind", async () => {
  const started = await startCoverUpload(
    TABLE, TRIP, JAMES, { contentType: "image/jpeg", size: JPEG.length }, bucket.store, db,
  );
  bucket.put(incomingPictureKey(parsePictureRef(started.ref)), JPEG);
  await editCalendar(TABLE, TRIP, JAMES, { name: "Moved on", version: 1 }, NOW, db, bucket.store);

  const stale = await editCalendar(
    TABLE, TRIP, JAMES, { coverImage: started.ref, version: 1 }, NOW, db, bucket.store,
  );
  assert.equal(stale.status, 409);
  assert.equal(bucket.files.size, 0);
});

test("a reference nothing was uploaded for is refused", async () => {
  const started = await startCoverUpload(
    TABLE, TRIP, JAMES, { contentType: "image/jpeg", size: 1000 }, bucket.store, db,
  );
  const edited = await editCalendar(
    TABLE, TRIP, JAMES, { coverImage: started.ref, version: 1 }, NOW, db, bucket.store,
  );
  assert.equal(edited.status, 400);
});

test("a file that is not the picture it claims to be is refused and removed", async () => {
  // Called a JPEG, sent as a JPEG, and in fact a web page.
  const page = await setCover(HTML);
  assert.equal(page.edited.status, 400);
  assert.equal(bucket.files.size, 0, "nothing is left behind");

  // A real picture under the wrong name is refused as well: what is served is
  // the type the name stands for, and it has to be true.
  const wrong = await setCover(PNG, { type: "image/jpeg" });
  assert.equal(wrong.edited.status, 400);

  const right = await setCover(PNG, { type: "image/png" });
  assert.equal(right.edited.ok, true);
});

test("a file larger than the limit is refused even if S3 let it through", async () => {
  const big = await setCover(JPEG, { size: PICTURE_MAX_BYTES + 1 });
  assert.equal(big.edited.status, 400);
  assert.equal(bucket.files.size, 0);
});

test("a calendar cannot be pointed at another calendar's picture", async () => {
  await createCalendar(TABLE, OTHER, SARAH, "Sarah", NEW, NOW, db);
  const theirs = await startCoverUpload(
    TABLE, OTHER, SARAH, { contentType: "image/jpeg", size: JPEG.length }, bucket.store, db,
  );
  bucket.put(incomingPictureKey(parsePictureRef(theirs.ref)), JPEG);

  // James owns TRIP and has somehow learned the reference of Sarah's picture.
  const edited = await editCalendar(
    TABLE, TRIP, JAMES, { coverImage: theirs.ref, version: 1 }, NOW, db, bucket.store,
  );
  assert.equal(edited.status, 400);
  assert.equal(bucket.files.size, 1, "and her picture is not removed for his trying");
});

test("a reference is not taken on a create", async () => {
  const started = await startCoverUpload(
    TABLE, TRIP, JAMES, { contentType: "image/jpeg", size: 1000 }, bucket.store, db,
  );
  const made = await createCalendar(
    TABLE, OTHER, JAMES, "James", { ...NEW, coverImage: started.ref.replace(TRIP, OTHER) }, NOW, db,
  );
  assert.equal(made.calendar.coverImageUrl, undefined);
});

test("replacing or removing a cover removes the picture it replaced", async () => {
  const first = await setCover(JPEG);
  const second = await setCover(PNG, { type: "image/png", version: 2 });
  assert.equal(second.edited.ok, true);
  assert.deepEqual([...bucket.files.keys()], [pictureKey(parsePictureRef(second.ref))]);
  assert.notEqual(first.ref, second.ref);

  // An edit that does not touch the cover leaves it alone.
  await editCalendar(TABLE, TRIP, JAMES, { name: "Berlin again", version: 3 }, NOW, db, bucket.store);
  assert.equal(bucket.files.size, 1);

  const removed = await editCalendar(
    TABLE, TRIP, JAMES, { coverImage: null, version: 4 }, NOW, db, bucket.store,
  );
  assert.equal(removed.ok, true);
  assert.equal(bucket.files.size, 0);
});

// --- reading -----------------------------------------------------------------

test("a member is handed a link to the cover, and nobody else is", async () => {
  const { ref } = await setCover(JPEG);
  await join(TRIP, LUKE);

  const owner = await coverLink(TABLE, TRIP, JAMES, bucket.store, db);
  const member = await coverLink(TABLE, TRIP, LUKE, bucket.store, db);
  for (const link of [owner, member]) {
    assert.equal(link.ok, true);
    assert.equal(link.ref, ref);
    assert.ok(link.url.includes(pictureKey(parsePictureRef(ref))));
    assert.equal(link.expiresIn, 300);
  }

  // Signed in, and not in this calendar.
  const stranger = await coverLink(TABLE, TRIP, SARAH, bucket.store, db);
  assert.equal(stranger.ok, false);
  assert.equal(stranger.status, 404);
});

test("somebody who has left or been removed is not handed a link", async () => {
  await setCover(JPEG);
  for (const status of ["left", "removed"]) {
    await join(TRIP, LUKE, status);
    const link = await coverLink(TABLE, TRIP, LUKE, bucket.store, db);
    assert.equal(link.ok, false, status);
  }
});

test("there is no link for a bundled cover, no cover, or a deleted calendar", async () => {
  assert.equal((await coverLink(TABLE, TRIP, JAMES, bucket.store, db)).ok, false);

  await editCalendar(TABLE, TRIP, JAMES, { coverImage: "beach", version: 1 }, NOW, db, bucket.store);
  assert.equal((await coverLink(TABLE, TRIP, JAMES, bucket.store, db)).ok, false);

  await setCover(JPEG, { version: 2 });
  assert.equal((await coverLink(TABLE, TRIP, JAMES, bucket.store, db)).ok, true);
  await deleteCalendar(TABLE, TRIP, JAMES, NOW, db);
  assert.equal((await coverLink(TABLE, TRIP, JAMES, bucket.store, db)).ok, false);
});

test("a stored reference to another calendar's picture opens nothing", async () => {
  // Not reachable through the API, which refuses to store one. Written
  // straight into the table, because this check is the one that decides whose
  // pictures a member can see and must not lean on the edit having been right.
  await createCalendar(TABLE, OTHER, SARAH, "Sarah", NEW, NOW, db);
  const { ref } = await setCover(JPEG);
  const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
  await db.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { PK: calendarPk(OTHER), SK: SK.meta() },
      UpdateExpression: "SET coverImageUrl = :ref",
      ExpressionAttributeValues: { ":ref": ref },
    }),
  );
  assert.equal((await coverLink(TABLE, OTHER, SARAH, bucket.store, db)).ok, false);
});

// --- an event's photo --------------------------------------------------------
//
// The same bucket and the same checks, so what is tested here is what differs:
// who may send one, that the event's edit is where it is taken in, and that
// the link is signed for the event's members and for what the event shows now.

/** Luke, a plain member, adds the dinner; Priya is a member who did not. */
async function dinner() {
  await join(TRIP, LUKE);
  await join(TRIP, PRIYA);
  const made = await createEvent(TABLE, TRIP, DINNER, LUKE, NEW_EVENT, NOW, db);
  assert.equal(made.created, true);
}

/** Ask for an upload, "send" these bytes, and set the result as the dinner's photo. */
async function setPhoto(bytes, { type = "image/jpeg", size = bytes.length, version = 1, as = LUKE } = {}) {
  const started = await startEventPhotoUpload(
    TABLE, TRIP, DINNER, as, { contentType: type, size: bytes.length }, bucket.store, db,
  );
  assert.equal(started.ok, true);
  bucket.put(incomingPictureKey(parsePictureRef(started.ref)), bytes, size);
  const edited = await editEvent(
    TABLE, TRIP, DINNER, as, { imageKey: started.ref, version }, NOW, db, bucket.store,
  );
  return { ref: started.ref, edited };
}

test("whoever may edit an event is handed a form for its photo, and nobody else is", async () => {
  await dinner();
  const ask = (who, eventId = DINNER, request = { contentType: "image/jpeg", size: 1000 }) =>
    startEventPhotoUpload(TABLE, TRIP, eventId, who, request, bucket.store, db);

  const author = await ask(LUKE);
  const owner = await ask(JAMES);
  for (const started of [author, owner]) {
    assert.equal(started.ok, true);
    const ref = parsePictureRef(started.ref);
    assert.equal(ref.calendarId, TRIP);
    assert.equal(started.maxBytes, PICTURE_MAX_BYTES);
  }
  // Into the folder nothing is served from, with the type and size S3 will hold it to.
  assert.deepEqual(
    bucket.forms.map((form) => [form.key.startsWith(`incoming/${TRIP}/`), form.type, form.maxBytes]),
    [[true, "image/jpeg", PICTURE_MAX_BYTES], [true, "image/jpeg", PICTURE_MAX_BYTES]],
  );

  // A member of the calendar who neither added the event nor owns the calendar.
  assert.equal((await ask(PRIYA)).status, 403);
  // Signed in, and not in this calendar.
  assert.equal((await ask(SARAH)).status, 404);
  assert.equal((await ask(LUKE, "01EVNOSUCH000000000000000")).status, 404);
  // The same limits as a cover, refused before anything is signed.
  assert.equal((await ask(LUKE, DINNER, { contentType: "image/gif", size: 1000 })).status, 400);
  assert.equal(
    (await ask(LUKE, DINNER, { contentType: "image/jpeg", size: PICTURE_MAX_BYTES + 1 })).status,
    400,
  );
  assert.equal(bucket.forms.length, 2);
});

test("somebody who has left the calendar is not handed a form for their own event", async () => {
  await dinner();
  await join(TRIP, LUKE, "left");
  const started = await startEventPhotoUpload(
    TABLE, TRIP, DINNER, LUKE, { contentType: "image/jpeg", size: 1000 }, bucket.store, db,
  );
  assert.equal(started.status, 404);
});

test("a photo that arrived as it said is set by the event's edit", async () => {
  await dinner();
  const { ref, edited } = await setPhoto(JPEG);
  assert.equal(edited.ok, true);
  assert.equal(edited.event.imageKey, ref);
  assert.equal(edited.event.version, 2);
  // Moved, not copied and left: the upload is gone from where it landed.
  assert.deepEqual([...bucket.files.keys()], [pictureKey(parsePictureRef(ref))]);

  // An owner may replace it, as an owner may edit anything.
  const second = await setPhoto(PNG, { type: "image/png", version: 2, as: JAMES });
  assert.equal(second.edited.ok, true);
  assert.equal(second.edited.event.imageKey, second.ref);
});

test("a member who cannot edit the event cannot set its photo", async () => {
  await dinner();
  // Luke asks for the form and sends the file; Priya has learned the reference.
  const started = await startEventPhotoUpload(
    TABLE, TRIP, DINNER, LUKE, { contentType: "image/jpeg", size: JPEG.length }, bucket.store, db,
  );
  const incoming = incomingPictureKey(parsePictureRef(started.ref));
  bucket.put(incoming, JPEG);

  const edited = await editEvent(
    TABLE, TRIP, DINNER, PRIYA, { imageKey: started.ref, version: 1 }, NOW, db, bucket.store,
  );
  assert.equal(edited.status, 403);
  // And her trying has not taken Luke's upload in or thrown it away.
  assert.deepEqual([...bucket.files.keys()], [incoming]);
});

test("a file that is not a picture, or is too large, is refused as a photo and removed", async () => {
  await dinner();
  const page = await setPhoto(HTML);
  assert.equal(page.edited.status, 400);
  assert.equal(bucket.files.size, 0, "nothing is left behind");

  const wrong = await setPhoto(PNG, { type: "image/jpeg" });
  assert.equal(wrong.edited.status, 400);

  const big = await setPhoto(JPEG, { size: PICTURE_MAX_BYTES + 1 });
  assert.equal(big.edited.status, 400);
  assert.equal(bucket.files.size, 0);

  const nothingSent = await startEventPhotoUpload(
    TABLE, TRIP, DINNER, LUKE, { contentType: "image/jpeg", size: 1000 }, bucket.store, db,
  );
  const unsent = await editEvent(
    TABLE, TRIP, DINNER, LUKE, { imageKey: nothingSent.ref, version: 1 }, NOW, db, bucket.store,
  );
  assert.equal(unsent.status, 400);
});

test("an edit refused for something else does not take the picture in", async () => {
  await dinner();
  const started = await startEventPhotoUpload(
    TABLE, TRIP, DINNER, LUKE, { contentType: "image/jpeg", size: JPEG.length }, bucket.store, db,
  );
  const incoming = incomingPictureKey(parsePictureRef(started.ref));
  bucket.put(incoming, JPEG);

  const edited = await editEvent(
    TABLE, TRIP, DINNER, LUKE, { title: "  ", imageKey: started.ref, version: 1 }, NOW, db, bucket.store,
  );
  assert.equal(edited.status, 400);
  assert.deepEqual([...bucket.files.keys()], [incoming]);
});

test("an event cannot be pointed at a web address, another calendar's picture, or one in use", async () => {
  await dinner();
  const set = (imageKey, version = 1) =>
    editEvent(TABLE, TRIP, DINNER, JAMES, { imageKey, version }, NOW, db, bucket.store);

  assert.equal((await set("https://example.com/a.jpg")).status, 400);
  assert.equal((await set(7)).status, 400);

  await createCalendar(TABLE, OTHER, SARAH, "Sarah", NEW, NOW, db);
  const theirs = await startCoverUpload(
    TABLE, OTHER, SARAH, { contentType: "image/jpeg", size: JPEG.length }, bucket.store, db,
  );
  bucket.put(incomingPictureKey(parsePictureRef(theirs.ref)), JPEG);
  assert.equal((await set(theirs.ref)).status, 400);
  assert.equal(bucket.files.size, 1, "and her picture is not removed for his trying");

  // The calendar's own cover: taken in once, so there is nothing to take in
  // again, and the cover is not removed when the event later moves on.
  const cover = await setCover(JPEG);
  assert.equal((await set(cover.ref)).status, 400);
  assert.ok(bucket.files.has(pictureKey(parsePictureRef(cover.ref))));
});

test("a path on a phone is dropped, and only a bundled picture is kept on a create", async () => {
  await join(TRIP, LUKE);
  const path = "file:///var/mobile/Containers/Data/Application/ABC/Library/Caches/ImagePicker/1.jpg";
  const made = await createEvent(TABLE, TRIP, DINNER, LUKE, { ...NEW_EVENT, imageKey: path }, NOW, db);
  assert.equal(made.created, true);
  assert.equal("imageKey" in made.event, false);

  // The edit goes through, without the path and without touching what is there.
  const bundled = await editEvent(
    TABLE, TRIP, DINNER, LUKE, { imageKey: "fado", version: 1 }, NOW, db, bucket.store,
  );
  assert.equal(bundled.event.imageKey, "fado");
  const edited = await editEvent(
    TABLE, TRIP, DINNER, LUKE, { title: "Late dinner", imageKey: path, version: 2 }, NOW, db, bucket.store,
  );
  assert.equal(edited.ok, true);
  assert.equal(edited.event.title, "Late dinner");
  assert.equal(edited.event.imageKey, "fado");

  const OTHER_EVENT = "01EVLUNCH0000000000000000";
  const withKey = await createEvent(
    TABLE, TRIP, OTHER_EVENT, LUKE, { ...NEW_EVENT, imageKey: "roast" }, NOW, db,
  );
  assert.equal(withKey.event.imageKey, "roast");

  // A reference cannot exist before the event does, so one on a create is
  // not something this server signed for it.
  const THIRD = "01EVBRUNCH000000000000000";
  const started = await startEventPhotoUpload(
    TABLE, TRIP, DINNER, LUKE, { contentType: "image/jpeg", size: JPEG.length }, bucket.store, db,
  );
  bucket.put(incomingPictureKey(parsePictureRef(started.ref)), JPEG);
  const withRef = await createEvent(
    TABLE, TRIP, THIRD, LUKE, { ...NEW_EVENT, imageKey: started.ref }, NOW, db,
  );
  assert.equal("imageKey" in withRef.event, false);
});

test("replacing or removing a photo removes the picture it replaced", async () => {
  await dinner();
  const first = await setPhoto(JPEG);
  const second = await setPhoto(PNG, { type: "image/png", version: 2 });
  assert.equal(second.edited.ok, true);
  assert.deepEqual([...bucket.files.keys()], [pictureKey(parsePictureRef(second.ref))]);
  assert.notEqual(first.ref, second.ref);

  // The phone sends the whole row with every edit, the photo it already has
  // included. That is not an upload, and it removes nothing.
  const same = await editEvent(
    TABLE, TRIP, DINNER, LUKE, { title: "Late dinner", imageKey: second.ref, version: 3 }, NOW, db,
    bucket.store,
  );
  assert.equal(same.ok, true);
  assert.equal(same.event.imageKey, second.ref);
  // An edit that does not mention the photo leaves it alone, as a build from
  // before photos were uploaded would send.
  const silent = await editEvent(
    TABLE, TRIP, DINNER, LUKE, { title: "Dinner", version: 4 }, NOW, db, bucket.store,
  );
  assert.equal(silent.event.imageKey, second.ref);
  assert.equal(bucket.files.size, 1);

  const removed = await editEvent(
    TABLE, TRIP, DINNER, LUKE, { imageKey: null, version: 5 }, NOW, db, bucket.store,
  );
  assert.equal(removed.ok, true);
  assert.equal("imageKey" in removed.event, false);
  assert.equal(bucket.files.size, 0);
});

test("deleting an event removes its photo", async () => {
  await dinner();
  await setPhoto(JPEG);
  assert.equal(bucket.files.size, 1);
  const deleted = await deleteEvent(TABLE, TRIP, DINNER, LUKE, db, bucket.store);
  assert.equal(deleted.ok, true);
  assert.equal(bucket.files.size, 0);
});

test("a photo taken in for an edit that loses the race is not left behind", async () => {
  await dinner();
  const started = await startEventPhotoUpload(
    TABLE, TRIP, DINNER, LUKE, { contentType: "image/jpeg", size: JPEG.length }, bucket.store, db,
  );
  bucket.put(incomingPictureKey(parsePictureRef(started.ref)), JPEG);
  await editEvent(TABLE, TRIP, DINNER, JAMES, { title: "Moved on", version: 1 }, NOW, db, bucket.store);

  const stale = await editEvent(
    TABLE, TRIP, DINNER, LUKE, { imageKey: started.ref, version: 1 }, NOW, db, bucket.store,
  );
  assert.equal(stale.status, 409);
  assert.equal(bucket.files.size, 0);
});

test("every member is handed a link to an event's photo, and nobody else is", async () => {
  await dinner();
  assert.equal((await eventPhotoLink(TABLE, TRIP, DINNER, LUKE, bucket.store, db)).ok, false);

  const { ref } = await setPhoto(JPEG);
  // The author, an owner, and a member who could not have set it.
  for (const who of [LUKE, JAMES, PRIYA]) {
    const link = await eventPhotoLink(TABLE, TRIP, DINNER, who, bucket.store, db);
    assert.equal(link.ok, true, who);
    assert.equal(link.ref, ref);
    assert.ok(link.url.includes(pictureKey(parsePictureRef(ref))));
    assert.equal(link.expiresIn, 300);
  }

  // Signed in, and not in this calendar.
  const stranger = await eventPhotoLink(TABLE, TRIP, DINNER, SARAH, bucket.store, db);
  assert.equal(stranger.ok, false);
  assert.equal(stranger.status, 404);

  for (const status of ["left", "removed"]) {
    await join(TRIP, PRIYA, status);
    const link = await eventPhotoLink(TABLE, TRIP, DINNER, PRIYA, bucket.store, db);
    assert.equal(link.ok, false, status);
  }

  assert.equal(
    (await eventPhotoLink(TABLE, TRIP, "01EVNOSUCH000000000000000", JAMES, bucket.store, db)).ok,
    false,
  );
});

test("there is no link for a bundled photo, a removed one, or a deleted calendar", async () => {
  await dinner();
  await editEvent(TABLE, TRIP, DINNER, LUKE, { imageKey: "fado", version: 1 }, NOW, db, bucket.store);
  assert.equal((await eventPhotoLink(TABLE, TRIP, DINNER, LUKE, bucket.store, db)).ok, false);

  await setPhoto(JPEG, { version: 2 });
  assert.equal((await eventPhotoLink(TABLE, TRIP, DINNER, LUKE, bucket.store, db)).ok, true);
  // The cover's route answers for the cover and never for an event's photo.
  assert.equal((await coverLink(TABLE, TRIP, LUKE, bucket.store, db)).ok, false);

  await editEvent(TABLE, TRIP, DINNER, LUKE, { imageKey: null, version: 3 }, NOW, db, bucket.store);
  assert.equal((await eventPhotoLink(TABLE, TRIP, DINNER, LUKE, bucket.store, db)).ok, false);

  await setPhoto(JPEG, { version: 4 });
  await deleteCalendar(TABLE, TRIP, JAMES, NOW, db);
  assert.equal((await eventPhotoLink(TABLE, TRIP, DINNER, JAMES, bucket.store, db)).ok, false);
});

test("a stored reference to another calendar's picture opens nothing through an event", async () => {
  // Not reachable through the API, which refuses to store one. Written
  // straight into the table, for the same reason as the cover's test.
  await createCalendar(TABLE, OTHER, SARAH, "Sarah", NEW, NOW, db);
  const LUNCH = "01EVLUNCH0000000000000000";
  await createEvent(TABLE, OTHER, LUNCH, SARAH, NEW_EVENT, NOW, db);
  await dinner();
  const { ref } = await setPhoto(JPEG);
  const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
  await db.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { PK: calendarPk(OTHER), SK: SK.event(LUNCH) },
      UpdateExpression: "SET imageKey = :ref",
      ExpressionAttributeValues: { ":ref": ref },
    }),
  );
  assert.equal((await eventPhotoLink(TABLE, OTHER, LUNCH, SARAH, bucket.store, db)).ok, false);
});
