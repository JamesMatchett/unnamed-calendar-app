/**
 * Item shapes for the single table. Architecture.md §4.3 is the specification.
 *
 * Every item carries `entityType`: the Stream consumer and the client's SQLite
 * writer both need to know what they are looking at without parsing keys.
 */

import { looksLikePictureRef, parsePictureRef } from "./pictures.js";
import type {
  ArtistId,
  CalendarId,
  EventId,
  FestivalId,
  FestivalSessionId,
  NotificationId,
  SuggestionId,
  UserId,
} from "./ids.js";
import type {
  EpochSeconds,
  EventTime,
  Instant,
  IsoDate,
  RRuleString,
  TimeZoneId,
} from "./time.js";

export interface BaseItem {
  readonly PK: string;
  readonly SK: string;
  readonly entityType: EntityType;
  readonly GSI1PK?: string;
  readonly GSI1SK?: string;
  /** Epoch SECONDS. One TTL attribute serves the whole table — see time.ts. */
  readonly expiresAt?: EpochSeconds;
}

export type EntityType =
  | "user"
  | "identity"
  | "handle"
  | "calendar"
  | "membership"
  | "event"
  | "rsvp"
  | "suggestion"
  | "availability"
  | "change"
  | "invite"
  | "pendingInvite"
  | "joinRequest"
  | "friend"
  | "friendRequest"
  | "inviteLimit"
  | "inviteTally"
  | "notification"
  | "festival"
  | "festivalSession"
  | "artist"
  | "artistAlias";

// --- identity --------------------------------------------------------------

export interface UserProfileItem extends BaseItem {
  readonly entityType: "user";
  readonly userId: UserId;
  readonly displayName: string;
  /**
   * The `&handle`, normalised (handles.ts), chosen by the person rather than
   * by a provider. Absent until they choose one; the HandleClaimItem for it is
   * what makes it unique (§3.2).
   */
  readonly handle?: string;
  /**
   * "Let anyone invite me" (§7.3, decision 56). True only when the person
   * turned it on; absent means off. Theirs alone to read: nothing shown to
   * anybody else may carry it.
   */
  readonly openInvites?: boolean;
  readonly avatarUrl?: string;
  readonly tz: TimeZoneId;
  readonly locale: string;
  /** User-selectable, defaults to 'agenda' (§3.5). Server-side so it follows them. */
  readonly homeTab: "agenda" | "calendars";
  /** Drives the inbox badge (§7.3). */
  readonly lastReadNotifAt?: Instant;
  readonly createdAt: Instant;
}

/** Maps a Cognito sub to our ULID. Several subs may map to one user (§3.2). */
export interface IdentityItem extends BaseItem {
  readonly entityType: "identity";
  readonly userId: UserId;
  readonly provider: "apple" | "google";
  readonly linkedAt: Instant;
}

/**
 * Who holds a handle. `PK = HANDLE#{handle}, SK = META`.
 *
 * Written with a condition so two people cannot claim one handle, and read back
 * by nothing: the profile carries the handle too, and this item exists only to
 * make the claim atomic. When the two disagree the profile is the truth and the
 * claim is stale, which the profile handler repairs (§3.2).
 */
export interface HandleClaimItem extends BaseItem {
  readonly entityType: "handle";
  readonly handle: string;
  readonly userId: UserId;
  readonly claimedAt: Instant;
}

// --- calendars and membership ---------------------------------------------

export type CalendarMode = "bounded" | "continuous";

/**
 * How people get to this calendar's thing. Purely presentational — it changes
 * the icon on arrivals and departures — but it lives on the calendar because a
 * road trip and a flight abroad are different enough that a plane on every
 * arrival reads as wrong for one of them.
 */
export type TravelMode = "plane" | "train" | "car" | "boat" | "walk";

export const TRAVEL_MODES: readonly TravelMode[] = [
  "plane",
  "train",
  "car",
  "boat",
  "walk",
];

export interface CalendarItem extends BaseItem {
  readonly entityType: "calendar";
  readonly calendarId: CalendarId;
  readonly name: string;
  readonly description?: string;
  readonly coverImageUrl?: string;
  /**
   * Nobody else may be invited. Absent on calendars made before the server kept
   * it, which the phone reads as "keep whatever I already believed".
   */
  readonly isPrivate?: boolean;
  readonly mode: CalendarMode;
  readonly startDate?: IsoDate;
  readonly endDate?: IsoDate;
  /** Events default to this, not the phone's zone (§3.5). */
  readonly defaultTz: TimeZoneId;
  readonly collectAvailability: boolean;
  /** Only meaningful when `collectAvailability` is set. Defaults to plane. */
  readonly travelMode: TravelMode;
  /** Default true. Every joiner is approved, with no exceptions (§7.1). */
  readonly requireApproval: boolean;
  readonly allowMemberInvites: boolean;
  /**
   * Default true — the Brief's premise is that friends submit events. Turning it
   * off makes the calendar curated rather than collaborative, which suits a
   * promoter or a tightly-run trip.
   */
  readonly allowMemberEvents: boolean;
  readonly sourceFestId?: FestivalId;
  /** Rotatable secret in the read-only ICS feed URL (§5.7). */
  readonly icsToken: string;
  /**
   * Which invite link is live: the SHA-256 of its token, never the token.
   * Absent when the calendar has no link. This one attribute is the whole of
   * "does this link still work": replacing the link is one write here, and
   * every older copy stops matching (§7.1, decision 49). Every member's phone
   * is sent this item, which is why it must not hold the token itself.
   */
  readonly inviteId?: string;
  /** 30-day restorable soft delete (§8.5). */
  readonly status: "active" | "deleted";
  readonly deletedAt?: Instant;
  readonly createdBy: UserId;
  readonly createdAt: Instant;
  /**
   * Bumped on every direct write, and asserted in a ConditionExpression by the
   * writer (§5.4). Calendar settings are edited by owners, ownership is flat,
   * and any owner may edit — so two of them changing the mode at once is a real
   * path rather than a theoretical one. A stale writer gets a 409 and re-syncs
   * instead of quietly winning.
   */
  readonly version: number;
  readonly updatedAt: Instant;
  /** Whose edit the current state reflects, so attribution survives a conflict. */
  readonly lastUpdatedBy: UserId;
}

export type MemberRole = "owner" | "member";

/**
 * Membership status is NOT a proxy for existence. Items are soft-deleted so that
 * departed members still resolve to a name on events they created — which means
 * the authorisation check must test `status === 'active'`, never mere presence.
 * Use `isActiveMember` in membership.ts rather than writing the test by hand.
 */
export type MemberStatus = "active" | "left" | "removed";

export interface MembershipItem extends BaseItem {
  readonly entityType: "membership";
  readonly calendarId: CalendarId;
  readonly userId: UserId;
  readonly role: MemberRole;
  readonly status: MemberStatus;
  /** Denormalised so departed and deleted users still render (§8.4, §8.5). */
  readonly displayName: string;
  readonly joinedAt: Instant;
  /**
   * How many times they have been let in, by any way in. Absent on a record
   * from before it was counted, and for whoever made the calendar. A write
   * that lets somebody in is made only if this is what its caller read, so
   * one that was slow to arrive cannot undo a removal made since (`admit`).
   */
  readonly admissions?: number;
  readonly leftAt?: Instant;
  readonly removedAt?: Instant;
  /**
   * Persists across a rejoin. Removal is not a ban, but a previously removed
   * user is forced through approval regardless of `requireApproval` (§8.4).
   */
  readonly wasRemoved: boolean;
  readonly invitedBy?: UserId;
  /**
   * The id of the link they came in by (the hash, as `inviteId` above), so an
   * owner replacing a leaked link can see who arrived through it. Named for
   * the token and never holding it: every member is sent this item.
   */
  readonly viaInviteToken?: string;
  /** Server-side sync watermark, so unread badges agree across devices. */
  readonly lastSeenSeq: number;
  readonly notifyMuted: boolean;
}

// --- events ----------------------------------------------------------------

export interface EventLocation {
  readonly name: string;
  readonly address?: string;
  readonly lat?: number;
  readonly lng?: number;
  readonly placeId?: string;
}

export interface EventItem extends BaseItem {
  readonly entityType: "event";
  readonly calendarId: CalendarId;
  readonly eventId: EventId;
  readonly title: string;
  readonly description?: string;
  readonly time: EventTime;
  readonly location?: EventLocation;
  readonly ticketsRequired: boolean;
  readonly ticketUrl?: string;
  /**
   * The event's photo: an uploaded picture's reference, `pic:{calendarId}/…`,
   * or a bundled picture's key. The same two things a calendar's cover may be
   * (isStorableCover), set by whoever may edit the event, and read by members
   * through a link the API signs (§3.4). Never a path on somebody's phone.
   */
  readonly imageKey?: string;
  /** Set by the author. False still permits owners to edit directly (§8.1). */
  readonly allowSuggestions: boolean;
  /** Cancel precedes delete; delete is unavailable while active (§8.2). */
  readonly status: "active" | "cancelled";
  readonly cancelledAt?: Instant;
  readonly cancelledBy?: UserId;
  /** The current author — reassignable by claiming an orphan (§8.4). */
  readonly createdBy: UserId;
  /** Set only on a claim, so authorship is never silently rewritten. */
  readonly originalCreatedBy?: UserId;
  readonly createdAt: Instant;
  readonly lastUpdatedBy: UserId;
  readonly lastUpdatedAt: Instant;
  /** Drives the ConditionExpression on every direct edit (§5.4). */
  readonly version: number;

  /** Series master only. Expanded on the client, never in the table (§5.5). */
  readonly rrule?: RRuleString;
  /** Occurrence overrides only: which series, and which occurrence. */
  readonly seriesId?: EventId;
  readonly recurrenceId?: Instant;

  /** Provenance when copied from a festival lineup (§6.1). */
  readonly festSessionId?: FestivalSessionId;
  readonly festSessionVersion?: number;
}

// --- attendance ------------------------------------------------------------

export type RsvpStatus = "going" | "maybe" | "not_going";

/**
 * There is no 'no_response' value. Absence of the item IS the state, which is
 * what makes "4 haven't replied" possible and the nudge action meaningful.
 */
/**
 * The parts of an answer that resolution actually depends on. Separated from the
 * stored item so the rule can be applied to a row read out of the client's
 * SQLite mirror without first reconstructing DynamoDB keys.
 */
/**
 * Where someone stands on getting in. `null` (absent) means they have not said,
 * which is distinct from having decided they do not have one.
 *
 * "looking" exists because it is actionable by other people: someone holding a
 * spare can see who needs it, which a yes/no flag cannot express.
 */
export type TicketStatus = "have" | "looking" | "none";

export interface RsvpAnswer {
  /** A real occurrence instant, or SERIES_DEFAULT for "all upcoming". */
  readonly occurrence: string;
  readonly status: RsvpStatus;
  readonly ticketStatus?: TicketStatus | null;
  /**
   * Tickets this person holds beyond their own: the members each is for, and
   * how many are for nobody yet. Their own ticket is `ticketStatus`, so it is
   * never counted here as well. Absent means none. See tickets.ts.
   */
  readonly ticketsFor?: readonly string[];
  readonly spareTickets?: number;
  /**
   * Series defaults only. Stops "I'm going to all of these" from retroactively
   * answering for occurrences that have already happened (§5.5).
   */
  readonly effectiveFrom?: Instant;
}

export interface RsvpItem extends BaseItem, RsvpAnswer {
  readonly entityType: "rsvp";
  readonly calendarId: CalendarId;
  readonly eventId: EventId;
  readonly userId: UserId;
  readonly respondedAt: Instant;
}

export interface AvailabilityItem extends BaseItem {
  readonly entityType: "availability";
  readonly calendarId: CalendarId;
  readonly userId: UserId;
  readonly arrivesAt?: Instant;
  readonly departsAt?: Instant;
  readonly updatedAt: Instant;
}

// --- suggestions -----------------------------------------------------------

/** The subset of event fields a non-author may propose changing. */
export type SuggestableField =
  | "title"
  | "description"
  | "time"
  | "location"
  | "ticketsRequired"
  | "ticketUrl";

export type FieldDiff<K extends SuggestableField = SuggestableField> = {
  readonly field: K;
  readonly oldValue: EventItem[K] | null;
  readonly newValue: EventItem[K] | null;
};

/**
 * Diffs, not replacement events. Partial acceptance becomes possible, the author
 * sees exactly what moved, and two people editing different fields do not
 * conflict at all (§8.1).
 */
export interface SuggestionItem extends BaseItem {
  readonly entityType: "suggestion";
  readonly calendarId: CalendarId;
  readonly eventId: EventId;
  readonly suggestionId: SuggestionId;
  readonly suggestedBy: UserId;
  readonly suggestedAt: Instant;
  /** If this no longer matches the event, the suggestion is `outdated`. */
  readonly baseVersion: number;
  readonly changes: readonly FieldDiff[];
  readonly status: "pending" | "accepted" | "rejected" | "outdated";
  /** Recurring events: a suggestion applies to one occurrence only (§5.5). */
  readonly occurrence?: string;
}

// --- sync, invites, inbox --------------------------------------------------

export type ChangeOp = "put" | "delete";

/**
 * Written by the Stream consumer, which assigns `seq`. Letting the stream number
 * changes gives gap-free ordering per calendar for free and keeps the
 * user-facing write to a single round trip (§5.1).
 */
export interface ChangeLogItem extends BaseItem {
  readonly entityType: "change";
  readonly calendarId: CalendarId;
  readonly seq: number;
  readonly op: ChangeOp;
  readonly targetType: EntityType;
  readonly targetId: string;
  readonly actorId: UserId;
  readonly serverTs: Instant;
  readonly payload?: unknown;
}

/**
 * A calendar's invite link. Keyed by the hash of its token, in a partition of
 * its own so that it never reaches the change feed: the token is what lets a
 * stranger ask to come in, and only somebody who may invite is handed it.
 */
export interface InviteItem extends BaseItem {
  readonly entityType: "invite";
  readonly calendarId: CalendarId;
  /**
   * Kept, although the key is its hash, because everybody who may invite has
   * to be shown the same link on every phone they own (decision 49).
   */
  readonly token: string;
  readonly createdBy: UserId;
  readonly createdAt: Instant;
  readonly maxUses?: number;
  readonly useCount: number;
  readonly revokedAt?: Instant;
}

export interface PendingInviteItem extends BaseItem {
  readonly entityType: "pendingInvite";
  readonly calendarId: CalendarId;
  readonly invitedBy: UserId;
  readonly invitedAt: Instant;
  /** Present only on the known-user form; the email form is keyed by hash. */
  readonly userId?: UserId;
  /**
   * On an owner's invite to somebody who had been removed: the person's count
   * of admissions as the ask read it. It is what makes the invite an ask
   * BACK, made knowing of that removal, and it is checked when the invite is
   * used: an invite without it, or with another number, is not what lets
   * somebody removed back in (`standing` in the API's invites).
   */
  readonly askedBack?: number;
}

/**
 * One person's side of a friendship. `PK = USER#{userId}, SK = FRIEND#{friendId}`.
 *
 * It is that person's own yes to the other: written when they ask or accept,
 * and by nobody else. One item per direction (§7.3). Two people are friends
 * while each holds one naming the other; one alone is a request not yet
 * answered. There is no status to keep in step, because there is nothing for
 * the other person to turn over.
 */
export interface FriendItem extends BaseItem {
  readonly entityType: "friend";
  readonly userId: UserId;
  readonly friendId: UserId;
  /** When this person asked, or said yes. */
  readonly since: Instant;
  /**
   * Who the other person was when this was written. It is what is shown for
   * as long as they have not said yes themselves: reading their profile
   * afresh would let somebody who was never accepted follow a person to a
   * new handle or a new name.
   */
  readonly handle: string | null;
  readonly displayName: string;
}

/**
 * The count behind the limit on asking people who are not friends to events.
 * `PK = USER#{userId}, SK = LIMIT#INVITES`.
 *
 * One item for each person who has ever asked a non-friend. It holds the
 * hour it is counting and nothing about whom was asked.
 */
export interface InviteLimitItem extends BaseItem {
  readonly entityType: "inviteLimit";
  readonly userId: UserId;
  /** The hour being counted, UTC, as the first 13 characters of an instant. */
  readonly hour: string;
  readonly asked: number;
}

/**
 * What one person has asked another to while not their friend.
 * `PK = USER#{userId}, SK = ASKED#{otherId}` (decision 57).
 *
 * The cap on invites kept behind a friend request is counted from this and
 * from nothing else. It is the asker's own record of their own asking, and
 * it only grows: an invite the other person declines, or that somebody else
 * withdraws, leaves it as it was, so a refusal at the cap says nothing about
 * what became of any invite. It goes when the two become friends.
 */
export interface InviteTallyItem extends BaseItem {
  readonly entityType: "inviteTally";
  readonly userId: UserId;
  readonly otherId: UserId;
  /** Calendar ids: one-off events' and ordinary calendars' alike. */
  readonly calendars: Set<string>;
}

/**
 * A request waiting for somebody. `PK = USER#{userId}, SK = FRIENDREQ#{fromUserId}`.
 *
 * It is what the person asked is shown, and nothing rests on it: what says
 * somebody asked is their own FriendItem.
 */
export interface FriendRequestItem extends BaseItem {
  readonly entityType: "friendRequest";
  readonly userId: UserId;
  readonly fromUserId: UserId;
  /** The asker's handle and name as they were when they asked. */
  readonly handle: string;
  readonly displayName: string;
  readonly requestedAt: Instant;
  /**
   * Set when the person asked ignores it. The item stays, so that asking
   * again writes nothing and the asker is answered exactly as before.
   */
  readonly ignoredAt?: Instant;
}

export interface JoinRequestItem extends BaseItem {
  readonly entityType: "joinRequest";
  readonly calendarId: CalendarId;
  readonly userId: UserId;
  readonly displayName: string;
  readonly requestedAt: Instant;
  /** The link's id, as on a membership. Never the token. */
  readonly viaInviteToken?: string;
  /** Whose link it was, carried over to the membership when they are let in. */
  readonly invitedBy?: UserId;
  /** Shown in the approval prompt when this user was removed before (§8.4). */
  readonly previouslyRemoved: boolean;
}

export type NotificationKind =
  | "invite_pending"
  | "join_request"
  | "joined_via_link"
  // Somebody wants to be connected. On the People surface with the other
  // relationship changes, and actionable: it stays live until answered.
  | "friend_request"
  | "removed_from_calendar"
  | "ownership_granted"
  | "ownership_revoked"
  | "calendar_deleted"
  | "event_added"
  | "event_cancelled"
  // Its time or its place is different. Not every edit: a new description is
  // not something anybody has to replan around (decision 62).
  | "event_changed"
  | "event_deleted_by_owner"
  | "suggestion_received"
  | "suggestion_accepted"
  | "suggestion_rejected"
  // Candidate times are up and the person who put them there is waiting. Its
  // own kind rather than a flavour of event_added, because the two ask
  // different things: one is news, the other does not resolve until you reply.
  | "poll_started"
  | "rsvp_nudge";

export interface NotificationItem extends BaseItem {
  readonly entityType: "notification";
  readonly notificationId: NotificationId;
  readonly userId: UserId;
  readonly kind: NotificationKind;
  readonly createdAt: Instant;
  readonly calendarId?: CalendarId;
  readonly eventId?: EventId;
  readonly actorId?: UserId;
  readonly actorName?: string;
}

// --- catalogue -------------------------------------------------------------

export interface FestivalItem extends BaseItem {
  readonly entityType: "festival";
  readonly festivalId: FestivalId;
  readonly name: string;
  readonly slug: string;
  readonly startDate: IsoDate;
  readonly endDate: IsoDate;
  readonly tz: TimeZoneId;
  readonly bundleVersion: number;
  /** Nullable and unused until promoters ship — a claim becomes a field update. */
  readonly ownerPromoterId?: string;
  readonly sourceId: string;
  readonly sourceUrl?: string;
  readonly ingestedAt: Instant;
  readonly redistributable: boolean;
  readonly attributionRequired: boolean;
}

export interface FestivalSessionItem extends BaseItem {
  readonly entityType: "festivalSession";
  readonly festivalId: FestivalId;
  readonly sessionId: FestivalSessionId;
  readonly title: string;
  readonly stage?: string;
  readonly startUtc: Instant;
  readonly endUtc?: Instant;
  readonly artistIds: readonly ArtistId[];
  /** Bumped when the promoter moves a set, so clients can prompt (§6.1). */
  readonly version: number;
}

export interface ArtistItem extends BaseItem {
  readonly entityType: "artist";
  readonly artistId: ArtistId;
  readonly displayName: string;
  readonly canonicalSlug: string;
  /** Set when merged away; references resolve through the redirect (§6.6). */
  readonly mergedInto?: ArtistId;
  readonly createdAt: Instant;
}

export interface ArtistAliasItem extends BaseItem {
  readonly entityType: "artistAlias";
  readonly slug: string;
  readonly artistId: ArtistId;
}

export type AnyItem =
  | UserProfileItem
  | IdentityItem
  | CalendarItem
  | MembershipItem
  | EventItem
  | RsvpItem
  | AvailabilityItem
  | SuggestionItem
  | ChangeLogItem
  | InviteItem
  | PendingInviteItem
  | JoinRequestItem
  | FriendItem
  | FriendRequestItem
  | NotificationItem
  | FestivalItem
  | FestivalSessionItem
  | ArtistItem
  | ArtistAliasItem;

/**
 * Who may edit an event outright, as opposed to suggesting a change (§8.1).
 *
 * Two people: whoever added it, and any owner of the calendar it sits in. An
 * owner has to be able to fix a wrong time on someone else's event, because the
 * alternative is a calendar nobody can correct once its author is asleep, has
 * left the group, or simply cannot be bothered.
 *
 * Everyone else suggests, and a suggestion is an owner's to accept. That
 * asymmetry is the whole point of the model: shared calendars fall apart when
 * anyone can silently rewrite anything.
 */
export function canEditEvent(input: {
  readonly createdBy: string;
  readonly userId: string;
  readonly role: "owner" | "member" | null;
  /** A cancelled event is history: it is uncancelled, not edited. */
  readonly status?: "active" | "cancelled";
}): boolean {
  if (input.status === "cancelled") return false;
  if (input.role === null) return false;
  return input.role === "owner" || input.createdBy === input.userId;
}

/**
 * Whether a cover value only means something on the phone that chose it.
 * An event's photo is held to the same rule, and so is what follows.
 *
 * A picture picked from the library is a path into that phone's own storage
 * until it has been uploaded (§3.4). Sent to the server it is a string no
 * other member can open, and one this phone cannot open either after a
 * reinstall. What the server keeps is narrower still, a bundled cover's key or
 * an uploaded picture's reference, and that rule is the server's (isStorableCover).
 */
export function isDeviceOnlyCover(value: string): boolean {
  if (value.startsWith("/")) return true;
  if (looksLikePictureRef(value)) return false;
  return /^[a-z][a-z0-9+.-]*:/i.test(value) && !/^https:\/\//i.test(value);
}

/**
 * Whether the server will keep a value as a calendar's cover.
 *
 * A bundled cover's key, or the reference of a picture uploaded to THIS
 * calendar. Nothing else: not a path on a phone, and not a web address, which
 * would have every member's phone fetch a picture from wherever one owner
 * chose and tell that server who opened the calendar and when.
 *
 * Whether the referenced picture exists and is a picture is not answered
 * here. That needs the bucket, and is the API's to ask.
 */
export function isStorableCover(value: string, calendarId: string): boolean {
  if (looksLikePictureRef(value)) return parsePictureRef(value)?.calendarId === calendarId;
  return /^[a-z0-9][a-z0-9_-]{0,39}$/.test(value);
}
