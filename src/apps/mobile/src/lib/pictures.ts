import {
  type PictureRef,
  type PictureType,
  parsePictureRef,
  pictureTypeForName,
} from "@calder/core";
import { Directory, File, Paths, UploadType } from "expo-file-system";

import { call } from "@/lib/api";
import { getIdToken } from "@/lib/auth";

/**
 * Uploaded pictures on this phone (§3.4): sending one, and keeping a copy of
 * one somebody else sent.
 *
 * A calendar's cover and an event's photo are each stored as a reference,
 * `pic:{calendar}/{id}.jpg`, and a reference is not something an image view
 * can open. There is no address
 * for the picture: the server hands a link to members of the calendar, good
 * for five minutes. So the phone fetches the picture once, keeps it in its
 * cache folder under the reference's name, and draws that file. After the
 * first time a cover costs no network and works offline.
 *
 * The cache folder, not the documents folder: iOS may empty it when the phone
 * is short of space, and that is fine, because the server has the picture and
 * this fetches it again.
 */

function folder(): Directory {
  const dir = new Directory(Paths.cache, "pictures");
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  return dir;
}

const fileFor = (ref: PictureRef): File =>
  new File(folder(), `${ref.calendarId}-${ref.pictureId}.${ref.extension}`);

/** The file a reference is kept in on this phone, if it has been fetched. */
export function cachedPicture(value: string): string | null {
  const ref = parsePictureRef(value);
  if (ref === null) return null;
  try {
    const file = fileFor(ref);
    return file.exists ? file.uri : null;
  } catch {
    return null;
  }
}

// One fetch per reference however many places are drawing it: the Calendars
// list and a calendar's own screen can both ask in the same second.
const fetching = new Map<string, Promise<string | null>>();

/**
 * The local file for a reference, fetched if this phone does not have it.
 *
 * `eventId` says whose picture it is. The server is never asked for a picture
 * by name, only for what a calendar or an event shows now, so an event's
 * photo is asked for through its event and a cover through its calendar.
 *
 * Null when it cannot be had: offline, signed out, no longer a member, or the
 * calendar has moved on to another cover. None of those is worth telling the
 * person about. The cover is drawn as absent, and this is asked again the
 * next time a screen showing it is opened; a screen already open does not
 * keep trying.
 */
export function fetchPicture(value: string, eventId?: string): Promise<string | null> {
  const have = cachedPicture(value);
  if (have !== null) return Promise.resolve(have);

  const running = fetching.get(value);
  if (running !== undefined) return running;

  const started = download(value, eventId).finally(() => fetching.delete(value));
  fetching.set(value, started);
  return started;
}

async function download(value: string, eventId?: string): Promise<string | null> {
  const ref = parsePictureRef(value);
  if (ref === null) return null;
  const token = await getIdToken();
  if (token === null) return null;

  const link = await call<{ ref: string; url: string }>({
    method: "GET",
    path:
      eventId === undefined
        ? `/v1/calendars/${ref.calendarId}/cover`
        : `/v1/calendars/${ref.calendarId}/events/${eventId}/photo`,
    token,
  });
  // The link is for whatever the calendar or the event shows NOW. If that is
  // no longer the picture this was asked for, saving it under this name would
  // show the new one wherever the old reference is still drawn; the sync will
  // bring the new reference and that will be fetched under its own name.
  if (!link.ok || link.value.ref !== value) return null;

  try {
    const file = fileFor(ref);
    await File.downloadFileAsync(link.value.url, file, { idempotent: true });
    return file.uri;
  } catch (cause) {
    if (__DEV__) console.warn("[pictures] could not fetch a picture", cause);
    return null;
  }
}

export type UploadOutcome =
  /** Sent. The cover, or the event's photo, can now be set to this reference. */
  | { kind: "sent"; ref: string }
  /** Might work later: offline, a timeout, a server having a bad minute. */
  | { kind: "later"; detail: string }
  /**
   * Will never work: not allowed, not a picture, too large. `status` is the
   * answer that said so, for a caller that treats "the server has not heard
   * of this" (404) differently from "no".
   */
  | { kind: "refused"; detail: string; status: number };

/** Send a picture from this phone as a calendar's cover. Owners only. */
export const uploadCover = (calendarId: string, file: File, token: string): Promise<UploadOutcome> =>
  upload(`/v1/calendars/${calendarId}/cover`, file, token);

/** Send a picture from this phone as an event's photo. For whoever may edit the event. */
export const uploadEventPhoto = (
  calendarId: string,
  eventId: string,
  file: File,
  token: string,
): Promise<UploadOutcome> =>
  upload(`/v1/calendars/${calendarId}/events/${eventId}/photo`, file, token);

/**
 * Send a picture from this phone.
 *
 * Two requests. The API is asked for somewhere to send it and answers with a
 * form signed for one file of this type; the file then goes straight to
 * storage through that form. Neither changes the calendar or the event: the
 * caller sets the reference that comes back as the cover or the photo, and
 * that edit is where the server checks what arrived.
 */
async function upload(path: string, file: File, token: string): Promise<UploadOutcome> {
  // By its name, which is all there is to go on here. The picker always hands
  // over a .jpg; anything else is refused by the server, which reads the bytes.
  const type: PictureType = pictureTypeForName(file.name) ?? "image/jpeg";

  const started = await call<{
    ref: string;
    upload: { url: string; fields: Record<string, string> };
  }>({
    method: "POST",
    path,
    body: { contentType: type, size: file.size },
    token,
  });
  if (!started.ok) {
    const { error } = started;
    // Only the answers that are about this picture or this person: a body the
    // server will not take, not allowed, not a member. Anything else (a stale
    // token, being asked to slow down, a timeout) says nothing about the
    // picture, and dropping it for that would lose what the person picked.
    if (error.kind === "status" && [400, 403, 404].includes(error.status)) {
      return { kind: "refused", detail: error.detail, status: error.status };
    }
    return { kind: "later", detail: error.detail };
  }

  let status: number;
  try {
    const sent = await file.upload(started.value.upload.url, {
      httpMethod: "POST",
      uploadType: UploadType.MULTIPART,
      // The form's own fields first and the file last, under this name: S3
      // ignores every field that comes after the file.
      fieldName: "file",
      mimeType: type,
      parameters: started.value.upload.fields,
    });
    status = sent.status;
  } catch (cause) {
    return { kind: "later", detail: String(cause) };
  }
  // 400 and 413 are storage saying the file itself breaks the form's rules,
  // too large above all. Everything else is tried again with a fresh form: a
  // 403 from storage is as likely a form that lapsed on a slow connection, or
  // a phone whose clock is wrong, as anything the picture did.
  if (status === 400 || status === 413) {
    return { kind: "refused", detail: `storage refused the picture (${status})`, status };
  }
  if (status < 200 || status >= 300) {
    return { kind: "later", detail: `storage answered ${status}` };
  }

  // Kept under the reference's name, so this phone never downloads the
  // picture it has just sent and the picture does not blink when the path is
  // swapped for the reference.
  const ref = parsePictureRef(started.value.ref);
  if (ref !== null) {
    try {
      const copy = fileFor(ref);
      if (!copy.exists) file.copySync(copy);
    } catch {
      // Not worth failing an upload that worked. It is fetched like any other.
    }
  }
  return { kind: "sent", ref: started.value.ref };
}

/**
 * The file a stored path points at, if it is still on this phone.
 *
 * A path kept in the database is absolute, and iOS moves an app's storage
 * when the app is updated, so a path written by the last build can name a
 * folder that no longer exists while the file sits untouched in the new one.
 * The file's name is looked for in the two folders pictures are picked into
 * before it is given up on.
 */
export function pickedFile(uri: string): File | null {
  try {
    const direct = new File(uri);
    if (direct.exists) return direct;
    for (const place of ["ImageManipulator", "ImagePicker"]) {
      const moved = new File(Paths.cache, place, direct.name);
      if (moved.exists) return moved;
    }
  } catch {
    // Not a path this phone can read at all, which is the same answer.
  }
  return null;
}
