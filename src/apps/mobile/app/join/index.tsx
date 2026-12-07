import { Stack, useRouter } from "expo-router";
import { useState } from "react";
import { ScrollView } from "react-native";

import { inviteTokenFrom } from "@calder/core";

import { Field, PrimaryButton, TextField, keyboardScroll } from "@/components/form";
import { space } from "@/theme";

/**
 * Joining with a link that was pasted, not tapped.
 *
 * A tapped link only opens the app once the website serves the file that
 * tells iOS the two belong together, and until it does a link in a message
 * opens a browser, or nothing. Pasting needs none of that: the link is text,
 * and the part of it that matters is the code on the end.
 *
 * This screen only finds that code. What the invite is for, and whether it
 * still works, is the next screen's question and the server's answer.
 */
export default function PasteInviteScreen() {
  const router = useRouter();
  const [pasted, setPasted] = useState("");

  const token = inviteTokenFrom(pasted);
  const unreadable = token === null && pasted.trim() !== "";

  return (
    <>
      <Stack.Screen options={{ title: "Join a calendar" }} />
      <ScrollView
        {...keyboardScroll}
        contentContainerStyle={{ padding: space.lg, gap: space.lg }}
      >
        <Field
          label="Paste the invite link"
          hint={
            unreadable
              ? "That doesn't look like an invite link. Copy the whole link from the message and paste it here."
              : "Copy the link you were sent, then press and hold here and choose Paste."
          }
        >
          <TextField
            value={pasted}
            onChange={setPasted}
            placeholder="calandder.com/join/..."
            autoFocus
            autoCapitalize="none"
          />
        </Field>
        <PrimaryButton
          label="Find it"
          disabled={token === null}
          onPress={() => {
            if (token === null) return;
            // In place of this screen, so that closing the invite goes back
            // to the list and not to a field with a link still in it.
            router.replace({ pathname: "/join/[token]", params: { token } });
          }}
        />
      </ScrollView>
    </>
  );
}
