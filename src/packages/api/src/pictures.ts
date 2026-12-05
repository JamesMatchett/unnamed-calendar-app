/**
 * Uploaded pictures (§3.4): a calendar's cover, kept where only its members
 * can reach it.
 *
 * THE BYTES NEVER PASS THROUGH HERE. The phone asks for somewhere to send a
 * picture and is handed a form that S3 itself will accept, once, for one key,
 * one type and a bounded size. Reading is the same in reverse: a member asks,
 * and is handed a link that works for five minutes. This code signs and
 * checks; S3 carries.
 *
 * THREE CHECKS, AT THREE MOMENTS, because each catches what the others cannot:
 *
 *   asking     the declared type and size are refused here if they break the
 *              rules, so an honest client is told why before it sends anything.
 *   sending    the form is signed for that type and a size range, so S3 turns
 *              away a body that is too big however the client describes it.
 *   setting    before a calendar may point at a picture, its first bytes are
 *              read back and must be the picture they claim to be. A type is
 *              something the sender types; these are what a decoder is given.
 *              It is the header that is read, not the whole file decoded: a
 *              file that starts as a JPEG and continues as rubbish passes,
 *              and is served as a JPEG that will not draw.
 *
 * AN UPLOAD LANDS IN ONE FOLDER AND IS SERVED FROM ANOTHER. A signed form is
 * not used up by being used: until it lapses it will take another file for the
 * same key. So a form only ever writes under incoming/, and setting a cover
 * copies the file out to cal/ and checks the copy. Nothing a sender holds can
 * write to cal/, which is the only place a link is ever signed for. The same
 * split is why an old reference cannot be set again: there is nothing under
 * incoming/ for it, and storage empties that folder after a day.
 *
 * WHO MAY READ. The bucket is private and there is no public address for
 * anything in it. The one way to a picture is the download route, which signs
 * a link only for an active member of the calendar, and only for the picture
 * that calendar currently shows. A picture uploaded and never set, or one that
 * has been replaced, has no route to it at all.
 */

import type { CalendarId, PictureRef, PictureType, UserId } from "@calder/core";
import {
  PICTURE_MAX_BYTES,
  PICTURE_TYPES,
  isOwner,
  isPictureType,
  incomingPictureKey,
  parsePictureRef,
  pictureKey,
  pictureRef,
  pictureRefType,
  sniffPictureType,
  ulid,
} from "@calder/core";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import { accessTo } from "./access.js";
import { client } from "./db.js";

/** How long a signed form or link works for, in seconds. */
export const LINK_SECONDS = 300;

/** Enough to tell the three formats apart, with room to spare. */
const HEAD_BYTES = 16;

/**
 * Where pictures are kept. An interface so the rules above can be tested
 * without a bucket: the tests hand in one made of a Map.
 */
export interface PictureStore {
  /** A form S3 will accept one file through, of this type and at most this size. */
  uploadForm(
    key: string,
    type: PictureType,
    maxBytes: number,
  ): Promise<{ url: string; fields: Record<string, string> }>;
  /** Copy a file to another key. False when there is nothing at the first. */
  copy(from: string, to: string): Promise<boolean>;
  /** A stored file's size and first bytes, or null when nothing is there. */
  peek(key: string): Promise<{ size: number; head: Uint8Array } | null>;
  /** A link that fetches the file for a short while, served as this type. */
  downloadLink(key: string, type: PictureType): Promise<string>;
  remove(key: string): Promise<void>;
}

let s3: S3Client | undefined;

function bucket(): string {
  const name = process.env["CALDER_MEDIA_BUCKET"];
  // Thrown, not defaulted: a made-up bucket name would sign links to nowhere
  // and every upload would fail at S3 with nothing here to say why.
  if (name === undefined || name === "") throw new Error("CALDER_MEDIA_BUCKET is not set");
  return name;
}

/** The real store. Nothing is read from the environment until it is used. */
export const s3Pictures: PictureStore = {
  async uploadForm(key, type, maxBytes) {
    s3 ??= new S3Client({});
    return createPresignedPost(s3, {
      Bucket: bucket(),
      Key: key,
      // Both are enforced by S3 when the file arrives, not by this code and
      // not by the sender: a body over the range, or a form whose type field
      // was changed, is refused with nothing stored.
      Conditions: [
        ["content-length-range", 1, maxBytes],
        ["eq", "$Content-Type", type],
      ],
      Fields: { "Content-Type": type },
      Expires: LINK_SECONDS,
    });
  },

  async copy(from, to) {
    s3 ??= new S3Client({});
    try {
      await s3.send(
        new CopyObjectCommand({
          Bucket: bucket(),
          // The keys are letters, digits, slashes and one dot (parsePictureRef),
          // so there is nothing in them to escape.
          CopySource: `${bucket()}/${from}`,
          Key: to,
        }),
      );
      return true;
    } catch (cause) {
      if ((cause as { name?: string }).name === "NoSuchKey") return false;
      throw cause;
    }
  },

  async peek(key) {
    s3 ??= new S3Client({});
    try {
      const got = await s3.send(
        new GetObjectCommand({ Bucket: bucket(), Key: key, Range: `bytes=0-${HEAD_BYTES - 1}` }),
      );
      // "bytes 0-15/48211": the whole size is after the slash. ContentLength
      // is the length of the range, which is not what is being asked.
      const total = Number(/\/(\d+)$/.exec(got.ContentRange ?? "")?.[1]);
      const head = (await got.Body?.transformToByteArray()) ?? new Uint8Array();
      return { size: Number.isFinite(total) ? total : head.length, head };
    } catch (cause) {
      const name = (cause as { name?: string }).name;
      if (name === "NoSuchKey") return null;
      // An empty file has no first byte to give. The form refuses one, so
      // this is belt and braces, but it must read as "not a picture" and not
      // as a server error.
      if (name === "InvalidRange") return { size: 0, head: new Uint8Array() };
      throw cause;
    }
  },

  async downloadLink(key, type) {
    s3 ??= new S3Client({});
    return getSignedUrl(
      s3,
      new GetObjectCommand({ Bucket: bucket(), Key: key, ResponseContentType: type }),
      { expiresIn: LINK_SECONDS },
    );
  },

  async remove(key) {
    s3 ??= new S3Client({});
    await s3.send(new DeleteObjectCommand({ Bucket: bucket(), Key: key }));
  },
};

export type UploadStarted =
  | {
      readonly ok: true;
      /** What the calendar's cover is set to once the file has been sent. */
      readonly ref: string;
      readonly upload: { readonly url: string; readonly fields: Record<string, string> };
      readonly maxBytes: number;
    }
  | { readonly ok: false; readonly status: 400 | 403 | 404; readonly detail: string };

/**
 * Somewhere to send a cover picture for this calendar.
 *
 * Owners only, like every other setting: a cover is a setting, and a member
 * who cannot change the name cannot fill the bucket either.
 *
 * Nothing about the calendar changes here. The reference handed back means
 * nothing until an edit sets it as the cover, and that edit is where the file
 * itself is checked.
 */
export async function startCoverUpload(
  table: string,
  calendarId: CalendarId,
  actor: UserId,
  request: { readonly contentType?: unknown; readonly size?: unknown },
  pictures: PictureStore = s3Pictures,
  db: DynamoDBDocumentClient = client(),
): Promise<UploadStarted> {
  const access = await accessTo(table, calendarId, actor, db);
  if (!access.ok) return { ok: false, status: 404, detail: access.detail };
  if (!isOwner(access.membership)) {
    return { ok: false, status: 403, detail: "only an owner may change the cover" };
  }

  const { contentType, size } = request;
  if (!isPictureType(contentType)) {
    return { ok: false, status: 400, detail: "a picture must be a JPEG, a PNG or a WebP" };
  }
  if (typeof size !== "number" || !Number.isInteger(size) || size < 1) {
    return { ok: false, status: 400, detail: "size must be the file's length in bytes" };
  }
  if (size > PICTURE_MAX_BYTES) {
    return {
      ok: false,
      status: 400,
      detail: `a picture may be at most ${PICTURE_MAX_BYTES / (1024 * 1024)} MB`,
    };
  }

  const ref: PictureRef = { calendarId, pictureId: ulid(), extension: PICTURE_TYPES[contentType] };
  const upload = await pictures.uploadForm(incomingPictureKey(ref), contentType, PICTURE_MAX_BYTES);
  return { ok: true, ref: pictureRef(ref), upload, maxBytes: PICTURE_MAX_BYTES };
}

/**
 * Take in the upload a reference names: move it to where pictures are served
 * from, and say whether it is the picture it claims to be.
 *
 * Copied first and checked second, in that order on purpose. The sender can
 * still write to the incoming file, so a check made there could be passed
 * with one file and followed by another. The copy is out of their reach, and
 * it is the copy that is read. A copy that fails the check is removed, and
 * the incoming file goes either way.
 *
 * After this returns ok, the picture is at pictureKey(ref) and nothing points
 * at it yet. A caller that then fails to set it as the cover must remove it.
 */
export async function acceptUpload(
  ref: PictureRef,
  pictures: PictureStore = s3Pictures,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }> {
  const incoming = incomingPictureKey(ref);
  const key = pictureKey(ref);

  if (!(await pictures.copy(incoming, key))) {
    return { ok: false, detail: "no picture has been uploaded for that cover" };
  }
  await pictures.remove(incoming).catch(() => undefined);

  const found = await pictures.peek(key);
  const problem =
    found === null
      ? "no picture has been uploaded for that cover"
      : found.size > PICTURE_MAX_BYTES
        ? "that picture is too large"
        : sniffPictureType(found.head) !== pictureRefType(ref)
          ? "that file is not the kind of picture it says it is"
          : null;
  if (problem === null) return { ok: true };

  await pictures.remove(key).catch(() => undefined);
  return { ok: false, detail: problem };
}

export type CoverLink =
  | { readonly ok: true; readonly ref: string; readonly url: string; readonly expiresIn: number }
  | { readonly ok: false; readonly status: 404; readonly detail: string };

/**
 * A short-lived link to this calendar's cover, for somebody who is in it.
 *
 * accessTo is the whole of the permission: an active member of a calendar that
 * has not been deleted. Nobody names a picture when asking. The link is for
 * whatever the calendar shows now, so a reference learned some other way, or
 * kept by somebody who has since been removed, opens nothing.
 *
 * What this cannot do is take a picture back. A member who has fetched it has
 * it, as they would have a screenshot, and a link already handed out works
 * until it lapses.
 */
export async function coverLink(
  table: string,
  calendarId: CalendarId,
  actor: UserId,
  pictures: PictureStore = s3Pictures,
  db: DynamoDBDocumentClient = client(),
): Promise<CoverLink> {
  const access = await accessTo(table, calendarId, actor, db);
  if (!access.ok) return { ok: false, status: 404, detail: access.detail };

  const value = access.calendar.coverImageUrl;
  const ref = parsePictureRef(value);
  // The calendar id is checked again here, not trusted from the edit that
  // stored it: this is the line that decides whose pictures a member can see.
  if (value === undefined || ref === null || ref.calendarId !== calendarId) {
    return { ok: false, status: 404, detail: "this calendar's cover is not an uploaded picture" };
  }

  const url = await pictures.downloadLink(pictureKey(ref), pictureRefType(ref));
  return { ok: true, ref: value, url, expiresIn: LINK_SECONDS };
}
