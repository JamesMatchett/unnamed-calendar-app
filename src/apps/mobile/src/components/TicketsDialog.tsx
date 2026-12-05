import { Ionicons } from "@expo/vector-icons";
import { MAX_EXTRA_TICKETS, describeHolding } from "@calder/core";
import type { TicketHolding } from "@calder/core";
import { useEffect, useState } from "react";
import { Modal, Pressable, ScrollView, Text, View } from "react-native";

import { CheckRow, PrimaryButton, ToggleRow } from "@/components/form";
import { Group, Muted } from "@/components/ui";
import { radius, space, type, useTheme } from "@/theme";

export interface TicketsDraft {
  /** One of them is the holder's own. */
  mine: boolean;
  /** Members who each get one. */
  ticketsFor: string[];
  /** The rest, held for nobody yet. */
  spareTickets: number;
}

/**
 * "I have more than one ticket": how many, whether one is mine, and who the
 * others are for.
 *
 * Reached by pressing and holding "Got one", because one ticket for yourself
 * is what nearly everybody means and it should stay a single tap. This is the
 * longer answer for whoever did the buying.
 *
 * The people are a list you tick instead of a row per ticket. Tickets are
 * interchangeable, so "ticket 2 is Luke's" says nothing that "Luke has one"
 * does not, and a row per ticket makes twelve rows of the same question when
 * somebody buys for a coach load. Whatever is not ticked is a spare, which is
 * the state the rest of the group can act on.
 *
 * The sentence at the bottom is the one everybody else will read, written as
 * it changes, so nobody has to save to find out what they have just said.
 */
export function TicketsDialog({
  visible,
  me,
  current,
  others,
  onSave,
  onClose,
}: {
  visible: boolean;
  me: string;
  /** What I am holding now, which the sheet opens on. */
  current: TicketHolding;
  /** Everybody else in the calendar. */
  others: readonly { user_id: string; display_name: string }[];
  onSave: (draft: TicketsDraft) => void;
  onClose: () => void;
}) {
  const t = useTheme();
  const [count, setCount] = useState(2);
  const [mine, setMine] = useState(true);
  const [chosen, setChosen] = useState<string[]>([]);

  // Opens on what is already true. With nothing extra held yet it opens on the
  // commonest reason to be here: two tickets, one of them mine.
  const extras = current.ticketsFor.length + current.spareTickets;
  const currentFor = current.ticketsFor.join(",");
  useEffect(() => {
    if (!visible) return;
    if (extras === 0) {
      setCount(2);
      setMine(true);
      setChosen([]);
    } else {
      setCount(current.total);
      setMine(current.mine);
      setChosen(currentFor === "" ? [] : currentFor.split(","));
    }
    // `current` is rebuilt on every render of the screen; the fields that say
    // whether it has actually changed are the ones listed.
  }, [visible, extras, current.total, current.mine, currentFor]);

  const own = mine ? 1 : 0;
  const spare = Math.max(0, count - own - chosen.length);
  // The server's ceiling is on tickets beyond your own.
  const most = MAX_EXTRA_TICKETS + own;

  const fewer = () => {
    if (count <= own) return;
    // No spare left to give up, so the last person ticked loses theirs. The
    // tick disappearing in front of them is the explanation.
    if (spare === 0) setChosen(chosen.slice(0, -1));
    setCount(count - 1);
  };

  const toggleMine = (next: boolean) => {
    setMine(next);
    // Turning it on must not quietly take a ticket back off a friend.
    if (next) setCount(Math.max(count, chosen.length + 1));
  };

  const toggle = (userId: string, next: boolean) => {
    if (!next) setChosen(chosen.filter((id) => id !== userId));
    else if (spare > 0) setChosen([...chosen, userId]);
  };

  const names = new Map(others.map((m) => [m.user_id, m.display_name]));
  const preview =
    describeHolding(
      {
        userId: me,
        mine,
        ticketsFor: chosen,
        spareTickets: spare,
        total: own + chosen.length + spare,
      },
      (id) => names.get(id) ?? "Someone",
      me,
    ) ?? "You are not holding any tickets.";

  const round = (enabled: boolean) => ({
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center" as const,
    justifyContent: "center" as const,
    backgroundColor: t.color.accentSoft,
    opacity: enabled ? 1 : 0.4,
  });

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      <Pressable
        onPress={onClose}
        style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.35)" }}
      />
      <View
        style={{
          backgroundColor: t.color.bg,
          borderTopLeftRadius: radius.lg,
          borderTopRightRadius: radius.lg,
          paddingBottom: space.xxl,
          maxHeight: "85%",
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
            More than one ticket
          </Text>
          <Pressable onPress={onClose} hitSlop={10} accessibilityRole="button">
            <Text style={{ ...type.label, color: t.color.accent }}>Cancel</Text>
          </Pressable>
        </View>

        <ScrollView
          contentContainerStyle={{ paddingHorizontal: space.lg, gap: space.md }}
        >
          <Group>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
              <Text style={{ ...type.body, color: t.color.text, flex: 1 }}>
                How many have you got?
              </Text>
              <Pressable
                onPress={fewer}
                disabled={count <= own}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="One fewer ticket"
                style={round(count > own)}
              >
                <Ionicons name="remove" size={20} color={t.color.accent} />
              </Pressable>
              <Text
                accessibilityLabel={`${count} ${count === 1 ? "ticket" : "tickets"}`}
                style={{
                  ...type.heading,
                  color: t.color.text,
                  minWidth: 28,
                  textAlign: "center",
                }}
              >
                {count}
              </Text>
              <Pressable
                onPress={() => setCount(Math.min(most, count + 1))}
                disabled={count >= most}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="One more ticket"
                style={round(count < most)}
              >
                <Ionicons name="add" size={20} color={t.color.accent} />
              </Pressable>
            </View>
            <ToggleRow bare label="One of them is mine" value={mine} onChange={toggleMine} />
          </Group>

          {others.length > 0 && count - own > 0 ? (
            <>
              <Muted>Who are the others for?</Muted>
              <Group>
                {others.map((m) => {
                  const checked = chosen.includes(m.user_id);
                  return (
                    <CheckRow
                      key={m.user_id}
                      label={m.display_name}
                      checked={checked}
                      // Every ticket has a name on it: free one up, or add one.
                      disabled={!checked && spare === 0}
                      onChange={(next) => toggle(m.user_id, next)}
                    />
                  );
                })}
              </Group>
              <Muted>Any you do not give to somebody count as spare.</Muted>
            </>
          ) : null}

          <Text style={{ ...type.body, color: t.color.text, marginTop: space.sm }}>
            {preview}
          </Text>

          <PrimaryButton
            label="Save"
            onPress={() => onSave({ mine, ticketsFor: chosen, spareTickets: spare })}
          />
        </ScrollView>
      </View>
    </Modal>
  );
}
