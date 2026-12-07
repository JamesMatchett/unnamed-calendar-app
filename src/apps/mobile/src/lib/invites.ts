import type { CalendarItem, MembershipItem, RsvpStatus } from "@calder/core";
import { Alert } from "react-native";

import { applyCalendar, applyMembership } from "@/db/apply";
import { getDb, notifyChanged } from "@/db/client";
import {
  forgetCalendarInvite,
  forgetWaitingInvite,
  getEvent,
  saveInviteLink,
  setRsvp,
} from "@/db/repo";
import { syncNow } from "@/db/sync";
import { type ApiResult, call } from "@/lib/api";
import { getIdToken } from "@/lib/auth";

/**
 * The invite link and the way in, asked of the server (§7.1, decision 49).
 *
 * These three are requests made while a screen waits, and not writes left in
 * the queue, because each needs the server's answer before the screen can say
 * anything true. A link made on this phone would be one nobody else's phone
 * could follow. An invite is to a calendar this phone does not hold, so there
 * is nothing local to show for it. And whether using a link lets you in or
 * leaves you waiting is the server's decision, made when it is asked.
 *
 * What comes back does travel the ordinary way: a calendar joined is pulled
 * by the next sync like any other, and a request reaches the owner's phone
 * through the calendar's feed.
 */

/** Why a request got no usable answer. Each has its own sentence on screen. */
export type Unanswered =
  /** No session. The person has to sign in before a link means anything. */
  | "signed-out"
  /** No answer: offline, a timeout, or the server having a bad moment. */
  | "unreachable"
  /** The server said no: not allowed, or nothing there. */
  | "refused";

function unanswered(result: ApiResult<unknown>): Unanswered {
  if (result.ok) return "refused";
  const { error } = result;
  if (error.kind !== "status") return "unreachable";
  if (error.status === 401) return "signed-out";
  return error.status >= 500 ? "unreachable" : "refused";
}

/** The sentence for a link that could not be fetched, made or replaced. */
export function linkProblem(why: Unanswered): string {
  switch (why) {
    case "signed-out":
      return "Sign in from Settings to invite people.";
    case "unreachable":
      return "A link needs a connection. Try again when you're online.";
    case "refused":
      return "This calendar can't be shared with a link. If it's one of the examples, it only exists on this phone.";
  }
}

// --- the link ----------------------------------------------------------------

interface ServerLink {
  token: string;
  createdAt: string;
  uses: number;
}

export type LinkOutcome = { ok: true } | { ok: false; why: Unanswered };

/**
 * Fetch this calendar's link, or make a new one in its place, and keep it.
 *
 * Without `replace` the server hands back the link the calendar already has,
 * making one only if there is none, so every owner's phone draws the same
 * code. With it, the old link stops working as the server answers.
 *
 * A calendar whose create has not been sent yet is sent first: the server
 * cannot make a link for a calendar it has not heard of.
 */
export async function fetchInviteLink(calendarId: string, replace = false): Promise<LinkOutcome> {
  const unsent = getDb().getFirstSync<{ n: number }>(
    "SELECT COUNT(*) AS n FROM mutation_queue WHERE mutation_id = ?",
    [`create:${calendarId}`],
  );
  if ((unsent?.n ?? 0) > 0) await syncNow();

  const token = await getIdToken();
  if (token === null) return { ok: false, why: "signed-out" };

  const result = await call<{ link: ServerLink }>({
    method: replace ? "POST" : "PUT",
    path: `/v1/calendars/${calendarId}/invite`,
    token,
  });
  if (!result.ok) {
    // Somebody else replaced it in the same moment. Theirs is the link now.
    if (replace && result.error.kind === "status" && result.error.status === 409) {
      return fetchInviteLink(calendarId);
    }
    return { ok: false, why: unanswered(result) };
  }

  const { link } = result.value;
  saveInviteLink(calendarId, { token: link.token, created_at: link.createdAt, uses: link.uses });
  return { ok: true };
}

// --- arriving with a link ------------------------------------------------------

/** What somebody holding a link is told before they are in. Counts, no names. */
export interface InvitePreview {
  name: string;
  mode: "bounded" | "continuous";
  startDate?: string;
  endDate?: string;
  memberCount: number;
  eventCount: number;
  invitedByName: string;
  requiresApproval: boolean;
  alreadyMember: boolean;
  requestPending: boolean;
  /** Only when already a member. */
  calendarId?: string;
}

export type PreviewOutcome =
  | { kind: "invite"; invite: InvitePreview }
  /** Replaced, never issued, or the calendar is gone. The server does not say which. */
  | { kind: "gone" }
  | { kind: "signed-out" }
  | { kind: "unreachable" };

export async function previewInvite(inviteToken: string): Promise<PreviewOutcome> {
  const token = await getIdToken();
  if (token === null) return { kind: "signed-out" };

  // The link's token goes in the body, never the path: paths are what logs keep.
  const result = await call<{ invite: InvitePreview }>({
    method: "POST",
    path: "/v1/invites/preview",
    body: { token: inviteToken },
    token,
  });
  if (result.ok) return { kind: "invite", invite: result.value.invite };
  const why = unanswered(result);
  return why === "refused" ? { kind: "gone" } : { kind: why };
}

export type JoinOutcome =
  | { kind: "joined" | "already"; calendarId: string }
  | { kind: "requested" }
  | { kind: "gone" }
  | { kind: "signed-out" }
  | { kind: "unreachable" };

interface JoinAnswer {
  outcome: "joined" | "already" | "requested";
  calendar?: CalendarItem;
  membership?: MembershipItem;
}

/**
 * Use a link. Safe to send twice: the server answers "already" or leaves the
 * first request standing.
 *
 * Let straight in, the calendar's row is written from the answer so it can be
 * opened at once, and a sync is started to bring what is in it.
 */
export async function joinByInvite(inviteToken: string): Promise<JoinOutcome> {
  const token = await getIdToken();
  if (token === null) return { kind: "signed-out" };

  const result = await call<JoinAnswer>({
    method: "POST",
    path: "/v1/invites/join",
    body: { token: inviteToken },
    token,
  });
  if (!result.ok) {
    const why = unanswered(result);
    return why === "refused" ? { kind: "gone" } : { kind: why };
  }

  const { outcome, calendar, membership } = result.value;
  if (outcome === "requested" || calendar === undefined || membership === undefined) {
    return { kind: "requested" };
  }

  const db = getDb();
  db.withTransactionSync(() => {
    applyCalendar(db, calendar);
    applyMembership(db, membership);
  });
  notifyChanged();
  void syncNow();
  return { kind: outcome, calendarId: calendar.calendarId };
}

// --- asked by name, to a one-off event (decision 50) ---------------------------

export type AnswerOutcome =
  | { kind: "accepted" | "declined" }
  /** Withdrawn, or the event was called off. The server does not say which. */
  | { kind: "gone" }
  | { kind: "signed-out" }
  | { kind: "unreachable" };

/**
 * Say yes or no to an invite to a one-off event.
 *
 * A request made while the screen waits, like using a link, and for the same
 * reason: whether the invite still stands is the server's to say, and saying
 * yes to one that was withdrawn must not put an event in the agenda.
 *
 * Yes writes the calendar behind the event from the answer and starts a sync
 * to bring the event itself. Either way the invite stops being drawn. So does
 * one the server says is gone, since there is nothing left to answer.
 */
export async function answerWaitingInvite(calendarId: string, accept: boolean): Promise<AnswerOutcome> {
  const token = await getIdToken();
  if (token === null) return { kind: "signed-out" };

  const result = await call<JoinAnswer>({
    method: accept ? "PUT" : "DELETE",
    // Encoded: the id was chosen by whoever made the event, and this is the
    // one place an id from outside my own calendars goes into a path. The
    // server refuses to keep an invite to anything that is not an id, and
    // the phone does not store one, so this is the third of three.
    path: `/v1/me/invites/${encodeURIComponent(calendarId)}`,
    token,
  });
  if (!result.ok) {
    const why = unanswered(result);
    if (why !== "refused") return { kind: why };
    forgetWaitingInvite(calendarId);
    return { kind: "gone" };
  }

  const { calendar, membership } = result.value;
  if (accept && calendar !== undefined && membership !== undefined) {
    const db = getDb();
    db.withTransactionSync(() => {
      applyCalendar(db, calendar);
      applyMembership(db, membership);
    });
  }
  forgetWaitingInvite(calendarId);
  if (accept) void syncNow();
  return { kind: accept ? "accepted" : "declined" };
}

// --- asked by name, to a calendar (decision 58) ---------------------------------

export type CalendarAnswer =
  | { kind: "joined"; calendarId: string }
  /** Asked, and waiting for an owner: the calendar approves who joins. */
  | { kind: "requested" }
  | { kind: "declined" }
  /** Withdrawn, or the calendar is gone. The server does not say which. */
  | { kind: "gone" }
  | { kind: "signed-out" }
  | { kind: "unreachable" };

/**
 * Say yes or no to an invite to a calendar.
 *
 * A request made while the screen waits, like using a link, because the
 * answer is the server's: yes either lets me in or leaves a request for an
 * owner, exactly as the calendar's link would, and which it was has to be
 * said. Let in, the calendar's row is written from the answer and a sync
 * brings what is in it. Whatever the answer, the invite stops being drawn.
 */
export async function answerCalendarInvite(calendarId: string, accept: boolean): Promise<CalendarAnswer> {
  const token = await getIdToken();
  if (token === null) return { kind: "signed-out" };

  const result = await call<JoinAnswer>({
    method: accept ? "PUT" : "DELETE",
    // Encoded, because the id is one somebody else chose (answerWaitingInvite).
    path: `/v1/me/invites/${encodeURIComponent(calendarId)}`,
    token,
  });
  if (!result.ok) {
    const why = unanswered(result);
    if (why !== "refused") return { kind: why };
    forgetCalendarInvite(calendarId);
    return { kind: "gone" };
  }

  const { calendar, membership } = result.value;
  if (accept && calendar !== undefined && membership !== undefined) {
    const db = getDb();
    db.withTransactionSync(() => {
      applyCalendar(db, calendar);
      applyMembership(db, membership);
    });
    forgetCalendarInvite(calendarId);
    void syncNow();
    return { kind: "joined", calendarId };
  }
  forgetCalendarInvite(calendarId);
  return { kind: accept ? "requested" : "declined" };
}

/** Say what became of an answer to a calendar invite, where it needs saying. */
export function tellCalendarAnswer(outcome: CalendarAnswer, calendarName: string): void {
  if (outcome.kind === "requested") {
    Alert.alert("Asked to join", `An owner of ${calendarName} will let you in.`);
  } else if (outcome.kind === "unreachable") {
    Alert.alert("Can't reach Cal&der", "Check your connection and try again.");
  } else if (outcome.kind === "signed-out") {
    Alert.alert("Sign in first", "Sign in from Settings to answer this invite.");
  } else if (outcome.kind === "gone") {
    Alert.alert("This invite is no longer there", "It may have been withdrawn.");
  }
}

/**
 * Answer an invite the way an event is answered: Going, Maybe or Can't.
 *
 * This is what the three buttons under an invite drawn in my own plans do
 * (decision 52). Going and Maybe both accept, because either means "put me
 * down for this", and Can't declines. Nobody is in until they answer, so
 * there is no fourth state where the event is theirs and unanswered.
 *
 * Accepting makes the person a member; their answer is a second write, and it
 * needs the event on this phone to hang on. So the sync that brings the event
 * is waited for, and tried once more if it turns out to have been one already
 * under way when the invite was accepted, which would not have known about
 * the new membership. If the event still has not arrived the person is in
 * with no answer given, and the event asks them again when it does.
 */
export async function answerInviteAs(
  calendarId: string,
  eventId: string,
  answer: RsvpStatus,
): Promise<AnswerOutcome> {
  const outcome = await answerWaitingInvite(calendarId, answer !== "not_going");
  if (outcome.kind !== "accepted") return outcome;
  await syncNow();
  if (getEvent(eventId) === null) await syncNow();
  if (getEvent(eventId) !== null) setRsvp(calendarId, eventId, "-", answer);
  return outcome;
}

/** Say why an invite could not be answered. Nothing to say when it was. */
export function tellAnswer(outcome: AnswerOutcome): void {
  if (outcome.kind === "unreachable") {
    Alert.alert("Can't reach Cal&der", "Check your connection and try again.");
  } else if (outcome.kind === "signed-out") {
    Alert.alert("Sign in first", "Sign in from Settings to answer this invite.");
  } else if (outcome.kind === "gone") {
    Alert.alert("This invite is no longer there", "The event may have been cancelled.");
  }
}
