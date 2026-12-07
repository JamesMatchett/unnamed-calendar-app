/**
 * Identifiers are ULIDs, never auto-increment counters.
 *
 * DynamoDB has no sequences, and emulating one means an atomic counter on a
 * single item — a hot key, an extra write per creation, and a value that cannot
 * be generated offline. The offline-first client in Architecture.md §5.3 depends
 * on being able to mint an id with no network, which is also what makes writes
 * idempotent by primary key.
 *
 * ULIDs additionally sort lexicographically by creation time, which several key
 * shapes rely on.
 */

/**
 * ULID generation, implemented here rather than taken from the `ulid` package.
 *
 * That package refuses to run without a cryptographic PRNG, and Hermes ships no
 * WebCrypto, so it throws `PRNG_DETECT` on device. Polyfilling crypto to satisfy
 * it would be a dependency and a native module for something this small, and it
 * would leave core claiming to be dependency-free while not being so.
 *
 * Crockford base32: 10 characters of millisecond timestamp followed by 16 of
 * randomness. Lexicographic order therefore matches creation order, which
 * several key shapes rely on.
 */
const ENCODING = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // no I, L, O or U
const TIME_LENGTH = 10;
const RANDOM_LENGTH = 16;

/**
 * Uses the platform's cryptographic source when there is one, and falls back to
 * `Math.random` when there is not.
 *
 * The fallback is acceptable because these are identifiers, not secrets: they
 * are unguessable enough to avoid collisions and never used to authorise
 * anything. Invite tokens are a different matter and are minted server-side with
 * real entropy (§7.1).
 */
function randomByte(): number {
  // Structurally typed: core's lib is ES2022 with no DOM, so the `Crypto` type
  // does not exist here, and the runtime may not provide it either.
  const webCrypto = (
    globalThis as {
      crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array };
    }
  ).crypto;

  if (webCrypto?.getRandomValues) {
    const buffer = new Uint8Array(1);
    webCrypto.getRandomValues(buffer);
    return buffer[0] ?? 0;
  }
  return Math.floor(Math.random() * 256);
}

function encodeTime(now: number): string {
  let out = "";
  let remaining = now;
  for (let i = TIME_LENGTH - 1; i >= 0; i -= 1) {
    const mod = remaining % 32;
    out = (ENCODING[mod] ?? "0") + out;
    remaining = (remaining - mod) / 32;
  }
  return out;
}

function encodeRandom(): string {
  let out = "";
  for (let i = 0; i < RANDOM_LENGTH; i += 1) {
    out += ENCODING[randomByte() % 32] ?? "0";
  }
  return out;
}

/** A new ULID: sortable by creation time, generatable offline. */
export const ulid = (now: number = Date.now()): string =>
  encodeTime(now) + encodeRandom();

declare const brand: unique symbol;

/** Nominal typing, so a CalendarId cannot be passed where an EventId is meant. */
type Brand<T, B extends string> = T & { readonly [brand]: B };

export type UserId = Brand<string, "UserId">;
export type CalendarId = Brand<string, "CalendarId">;
export type EventId = Brand<string, "EventId">;
export type SuggestionId = Brand<string, "SuggestionId">;
export type NotificationId = Brand<string, "NotificationId">;
export type FestivalId = Brand<string, "FestivalId">;
export type FestivalSessionId = Brand<string, "FestivalSessionId">;
export type ArtistId = Brand<string, "ArtistId">;

/**
 * The Cognito `sub`. Deliberately NOT the user id — see §3.2. It appears only in
 * the identity mapping item, so that rebuilding the user pool or changing IdP
 * does not invalidate every key in the table.
 */
export type CognitoSub = Brand<string, "CognitoSub">;

export const newUserId = (): UserId => ulid() as UserId;
export const newCalendarId = (): CalendarId => ulid() as CalendarId;
export const newEventId = (): EventId => ulid() as EventId;
export const newSuggestionId = (): SuggestionId => ulid() as SuggestionId;
export const newNotificationId = (): NotificationId => ulid() as NotificationId;
export const newArtistId = (): ArtistId => ulid() as ArtistId;

/** Escape hatch for ids arriving from the wire or from SQLite. */
export const asUserId = (s: string): UserId => s as UserId;
export const asCognitoSub = (s: string): CognitoSub => s as CognitoSub;
export const asCalendarId = (s: string): CalendarId => s as CalendarId;
export const asEventId = (s: string): EventId => s as EventId;
export const asArtistId = (s: string): ArtistId => s as ArtistId;

/**
 * The id of a person's own private calendar, which is not minted but derived.
 *
 * It used to be a fresh ULID per install. That made every reinstall, and every
 * second phone, a second "My own plans": the new install created its own before
 * it had heard of the first, and then pulled the first as well. Deriving the id
 * from the account means every install of one account asks for the same
 * calendar, and the create, which is idempotent by id, finds it already there.
 *
 * The prefix is what makes it safe to derive from something other members can
 * see. No ULID can start with it (Crockford base32 has no O), so it cannot
 * collide with a minted id, and the API can tell from the id alone whose
 * calendar this is and refuse anybody else who asks for it.
 */
const OWN_PLANS_PREFIX = "OWN";

export const ownPlansCalendarId = (userId: string): CalendarId =>
  `${OWN_PLANS_PREFIX}${userId}` as CalendarId;

export const isOwnPlansCalendarId = (calendarId: string): boolean =>
  calendarId.startsWith(OWN_PLANS_PREFIX);

/**
 * The id of the calendar behind a one-off event: an event that is in none of
 * a person's calendars, made to ask chosen people to (decision 50).
 *
 * Such an event still has to live somewhere, because everything that makes an
 * event shared (who may see it, answers, the change feed) belongs to a
 * calendar. So it gets a calendar of its own, which no screen draws as one.
 *
 * Told by its id, for the reason a person's own plans is (above): the rules
 * that differ are the server's to enforce, and an id cannot be edited, cannot
 * be missing from an item an older build wrote, and is in every request that
 * names a calendar. No link can be made for one; people are asked by name.
 * The prefix holds an O, so no minted id starts with it, and it is not the
 * own-plans prefix, so the two kinds cannot be mistaken for each other.
 */
const ONE_OFF_PREFIX = "ONE";

export const newOneOffCalendarId = (): CalendarId =>
  `${ONE_OFF_PREFIX}${ulid()}` as CalendarId;

/**
 * How many things, events and calendars together, one person may ask another
 * to while the two are not friends and the other does not take invites from
 * anybody (decision 57).
 *
 * Those invites are kept and not shown, so nothing else stops them piling up
 * behind a friend request, and the number beside the request is the one
 * thing the person is told. It is a count of what was asked, not of what is
 * still waiting, and starts again when the two become friends. Five is
 * enough for somebody planning in earnest with a person they have just
 * added. Here because the server enforces it and the phone says it.
 */
export const KEPT_INVITES_MAX = 5;

/**
 * Whether an id has the shape of one this app mints.
 *
 * The phone makes the ids of calendars and events, so the server is handed
 * whatever a client chooses to send, and other people's phones are sent
 * those ids and put them in the paths of their own requests. An id holding a
 * slash, dots or a question mark would send such a request somewhere else,
 * and one long enough would not fit in a key built from it. Every id this
 * app has ever minted is capital letters and digits and about this long (a
 * ULID, or one behind a three-letter prefix).
 *
 * So a calendar or an event is not made with any other (the one exception
 * is a person's own plans, whose id holds their account's and is sent to
 * nobody else). And because rows made before that was checked may be there,
 * it is checked again at each place an id is handed to somebody OUTSIDE the
 * calendar, who has had no chance to see what they are joining: an invite
 * by name, the calendar's link, and the event of a one-off.
 */
export const isMintedId = (id: unknown): id is string =>
  typeof id === "string" && /^[0-9A-Z]{20,32}$/.test(id);

/** Whether a calendar id is one somebody may be asked to (isMintedId). */
export const isAskableCalendarId = (calendarId: unknown): calendarId is CalendarId =>
  isMintedId(calendarId);

export const isOneOffCalendarId = (calendarId: string): boolean =>
  calendarId.startsWith(ONE_OFF_PREFIX);

// --- invite links ------------------------------------------------------------

const INVITE_TOKEN = /^[0-9a-f]{32}$/;

/**
 * The shape of an invite link's token: sixteen random bytes in lower-case hex
 * (decision 49). The server makes them; this only says what one looks like,
 * so the server can turn junk away before a read and the phone can tell a
 * pasted link from a pasted anything else.
 */
export const isInviteToken = (value: unknown): value is string =>
  typeof value === "string" && INVITE_TOKEN.test(value);

/**
 * The token in whatever somebody pasted, or null if there is none.
 *
 * People paste what they were sent, not what a field asks for: the link, the
 * link with the rest of the message round it, the link with a full stop the
 * sentence ended on, or the code on its own. So this looks for `/join/` and a
 * token after it anywhere in the text, whichever site or scheme is in front,
 * and failing that accepts the text if the whole of it is a token.
 *
 * Capitals are lowered first. A token never has any, so nothing is lost, and
 * a keyboard that capitalised the first letter has not broken the link.
 */
export function inviteTokenFrom(pasted: string): string | null {
  const text = pasted.trim().toLowerCase();
  if (isInviteToken(text)) return text;
  const found = /\/join\/([0-9a-f]{32})(?![0-9a-f])/.exec(text);
  return found?.[1] ?? null;
}
