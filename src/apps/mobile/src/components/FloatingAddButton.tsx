import { Ionicons } from "@expo/vector-icons";
import { Pressable, Text } from "react-native";

import { radius, space, type, useTheme } from "@/theme";

/**
 * "+ Add", bottom right, over whatever the screen is listing.
 *
 * One component because it is one button: on the agenda, on a calendar and on
 * a day it sits in the same corner and looks the same, and what differs is
 * only how much the screen already knows about the event being added. Each
 * screen passes that in as what a press does.
 */
export function FloatingAddButton({ onPress }: { onPress: () => void }) {
  const t = useTheme();
  return (
    <Pressable
      onPress={onPress}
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
  );
}
