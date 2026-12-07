import { searchCalendars, searchEvents } from "@calder/core";
import { useRouter } from "expo-router";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";

import { SearchBar } from "@/components/SearchBar";
import { Card, Muted } from "@/components/ui";
import { listAgendaBetween, listCalendarPeople, listCalendars } from "@/db/repo";
import { formatDateRange, formatDayShort, formatEventTime } from "@/lib/format";
import type { SearchScope } from "@/lib/searchOpen";
import { setSearchOpen, useSearchOpen } from "@/lib/searchOpen";
import { useQuery } from "@/lib/useQuery";
import { space, type, useTheme } from "@/theme";

type AgendaEvent = ReturnType<typeof listAgendaBetween>[number];

/** More than this is a search that needs another letter, not a longer list. */
const MOST = 50;

/**
 * A tab that can be searched where it stands (§3.5, decision 59).
 *
 * Wraps the tab's own screen. The icon in the bar above opens a search field
 * over it, on the same screen: no new page, nothing to come back from. Until
 * something is typed the tab is exactly as it was underneath. Once something
 * is, what was found takes its place, and Cancel or the icon puts it back.
 *
 * On Agenda it finds events by name or place. On Calendars it finds calendars,
 * by name, then by who is in them, then by when they are, and under those the
 * events that match, drawn as events. Everything is read from this phone and
 * matched by the rules in @calder/core (search.ts), where they are tested.
 */
export function Searchable({ scope, children }: { scope: SearchScope; children: ReactNode }) {
  const t = useTheme();
  const open = useSearchOpen(scope);
  const [query, setQuery] = useState("");

  // Closing forgets what was typed: the next search starts empty, not on the
  // last one's results.
  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  const finding = open && query.trim() !== "";

  return (
    <View style={{ flex: 1 }}>
      {open ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.md,
            paddingHorizontal: space.lg,
            paddingTop: space.sm,
            paddingBottom: space.sm,
          }}
        >
          <View style={{ flex: 1 }}>
            <SearchBar
              value={query}
              onChange={setQuery}
              placeholder={scope === "calendars" ? "Calendar, person or date" : "Event name or place"}
              autoFocus
            />
          </View>
          <Pressable
            onPress={() => setSearchOpen(scope, false)}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Close search"
          >
            <Text style={{ ...type.label, color: t.color.accent }}>Cancel</Text>
          </Pressable>
        </View>
      ) : null}

      {finding ? (
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ padding: space.lg, paddingTop: space.sm, gap: space.lg }}
          // A tap on a result opens it at once, and a drag down the list puts
          // the keyboard away so the bottom half of the results can be seen.
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          automaticallyAdjustKeyboardInsets
        >
          {scope === "calendars" ? (
            <CalendarResults query={query} />
          ) : (
            <AgendaResults query={query} />
          )}
        </ScrollView>
      ) : null}

      {/* Hidden, not taken away, while results are up: the list underneath
          keeps its place, so closing the search returns to where it was. */}
      <View style={{ flex: 1, display: finding ? "none" : "flex" }}>{children}</View>
    </View>
  );
}

/** Every event I can see, in date order. All of time: a search looks back too. */
const everyEvent = () => listAgendaBetween("0000", "9999");

const readEvent = (e: AgendaEvent) => ({ title: e.title, locationName: e.location_name });

function AgendaResults({ query }: { query: string }) {
  const events = useQuery("search:events", everyEvent);
  const matches = searchEvents(events, query, readEvent);

  if (matches.length === 0) {
    return (
      <Card>
        <Muted>Nothing on your agenda matches "{query.trim()}".</Muted>
      </Card>
    );
  }

  // What is still to come first, soonest at the top, since that is what the
  // agenda is for. What has been comes after, most recent first.
  const now = new Date().toISOString();
  const ahead = matches.filter((e) => e.start_utc >= now);
  const behind = matches.filter((e) => e.start_utc < now).reverse();

  return (
    <>
      <Events title="Coming up" events={ahead} />
      <Events title="Earlier" events={behind} />
    </>
  );
}

function CalendarResults({ query }: { query: string }) {
  const t = useTheme();
  const router = useRouter();
  const calendars = useQuery("calendars", () => listCalendars());
  const people = useQuery("search:people", () => listCalendarPeople());
  const events = useQuery("search:events", everyEvent);

  const found = searchCalendars(calendars, query, localToday(), (c) => ({
    name: c.name,
    startDate: c.start_date,
    endDate: c.end_date,
    people: people.filter((p) => p.calendar_id === c.calendar_id).map((p) => p.display_name),
  }));
  const eventMatches = searchEvents(events, query, readEvent);

  if (found.length === 0 && eventMatches.length === 0) {
    return (
      <Card>
        <Muted>No calendar or event matches "{query.trim()}".</Muted>
      </Card>
    );
  }

  return (
    <>
      {found.length > 0 ? (
        <View style={{ gap: space.sm }}>
          <Text style={{ ...type.label, color: t.color.textMuted }}>Calendars</Text>
          {found.slice(0, MOST).map((match) => {
            const c = match.row;
            const range = formatDateRange(c.start_date ?? undefined, c.end_date ?? undefined);
            return (
              <Pressable
                key={c.calendar_id}
                onPress={() =>
                  router.push({
                    pathname: "/calendar/[calendarId]",
                    params: { calendarId: c.calendar_id },
                  })
                }
                accessibilityRole="button"
              >
                <Card style={{ gap: 2 }}>
                  <Text style={{ ...type.heading, color: t.color.text }} numberOfLines={1}>
                    {c.name}
                  </Text>
                  {/* Why it was found, when the name alone does not say: the
                      person who matched, beside the dates it always shows. */}
                  <Muted>
                    {[range ?? "Ongoing", match.by === "person" ? `with ${match.person}` : null]
                      .filter(Boolean)
                      .join(" · ")}
                  </Muted>
                </Card>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {/* Last, and headed as what they are, so an event is never taken for a
          calendar that happens to share its name. */}
      <Events title="Events in your calendars" events={eventMatches} />
    </>
  );
}

function Events({ title, events }: { title: string; events: readonly AgendaEvent[] }) {
  const t = useTheme();
  const router = useRouter();
  if (events.length === 0) return null;
  const thisYear = String(new Date().getFullYear());

  return (
    <View style={{ gap: space.sm }}>
      <Text style={{ ...type.label, color: t.color.textMuted }}>{title}</Text>
      {events.slice(0, MOST).map((e) => {
        const day = e.local_wall.slice(0, 10);
        const year = day.slice(0, 4);
        return (
          <Pressable
            key={e.event_id}
            onPress={() =>
              // An invite not yet answered has no event to open; it is
              // answered where it is listed.
              e.invited_by !== undefined
                ? router.push("/people")
                : router.push({
                    pathname: "/calendar/[calendarId]/event/[eventId]",
                    params: { calendarId: e.calendar_id, eventId: e.event_id },
                  })
            }
            accessibilityRole="button"
          >
            <Card style={{ gap: 2 }}>
              <Muted>
                {/* The year only when it is not this one: a search reaches
                    back, and "Sat 10 Oct" alone would not say which. */}
                {formatDayShort(day, "UTC")}
                {year === thisYear ? "" : ` ${year}`} ·{" "}
                {formatEventTime({
                  startUtc: e.start_utc,
                  endUtc: e.end_utc ?? undefined,
                  tz: e.tz,
                  localWall: e.local_wall,
                  precision: e.precision,
                })}
              </Muted>
              <Text
                numberOfLines={2}
                style={{
                  ...type.body,
                  color: t.color.text,
                  textDecorationLine: e.status === "cancelled" ? "line-through" : "none",
                }}
              >
                {e.title}
              </Text>
              <Muted>
                {[e.calendar_name, e.location_name].filter(Boolean).join(" · ")}
              </Muted>
            </Card>
          </Pressable>
        );
      })}
      {events.length > MOST ? <Muted>And more. Keep typing to narrow it down.</Muted> : null}
    </View>
  );
}

/** Today where the phone is, as YYYY-MM-DD, for "today" and "tomorrow". */
function localToday(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
