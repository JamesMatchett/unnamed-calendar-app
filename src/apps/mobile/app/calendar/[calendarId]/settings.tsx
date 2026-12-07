import { Ionicons } from "@expo/vector-icons";
import DateTimePicker from "@react-native-community/datetimepicker";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { Alert, Platform, Pressable, ScrollView, Text, View } from "react-native";

import type { DateRange, RangeField, TravelMode } from "@calder/core";
import { zonedWallToUtc } from "@calder/core";

import { Cover, CoverPlaceholder } from "@/components/Cover";
import { PersonRowItem } from "@/components/PersonRowItem";
import { RangeCalendar, TripDatePicker } from "@/components/TripDatePicker";
import {
  TRAVEL_LABEL,
  TravelDirectionPicker,
  TravelModePicker,
} from "@/components/TravelMode";
import { SearchBar } from "@/components/SearchBar";
import { Field, RowButton, TextField, ToggleRow, keyboardScroll } from "@/components/form";
import { Card, EmptyState, Group, Muted } from "@/components/ui";
import {
  getCalendar,
  getInviteLink,
  inviteUser,
  leavingWouldOrphanCalendar,
  deleteCalendar,
  listMembers,
  answerJoinRequest,
  listJoinRequests,
  listSentInvites,
  myAvailability,
  myMembership,
  searchPeople,
  setMemberRole,
  setMemberStatus,
  setMyAvailability,
  updateCalendar,
} from "@/db/repo";
import { syncNow } from "@/db/sync";
import { CURRENT_USER_ID, OWN_PLANS_ID } from "@/db/seed";
import { formatClock } from "@/lib/format";
import { fetchInviteLink, linkProblem } from "@/lib/invites";
import { pickCoverImage } from "@/lib/pickImage";
import { useQuery } from "@/lib/useQuery";
import { radius, space, type, useTheme } from "@/theme";

/**
 * Calendar settings, in the order a person cares about them: what this calendar
 * asks of *me*, then how I leave it, then — only for owners — how it is run.
 *
 * Owner controls are not merely hidden from members; a member has no route to
 * them at all, which keeps "what can I do here?" answerable by looking.
 */
export default function CalendarSettingsScreen() {
  const t = useTheme();
  const router = useRouter();
  const { calendarId } = useLocalSearchParams<{ calendarId: string }>();

  const calendar = useQuery(`calendar:${calendarId}`, () => getCalendar(calendarId));
  const me = useQuery(`me:${calendarId}`, () => myMembership(calendarId));
  const members = useQuery(`members:${calendarId}`, () => listMembers(calendarId));

  if (!calendar || !me) {
    return <EmptyState title="Not found" body="This calendar is no longer available." />;
  }

  const isOwner = me.role === "owner";
  const ownPlans = calendarId === OWN_PLANS_ID;

  const destroy = () => {
    Alert.alert(
      `Delete ${calendar.name}?`,
      members.length > 1
        ? `It disappears for everyone in it, with every event, answer and arrival time. ${members.length - 1} other ${members.length === 2 ? "person loses" : "people lose"} it too. This can't be undone.`
        : "It goes for good, with every event in it. This can't be undone.",
      [
        { text: "Keep it", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: () => {
            deleteCalendar(calendarId);
            router.dismissAll();
            router.replace("/calendars");
          },
        },
      ],
    );
  };

  const leave = () => {
    if (leavingWouldOrphanCalendar(calendarId)) {
      Alert.alert(
        "Make someone else an owner first",
        "You're the only owner. If you leave now, nobody could approve people joining, cancel events or delete the calendar.",
      );
      return;
    }

    Alert.alert(
      `Leave ${calendar.name}?`,
      "Events you added stay for everyone else. Your replies and your arrival times are removed.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Leave",
          style: "destructive",
          onPress: () => {
            setMemberStatus(calendarId, CURRENT_USER_ID, "left");
            router.dismissAll();
            router.replace("/calendars");
          },
        },
      ],
    );
  };

  return (
    <>
      <ScrollView
        contentContainerStyle={{ padding: space.lg, gap: space.xl }}
        {...keyboardScroll}
      >
        {calendar.collect_availability === 1 && !ownPlans ? (
          <YourTrip
            calendarId={calendarId}
            tz={calendar.default_tz}
            calendarTravelMode={calendar.travel_mode}
            rangeStart={calendar.start_date}
            rangeEnd={calendar.end_date}
          />
        ) : null}

        {isOwner ? (
          <OwnerControls
            calendarId={calendarId}
            calendar={calendar}
            members={members}
            ownPlans={ownPlans}
          />
        ) : (
          <Muted>
            Only owners can change this calendar's name or invite people.
          </Muted>
        )}

        {/* The way out (§8.4). Leaving is for members of a shared calendar;
            deleting is for its owners; your own plans offers neither, because
            it is the one calendar that is not optional. */}
        {ownPlans ? null : (
          <View style={{ gap: space.sm }}>
            <Text style={{ ...type.label, color: t.color.textMuted }}>
              {isOwner ? "Leaving and deleting" : "Leaving"}
            </Text>

            {members.length > 1 ? (
              <>
                <Pressable
                  onPress={leave}
                  accessibilityRole="button"
                  style={{
                    alignItems: "center",
                    paddingVertical: space.lg - 2,
                    borderRadius: radius.pill,
                    borderWidth: 1,
                    borderColor: t.color.danger,
                  }}
                >
                  <Text style={{ ...type.label, fontSize: 16, color: t.color.danger }}>
                    Leave this calendar
                  </Text>
                </Pressable>
                <Muted>
                  Events you added stay for everyone else. Your replies go with you.
                </Muted>
              </>
            ) : null}

            {isOwner ? (
              <>
                <Pressable
                  onPress={destroy}
                  accessibilityRole="button"
                  style={{
                    alignItems: "center",
                    paddingVertical: space.lg - 2,
                    borderRadius: radius.pill,
                    backgroundColor: t.color.danger,
                  }}
                >
                  <Text style={{ ...type.label, fontSize: 16, color: "#fff" }}>
                    Delete this calendar
                  </Text>
                </Pressable>
                <Muted>
                  {members.length > 1
                    ? `Removes it for all ${members.length} people, with every event in it. Invite links stop working.`
                    : "Removes it and every event in it."}
                </Muted>
              </>
            ) : null}
          </View>
        )}
      </ScrollView>
    </>
  );
}

/**
 * Only shown when the calendar collects it (§4.3) — asking "when will you be in
 * the country?" makes no sense for a night out at home, which is why it was a
 * toggle at creation rather than a permanent field.
 */
function YourTrip({
  calendarId,
  tz,
  calendarTravelMode,
  rangeStart,
  rangeEnd,
}: {
  calendarId: string;
  tz: string;
  calendarTravelMode: TravelMode;
  rangeStart: string | null;
  rangeEnd: string | null;
}) {
  const t = useTheme();
  const availability = useQuery(`avail:${calendarId}`, () => myAvailability(calendarId));
  const [picking, setPicking] = useState<"arrive" | "depart" | null>(null);

  const arrives = availability?.arrives_at ?? null;
  const departs = availability?.departs_at ?? null;
  const mine = availability?.travel_mode ?? null;
  // Unset follows the calendar, so changing the group's mode still moves anyone
  // who never picked their own.
  const mineOut = availability?.travel_mode_out ?? null;

  const label = (value: string | null) =>
    value
      ? `${new Date(value).toLocaleDateString("en-GB", {
          day: "numeric",
          month: "short",
          timeZone: tz,
        })}, ${formatClock(value, tz)}`
      : "Not said";

  return (
    <View style={{ gap: space.sm }}>
      <Text style={{ ...type.label, color: t.color.textMuted }}>Your trip</Text>

      <RowButton
        label="You arrive"
        value={label(arrives)}
        onPress={() => setPicking(picking === "arrive" ? null : "arrive")}
      />
      <RowButton
        label="You leave"
        value={label(departs)}
        onPress={() => setPicking(picking === "depart" ? null : "depart")}
      />

      {picking ? (
        <View style={{ gap: space.sm }}>
          <TripDatePicker
            value={dayOf(picking === "arrive" ? arrives : departs, tz)}
            rangeStart={rangeStart}
            rangeEnd={rangeEnd}
            tz={tz}
            onSelect={(date) => {
              // Keep whatever time was already set; changing the day should not
              // silently reset someone's 06:00 flight to midnight.
              const existing = picking === "arrive" ? arrives : departs;
              const clock = existing ? formatClock(existing, tz) : "12:00";
              const iso = zonedWallToUtc(`${date}T${clock}:00`, tz);
              setMyAvailability(
                calendarId,
                picking === "arrive" ? iso : arrives,
                picking === "depart" ? iso : departs,
                mine,
              );
            }}
          />

          {/* The native picker follows the SYSTEM appearance, not ours, so an
              app set to dark on a light phone drew dark text on a dark ground
              and was unreadable. Naming the variant ties it to the app's own
              theme, and the accent stops it being iOS blue in the middle of
              our own colour. */}
          <DateTimePicker
            themeVariant={t.dark ? "dark" : "light"}
            accentColor={t.color.accentFill}
            value={new Date((picking === "arrive" ? arrives : departs) ?? Date.now())}
            mode="time"
            display={Platform.OS === "ios" ? "compact" : "default"}
            onChange={(_, selected) => {
              if (Platform.OS !== "ios") setPicking(null);
              if (!selected) return;
              const iso = selected.toISOString();
              setMyAvailability(
                calendarId,
                picking === "arrive" ? iso : arrives,
                picking === "depart" ? iso : departs,
                mine,
              );
            }}
          />
        </View>
      ) : null}

      <Field label="How are you getting there and back?">
        <TravelDirectionPicker
          arrival={mine}
          departure={mineOut}
          onChange={(inMode, outMode) =>
            setMyAvailability(calendarId, arrives, departs, inMode, outMode)
          }
        />
        <Muted>
          {mine === null
            ? "Tap how you're arriving, then tap how you're leaving. Tap the same one twice if it's the same both ways."
            : mineOut === null
              ? `Arriving by ${TRAVEL_LABEL[mine].toLowerCase()}. Tap again for the way back.`
              : mineOut === mine
                ? `${TRAVEL_LABEL[mine]} both ways.`
                : `${TRAVEL_LABEL[mine]} there, ${TRAVEL_LABEL[mineOut].toLowerCase()} back.`}
        </Muted>
      </Field>

      {mine !== null ? (
        <Pressable
          onPress={() => setMyAvailability(calendarId, arrives, departs, null, null)}
          accessibilityRole="button"
        >
          <Text style={{ ...type.caption, color: t.color.accent }}>
            Follow the group instead
          </Text>
        </Pressable>
      ) : (
        <Muted>Following the group. Pick one above if you're travelling differently.</Muted>
      )}

      {arrives || departs ? (
        <Pressable
          onPress={() => setMyAvailability(calendarId, null, null, mine, mineOut)}
          accessibilityRole="button"
        >
          <Text style={{ ...type.caption, color: t.color.accent }}>
            Clear my times
          </Text>
        </Pressable>
      ) : null}

      <Muted>
        Everyone on the calendar can see when you're around. Times are in the
        calendar's zone.
      </Muted>
    </View>
  );
}

const prettyDay = (day: string) =>
  new Date(`${day}T12:00:00.000Z`).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });

/**
 * When a dated calendar starts and ends.
 *
 * The same two rows and one grid as the create screen. Saved with a link, as
 * the name is, and not on every tap: moving both ends is several taps, and
 * each one saved would be a write to everybody for a range nobody meant.
 *
 * Nothing else moves with the dates. An event or an arrival that now falls
 * outside them stays where it was.
 */
function CalendarDates({
  calendarId,
  stored,
  tz,
}: {
  calendarId: string;
  stored: DateRange;
  tz: string;
}) {
  const t = useTheme();
  const [range, setRange] = useState<DateRange>(stored);
  const [picking, setPicking] = useState<RangeField | null>(null);
  const changed = range.start !== stored.start || range.end !== stored.end;

  return (
    <View style={{ gap: space.sm }}>
      <Text style={{ ...type.label, color: t.color.textMuted }}>Dates</Text>
      <Group>
        <RowButton
          bare
          label="Starts"
          value={prettyDay(range.start)}
          active={picking === "start"}
          onPress={() => setPicking(picking === "start" ? null : "start")}
        />
        <RowButton
          bare
          label="Ends"
          value={prettyDay(range.end)}
          active={picking === "end"}
          onPress={() => setPicking(picking === "end" ? null : "end")}
        />
      </Group>

      {picking ? (
        <RangeCalendar
          range={range}
          editing={picking}
          tz={tz}
          onChange={(next) => {
            setRange(next.range);
            setPicking(next.editing);
          }}
        />
      ) : null}

      {changed ? (
        <Pressable
          onPress={() => {
            updateCalendar(calendarId, { startDate: range.start, endDate: range.end });
            setPicking(null);
          }}
          accessibilityRole="button"
        >
          <Text style={{ ...type.caption, color: t.color.accent }}>Save dates</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/**
 * Everything that changes the calendar for everyone else. Owners only, and
 * grouped so that "who can get in" reads as one decision rather than three
 * unrelated switches.
 */
function OwnerControls({
  calendarId,
  calendar,
  members,
  ownPlans,
}: {
  calendarId: string;
  calendar: NonNullable<ReturnType<typeof getCalendar>>;
  members: ReturnType<typeof listMembers>;
  /** Your own plans: nobody else is ever in it, so most of this does not apply. */
  ownPlans: boolean;
}) {
  const t = useTheme();
  const router = useRouter();
  const [name, setName] = useState(calendar.name);
  const [query, setQuery] = useState("");

  const results = useQuery(`invite-search:${query}`, () => searchPeople(query));
  const sent = useQuery(`sent:${calendarId}`, () => listSentInvites(calendarId));
  const link = useQuery(`link:${calendarId}`, () => getInviteLink(calendarId));
  const requests = useQuery(`requests:${calendarId}`, () =>
    listJoinRequests(calendarId),
  );

  const pickCover = async () => {
    const picked = await pickCoverImage();
    if (!picked) return;
    updateCalendar(calendarId, { coverImage: picked });
    // Asked for by hand. A picked cover is a file on this phone and queues no
    // write of its own, so the sync that follows other edits would not start;
    // the sync is what uploads it.
    void syncNow();
  };

  const alreadyIn = new Set(members.map((m) => m.user_id));
  const alreadyAsked = new Set(sent.map((s) => s.user_id));


  const demote = (userId: string, displayName: string) => {
    // Ownership is flat: any owner can demote any other, including whoever
    // created the calendar (§8.3). Worth a confirmation rather than a stray tap.
    Alert.alert(
      `Remove ${displayName} as an owner?`,
      "They'll stay in the calendar as a member.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Remove", onPress: () => setMemberRole(calendarId, userId, "member") },
      ],
    );
  };

  const kick = (userId: string, displayName: string) => {
    Alert.alert(
      `Remove ${displayName}?`,
      "Events they added stay. They can rejoin with a valid link, and you'll be asked to approve them.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Remove",
          style: "destructive",
          onPress: () => setMemberStatus(calendarId, userId, "removed"),
        },
      ],
    );
  };

  return (
    <>
      <View style={{ gap: space.sm }}>
        <Text style={{ ...type.label, color: t.color.textMuted }}>Cover</Text>
        {/* The frame itself is the button, the same as on the create screen:
            a large obvious image that ignores taps sends people hunting for the
            small link underneath. */}
        <Pressable
          onPress={() => void pickCover()}
          accessibilityRole="button"
          accessibilityLabel={
            calendar.cover_image ? "Change the cover" : "Choose a cover image"
          }
        >
          {calendar.cover_image ? (
            <Cover value={calendar.cover_image} height={120} />
          ) : (
            <CoverPlaceholder label="Choose a cover image" height={120} />
          )}
        </Pressable>
        <View style={{ flexDirection: "row", gap: space.lg }}>
          <Pressable onPress={() => void pickCover()} accessibilityRole="button">
            <Text style={{ ...type.caption, color: t.color.accent }}>
              {calendar.cover_image ? "Change cover" : "Choose a cover"}
            </Text>
          </Pressable>
          {calendar.cover_image ? (
            <Pressable
              onPress={() => updateCalendar(calendarId, { coverImage: null })}
              accessibilityRole="button"
            >
              <Text style={{ ...type.caption, color: t.color.textMuted }}>
                Remove
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {requests.length > 0 ? (
        <View style={{ gap: space.sm }}>
          <Text style={{ ...type.label, color: t.color.textMuted }}>
            Waiting to join
          </Text>
          <Card style={{ gap: space.lg }}>
            {requests.map((r) => (
              <View
                key={r.user_id}
                style={{ gap: space.sm }}
              >
                <View style={{ gap: 1 }}>
                  <Text style={{ ...type.body, fontSize: 15, color: t.color.text }}>
                    {r.display_name}
                  </Text>
                  <Text style={{ ...type.caption, color: t.color.textMuted }}>
                    {r.via_token ? "Used an invite link" : "Invited directly"}
                  </Text>
                  {/* Removal is not a ban (decision 15), so someone who was
                      removed can come back. The owner decides at the door
                      rather than discovering it afterwards. */}
                  {r.previously_removed === 1 ? (
                    <Text style={{ ...type.caption, color: t.color.danger }}>
                      You removed this person before
                    </Text>
                  ) : null}
                </View>

                <View style={{ flexDirection: "row", gap: space.sm }}>
                  <Pressable
                    onPress={() => answerJoinRequest(calendarId, r.user_id, true)}
                    accessibilityRole="button"
                    style={{
                      flex: 1,
                      alignItems: "center",
                      paddingVertical: space.sm,
                      borderRadius: radius.pill,
                      backgroundColor: t.color.accentFill,
                    }}
                  >
                    <Text style={{ ...type.caption, fontWeight: "700", color: t.color.onAccent }}>
                      Let them in
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => answerJoinRequest(calendarId, r.user_id, false)}
                    accessibilityRole="button"
                    style={{
                      paddingHorizontal: space.lg,
                      paddingVertical: space.sm,
                      borderRadius: radius.pill,
                      borderWidth: 1,
                      borderColor: t.color.border,
                    }}
                  >
                    <Text style={{ ...type.caption, color: t.color.textMuted }}>
                      No
                    </Text>
                  </Pressable>
                </View>
              </View>
            ))}
          </Card>
        </View>
      ) : null}

      <View style={{ gap: space.sm }}>
        <Text style={{ ...type.label, color: t.color.textMuted }}>Name</Text>
        <TextField
          value={name}
          onChange={setName}
          placeholder="Calendar name"
          maxLength={60}
        />
        {name.trim() !== calendar.name && name.trim().length > 0 ? (
          <Pressable
            onPress={() => updateCalendar(calendarId, { name })}
            accessibilityRole="button"
          >
            <Text style={{ ...type.caption, color: t.color.accent }}>
              Save name
            </Text>
          </Pressable>
        ) : null}
      </View>

      {calendar.mode === "bounded" && calendar.start_date && calendar.end_date ? (
        // Keyed on the stored dates, so a change that arrives from another
        // owner replaces what is shown here and is not offered back as an
        // unsaved edit.
        <CalendarDates
          key={`${calendar.start_date}|${calendar.end_date}`}
          calendarId={calendarId}
          stored={{ start: calendar.start_date, end: calendar.end_date }}
          tz={calendar.default_tz}
        />
      ) : null}

      {/* Your own plans is its own kind of calendar. Nobody is invited to it,
          so there is no way in to set, nobody to ask about arriving, and no
          list of people: it stops at whether it is private. */}
      {ownPlans ? (
        <View style={{ gap: space.sm }}>
          <Text style={{ ...type.label, color: t.color.textMuted }}>Privacy</Text>
          <ToggleRow
            label="Keep this private"
            hint="Your own plans are yours alone. Nobody can be invited to them."
            value={calendar.is_private === 1}
            onChange={(v) => updateCalendar(calendarId, { isPrivate: v })}
          />
        </View>
      ) : (
      <>
      <View style={{ gap: space.sm }}>
        <Text style={{ ...type.label, color: t.color.textMuted }}>Who can get in</Text>
        <ToggleRow
          label="Approve everyone who joins"
          hint="Every new member is approved by an owner, however they were invited."
          value={calendar.require_approval === 1}
          onChange={(v) => updateCalendar(calendarId, { requireApproval: v })}
        />
        <ToggleRow
          label="Members can invite people"
          hint="They still can't let anyone in. You approve."
          value={calendar.allow_member_invites === 1}
          onChange={(v) => updateCalendar(calendarId, { allowMemberInvites: v })}
        />
      </View>

      <View style={{ gap: space.sm }}>
        <Text style={{ ...type.label, color: t.color.textMuted }}>
          What members can do
        </Text>
        <ToggleRow
          label="Keep this private"
          hint="For your own plans, or something just you and one other person share."
          value={calendar.is_private === 1}
          onChange={(v) => updateCalendar(calendarId, { isPrivate: v })}
        />
        <ToggleRow
          label="Let anyone add events"
          hint="Off makes it a calendar you curate, so only owners can add things."
          value={calendar.allow_member_events === 1}
          onChange={(v) => updateCalendar(calendarId, { allowMemberEvents: v })}
        />
        <ToggleRow
          label="Ask when people arrive and leave"
          hint="Useful when everyone turns up at different times."
          value={calendar.collect_availability === 1}
          onChange={(v) => updateCalendar(calendarId, { collectAvailability: v })}
        />

        {calendar.collect_availability === 1 ? (
          <Field label="How are people getting there?">
            <TravelModePicker
              value={calendar.travel_mode}
              onChange={(v) => updateCalendar(calendarId, { travelMode: v })}
            />
          </Field>
        ) : null}
      </View>

      <View style={{ gap: space.sm }}>
        <Text style={{ ...type.label, color: t.color.textMuted }}>Invite someone</Text>
        <SearchBar
          value={query}
          onChange={setQuery}
          placeholder="Search &handle, name or email"
        />

        {query.trim().length > 0 ? (
          <Card style={{ gap: space.lg }}>
            {results.length === 0 ? (
              <Muted>Nobody matching "{query.trim()}".</Muted>
            ) : (
              results.map((p) => (
                <PersonRowItem
                  key={p.user_id}
                  person={p}
                  context={
                    alreadyIn.has(p.user_id)
                      ? "already here"
                      : alreadyAsked.has(p.user_id)
                        ? "invited"
                        : undefined
                  }
                  actions={
                    alreadyIn.has(p.user_id) || alreadyAsked.has(p.user_id)
                      ? []
                      : [
                          {
                            label: "Invite",
                            tone: "primary" as const,
                            onPress: () => inviteUser(calendarId, p.user_id),
                          },
                        ]
                  }
                />
              ))
            )}
          </Card>
        ) : null}

        {sent.length > 0 ? (
          <Muted>
            Waiting on {sent.map((s) => s.display_name).join(", ")}
          </Muted>
        ) : null}
      </View>

      <View style={{ gap: space.sm }}>
        <Text style={{ ...type.label, color: t.color.textMuted }}>Invite link</Text>
        <Pressable
          onPress={() =>
            router.push({
              pathname: "/calendar/[calendarId]/invite",
              params: { calendarId },
            })
          }
          accessibilityRole="button"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.md,
            backgroundColor: t.color.surface,
            borderWidth: 1,
            borderColor: t.color.border,
            borderRadius: radius.md,
            padding: space.lg,
          }}
        >
          <Ionicons name="link-outline" size={19} color={t.color.accent} />
          <Text style={{ ...type.body, color: t.color.text, flex: 1 }}>
            Show the QR code, or send a link
          </Text>
          <Ionicons name="chevron-forward" size={17} color={t.color.textMuted} />
        </Pressable>

        {link ? (
          <Pressable
            onPress={() =>
              Alert.alert(
                "Replace the link?",
                "The old link stops working immediately, for everyone you've already sent it to.",
                [
                  { text: "Cancel", style: "cancel" },
                  {
                    text: "Replace",
                    style: "destructive",
                    onPress: () =>
                      void fetchInviteLink(calendarId, true).then((answer) => {
                        if (!answer.ok) {
                          Alert.alert("The link wasn't replaced", linkProblem(answer.why));
                        }
                      }),
                  },
                ],
              )
            }
            accessibilityRole="button"
          >
            <Text style={{ ...type.caption, color: t.color.accent }}>
              Replace the link
            </Text>
          </Pressable>
        ) : null}

        <Muted>
          One link for the whole calendar. Replacing it revokes every copy at
          once.
        </Muted>
      </View>

      <View style={{ gap: space.sm }}>
        <Text style={{ ...type.label, color: t.color.textMuted }}>
          People · {members.length}
        </Text>
        <Card style={{ gap: space.lg }}>
          {members.map((m) => {
            const isMe = m.user_id === CURRENT_USER_ID;
            const owner = m.role === "owner";
            return (
              <View
                key={m.user_id}
                style={{ flexDirection: "row", alignItems: "center", gap: space.md }}
              >
                <View style={{ flex: 1, gap: 1 }}>
                  <Text style={{ ...type.body, fontSize: 15, color: t.color.text }}>
                    {m.display_name}
                    {isMe ? " (you)" : ""}
                  </Text>
                  <Text style={{ ...type.caption, color: t.color.textMuted }}>
                    {owner ? "Owner" : "Member"}
                  </Text>
                </View>

                {owner ? (
                  <Pressable
                    onPress={() => demote(m.user_id, m.display_name)}
                    hitSlop={6}
                    accessibilityRole="button"
                  >
                    <Text style={{ ...type.caption, color: t.color.textMuted }}>
                      Make member
                    </Text>
                  </Pressable>
                ) : (
                  <Pressable
                    onPress={() => setMemberRole(calendarId, m.user_id, "owner")}
                    hitSlop={6}
                    accessibilityRole="button"
                  >
                    <Text style={{ ...type.caption, color: t.color.accent }}>
                      Make owner
                    </Text>
                  </Pressable>
                )}

                {isMe ? null : (
                  <Pressable
                    onPress={() => kick(m.user_id, m.display_name)}
                    hitSlop={6}
                    accessibilityRole="button"
                    accessibilityLabel={`Remove ${m.display_name}`}
                  >
                    <Ionicons name="close-circle-outline" size={19} color={t.color.danger} />
                  </Pressable>
                )}
              </View>
            );
          })}
        </Card>
        <Muted>
          Making someone an owner hands over full control. They can then remove
          you.
        </Muted>
      </View>
      </>
      )}
    </>
  );
}

/** The calendar day an instant falls on, in the calendar's zone. */
function dayOf(instant: string | null, tz: string): string | null {
  if (!instant) return null;
  const parts = new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: tz,
  }).formatToParts(new Date(instant));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "01";
  return `${get("year")}-${get("month")}-${get("day")}`;
}
