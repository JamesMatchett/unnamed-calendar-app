import { Ionicons } from "@expo/vector-icons";
import { Link, useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";

import { calendarTimeline } from "@calder/core";

import { Cover } from "@/components/Cover";
import { Searchable } from "@/components/Searchable";
import { AvatarStack, Card, EmptyState } from "@/components/ui";
import { listCalendars, listEvents, listMembers } from "@/db/repo";
import { formatDateRange } from "@/lib/format";
import { useQuery } from "@/lib/useQuery";
import { radius, space, type, useTheme } from "@/theme";

/** The tab: the calendars, searchable where they stand (decision 59). */
export default function CalendarsScreen() {
  return (
    <Searchable scope="calendars">
      <Calendars />
    </Searchable>
  );
}

function Calendars() {
  const t = useTheme();
  const router = useRouter();
  const calendars = useQuery("calendars", () => listCalendars());

  // Where the list opens: centred on the anchor, once, and never again, or
  // every sync that touched a calendar would pull the list out from under a
  // thumb. Every card reports where it is, not only the anchor, because the
  // anchor can change to a card that was laid out long ago and will not
  // report again.
  const scroller = useRef<ScrollView>(null);
  const placed = useRef(false);
  const boxes = useRef(new Map<string, { y: number; height: number }>());
  const [viewport, setViewport] = useState(0);
  const [content, setContent] = useState(0);

  // One run through time: older above, later below. The order and the anchor
  // are calendarTimeline in @calder/core, where they are tested; this only
  // draws them.
  const now = new Date();
  const timeline = calendarTimeline(
    calendars.map((c) => ({
      row: c,
      name: c.name,
      mode: c.mode,
      startDate: c.start_date,
      endDate: c.end_date,
      eventCount: c.event_count,
      lastEventEnd: c.last_event_end,
    })),
    localDate(now),
    now.toISOString(),
  );
  const anchorId = timeline.anchor?.row.calendar_id;

  useEffect(() => {
    // A list that fits has nowhere to scroll to, and is left unplaced: a fresh
    // install opens with one calendar and gets the rest from its first sync,
    // and that is the moment it should find its place.
    if (placed.current || anchorId === undefined || content <= viewport) return;
    // A frame later, and cancelled if anything here changes first. The list's
    // height and the cards' positions come from one layout but arrive
    // separately, and acting on the first to land would place the list by
    // where the anchor used to be.
    const frame = requestAnimationFrame(() => {
      const box = boxes.current.get(anchorId);
      if (box === undefined) return;
      placed.current = true;
      // In the middle of the screen where there is room, so what came before
      // is visibly above and what comes next visibly below.
      const centred = box.y - (viewport - box.height) / 2;
      const y = Math.max(0, Math.min(centred, content - viewport));
      if (y > 0) scroller.current?.scrollTo({ y, animated: false });
    });
    return () => cancelAnimationFrame(frame);
  }, [viewport, content, anchorId]);

  if (calendars.length === 0) {
    return (
      <EmptyState
        title="No calendars yet"
        body="A calendar is a shared space for a trip, a festival, or just what everyone's up to this month."
        actionLabel="Create one"
        onAction={() => router.push("/calendar/new")}
      />
    );
  }

  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        ref={scroller}
        onLayout={(e) => setViewport(e.nativeEvent.layout.height)}
        onContentSizeChange={(_width, height) => setContent(height)}
        contentContainerStyle={{ padding: space.lg, paddingBottom: 96 }}
      >
        {/* Flat, not a View per section: a card's measured position is then
            its position in the list, which is what scrolling to it needs. */}
        {(
          [
            ["Earlier", timeline.earlier],
            ["Now", timeline.current],
            ["Coming up", timeline.upcoming],
          ] as const
        )
          .filter(([, list]) => list.length > 0)
          .flatMap(([title, list], section) => [
            <Text
              key={title}
              style={{
                ...type.label,
                color: t.color.textMuted,
                marginTop: section === 0 ? 0 : space.xl,
              }}
            >
              {title}
            </Text>,
            ...list.map(({ row }) => (
              <View
                key={row.calendar_id}
                style={{ marginTop: space.sm }}
                onLayout={(e) => {
                  boxes.current.set(row.calendar_id, {
                    y: e.nativeEvent.layout.y,
                    height: e.nativeEvent.layout.height,
                  });
                }}
              >
                <CalendarCard calendar={row} />
              </View>
            )),
          ])}
      </ScrollView>

      {/* Creating is the action this screen exists to make easy, so it stays
          reachable without scrolling to the bottom of a long list. Joining
          sits beside it, quieter: it is the other way a calendar gets into
          this list, and the only way in for somebody whose invite link did
          not open the app when they tapped it. */}
      <View
        style={{
          position: "absolute",
          right: space.lg,
          bottom: space.xl,
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
        }}
      >
        <Pressable
          onPress={() => router.push("/join")}
          accessibilityRole="button"
          accessibilityLabel="Join a calendar with an invite link"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            paddingHorizontal: space.lg,
            paddingVertical: space.md,
            borderRadius: radius.pill,
            borderWidth: 1,
            borderColor: t.color.border,
            backgroundColor: t.color.surface,
            ...floating,
          }}
        >
          <Ionicons name="link" size={17} color={t.color.text} />
          <Text style={{ ...type.label, color: t.color.text }}>Join</Text>
        </Pressable>
        <Pressable
          onPress={() => router.push("/calendar/new")}
          accessibilityRole="button"
          accessibilityLabel="New calendar"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            paddingHorizontal: space.xl,
            paddingVertical: space.md,
            borderRadius: radius.pill,
            backgroundColor: t.color.accentFill,
            ...floating,
          }}
        >
          <Ionicons name="add" size={19} color={t.color.onAccent} />
          <Text style={{ ...type.label, color: t.color.onAccent }}>New</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** What lifts the two buttons off the list they sit over. */
const floating = {
  shadowColor: "#000",
  shadowOpacity: 0.18,
  shadowRadius: 12,
  shadowOffset: { width: 0, height: 4 },
  elevation: 4,
} as const;

/** Today as YYYY-MM-DD in the phone's zone, which is what end dates compare against. */
function localDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function CalendarCard({
  calendar,
}: {
  calendar: ReturnType<typeof listCalendars>[number];
}) {
  const t = useTheme();
  const members = useQuery(`members:${calendar.calendar_id}`, () =>
    listMembers(calendar.calendar_id),
  );
  const events = useQuery(`events:${calendar.calendar_id}`, () =>
    listEvents(calendar.calendar_id),
  );

  const range = formatDateRange(
    calendar.start_date ?? undefined,
    calendar.end_date ?? undefined,
  );

  return (
    <Link
      href={{
        pathname: "/calendar/[calendarId]",
        params: { calendarId: calendar.calendar_id },
      }}
      asChild
    >
      <Pressable accessibilityRole="link">
        <Card style={{ gap: space.sm }}>
          <Cover value={calendar.cover_image} height={96} />

          <View
            style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}
          >
            <Text style={{ ...type.heading, color: t.color.text, flex: 1 }}>
              {calendar.name}
            </Text>
            {/* One or the other. A private calendar is yours by definition, so
                "Owner" on it says nothing; what needs saying, now that private
                calendars no longer have a section to themselves, is that nobody
                else is in it. */}
            {calendar.is_private === 1 ? (
              <Badge icon="lock-closed-outline" label="Private" color={t.color.textMuted} />
            ) : calendar.my_role === "owner" ? (
              <Badge icon="key-outline" label="Owner" color={t.color.going} />
            ) : null}
          </View>
          {calendar.description ? (
            <Text style={{ ...type.caption, color: t.color.textMuted }} numberOfLines={2}>
              {calendar.description}
            </Text>
          ) : null}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              marginTop: space.xs,
            }}
          >
            {/* Showing faces matters disproportionately: a calendar with people
                in it and no events reads as a beginning, not as broken (§3.5). */}
            <AvatarStack names={members.map((m) => m.display_name)} />
            <Text style={{ ...type.caption, color: t.color.textMuted }}>
              {range ? `${range} · ` : ""}
              {events.length} {events.length === 1 ? "event" : "events"}
            </Text>
          </View>
        </Card>
      </Pressable>
    </Link>
  );
}

/**
 * Owner marks the calendars this person runs, so "can I change this?" is
 * answerable from the list rather than by opening each one and looking for the
 * controls. Private marks the ones nobody else is in.
 */
function Badge({
  icon,
  label,
  color,
}: {
  icon: React.ComponentProps<typeof Ionicons>["name"];
  label: string;
  color: string;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 3,
        paddingHorizontal: space.sm,
        paddingVertical: 3,
        borderRadius: radius.pill,
        borderWidth: 1,
        borderColor: color,
      }}
    >
      <Ionicons name={icon} size={11} color={color} />
      <Text style={{ ...type.caption, fontSize: 11, fontWeight: "700", color }}>{label}</Text>
    </View>
  );
}
