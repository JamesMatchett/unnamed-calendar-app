import type { CalendarItem, MembershipItem } from "@calder/core";

import { applyCalendar, applyMembership } from "@/db/apply";
import { getDb, notifyChanged } from "@/db/client";
import { forgetWaitingInvite, saveInviteLink } from "@/db/repo";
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
    path: `/v1/me/invites/${calendarId}`,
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
