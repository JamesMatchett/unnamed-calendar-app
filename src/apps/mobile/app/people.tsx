import { Ionicons } from "@expo/vector-icons";
import { Stack, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";

import { PersonRowItem } from "@/components/PersonRowItem";
import { SearchBar } from "@/components/SearchBar";
import { keyboardScroll } from "@/components/form";
import { Card, EmptyState, Muted } from "@/components/ui";
import {
  type FriendGrants,
  type PendingInviteRow,
  isExampleCalendar,
  keptInvitesLine,
} from "@/db/repo";
import {
  acceptFriendRequest,
  getProfile,
  normaliseHandle,
  answerEventInvite,
  answerInvite,
  listEventInvitesForMe,
  listFriends,
  listPendingInvites,
  listPeopleNotifications,
  listSuggestions,
  markSurfaceRead,
  removeFriend,
  searchPeople,
  sendFriendRequest,
  serverInviteCalendar,
} from "@/db/repo";
import { HANDLE_MIN } from "@calder/core";

import { formatDateRange, formatDayShort, formatEventTime } from "@/lib/format";
import {
  answerCalendarInvite,
  answerWaitingInvite,
  tellAnswer,
  tellCalendarAnswer,
} from "@/lib/invites";
import { shareMyLink } from "@/lib/share";
import { useQuery } from "@/lib/useQuery";
import { radius, space, type, useTheme } from "@/theme";

/**
 * People: a destination, not a feed (§3.5).
 *
 * Invites sit at the top because they are waiting on an answer. Friends and
 * the requests either way are the server's (§7.3, decisions 54 and 55): what
 * is drawn is this phone's copy of its answer, and adding, accepting,
 * ignoring and removing are queued writes like any other. The suggestions
 * underneath are still derived from who you have planned with (§7.2).
 */
export default function PeopleScreen() {
  const t = useTheme();
  const router = useRouter();

  const [query, setQuery] = useState("");

  const profile = useQuery("profile", () => getProfile());
  const invites = useQuery("invites", () => listPendingInvites());
  const eventInvites = useQuery("event-invites", () => listEventInvitesForMe());
  const incoming = useQuery("friends:in", () => listFriends("pending_in"));
  const outgoing = useQuery("friends:out", () => listFriends("pending_out"));
  const friends = useQuery("friends:accepted", () => listFriends("accepted"));
  const suggestions = useQuery("suggestions", () => listSuggestions());
  const history = useQuery("people-notifs", () => listPeopleNotifications());
  const results = useQuery(`search:${query}`, () => searchPeople(query));
  const searching = query.trim().length > 0;

  // An invite to a calendar is the server's to answer (decision 58). The
  // example ones were never anywhere but this phone.
  const answerCalendar = (inv: PendingInviteRow, accept: boolean): void => {
    if (isExampleCalendar(inv.calendar_id)) {
      answerInvite(inv.calendar_id, accept);
      return;
    }
    void answerCalendarInvite(inv.calendar_id, accept).then((outcome) =>
      tellCalendarAnswer(outcome, inv.calendar_name),
    );
  };

  // Search reads this phone, so it only finds people it has already met.
  // Anybody else is reached by their handle, which goes to the server as a
  // friend request: there is no asking who holds a handle without making one
  // (§7.3). Offered only when what was typed IS a handle, sigil aside, so a
  // name with a space in it is not squeezed into one nobody typed.
  const typed = query.trim().replace(/^[&@]+/, "").toLowerCase();
  const addable =
    typed.length >= HANDLE_MIN &&
    typed === normaliseHandle(typed) &&
    typed !== normaliseHandle(profile.handle) &&
    !results.some((p) => p.handle === typed);

  // A nudge to bring somebody in, under a search that found few people or
  // nobody. Only once enough has been typed to be a name, or it would sit
  // under the first keystroke. Asked as a question, because search reads this
  // phone: finding nobody means this phone has not met them, not that they
  // have no account, and there is no asking the server who has one (§7.3).
  const mightNotBeHere =
    typed.length >= NAME_MIN && /\p{L}/u.test(typed) && results.length <= FEW_RESULTS;

  // Opening the surface is the acknowledgement. Invites are unaffected: they
  // stay live until answered, which is the whole reason they are not news.
  useEffect(() => {
    markSurfaceRead("people");
  }, []);

  const answered = history.filter((n) => n.kind !== "invite_pending");

  const openPerson = (userId: string) =>
    router.push({ pathname: "/person/[userId]", params: { userId } });

  /**
   * Two ways to reach somebody, each behind its own name.
   *
   * Holding up a phone is the natural move for two people stood next to each
   * other, and sending a link is the move for anybody else. They were one
   * link, "Show my code, or invite someone", that opened the code: on a real
   * phone that read as two buttons doing the same thing, and the person who
   * wanted to send a link had no way to know it was a tap further in.
   */
  /**
   * Yes or no to one event somebody asked me to.
   *
   * An invite to a one-off event is the server's to settle (decision 50), so
   * it is asked while the card waits and the card goes when it has answered.
   * The older kind lives only on this phone and is answered here.
   */
  const answerEvent = (inviteId: string, accept: boolean) => {
    const calendarId = serverInviteCalendar(inviteId);
    if (calendarId === null) {
      answerEventInvite(inviteId, accept);
      return;
    }
    void answerWaitingInvite(calendarId, accept).then(tellAnswer);
  };

  const showCode = () => router.push("/connect");
  const invite = () => void shareMyLink(profile.handle);

  return (
    <>
      <Stack.Screen
        options={{
          title: "People",
          headerRight: () => (
            <Pressable
              onPress={() => router.push("/settings")}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel="Settings"
            >
              <Ionicons name="settings-outline" size={22} color={t.color.text} />
            </Pressable>
          ),
        }}
      />
      <ScrollView
        contentContainerStyle={{ padding: space.lg, gap: space.xl }}
        {...keyboardScroll}
      >
        {/* Two kinds of invite, each under its own heading (decision 60): being
            asked to one evening and being asked into a shared calendar are
            different sizes of yes, and in one list the only thing telling
            them apart was the wording of a button. A heading with nothing
            under it is left out, so somebody with one invite sees one
            section, and with none they see a single line saying so. */}
        {invites.length === 0 && eventInvites.length === 0 ? (
          <View style={{ gap: space.sm }}>
            <Text style={{ ...type.label, color: t.color.textMuted }}>Invites</Text>
            <Card>
              <Muted>No invitations right now.</Muted>
            </Card>
          </View>
        ) : null}

        {eventInvites.length > 0 ? (
          <View style={{ gap: space.sm }}>
            <Text style={{ ...type.label, color: t.color.textMuted }}>
              Event invites
            </Text>

            {/* One person asking you to one thing. Above the calendar invites
                because it is dated: a coffee on Thursday goes stale in a way a
                trip in June does not. */}
            {eventInvites.map((inv) => (
              <Card key={inv.invite_id} style={{ gap: space.md }}>
                <View style={{ gap: 2 }}>
                  <Text style={{ ...type.heading, color: t.color.text }}>
                    {inv.title}
                  </Text>
                  <Muted>
                    {inv.from_name} asked you ·{" "}
                    {/* The day as well as the time: this card is all somebody
                        has to go on when they say yes or no. */}
                    {formatDayShort(inv.local_wall.slice(0, 10), "UTC")} ·{" "}
                    {formatEventTime({
                      startUtc: inv.start_utc,
                      endUtc: inv.end_utc ?? undefined,
                      tz: inv.tz,
                      localWall: inv.local_wall,
                      precision: inv.precision,
                    })}
                    {inv.location_name ? ` · ${inv.location_name}` : ""}
                  </Muted>
                </View>
                <View style={{ flexDirection: "row", gap: space.sm }}>
                  <Pressable
                    onPress={() => answerEvent(inv.invite_id, true)}
                    accessibilityRole="button"
                    style={{
                      flex: 1,
                      alignItems: "center",
                      paddingVertical: space.md,
                      borderRadius: radius.pill,
                      backgroundColor: t.color.accentFill,
                    }}
                  >
                    <Text style={{ ...type.label, color: t.color.onAccent }}>
                      I'm in
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => answerEvent(inv.invite_id, false)}
                    accessibilityRole="button"
                    style={{
                      paddingHorizontal: space.xl,
                      paddingVertical: space.md,
                      borderRadius: radius.pill,
                      borderWidth: 1,
                      borderColor: t.color.border,
                    }}
                  >
                    <Text style={{ ...type.label, color: t.color.textMuted }}>
                      Can't
                    </Text>
                  </Pressable>
                </View>
                <Muted>
                  {serverInviteCalendar(inv.invite_id) === null
                    ? "Saying yes puts it in your own plans."
                    : "Saying yes puts it in your agenda."}
                </Muted>
              </Card>
            ))}
          </View>
        ) : null}

        {invites.length > 0 ? (
          <View style={{ gap: space.sm }}>
            <Text style={{ ...type.label, color: t.color.textMuted }}>
              Calendar invites
            </Text>

            {invites.map((inv) => {
                const range = formatDateRange(
                  inv.start_date ?? undefined,
                  inv.end_date ?? undefined,
                );
                return (
                  <Card key={inv.calendar_id} style={{ gap: space.md }}>
                    <View style={{ gap: 2 }}>
                      <Text style={{ ...type.heading, color: t.color.text }}>
                        {inv.calendar_name}
                      </Text>
                      <Muted>
                        {inv.invited_by_name} invited you ·{" "}
                        {range ?? "Ongoing"} · {inv.event_count} events ·{" "}
                        {inv.member_count} people
                      </Muted>
                    </View>

                    <View style={{ flexDirection: "row", gap: space.sm }}>
                      <Pressable
                        onPress={() => answerCalendar(inv, true)}
                        style={{
                          flex: 1,
                          alignItems: "center",
                          paddingVertical: space.md,
                          borderRadius: radius.pill,
                          backgroundColor: t.color.accentFill,
                        }}
                      >
                        <Text style={{ ...type.label, color: t.color.onAccent }}>
                          {inv.requires_approval === 1 ? "Ask to join" : "Join"}
                        </Text>
                      </Pressable>
                      <Pressable
                        onPress={() => answerCalendar(inv, false)}
                        style={{
                          paddingHorizontal: space.xl,
                          paddingVertical: space.md,
                          borderRadius: radius.pill,
                          borderWidth: 1,
                          borderColor: t.color.border,
                        }}
                      >
                        <Text style={{ ...type.label, color: t.color.textMuted }}>
                          Decline
                        </Text>
                      </Pressable>
                    </View>
                  </Card>
                );
              })}
          </View>
        ) : null}

        {/* A line between what is waiting for an answer and the part of the
            screen for finding people: without it the search box read as the
            foot of the invites above it. The owner asked for it on seeing the
            two sections. */}
        <View
          style={{ height: StyleSheet.hairlineWidth, backgroundColor: t.color.border }}
        />

        <View style={{ gap: space.sm }}>
          <SearchBar
            value={query}
            onChange={setQuery}
            placeholder="Search &handle, name or email"
          />

          {/* Search only finds people who are already here, so a search that
              fails is the moment someone learns their friend is not. Offering
              the invite right there turns a dead end into the next step, and
              keeping it visible the rest of the time means nobody has to search
              for a person they know is missing to find it. */}
          <View style={{ flexDirection: "row", gap: space.xl }}>
            {(
              [
                { label: "Show my code", icon: "qr-code-outline", onPress: showCode },
                { label: "Invite someone", icon: "person-add-outline", onPress: invite },
              ] as const
            ).map((action) => (
              <Pressable
                key={action.label}
                onPress={action.onPress}
                accessibilityRole="button"
                hitSlop={8}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  paddingVertical: space.xs,
                }}
              >
                <Ionicons name={action.icon} size={15} color={t.color.accent} />
                <Text style={{ ...type.caption, color: t.color.accent }}>{action.label}</Text>
              </Pressable>
            ))}
          </View>

          {addable ? (
            <Card style={{ gap: space.xs }}>
              <Pressable
                onPress={() =>
                  router.push({ pathname: "/add/[handle]", params: { handle: typed } })
                }
                accessibilityRole="button"
              >
                <Text style={{ ...type.label, color: t.color.accent }}>Add &{typed}</Text>
              </Pressable>
              <Muted>
                If that is somebody's handle, this asks them to be friends.
              </Muted>
            </Card>
          ) : null}

          {searching ? (
            results.length === 0 ? (
              <Card>
                <Muted>Nobody you've met matches "{query.trim()}".</Muted>
              </Card>
            ) : (
              <Card style={{ gap: space.lg }}>
                {results.map((p) => (
                  <PersonRowItem
                    key={p.user_id}
                    person={p}
                    onPress={() => openPerson(p.user_id)}
                    actions={
                      p.status === "pending_in"
                        ? [
                            {
                              label: "Accept",
                              tone: "primary" as const,
                              onPress: () => acceptFriendRequest(p.user_id),
                            },
                          ]
                        : p.status === null
                          ? [
                              {
                                label: "Add friend",
                                tone: "primary" as const,
                                onPress: () => sendFriendRequest(p.user_id),
                              },
                            ]
                          : []
                    }
                  />
                ))}
              </Card>
            )
          ) : null}

          {mightNotBeHere ? (
            <Pressable
              onPress={invite}
              accessibilityRole="button"
              hitSlop={8}
              style={{ paddingHorizontal: space.xs }}
            >
              <Text style={{ ...type.caption, color: t.color.textMuted }}>
                Not on Cal&der yet?{" "}
                <Text style={{ color: t.color.accent }}>Invite them to join</Text>
              </Text>
            </Pressable>
          ) : null}
        </View>

        {/* Your friends, on the screen called People.
            They used to live behind a "Manage friends" link, which meant the
            tab named after the people you know showed everything except them:
            invitations, a search box and strangers to add. The roster is the
            point of the screen, so it is on it. */}
        {!searching && incoming.length > 0 ? (
          <View style={{ gap: space.sm }}>
            <Text style={{ ...type.label, color: t.color.textMuted }}>
              Wants to connect
            </Text>
            <Card style={{ gap: space.lg }}>
              {incoming.map((p) => (
                <PersonRowItem
                  key={p.user_id}
                  person={p}
                  onPress={() => openPerson(p.user_id)}
                  // What they have asked me to is kept until I say yes, and
                  // this is the one place it is mentioned: how many, not what.
                  context={keptInvitesLine(p.invited_events, p.invited_calendars) ?? undefined}
                  contextTone="notice"
                  actions={[
                    {
                      label: "Accept",
                      tone: "primary" as const,
                      onPress: () => acceptFriendRequest(p.user_id),
                    },
                    { label: "Ignore", onPress: () => removeFriend(p.user_id) },
                  ]}
                />
              ))}
            </Card>
          </View>
        ) : null}

        {!searching ? (
          <View style={{ gap: space.sm }}>
            <Text style={{ ...type.label, color: t.color.textMuted }}>
              Friends{friends.length > 0 ? ` · ${friends.length}` : ""}
            </Text>
            {friends.length === 0 ? (
              <Card>
                <Muted>
                  Nobody yet. Add someone you plan with below, or search for
                  their &handle.
                </Muted>
              </Card>
            ) : (
              <Card style={{ gap: space.lg }}>
                {friends.map((p) => (
                  <PersonRowItem
                    key={p.user_id}
                    person={p}
                    onPress={() => openPerson(p.user_id)}
                    // What each person can see of you, on the row rather than
                    // behind a settings screen (§7.4).
                    context={grantLabel(p.grants)}
                    contextTone={(p.grants ?? "none") === "none" ? "muted" : "notice"}
                    actions={[{ label: "Open", onPress: () => openPerson(p.user_id) }]}
                  />
                ))}
              </Card>
            )}
          </View>
        ) : null}

        {!searching && outgoing.length > 0 ? (
          <View style={{ gap: space.sm }}>
            <Text style={{ ...type.label, color: t.color.textMuted }}>Asked</Text>
            <Card style={{ gap: space.lg }}>
              {outgoing.map((p) => (
                <PersonRowItem
                  key={p.user_id}
                  person={p}
                  onPress={() => openPerson(p.user_id)}
                  // Said apart, because "waiting for them" is untrue of a
                  // request that has not reached them.
                  context={p.unsent ? "not sent yet" : "waiting for them"}
                  actions={[
                    { label: "Cancel", onPress: () => removeFriend(p.user_id) },
                  ]}
                />
              ))}
            </Card>
          </View>
        ) : null}

        {!searching ? (
          <View style={{ gap: space.sm }}>
            <Text style={{ ...type.label, color: t.color.textMuted }}>
              People you've planned with
            </Text>

            {suggestions.length === 0 ? (
              <EmptyState
                title="Nobody to suggest"
                body="People you share a calendar with show up here, ready to add."
                actionLabel="Go to calendars"
                // People is a modal, so pushing would stack the calendars
                // screen on top of it. Dismiss first, then switch tab.
                onAction={() => {
                  router.dismissAll();
                  router.navigate("/calendars");
                }}
              />
            ) : (
              <Card style={{ gap: space.lg }}>
                {suggestions.map((p) => (
                  <PersonRowItem
                    key={p.user_id}
                    person={p}
                    onPress={() => openPerson(p.user_id)}
                    context={describeOverlap(p.shared_calendars, p.mutual_events)}
                    actions={[
                      {
                        label: "Add friend",
                        tone: "primary" as const,
                        onPress: () => sendFriendRequest(p.user_id),
                      },
                    ]}
                  />
                ))}
              </Card>
            )}
            <Muted>
              Suggested from calendars you share and events you've both been to.
            </Muted>
          </View>
        ) : null}

        {answered.length > 0 ? (
          <View style={{ gap: space.sm }}>
            <Text style={{ ...type.label, color: t.color.textMuted }}>Earlier</Text>
            <Card style={{ gap: space.md }}>
              {answered.map((n) => (
                <View
                  key={n.notification_id}
                  style={{ flexDirection: "row", gap: space.md, alignItems: "center" }}
                >
                  <Ionicons
                    name="person-add-outline"
                    size={17}
                    color={t.color.textMuted}
                  />
                  <Text style={{ ...type.caption, color: t.color.text, flex: 1 }}>
                    {n.actor_name} · {n.calendar_name}
                  </Text>
                </View>
              ))}
            </Card>
          </View>
        ) : null}
      </ScrollView>
    </>
  );
}

/** The fewest characters that are taken to be a name somebody is looking for. */
const NAME_MIN = 3;
/** How few results still leave room for "perhaps they are not here". */
const FEW_RESULTS = 2;

/** What this friend can see of you, in three words (§7.4). */
const grantLabel = (g: FriendGrants | null): string =>
  g === "full"
    ? "sees everything"
    : g === "busy"
      ? "sees when you're free"
      : "sees nothing";

/**
 * Why this person is being suggested. Shared calendars alone is a weak signal —
 * you can be in a group calendar with someone you have never actually met — so
 * events you have both been Going to leads when there are any.
 */
function describeOverlap(sharedCalendars: number, mutualEvents: number): string {
  if (mutualEvents > 0) {
    return `${mutualEvents} ${mutualEvents === 1 ? "event" : "events"} together`;
  }
  return `${sharedCalendars} shared ${sharedCalendars === 1 ? "calendar" : "calendars"}`;
}
