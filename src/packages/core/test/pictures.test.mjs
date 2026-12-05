import assert from "node:assert/strict";
import { test } from "node:test";

import { isDeviceOnlyCover, isStorableCover } from "../dist/entities.js";
import { ulid } from "../dist/ids.js";
import {
  isPictureType,
  parsePictureRef,
  pictureKey,
  pictureRef,
  pictureRefType,
  pictureTypeForName,
  sniffPictureType,
} from "../dist/pictures.js";

const CAL = "01M91X363EZS23TKYZCKEMBFDA";
const OTHER = "01M5T37X8F79VJWCTWFN573Q4H";

const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const WEBP = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50]);
const WAV = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x41, 0x56, 0x45]);

test("only the three picture types are taken", () => {
  assert.equal(isPictureType("image/jpeg"), true);
  assert.equal(isPictureType("image/png"), true);
  assert.equal(isPictureType("image/webp"), true);
  assert.equal(isPictureType("image/gif"), false);
  assert.equal(isPictureType("image/svg+xml"), false);
  assert.equal(isPictureType("image/heic"), false);
  assert.equal(isPictureType("application/pdf"), false);
  // Not a key of the table, but a property of every object.
  assert.equal(isPictureType("toString"), false);
  assert.equal(isPictureType(undefined), false);
});

test("a file name's extension is read whatever its case, and jpeg is jpg", () => {
  assert.equal(pictureTypeForName("holiday.JPG"), "image/jpeg");
  assert.equal(pictureTypeForName("holiday.jpeg"), "image/jpeg");
  assert.equal(pictureTypeForName("a.b.png"), "image/png");
  assert.equal(pictureTypeForName("cover.webp"), "image/webp");
  assert.equal(pictureTypeForName("clip.gif"), null);
  assert.equal(pictureTypeForName("page.svg"), null);
  assert.equal(pictureTypeForName("photo.heic"), null);
  assert.equal(pictureTypeForName("run.jpg.exe"), null);
  assert.equal(pictureTypeForName("jpg"), null);
});

test("a file is what its first bytes say, not what it is called", () => {
  assert.equal(sniffPictureType(JPEG), "image/jpeg");
  assert.equal(sniffPictureType(PNG), "image/png");
  assert.equal(sniffPictureType(WEBP), "image/webp");
  // The same container as WebP, holding sound.
  assert.equal(sniffPictureType(WAV), null);
  assert.equal(sniffPictureType(new TextEncoder().encode("<svg xmlns=")), null);
  assert.equal(sniffPictureType(new TextEncoder().encode("<!doctype html>")), null);
  assert.equal(sniffPictureType(Uint8Array.from([0xff, 0xd8])), null);
  assert.equal(sniffPictureType(new Uint8Array()), null);
});

test("a reference round-trips and names one file in its calendar's folder", () => {
  const pictureId = ulid();
  const value = pictureRef({ calendarId: CAL, pictureId, extension: "jpg" });
  assert.equal(value, `pic:${CAL}/${pictureId}.jpg`);

  const parsed = parsePictureRef(value);
  assert.deepEqual(parsed, { calendarId: CAL, pictureId, extension: "jpg" });
  assert.equal(pictureKey(parsed), `cal/${CAL}/${pictureId}.jpg`);
  assert.equal(pictureRefType(parsed), "image/jpeg");
});

test("a reference that could name anything else is not a reference", () => {
  const id = ulid();
  for (const bad of [
    `pic:../${id}.jpg`,
    `pic:${CAL}/../${id}.jpg`,
    `pic:${CAL}/${id}.jpg/extra`,
    `pic:${CAL}/${id}.gif`,
    `pic:${CAL}/${id}`,
    `pic:${CAL}/short.jpg`,
    `pic:/${id}.jpg`,
    `pic:${CAL}%2F..%2F${OTHER}/${id}.jpg`,
    `PIC:${CAL}/${id}.jpg`,
    ` pic:${CAL}/${id}.jpg`,
    `pic:${CAL}/${id}.jpg\n`,
    null,
    42,
  ]) {
    assert.equal(parsePictureRef(bad), null, String(bad));
  }
});

test("the server keeps a bundled key or this calendar's own picture, nothing else", () => {
  const mine = pictureRef({ calendarId: CAL, pictureId: ulid(), extension: "jpg" });
  const theirs = pictureRef({ calendarId: OTHER, pictureId: ulid(), extension: "jpg" });

  assert.equal(isStorableCover("beach", CAL), true);
  assert.equal(isStorableCover(mine, CAL), true);
  // Another calendar's picture, which its members alone may see.
  assert.equal(isStorableCover(theirs, CAL), false);
  assert.equal(isStorableCover("pic:nonsense", CAL), false);
  assert.equal(isStorableCover("https://example.com/a.jpg", CAL), false);
  assert.equal(isStorableCover("file:///var/mobile/a.jpg", CAL), false);
  assert.equal(isStorableCover("/var/mobile/a.jpg", CAL), false);
  assert.equal(isStorableCover("", CAL), false);
});

test("an uploaded picture's reference is not a path on one phone", () => {
  const mine = pictureRef({ calendarId: CAL, pictureId: ulid(), extension: "jpg" });
  assert.equal(isDeviceOnlyCover(mine), false);
  assert.equal(isDeviceOnlyCover("file:///var/mobile/a.jpg"), true);
});
