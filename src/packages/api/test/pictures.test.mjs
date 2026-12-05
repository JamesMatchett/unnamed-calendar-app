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

const { coverLink, createCalendar, deleteCalendar, editCalendar, startCoverUpload } = await import(
  "../dist/index.mjs"
);

const JAMES = "01USERJAMES00000000000000";
const SARAH = "01USERSARAH00000000000000";
const LUKE = "01USERLUKE000000000000000";
const TRIP = "01CALTRIP0000000000000000";
const OTHER = "01CALOTHER000000000000000";
const NOW = "2026-12-05T12:00:00.000Z";

const NEW = {
  name: "Berlin",
  mode: "bounded",
  defaultTz: "Europe/London",
  collectAvailability: true,
  allowMemberEvents: true,
  travelMode: "plane",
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
