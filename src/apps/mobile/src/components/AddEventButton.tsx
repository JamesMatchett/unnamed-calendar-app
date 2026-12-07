import { Ionicons } from "@expo/vector-icons";
import { useRouter } from "expo-router";
import { useState } from "react";
import { Modal, Pressable, ScrollView, Text, View } from "react-native";

import { PrimaryButton, Segmented } from "@/components/form";
import { Muted } from "@/components/ui";
import { listCalendarsICanPostTo, listInvitablePeople } from "@/db/repo";
import { OWN_PLANS_ID } from "@/db/seed";
import { formatDateRange } from "@/lib/format";
import { useQuery } from "@/lib/useQuery";
import { radius, space, type, useTheme } from "@/theme";

/** The two things the Add button can start. */
type Side = "calendar" | "people";

const SIDES: { value: Side; label: string }[] = [
  { value: "calendar", label: "Add to a calendar" },
  { value: "people", label: "Invite friends" },
];

/**
 * Add an event from the agenda, where no calendar is implied.
 *
 * On a calendar screen the destination is obvious and the button goes straight
 * to the form. Here it is not, so the sheet asks first, and it asks one of two
 * things (decision 50):
 *
 *   Add to a calendar   an event has to belong somewhere, and guessing would
 *                       file a Friday five-a-side into a holiday.
 *   Invite friends      an event that belongs to no calendar: a one-off, for
 *                       the people picked here and whoever they go on to
 *                       invite (decision 53).
 *
 * The picker is a modal rather than a route because the answer comes straight
 * back as a value (same reasoning as TimeZonePicker).
 *
 * The sheet opens even when there is one calendar to choose. It used to skip
 * straight to the form then, which was right while a calendar was the only
 * question; now it would leave somebody with one calendar no way to reach the
 * other side.
 */
export function AddEventButton() {
  const t = useTheme();
  const router = useRouter();
  const [picking, setPicking] = useState(false);
  const [side, setSide] = useState<Side>("calendar");
  const [chosen, setChosen] = useState<readonly string[]>([]);

  const calendars = useQuery("post-to", () => listCalendarsICanPostTo());
  const people = useQuery("invitable", () => listInvitablePeople());
  if (calendars.length === 0) return null;

  const close = () => {
    setPicking(false);
    // Back to how it opens, so the next Add is not halfway through this one.
    setSide("calendar");
    setChosen([]);
  };

  const open = (calendarId: string) => {
    close();
    router.push({
      pathname: "/calendar/[calendarId]/event/new",
      params: { calendarId },
    });
  };

  const invite = () => {
    const guests = chosen.join(",");
    close();
    // The form needs a calendar to read a time zone from, and a one-off event
    // has none until it is saved. Your own plans is the one that is always
    // there. The event is not put in it: `guests` is what tells the form so.
    router.push({
      pathname: "/calendar/[calendarId]/event/new",
      params: { calendarId: OWN_PLANS_ID, guests },
    });
  };

  const toggle = (userId: string) =>
    setChosen((current) =>
      current.includes(userId) ? current.filter((id) => id !== userId) : [...current, userId],
    );

  const findPeople = () => {
    close();
    router.push("/people");
  };

  return (
    <>
      <Pressable
        onPress={() => setPicking(true)}
        accessibilityRole="button"
        accessibilityLabel="Add an event"
        style={{
          position: "absolute",
          right: space.lg,
          bottom: space.xl,
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          paddingHorizontal: space.xl,
          paddingVertical: space.md,
          borderRadius: radius.pill,
          backgroundColor: t.color.accentFill,
          shadowColor: "#000",
          shadowOpacity: 0.18,
          shadowRadius: 12,
          shadowOffset: { width: 0, height: 4 },
          elevation: 4,
        }}
      >
        <Ionicons name="add" size={19} color={t.color.onAccent} />
        <Text style={{ ...type.label, color: t.color.onAccent }}>Add</Text>
      </Pressable>

      <Modal visible={picking} transparent animationType="slide" onRequestClose={close}>
        {/* A sheet, not a full screen: this is one or two taps, and covering
            the agenda for it would lose the context you are adding from. */}
        <Pressable onPress={close} style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.35)" }} />
        <View
          style={{
            backgroundColor: t.color.bg,
            borderTopLeftRadius: radius.lg,
            borderTopRightRadius: radius.lg,
            paddingBottom: space.xxl,
            maxHeight: "70%",
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              padding: space.lg,
            }}
          >
            <Text style={{ ...type.heading, color: t.color.text }}>
              {side === "calendar" ? "Add to which calendar?" : "Invite who?"}
            </Text>
            <Pressable onPress={close} hitSlop={10} accessibilityRole="button">
              <Text style={{ ...type.label, color: t.color.accent }}>Cancel</Text>
            </Pressable>
          </View>

          <View style={{ paddingHorizontal: space.lg, paddingBottom: space.md }}>
            <Segmented value={side} options={SIDES} onChange={setSide} />
          </View>

          {side === "calendar" ? (
            <ScrollView contentContainerStyle={{ paddingHorizontal: space.lg, gap: space.sm }}>
              {calendars.map((c) => {
                const range = formatDateRange(
                  c.start_date ?? undefined,
                  c.end_date ?? undefined,
                );
                return (
                  <Pressable
                    key={c.calendar_id}
                    onPress={() => open(c.calendar_id)}
                    accessibilityRole="button"
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: space.md,
                      padding: space.lg,
                      borderRadius: radius.md,
                      borderWidth: 1,
                      borderColor: t.color.border,
                      backgroundColor: t.color.surface,
                    }}
                  >
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={{ ...type.body, color: t.color.text }}>
                        {c.name}
                      </Text>
                      <Text style={{ ...type.caption, color: t.color.textMuted }}>
                        {range ?? "Ongoing"}
                        {c.my_role === "owner" ? " · You own this" : ""}
                      </Text>
                    </View>
                    <Ionicons
                      name="chevron-forward"
                      size={18}
                      color={t.color.textMuted}
                    />
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : people.length === 0 ? (
            <View style={{ paddingHorizontal: space.lg, gap: space.md }}>
              <Muted>
                Nobody to invite yet. Add someone by their code or handle first,
                then invite them from here.
              </Muted>
              <PrimaryButton label="Find people" onPress={findPeople} />
            </View>
          ) : (
            <>
              <ScrollView contentContainerStyle={{ paddingHorizontal: space.lg, gap: space.sm }}>
                <Muted>
                  A one-off event, in none of your calendars. You pick who to
                  ask, and anyone who says yes can invite others.
                </Muted>
                {people.map((p) => {
                  const picked = chosen.includes(p.user_id);
                  return (
                    <Pressable
                      key={p.user_id}
                      onPress={() => toggle(p.user_id)}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: picked }}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: space.md,
                        padding: space.lg,
                        borderRadius: radius.md,
                        borderWidth: 1,
                        borderColor: picked ? t.color.accent : t.color.border,
                        backgroundColor: t.color.surface,
                      }}
                    >
                      <View style={{ flex: 1, gap: 2 }}>
                        <Text style={{ ...type.body, color: t.color.text }}>
                          {p.display_name}
                        </Text>
                        {/* Somebody added by their handle alone is named by
                            it, and saying it twice tells nobody anything. */}
                        {p.display_name === `&${p.handle}` ? null : (
                          <Text style={{ ...type.caption, color: t.color.textMuted }}>
                            &{p.handle}
                            {/* Said here, where they are picked, so an invite
                                that goes nowhere is not a surprise later. */}
                            {p.example ? " · Example, stays on this phone" : ""}
                          </Text>
                        )}
                      </View>
                      <Ionicons
                        name={picked ? "checkmark-circle" : "ellipse-outline"}
                        size={22}
                        color={picked ? t.color.accent : t.color.textMuted}
                      />
                    </Pressable>
                  );
                })}
              </ScrollView>
              <View style={{ paddingHorizontal: space.lg, paddingTop: space.md }}>
                <PrimaryButton
                  label={
                    chosen.length === 0
                      ? "Pick someone"
                      : chosen.length === 1
                        ? "Next: the event"
                        : `Next: the event, for ${chosen.length} people`
                  }
                  disabled={chosen.length === 0}
                  onPress={invite}
                />
              </View>
            </>
          )}
        </View>
      </Modal>
    </>
  );
}
