import { useRouter } from "expo-router";
import { Modal, Pressable, ScrollView, Text, View } from "react-native";

import { PrimaryButton } from "@/components/form";
import { Muted } from "@/components/ui";
import { askToOneOff, listAsked, listInvitablePeople, listMembers } from "@/db/repo";
import { useQuery } from "@/lib/useQuery";
import { radius, space, type, useTheme } from "@/theme";

/**
 * Asking more people to a one-off event that already exists.
 *
 * Anybody in the event may (decision 53): whoever made it and every guest who
 * said yes. The list is the same one the event was made from, the people this
 * phone has added, because a handle is all the server can be told and those
 * are the people whose handle is known here.
 *
 * Somebody already in, or already asked from this phone, stays in the list
 * with that said beside them, as in InvitePeopleDialog: a name that vanishes
 * when it is invited reads as a failure. Somebody ANOTHER guest asked is not
 * known here, because an invite is between the person asked and whoever
 * asked. Asking them again is harmless: the first invite stands.
 */
export function AskGuestsDialog({
  calendarId,
  visible,
  onClose,
}: {
  calendarId: string;
  visible: boolean;
  onClose: () => void;
}) {
  const t = useTheme();
  const router = useRouter();

  const people = useQuery("invitable", () => listInvitablePeople());
  const members = useQuery(`members:${calendarId}`, () => listMembers(calendarId));
  const asked = useQuery(`asked:${calendarId}`, () => listAsked(calendarId));

  const inIt = new Set(members.map((m) => m.user_id));
  const waiting = new Set(asked.map((a) => a.user_id));

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      <Pressable onPress={onClose} style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.35)" }} />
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
          <Text style={{ ...type.heading, color: t.color.text }}>Invite who?</Text>
          <Pressable onPress={onClose} hitSlop={10} accessibilityRole="button">
            <Text style={{ ...type.label, color: t.color.accent }}>Done</Text>
          </Pressable>
        </View>

        {people.length === 0 ? (
          <View style={{ paddingHorizontal: space.lg, gap: space.md }}>
            <Muted>
              Nobody to invite yet. Add someone by their code or handle first,
              then invite them from here.
            </Muted>
            <PrimaryButton
              label="Find people"
              onPress={() => {
                onClose();
                router.push("/people");
              }}
            />
          </View>
        ) : (
          <ScrollView contentContainerStyle={{ paddingHorizontal: space.lg, gap: space.sm }}>
            {people.map((p) => {
              const state = inIt.has(p.user_id)
                ? "Already in"
                : waiting.has(p.user_id)
                  ? "Invited"
                  : null;
              return (
                <View
                  key={p.user_id}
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
                    <Text style={{ ...type.body, color: t.color.text }}>{p.display_name}</Text>
                    {p.display_name === `&${p.handle}` ? null : (
                      <Text style={{ ...type.caption, color: t.color.textMuted }}>
                        &{p.handle}
                        {p.example ? " · Example, stays on this phone" : ""}
                      </Text>
                    )}
                  </View>
                  {state !== null ? (
                    <Muted>{state}</Muted>
                  ) : (
                    <Pressable
                      onPress={() => askToOneOff(calendarId, p.user_id)}
                      hitSlop={10}
                      accessibilityRole="button"
                      accessibilityLabel={`Invite ${p.display_name}`}
                    >
                      <Text style={{ ...type.label, color: t.color.accent }}>Invite</Text>
                    </Pressable>
                  )}
                </View>
              );
            })}
          </ScrollView>
        )}
      </View>
    </Modal>
  );
}
