/**
 * Uploaded pictures (§3.4): what may be sent, and how one is named.
 *
 * The rules live here because three places must agree on them. The phone
 * shrinks a picture to fit them before it asks, the server refuses a request
 * that breaks them, and the server checks the bytes that actually arrived
 * against them. Three copies of "which types, how big" is how the phone ends
 * up offering something the server will not take.
 *
 * A PICTURE IS NAMED BY A REFERENCE, NOT A URL. Nothing uploaded is public:
 * the bucket is private and the server hands a short-lived link to members of
 * the calendar, one request at a time. So what a calendar stores as its cover
 * is `pic:{calendarId}/{pictureId}.{ext}`, which says where the bytes are and
 * gives nobody a way to fetch them. The calendar id is inside the reference so
 * that a reference can never be pointed at another calendar's picture: the
 * server only accepts one whose calendar is the calendar being edited.
 */

import type { CalendarId } from "./ids.js";

/** The types a picture may be, and the extension each is stored under. */
export const PICTURE_TYPES = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
} as const;

export type PictureType = keyof typeof PICTURE_TYPES;
export type PictureExtension = (typeof PICTURE_TYPES)[PictureType];

/**
 * The largest picture the server will take: 5 MB.
 *
 * Far above what the phone sends. A cover shrunk to PICTURE_MAX_EDGE as a JPEG
 * is a few hundred kilobytes; the room is for a web client that sends a PNG.
 */
export const PICTURE_MAX_BYTES = 5 * 1024 * 1024;

/** The longest side, in pixels, the phone shrinks a picture to before sending. */
export const PICTURE_MAX_EDGE = 1600;

/** JPEG quality the phone saves at, 0 to 1. */
export const PICTURE_QUALITY = 0.8;

const EXTENSIONS: Record<string, PictureType> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

export const isPictureType = (value: unknown): value is PictureType =>
  typeof value === "string" && Object.hasOwn(PICTURE_TYPES, value);

/** The type a file name's extension claims, or null for one that is not taken. */
export function pictureTypeForName(name: string): PictureType | null {
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  return extension === undefined ? null : (EXTENSIONS[extension] ?? null);
}

/**
 * What a file's first bytes say it is, or null when they say nothing known.
 *
 * The declared type and the extension are whatever the sender typed. These
 * bytes are what a decoder will actually be handed, so they are what the
 * server believes. Twelve bytes are enough for all three formats.
 */
export function sniffPictureType(bytes: Uint8Array): PictureType | null {
  const starts = (signature: readonly number[], at = 0): boolean =>
    bytes.length >= at + signature.length && signature.every((b, i) => bytes[at + i] === b);

  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  // RIFF....WEBP: a RIFF container is also what a WAV or an AVI is, so the
  // form type at byte 8 is the half that matters.
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return null;
}

export interface PictureRef {
  readonly calendarId: CalendarId;
  readonly pictureId: string;
  readonly extension: PictureExtension;
}

const REF_PREFIX = "pic:";

// Letters and digits only on both sides of the slash, so a reference can never
// name a path outside its calendar's folder, whatever it is built into.
const REF = /^pic:([0-9A-Za-z]{1,64})\/([0-9A-HJKMNP-TV-Z]{26})\.(jpg|png|webp)$/;

export const pictureRef = (ref: PictureRef): string =>
  `${REF_PREFIX}${ref.calendarId}/${ref.pictureId}.${ref.extension}`;

export function parsePictureRef(value: unknown): PictureRef | null {
  if (typeof value !== "string") return null;
  const match = REF.exec(value);
  if (match === null) return null;
  return {
    calendarId: match[1] as CalendarId,
    pictureId: match[2] as string,
    extension: match[3] as PictureExtension,
  };
}

/** Whether a value claims to be a picture reference, well formed or not. */
export const looksLikePictureRef = (value: unknown): boolean =>
  typeof value === "string" && value.startsWith(REF_PREFIX);

/** The type a reference's extension stands for. */
export const pictureRefType = (ref: PictureRef): PictureType => EXTENSIONS[ref.extension] as PictureType;

/** Where a picture's bytes are kept once checked. One folder per calendar. */
export const pictureKey = (ref: PictureRef): string =>
  `cal/${ref.calendarId}/${ref.pictureId}.${ref.extension}`;

/**
 * Where an upload lands, before anything has looked at it.
 *
 * A different folder from pictureKey on purpose. The form a sender is given
 * can be used again until it lapses, so whatever it can write to cannot be
 * trusted to stay as it was when it was checked. It can only write here. A
 * picture is copied out to pictureKey, checked there, and nothing a sender
 * holds can touch that copy.
 */
export const incomingPictureKey = (ref: PictureRef): string =>
  `incoming/${ref.calendarId}/${ref.pictureId}.${ref.extension}`;
