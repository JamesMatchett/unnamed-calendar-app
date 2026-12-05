import { Ionicons } from "@expo/vector-icons";
import type { TicketStatus } from "@calder/core";
import { Pressable, Text, View } from "react-native";

import { radius, space, type, useTheme } from "@/theme";

const OPTIONS: {
  value: TicketStatus;
  label: string;
  icon: keyof typeof Ionicons.glyphMap;
}[] = [
  { value: "have", label: "Got one", icon: "checkmark-circle-outline" },
  { value: "looking", label: "Looking", icon: "search-outline" },
  { value: "none", label: "Not yet", icon: "ellipse-outline" },
];

/**
 * Where someone stands on getting in.
 *
 * Three states rather than a yes/no, because "looking" is the one other people
 * can act on: whoever ends up with a spare can see who needs it. A checkbox
 * cannot say that.
 *
 * Tapping the current answer clears it, since "I have not said" is a real state
 * and there should be a way back to it.
 *
 * Pressing and holding "Got one" is the longer answer, for whoever bought for
 * the group: how many, and who they are for. It hangs off this button because
 * it is the same statement with a number in it, and one ticket for yourself,
 * which is what nearly everybody means, stays a single tap.
 *
 * `given` lights "Got one" when another member is holding a ticket for this
 * person. Their own answer is still what a tap changes: being handed a ticket
 * is something somebody else said, and it is theirs to take back.
 */
export function TicketControl({
  value,
  given = false,
  onChange,
  onHoldSeveral,
}: {
  value: TicketStatus | null;
  given?: boolean;
  onChange: (next: TicketStatus | null) => void;
  onHoldSeveral?: () => void;
}) {
  const t = useTheme();
  const shown: TicketStatus | null = given ? "have" : value;

  const colourFor = (v: TicketStatus) =>
    v === "have" ? t.color.going : v === "looking" ? t.color.maybe : t.color.textMuted;

  return (
    <View style={{ flexDirection: "row", gap: space.sm }}>
      {OPTIONS.map((o) => {
        const selected = shown === o.value;
        const several = o.value === "have" ? onHoldSeveral : undefined;
        return (
          <Pressable
            key={o.value}
            onPress={() => onChange(value === o.value ? null : o.value)}
            onLongPress={several}
            accessibilityRole="radio"
            accessibilityState={{ selected }}
            accessibilityLabel={o.label}
            {...(several
              ? { accessibilityHint: "Press and hold if you have more than one ticket" }
              : null)}
            style={{
              flex: 1,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: space.xs,
              paddingVertical: space.md - 2,
              borderRadius: radius.pill,
              borderWidth: 1,
              borderColor: selected ? colourFor(o.value) : t.color.border,
              backgroundColor: selected ? colourFor(o.value) : "transparent",
            }}
          >
            <Ionicons
              name={o.icon}
              size={15}
              color={selected ? "#fff" : t.color.textMuted}
            />
            <Text
              style={{
                ...type.caption,
                fontWeight: selected ? "700" : "500",
                color: selected ? "#fff" : t.color.textMuted,
              }}
            >
              {o.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
