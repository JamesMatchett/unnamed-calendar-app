import { Ionicons } from "@expo/vector-icons";
import type { RsvpStatus, TicketStatus } from "@calder/core";
import {
  asksAttendance,
  canEditEvent,
  deleteStep,
  describeHolding,
  effectiveTicket,
  isOneOffCalendarId,
  ticketHolding,
  ticketsGiven,
} from "@calder/core";
import { Link, Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { Alert, Linking, Pressable, ScrollView, Text, View } from "react-native";

import { AskGuestsDialog } from "@/components/AskGuestsDialog";
import { Cover } from "@/components/Cover";
import { RsvpControl } from "@/components/RsvpControl";
import { SlotPoll } from "@/components/SlotPoll";
import { TicketControl } from "@/components/TicketControl";
import { TicketsDialog } from "@/components/TicketsDialog";
import { Card, EmptyState, Muted } from "@/components/ui";
import {
  answersForEvent,
  clearRsvp,
  deleteEvent,
  getCalendar,
  getEvent,
  homeCalendarId,
  isExamplePerson,
  listAsked,
  listInvitesSentForEvent,
  listMembers,
  listRsvps,
  listSlotVotes,
  listSlots,
  myMembership,
  reopenPoll,
  resolveForUser,
  setEventCancelled,
  setMemberStatus,
  setMyTicketStatus,
  setMyTickets,
  setRsvp,
  tallyForEvent,
} from "@/db/repo";
import { CURRENT_USER_ID, OWN_PLANS_ID } from "@/db/seed";
import { formatClock, formatDayHeading, formatEventTime } from "@/lib/format";
import { openMap } from "@/lib/maps";
import { useQuery } from "@/lib/useQuery";
import { radius, space, type, useTheme } from "@/theme";

const OCCURRENCE = "-";

/**
 * Event detail: name, time, location, who's going, tickets (§3.5).
 *
 * Editing, suggestions and cancellation are designed in §8 but not built here —
 * this slice exists to test whether the hierarchy and the attendance model feel
 * right, which they can only do with real content in front of them.
 */
export default function EventScreen() {
  const t = useTheme();
  const router = useRouter();
  const { calendarId, eventId, from } = useLocalSearchParams<{
    calendarId: string;
    eventId: string;
    from?: string;
  }>();

  const event = useQuery(`event:${eventId}`, () => getEvent(eventId));
  const calendar = useQuery(`calendar:${calendarId}`, () => getCalendar(calendarId));
  // Where the event is drawn, which for a one-off event is my own plans and
  // not the calendar it is kept in (decision 52). The header names it and
  // the link below leads to it.
  const homeId = homeCalendarId(calendarId);
  const home = useQuery(`calendar:${homeId}`, () => getCalendar(homeId));
  const members = useQuery(`members:${calendarId}`, () => listMembers(calendarId));
  const me = useQuery(`me:${calendarId}`, () => myMembership(calendarId));
  const rsvps = useQuery(`rsvps-event:${eventId}`, () => listRsvps(eventId));
  const slots = useQuery(`slots:${eventId}`, () => listSlots(eventId));
  const slotVotes = useQuery(`slot-votes:${eventId}`, () => listSlotVotes(eventId));
  // Every hook has to be above the early return below. Deleting an event makes
  // getEvent return null on the very next render, so a hook underneath it is a
  // hook that stops being called, and React refuses to carry on: "rendered
  // fewer hooks than expected", from a screen that is about to disappear.
  const sent = useQuery(`sent-invites:${eventId}`, () =>
    listInvitesSentForEvent(eventId),
  );
  // A one-off event (decision 50) has a calendar of its own that is never
  // shown as one: no name in the header, no way in to it, and the people asked
  // to it by name drawn here until they answer.
  const oneOff = isOneOffCalendarId(calendarId);
  const asked = useQuery(`asked:${calendarId}`, () =>
    oneOff ? listAsked(calendarId) : [],
  );
  const [severalOpen, setSeveralOpen] = useState(false);
  const [asking, setAsking] = useState(false);

  if (!event) {
    return <EmptyState title="Event not found" body="It may have been deleted." />;
  }

  const mine = resolveForUser(rsvps, eventId, OCCURRENCE, CURRENT_USER_ID);
  const tally = tallyForEvent(rsvps, eventId, OCCURRENCE, members);

  const byStatus = (status: RsvpStatus) =>
    members.filter(
      (m) => resolveForUser(rsvps, eventId, OCCURRENCE, m.user_id).status === status,
    );

  const noReply = members.filter(
    (m) => resolveForUser(rsvps, eventId, OCCURRENCE, m.user_id).status === null,
  );

  const author = members.find((m) => m.user_id === event.created_by);
  /** A calendar of one. The same rule the agenda rows use. */
  const solo = members.length <= 1;
  const asks = asksAttendance({
    members: members.length,
    ownPlans: calendarId === OWN_PLANS_ID,
    oneOff,
  });
  const removal = deleteStep({
    status: event.status,
    solo,
    // Whether they could edit it if it were active: the cancelled check is
    // deliberately NOT applied here, or a called-off event could never be
    // removed by the person who called it off.
    allowed: canEditEvent({
      createdBy: event.created_by,
      userId: CURRENT_USER_ID,
      role: me?.role ?? null,
      status: "active",
    }),
  });
  // Anybody in a one-off event may ask more people to it, and a guest may
  // leave it (decision 53). Whoever made it cannot leave: it has one owner,
  // and removing the event is how they end it.
  const mayAsk = oneOff && me?.status === "active" && event.status === "active";
  const mayLeave = oneOff && me?.status === "active" && me.role !== "owner";
  /** Whether the time is theirs to settle, unsettle or set. */
  const mayEdit = canEditEvent({
    createdBy: event.created_by,
    userId: CURRENT_USER_ID,
    role: me?.role ?? null,
    status: event.status,
  });
  // Tickets one member is holding for another count as that person's own,
  // everywhere this screen asks who is sorted (decision 46).
  const answers = answersForEvent(rsvps, eventId, OCCURRENCE, members);
  const given = ticketsGiven(answers);
  const isMember = (id: string) => members.some((m) => m.user_id === id);
  const nameOf = (id: string) =>
    members.find((m) => m.user_id === id)?.display_name ?? "Someone";
  const lookingNames = members
    .filter(
      (m) =>
        effectiveTicket(
          m.user_id,
          resolveForUser(rsvps, eventId, OCCURRENCE, m.user_id).item?.ticketStatus,
          given,
        ) === "looking",
    )
    .map((m) => m.display_name);
  const myTicket = effectiveTicket(CURRENT_USER_ID, mine.item?.ticketStatus, given);
  const myHolding = ticketHolding(CURRENT_USER_ID, mine.item, isMember);
  /**
   * Everybody holding more than their own ticket, as a sentence each. One
   * ticket for yourself is already in the counts above; these are the lines
   * that tell the group who to ask for a spare, and who has theirs coming.
   */
  const holdingLines = answers
    .map((a) => ticketHolding(a.userId, a.item, isMember))
    .filter((h) => h.ticketsFor.length + h.spareTickets > 0)
    .map((h) => ({
      userId: h.userId,
      text: describeHolding(h, nameOf, CURRENT_USER_ID) ?? "",
    }));

  return (
    <>
      {/* The calendar's name in the header, so the event is placed before you
          have read a word of it. */}
      <Stack.Screen
        options={{
          title: home?.name ?? "",
          headerRight: () =>
            canEditEvent({
              createdBy: event.created_by,
              userId: CURRENT_USER_ID,
              role: me?.role ?? null,
              status: event.status,
            }) ? (
              <Pressable
                onPress={() =>
                  router.push({
                    pathname: "/calendar/[calendarId]/event/edit/[eventId]",
                    params: { calendarId, eventId },
                  })
                }
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel="Edit this event"
              >
                <Ionicons name="pencil" size={20} color={t.color.accent} />
              </Pressable>
            ) : null,
        }}
      />
      <TicketsDialog
        visible={severalOpen}
        me={CURRENT_USER_ID}
        current={myHolding}
        others={members.filter((m) => m.user_id !== CURRENT_USER_ID)}
        onClose={() => setSeveralOpen(false)}
        onSave={(draft) => {
          const own = mine.item?.ticketStatus ?? null;
          setMyTickets(
            calendarId,
            eventId,
            OCCURRENCE,
            // "Not one of them is mine" is an answer about my own ticket too:
            // I have not got one. Somebody still looking stays looking.
            draft.mine ? "have" : own === "looking" ? "looking" : "none",
            draft,
          );
          setSeveralOpen(false);
        }}
      />
      <ScrollView contentContainerStyle={{ padding: space.lg, gap: space.lg }}>
        <Cover value={event.image_key} eventId={event.event_id} height={140} />

        <View style={{ gap: space.xs }}>
          <Text
            style={{
              ...type.title,
              color: t.color.text,
              textDecorationLine: event.status === "cancelled" ? "line-through" : "none",
            }}
          >
            {event.title}
          </Text>
          {event.status === "cancelled" ? (
            <Text style={{ ...type.label, color: t.color.danger }}>Cancelled</Text>
          ) : null}
          <Text style={{ ...type.body, color: t.color.textMuted }}>
            {formatDayHeading(event.start_utc, event.tz)}
          </Text>
          {/* The start is the fact people act on — it decides when to leave —
              so it carries the weight, and the end trails it in the muted
              colour. Rendered as "20:30 – 23:00" in one size, the two times
              looked equally important and you had to read the dash to tell
              which was which. */}
          {event.precision === "datetime" ? (
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm }}>
              <Text style={{ ...type.title, fontSize: 22, color: t.color.text }}>
                {formatClock(event.start_utc, event.tz)}
              </Text>
              {event.end_utc ? (
                <Text style={{ ...type.body, color: t.color.textMuted }}>
                  until {formatClock(event.end_utc, event.tz)}
                  {/* A finish before the start is the small hours, and saying so
                      is the difference between a late night and a typo. */}
                  {event.end_utc.slice(0, 10) !== event.start_utc.slice(0, 10)
                    ? " next day"
                    : ""}
                </Text>
              ) : null}
            </View>
          ) : (
            <Text style={{ ...type.body, color: t.color.text }}>
              {formatEventTime({
                startUtc: event.start_utc,
                endUtc: event.end_utc ?? undefined,
                tz: event.tz,
                localWall: event.local_wall,
                precision: event.precision,
              })}
            </Text>
          )}
          {/* Times render in the EVENT's zone, not the phone's (§5.5). */}
          {calendar && event.tz !== calendar.default_tz ? (
            <Muted>Times shown in {event.tz}</Muted>
          ) : null}
        </View>

        {/* Reached from the agenda, an event arrives with no context about where
            it came from: the same five-a-side means something different in a
            London calendar than in a stag weekend. Naming the calendar and
            making it a way in beats making people go back and hunt for it.
            Arriving FROM that calendar, the link is a journey already made, so
            the caller says so and it is dropped. */}
        {home && from !== "calendar" ? (
          <Link
            href={{
              pathname: "/calendar/[calendarId]",
              params: { calendarId: homeId },
            }}
            asChild
          >
            <Pressable
              accessibilityRole="link"
              accessibilityLabel={`Go to ${home.name}`}
            >
              <Card
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.md,
                }}
              >
                <Ionicons
                  name="calendar-outline"
                  size={20}
                  color={t.color.accent}
                />
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={{ ...type.label, color: t.color.text }}>
                    {home.name}
                  </Text>
                  <Muted>Go to this calendar</Muted>
                </View>
                <Ionicons
                  name="chevron-forward"
                  size={17}
                  color={t.color.textMuted}
                />
              </Card>
            </Pressable>
          </Link>
        ) : null}

        {/* While the time is unsettled the poll IS the interaction: asking for
            an RSVP to a date that may not happen collects answers about the
            wrong question and has to be asked again afterwards. */}
        {event.scheduling_mode !== "fixed" ? (
          <SlotPoll
            eventId={eventId}
            mode={event.scheduling_mode}
            slots={slots}
            votes={slotVotes}
            members={members}
            canDecide={mayEdit}
            isEventOwner={event.created_by === CURRENT_USER_ID}
            myRole={me?.role ?? null}
            onAddSlot={() =>
              router.push({
                pathname: "/calendar/[calendarId]/event/slot/[eventId]",
                params: { calendarId, eventId },
              })
            }
          />
        ) : mayEdit && (slots.length > 0 || event.precision === "tbc") ? (
          // A closed poll needs a way back. Choosing a time used to be final:
          // the poll left the screen and nothing here said it could be asked
          // again, or that the pencil was where the time is changed. And an
          // event left with no time and no poll (which is how every poll
          // looks on a second phone, the votes being kept on the first) had
          // nothing on it to tap at all.
          <View style={{ gap: space.xs }}>
            <Muted>
              {event.precision === "tbc" ? "No time has been set." : "The poll is closed."}
            </Muted>
            <View style={{ flexDirection: "row", gap: space.lg }}>
              <Pressable onPress={() => reopenPoll(eventId)} accessibilityRole="button">
                <Text style={{ ...type.label, color: t.color.accent }}>
                  {slots.length > 0 ? "Reopen the poll" : "Start a poll"}
                </Text>
              </Pressable>
              <Pressable
                onPress={() =>
                  router.push({
                    pathname: "/calendar/[calendarId]/event/edit/[eventId]",
                    params: { calendarId, eventId, when: "time" },
                  })
                }
                accessibilityRole="button"
              >
                <Text style={{ ...type.label, color: t.color.accent }}>
                  {event.precision === "tbc" ? "Set the time" : "Change the time"}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {event.description ? (
          <Text style={{ ...type.body, color: t.color.text }}>{event.description}</Text>
        ) : null}

        {event.location_name ? (
          <Pressable
            onPress={() => {
              void openMap({
                name: event.location_name,
                address: event.location_address,
              });
            }}
            accessibilityRole="button"
            accessibilityLabel={`Open ${event.location_name} in maps`}
          >
            <Card
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: space.md,
              }}
            >
              <Ionicons name="location-outline" size={20} color={t.color.accent} />
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={{ ...type.label, color: t.color.text }}>
                  {event.location_name}
                </Text>
                {event.location_address ? (
                  <Muted>{event.location_address}</Muted>
                ) : null}
              </View>
              <Ionicons
                name="chevron-forward"
                size={17}
                color={t.color.textMuted}
              />
            </Card>
          </Pressable>
        ) : null}

        {event.tickets_required === 1 ? (
          <Card style={{ gap: space.md }}>
            <Text style={{ ...type.label, color: t.color.text }}>Tickets</Text>

            <View style={{ gap: space.sm }}>
              <Muted>Have you got one?</Muted>
              <TicketControl
                value={(mine.item?.ticketStatus ?? null) as TicketStatus | null}
                given={given.has(CURRENT_USER_ID)}
                onChange={(next) =>
                  setMyTicketStatus(calendarId, eventId, OCCURRENCE, next)
                }
                onHoldSeveral={() => setSeveralOpen(true)}
              />
            </View>

            <Muted>{describeTickets(tally.tickets)}</Muted>

            {holdingLines.map((line) => {
              const own = line.userId === CURRENT_USER_ID;
              const row = (
                <View
                  style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}
                >
                  <Ionicons name="ticket-outline" size={15} color={t.color.going} />
                  <Text style={{ ...type.caption, color: t.color.text, flex: 1 }}>
                    {line.text}
                  </Text>
                  {own ? (
                    <Text style={{ ...type.caption, color: t.color.accent }}>Change</Text>
                  ) : null}
                </View>
              );
              // Mine opens the sheet again, so changing it does not depend on
              // remembering that it lives behind a press and hold.
              return own ? (
                <Pressable
                  key={line.userId}
                  onPress={() => setSeveralOpen(true)}
                  hitSlop={6}
                  accessibilityRole="button"
                  accessibilityLabel={`${line.text} Change`}
                >
                  {row}
                </Pressable>
              ) : (
                <View key={line.userId}>{row}</View>
              );
            })}

            {/* Surfaced separately because it is the one state other people can
                act on: whoever has a spare can see who needs it. */}
            {lookingNames.length > 0 ? (
              <View
                style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}
              >
                <Ionicons name="search-outline" size={15} color={t.color.maybe} />
                <Text style={{ ...type.caption, color: t.color.maybe, flex: 1 }}>
                  {lookingNames.join(", ")}{" "}
                  {lookingNames.length === 1 ? "needs" : "need"} a ticket
                </Text>
              </View>
            ) : null}

            {event.ticket_url ? (
              <Pressable
                onPress={() => {
                  void Linking.openURL(event.ticket_url as string);
                }}
                style={{
                  alignSelf: "flex-start",
                  marginTop: space.xs,
                  paddingHorizontal: space.lg,
                  paddingVertical: space.sm,
                  borderRadius: radius.pill,
                  backgroundColor: t.color.accentSoft,
                }}
              >
                <Text style={{ ...type.label, color: t.color.accent }}>
                  {/* Someone who already has one is buying for a friend, not
                      repeating themselves. */}
                  {myTicket === "have"
                    ? "Get more tickets"
                    : "Get tickets"}
                </Text>
              </Pressable>
            ) : null}
          </Card>
        ) : null}

        {/* Asked everywhere but in your own plans, where putting it in the
            calendar IS the answer, and on a one-off event nobody has accepted
            yet. A calendar made to share asks even while you are the only one
            in it (asksAttendance has the reasoning). */}
        {!asks ? null : (
        <View style={{ gap: space.sm }}>
          <Text style={{ ...type.label, color: t.color.textMuted }}>Are you going?</Text>
          <RsvpControl
            cancelled={event.status === "cancelled"}
            value={mine.status as RsvpStatus | null}
            onChange={(next) =>
              next === null
                ? clearRsvp(eventId, OCCURRENCE)
                : setRsvp(calendarId, eventId, OCCURRENCE, next)
            }
          />
        </View>
        )}

        {solo ? null : (
        <View style={{ gap: space.sm }}>
          <Text style={{ ...type.label, color: t.color.textMuted }}>Who's going</Text>
          <Card style={{ gap: space.md }}>
            <Attendees label="Going" names={byStatus("going").map((m) => m.display_name)} color={t.color.going} />
            <Attendees label="Maybe" names={byStatus("maybe").map((m) => m.display_name)} color={t.color.maybe} />
            <Attendees label="Can't go" names={byStatus("not_going").map((m) => m.display_name)} color={t.color.notGoing} />
            {/* No reply is its own state — absence of an answer, not a no (§3.5). */}
            <Attendees label="No reply yet" names={noReply.map((m) => m.display_name)} color={t.color.textMuted} />
          </Card>
        </View>
        )}

        {/* Who I asked to this, and what they said. Takes the place of the
            RSVP block on an event in my own calendar: there is nobody to answer
            there but me, and the question is whether THEY are coming. */}
        {sent.length + asked.length > 0 || mayAsk ? (
          <View style={{ gap: space.sm }}>
            <Text style={{ ...type.label, color: t.color.textMuted }}>Invited</Text>
            <Card style={{ gap: space.md }}>
              {mayAsk ? (
                <Pressable
                  onPress={() => setAsking(true)}
                  accessibilityRole="button"
                  style={{ flexDirection: "row", alignItems: "center", gap: space.md }}
                >
                  <Ionicons name="person-add-outline" size={18} color={t.color.accent} />
                  <Text style={{ ...type.label, color: t.color.accent }}>Invite someone</Text>
                </Pressable>
              ) : null}
              {asked.map((person) => (
                <View
                  key={person.user_id}
                  style={{ flexDirection: "row", alignItems: "center", gap: space.md }}
                >
                  <Ionicons name="time-outline" size={18} color={t.color.textMuted} />
                  <Text style={{ ...type.body, flex: 1, color: t.color.text }}>
                    {person.display_name}
                  </Text>
                  <Muted>
                    {isExamplePerson(person.user_id)
                      ? "Example, not sent"
                      : person.sent
                        ? "Not answered yet"
                        : "Waiting to send"}
                  </Muted>
                </View>
              ))}
              {sent.map((inv) => (
                <View
                  key={inv.invite_id}
                  style={{ flexDirection: "row", alignItems: "center", gap: space.md }}
                >
                  <Ionicons
                    name={
                      inv.status === "accepted"
                        ? "checkmark-circle"
                        : inv.status === "declined"
                          ? "close-circle"
                          : "time-outline"
                    }
                    size={18}
                    color={
                      inv.status === "accepted"
                        ? t.color.going
                        : inv.status === "declined"
                          ? t.color.notGoing
                          : t.color.textMuted
                    }
                  />
                  <Text style={{ ...type.body, flex: 1, color: t.color.text }}>
                    {inv.to_name}
                  </Text>
                  <Muted>
                    {inv.status === "accepted"
                      ? "Coming"
                      : inv.status === "declined"
                        ? "Can't make it"
                        : "Not answered yet"}
                  </Muted>
                </View>
              ))}
            </Card>
          </View>
        ) : null}

        {author ? <Muted>Added by {author.display_name}</Muted> : null}

        {/* Removing for good (§8.2, §8.4). In a shared calendar this only
            appears once the event has been called off, so the two-step that
            stops one tap destroying something people organised around is
            kept; in a calendar of one there is nobody to warn, so it is here
            from the start. Bringing a called-off event back sits beside it,
            because the same people who can remove it are the ones who might
            have called it off by mistake. */}
        {removal === "delete" ? (
          <View style={{ gap: space.xs, paddingTop: space.md }}>
            {event.status === "cancelled" && !solo ? (
              <Pressable
                onPress={() => setEventCancelled(eventId, false)}
                accessibilityRole="button"
              >
                <Text style={{ ...type.label, color: t.color.accent, textAlign: "center", paddingVertical: space.md }}>
                  Bring it back
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              onPress={() =>
                Alert.alert(
                  `Remove ${event.title}?`,
                  // A one-off event has no calendar to disappear from, and
                  // one nobody has joined yet may still have invites out.
                  oneOff
                    ? "It goes for everyone who was invited, along with their answers and any invite still waiting. This can't be undone."
                    : solo
                      ? "It goes for good. Nobody else can see it, so there is nobody to tell."
                      : "It disappears from the calendar for everyone, along with everyone's answers. This can't be undone.",
                  [
                    { text: "Keep it", style: "cancel" },
                    {
                      text: "Remove",
                      style: "destructive",
                      onPress: () => {
                        deleteEvent(eventId);
                        router.back();
                      },
                    },
                  ],
                )
              }
              accessibilityRole="button"
            >
              <Text style={{ ...type.label, color: t.color.danger, textAlign: "center", paddingVertical: space.md }}>
                Remove this event
              </Text>
            </Pressable>
          </View>
        ) : null}

        {mayLeave ? (
          <Pressable
            onPress={() =>
              Alert.alert(
                `Leave ${event.title}?`,
                "It comes out of your plans and your answer goes with it. Anyone you invited who hasn't answered yet won't be able to use that invite.",
                [
                  { text: "Stay", style: "cancel" },
                  {
                    text: "Leave",
                    style: "destructive",
                    onPress: () => {
                      setMemberStatus(calendarId, CURRENT_USER_ID, "left");
                      router.back();
                    },
                  },
                ],
              )
            }
            accessibilityRole="button"
          >
            <Text style={{ ...type.label, color: t.color.danger, textAlign: "center", paddingVertical: space.md }}>
              Leave this event
            </Text>
          </Pressable>
        ) : null}
      </ScrollView>

      {oneOff ? (
        <AskGuestsDialog calendarId={calendarId} visible={asking} onClose={() => setAsking(false)} />
      ) : null}
    </>
  );
}

function Attendees({
  label,
  names,
  color,
}: {
  label: string;
  names: readonly string[];
  color: string;
}) {
  const t = useTheme();
  if (names.length === 0) return null;
  return (
    <View style={{ flexDirection: "row", gap: space.md }}>
      <Text style={{ ...type.caption, color, width: 80 }}>{label}</Text>
      <Text style={{ ...type.caption, color: t.color.text, flex: 1 }}>
        {names.join(", ")}
      </Text>
    </View>
  );
}

/**
 * Reads as a sentence rather than a row of counters. "Nobody has sorted a
 * ticket" is a more useful thing to see than "0 have".
 */
function describeTickets(t: {
  have: number;
  looking: number;
  none: number;
  unsaid: number;
}): string {
  const coming = t.have + t.looking + t.none + t.unsaid;
  if (coming === 0) return "Nobody has said they're coming yet.";
  if (t.have === coming) return "Everyone coming has a ticket.";

  const parts: string[] = [];
  if (t.have > 0) parts.push(`${t.have} sorted`);
  if (t.looking > 0) parts.push(`${t.looking} looking`);
  if (t.none > 0) parts.push(`${t.none} without`);
  if (t.unsaid > 0) parts.push(`${t.unsaid} haven't said`);
  return parts.join(" · ");
}
