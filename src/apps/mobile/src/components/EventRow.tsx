import { Ionicons } from "@expo/vector-icons";
import type { RsvpStatus } from "@calder/core";
import { asksAttendance, isOneOffCalendarId } from "@calder/core";
import { Link } from "expo-router";
import { useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";

import type { EventRow as EventRowData, RsvpRow } from "@/db/repo";
import {
  clearRsvp,
  listMembers,
  resolveForUser,
  setRsvp,
  tallyForEvent,
} from "@/db/repo";
import { useQuery } from "@/lib/useQuery";
import { LOCAL_ONLY } from "@/config";
import { CURRENT_USER_ID, OWN_PLANS_ID } from "@/db/seed";
import { formatEventTime } from "@/lib/format";
import { answerInviteAs, tellAnswer } from "@/lib/invites";
import { useSyncing } from "@/lib/useSyncing";
import { radius, space, type, useTheme } from "@/theme";

import { AvatarStack } from "./ui";
import { RsvpControl } from "./RsvpControl";

/**
 * One event in a list. Carries its own attendance summary and RSVP control,
 * because opening an event to answer would waste the one property of the data
 * model that makes answering free (§3.5).
 */
export function EventRow(props: {
  event: EventRowData;
  rsvps: readonly RsvpRow[];
  subtitle?: string;
  from?: "calendar";
}) {
  // Two different things share a place in a list: an event I am part of, and
  // one I have been asked to and not answered. They share nothing else, so
  // each is its own component and its own set of hooks.
  return props.event.invited_by === undefined ? (
    <JoinedEventRow {...props} />
  ) : (
    <InvitedRow event={props.event} invitedBy={props.event.invited_by} subtitle={props.subtitle} />
  );
}

/**
 * An invite to a one-off event, drawn on its day (decision 52).
 *
 * It looks like an event because it is one, and it is not mine yet: the owner
 * chose that an invited person is in only once they answer. So it does not
 * open, since the event is not on this phone to show, and its three buttons
 * do not record an answer to an event. They answer the invite: Going and
 * Maybe accept it and then say so, Can't declines it.
 *
 * The answer is the server's to give (the invite may have been withdrawn), so
 * the row dims and waits where an event's buttons never do.
 */
function InvitedRow({
  event,
  invitedBy,
  subtitle,
}: {
  event: EventRowData;
  invitedBy: string;
  subtitle?: string | undefined;
}) {
  const t = useTheme();
  const [answering, setAnswering] = useState(false);

  const answer = (next: RsvpStatus | null) => {
    if (next === null || answering) return;
    setAnswering(true);
    void answerInviteAs(event.calendar_id, event.event_id, next)
      .then(tellAnswer)
      .finally(() => setAnswering(false));
  };

  return (
    <View
      style={{
        backgroundColor: t.color.surface,
        borderColor: t.color.accent,
        borderWidth: 1,
        borderRadius: radius.md,
        padding: space.lg,
        gap: space.sm,
        opacity: answering ? 0.6 : 1,
      }}
    >
      <View>
        <Text style={{ ...type.label, fontSize: 16, color: t.color.text }}>{event.title}</Text>
        <Text style={{ ...type.caption, color: t.color.textMuted, marginTop: 2 }}>
          {formatEventTime({
            startUtc: event.start_utc,
            endUtc: event.end_utc ?? undefined,
            tz: event.tz,
            localWall: event.local_wall,
            precision: event.precision,
          })}
          {event.location_name ? ` · ${event.location_name}` : ""}
          {subtitle ? ` · ${subtitle}` : ""}
        </Text>
      </View>
      <Text style={{ ...type.caption, color: t.color.accent }}>
        {invitedBy} invited you
      </Text>
      <RsvpControl compact fill value={null} onChange={answer} />
    </View>
  );
}

function JoinedEventRow({
  event,
  rsvps,
  subtitle,
  from,
}: {
  event: EventRowData;
  rsvps: readonly RsvpRow[];
  subtitle?: string;
  /**
   * Where the tap came from. "calendar" means the calendar was already on
   * screen, so the event detail can drop the link back to it rather than
   * offering a journey the person has just made.
   */
  from?: "calendar";
}) {
  const t = useTheme();

  /**
   * The members of THIS event's calendar, resolved here rather than passed in.
   *
   * Screens that show several calendars at once had to hand over one list, and
   * a union of everybody is wrong in two ways: it inflates "no reply yet" with
   * people who were never asked, and it makes a calendar of one look like a
   * crowd — which is why a note in your own plans was still asking whether you
   * were going. The query is keyed per calendar, so a list of thirty events
   * across three calendars still does three reads.
   */
  const members = useQuery(`members:${event.calendar_id}`, () =>
    listMembers(event.calendar_id),
  );

  // Non-recurring events have exactly one occurrence, which the series default
  // covers — the degenerate case of the same rule (§5.5).
  const occurrence = "-";

  const mine = resolveForUser(rsvps, event.event_id, occurrence, CURRENT_USER_ID);
  const tally = tallyForEvent(rsvps, event.event_id, occurrence, members);

  const goingNames = members
    .filter(
      (m) =>
        resolveForUser(rsvps, event.event_id, occurrence, m.user_id).status ===
        "going",
    )
    .map((m) => m.display_name);

  const cancelled = event.status === "cancelled";
  const mineToEdit = event.created_by === CURRENT_USER_ID;
  // In a local-only build nothing is ever going to be sent, and "waiting to
  // send" would be a permanent state on everything a person creates.
  const pending = !LOCAL_ONLY && event.sync_state === "pending";
  // A calendar of one. Not "is it private": a two-person private calendar still
  // has somebody to answer to.
  const solo = members.length <= 1;
  const asks = asksAttendance({
    members: members.length,
    ownPlans: event.calendar_id === OWN_PLANS_ID,
    oneOff: isOneOffCalendarId(event.calendar_id),
  });
  const syncing = useSyncing();

  return (
    <View
      style={{
        backgroundColor: t.color.surface,
        borderColor: t.color.border,
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: radius.md,
        padding: space.lg,
        gap: space.sm,
        // Pending writes are shown but never block interaction (§5.6).
        opacity: pending ? 0.6 : 1,
      }}
    >
      <Link
        href={{
          pathname: "/calendar/[calendarId]/event/[eventId]",
          params: {
            calendarId: event.calendar_id,
            eventId: event.event_id,
            ...(from ? { from } : {}),
          },
        }}
        asChild
      >
        <Pressable accessibilityRole="link">
          <View style={{ flexDirection: "row", justifyContent: "space-between", gap: space.md }}>
            <View style={{ flex: 1 }}>
              <Text
                style={{
                  ...type.label,
                  fontSize: 16,
                  color: t.color.text,
                  textDecorationLine: cancelled ? "line-through" : "none",
                }}
              >
                {event.title}
              </Text>
              <Text style={{ ...type.caption, color: t.color.textMuted, marginTop: 2 }}>
                {formatEventTime({
                  startUtc: event.start_utc,
                  endUtc: event.end_utc ?? undefined,
                  tz: event.tz,
                  localWall: event.local_wall,
                  precision: event.precision,
                })}
                {event.location_name ? ` · ${event.location_name}` : ""}
                {subtitle ? ` · ${subtitle}` : ""}
              </Text>
            </View>
            {/* Two different facts, shown differently. A spinner means an
                attempt is happening now; "Pending" means the write is queued
                and nothing is being tried, which is the ordinary state offline.
                Spinning at something nobody is attempting is a lie, and it is
                the kind people learn to ignore. Either way the write is local
                and safe (§5.6). */}
            <View style={{ alignItems: "flex-end", gap: 4 }}>
              {pending ? (
                syncing ? (
                  <ActivityIndicator
                    size="small"
                    color={t.color.textMuted}
                    accessibilityLabel="Syncing"
                    style={{ transform: [{ scale: 0.7 }] }}
                  />
                ) : (
                  <Text
                    style={{ ...type.caption, color: t.color.textMuted }}
                    accessibilityLabel="Waiting to sync"
                  >
                    Pending
                  </Text>
                )
              ) : mineToEdit && !cancelled ? (
                /* The pencil shares the corner with the sync state rather than
                   sitting beside the title, so the row has exactly one place
                   that reports the event's standing. They are mutually
                   exclusive on purpose: while a write is in flight the sync
                   state is the more urgent fact, and a pencil offering an edit
                   on top of an unsettled write invites editing something that
                   has not landed yet. Cancelled events show neither, since they
                   are uncancelled rather than edited.

                   Alternatives if this reads as clutter: a muted "Yours" in the
                   meta line, or nothing at all, since the header pencil already
                   says it where it matters. */
                <Ionicons
                  name="pencil"
                  size={13}
                  color={t.color.textMuted}
                  accessibilityLabel="You can edit this"
                />
              ) : null}
              {event.rrule ? (
                <Text style={{ ...type.caption, color: t.color.textMuted }}>
                  Repeats
                </Text>
              ) : null}
            </View>
          </View>
        </Pressable>
      </Link>

      {cancelled ? (
        <Text style={{ ...type.caption, color: t.color.danger }}>Cancelled</Text>
      ) : null}

      {/* Nobody RSVPs to themselves in their own plans: putting something
          there IS the decision, and three buttons asking whether you are
          going to your own dentist appointment is a question with one
          answer. A calendar made to share does ask, even before anybody
          else has joined (asksAttendance has the reasoning). The summary of
          who else is going waits for somebody else: "nobody replied" about
          a party of one is worse than nothing. */}
      {!asks ? null : (
      <View style={{ gap: space.sm }}>
        {solo ? null : (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <AvatarStack names={goingNames} />
          <Text
            numberOfLines={1}
            style={{ ...type.caption, color: t.color.textMuted, flex: 1 }}
          >
            {summarise(tally.going, tally.maybe, tally.noResponse)}
          </Text>
        </View>
        )}

        <RsvpControl
          compact
          fill
          cancelled={cancelled}
          value={mine.status as RsvpStatus | null}
          onChange={(next) =>
            next === null
              ? clearRsvp(event.event_id, occurrence)
              : setRsvp(event.calendar_id, event.event_id, occurrence, next)
          }
        />
      </View>
      )}
    </View>
  );
}

/**
 * "no response" is a distinct state from "not going" — absence of an item IS the
 * state — and saying so is what makes the organiser's nudge meaningful (§3.5).
 */
function summarise(going: number, maybe: number, noResponse: number): string {
  const parts: string[] = [];
  if (going > 0) parts.push(`${going} going`);
  if (maybe > 0) parts.push(`${maybe} maybe`);
  if (noResponse > 0) parts.push(`${noResponse} not replied`);
  return parts.length > 0 ? parts.join(" · ") : "No replies yet";
}
