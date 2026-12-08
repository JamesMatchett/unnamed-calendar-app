import type { NotifyPrefs } from "@calder/core";
import { NOTIFY_GROUPS } from "@calder/core";
import { Ionicons } from "@expo/vector-icons";
import { Stack, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { Alert, Platform, ScrollView, Text, View } from "react-native";

import { RowButton, Segmented, ToggleRow } from "@/components/form";
import { Group, Muted } from "@/components/ui";
import { API_BASE, ENVIRONMENT, LOCAL_ONLY } from "@/config";
import {
  adoptOpenInvites,
  clearAllData,
  examplesLoaded,
  getAppearance,
  getAuthProvider,
  getMapApp,
  getNotifyPrefs,
  getBoolPref,
  loadExampleData,
  openInvites,
  replayOnboarding,
  setAppearance,
  setBoolPref,
  setMapApp,
  setOpenInvites,
} from "@/db/repo";
import { health, me, profile } from "@/lib/api";
import { providerLabel } from "@/lib/auth";
import { getIdToken } from "@/lib/auth";
import { loadSession } from "@/lib/session";
import { buildLabel, sendFeedback } from "@/lib/feedback";
import { MAP_APPS } from "@/lib/maps";
import { useQuery } from "@/lib/useQuery";
import type { Appearance } from "@/theme";
import { APPEARANCES, radius, space, type, useTheme } from "@/theme";

/**
 * Settings.
 *
 * Almost all of it is about how this device draws things and does not sync:
 * preferences, kept in the meta table so they survive a restart without
 * needing another store. The exception is who may invite me, which the
 * account holds (decision 56) because it is the server that honours it. The
 * phone keeps a copy to draw the switch from and asks the account for the
 * real answer whenever this screen opens, since it can be changed from
 * another phone.
 */
export default function SettingsScreen() {
  const t = useTheme();
  const router = useRouter();

  const countdown = useQuery("pref:countdown", () =>
    getBoolPref("countdown", true),
  );
  // Null only until the first-run question is answered, and this screen cannot
  // be reached before that.
  const appearance = useQuery("pref:appearance", () => getAppearance());
  const examples = useQuery("examples", () => examplesLoaded());
  const provider = useQuery("auth:provider", () => getAuthProvider());
  const notify = useQuery("notify:prefs", () => getNotifyPrefs());
  const mapApp = useQuery("pref:maps", () => getMapApp());
  const anyoneMayInvite = useQuery("pref:open_invites", () => openInvites());
  const [server, setServer] = useState<string>(ENVIRONMENT);
  const [account, setAccount] = useState<string>("Tap to check");

  useEffect(() => {
    if (LOCAL_ONLY) return;
    void (async () => {
      const token = await getIdToken();
      if (token === null) return;
      const held = await profile(token);
      // No answer leaves the copy as it is. A change made here and not yet
      // sent outranks the answer (adoptOpenInvites).
      if (held.ok) adoptOpenInvites(held.value.profile.openInvites);
    })();
  }, []);

  return (
    <>
      <Stack.Screen options={{ title: "Settings" }} />
      <ScrollView contentContainerStyle={{ padding: space.lg, gap: space.xl }}>
        {LOCAL_ONLY ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.md,
              padding: space.lg,
              borderRadius: radius.md,
              backgroundColor: t.color.accentSoft,
            }}
          >
            <Ionicons name="phone-portrait-outline" size={20} color={t.color.accent} />
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ ...type.label, color: t.color.text }}>
                This alpha keeps everything on this phone
              </Text>
              <Text style={{ ...type.caption, color: t.color.textMuted }}>
                Nothing syncs yet. Other people can't see what you add, and a
                reinstall starts fresh.
              </Text>
            </View>
          </View>
        ) : null}

        <View style={{ gap: space.sm }}>
          <Text style={{ ...type.label, color: t.color.textMuted }}>
            Appearance
          </Text>
          <Segmented
            value={appearance ?? "system"}
            onChange={(v) => setAppearance(v as Appearance)}
            options={APPEARANCES}
          />
          <Muted>
            {appearance === "light"
              ? "Always light, whatever your phone is set to."
              : appearance === "dark"
                ? "Always dark, whatever your phone is set to."
                : "Follows your phone, including its light and dark schedule."}
          </Muted>
        </View>

        <View style={{ gap: space.sm }}>
          <Text style={{ ...type.label, color: t.color.textMuted }}>
            Notifications
          </Text>
          <Group>
            <RowButton
              bare
              label="Notifications and reminders"
              value={notifySummary(notify)}
              onPress={() => router.push("/notifications")}
            />
          </Group>
        </View>

        <View style={{ gap: space.sm }}>
          <Text style={{ ...type.label, color: t.color.textMuted }}>
            Agenda
          </Text>

          <ToggleRow
            label="Show days until"
            hint="Puts a countdown beside each date, so you can see how soon something is without doing the maths."
            value={countdown}
            onChange={(next) => setBoolPref("countdown", next)}
          />
        </View>

        {/* iOS only: Android asks which app itself, the first time a place
            is opened, and remembers the answer. */}
        {Platform.OS === "ios" ? (
          <View style={{ gap: space.sm }}>
            <Text style={{ ...type.label, color: t.color.textMuted }}>
              Maps
            </Text>
            <Segmented
              value={mapApp}
              onChange={(v) => setMapApp(v)}
              options={MAP_APPS}
            />
            <Muted>
              {mapApp === "apple"
                ? "Places open in Apple Maps."
                : `Places open in ${mapApp === "google" ? "Google Maps" : "Waze"}, or on its website if the app is not on this phone.`}
            </Muted>
          </View>
        ) : null}

        {/* Worded for both sides of the change that makes invites friends
            only (decision 54): until it lands anybody can invite anybody, so
            saying "only friends can invite you" here would be untrue. */}
        {LOCAL_ONLY ? null : (
          <View style={{ gap: space.sm }}>
            <Text style={{ ...type.label, color: t.color.textMuted }}>
              Invites
            </Text>
            <ToggleRow
              label="Let anyone invite me"
              hint="Only your friends can invite you to an event. Turn this on to take invites from anybody who knows your handle."
              value={anyoneMayInvite}
              onChange={(next) => setOpenInvites(next)}
            />
          </View>
        )}

        {/* Example data is a choice (alpha). A tester starts with their own
            empty calendar and can pull the examples in to see what a full
            app looks like, then clear them again to test for real. */}
        <View style={{ gap: space.sm }}>
          <Text style={{ ...type.label, color: t.color.textMuted }}>
            Example data
          </Text>
          <Group>
            <RowButton
              bare
              label="Load example calendars"
              value={examples ? "Loaded" : ""}
              onPress={
                examples
                  ? () => {}
                  : () =>
                      Alert.alert(
                        "Load the examples?",
                        "Adds a trip to Lisbon, a London calendar, a few friends and a week of plans, so you can see the app full. Your own calendars are untouched.",
                        [
                          { text: "Cancel", style: "cancel" },
                          { text: "Load", onPress: () => loadExampleData() },
                        ],
                      )
              }
            />
            <RowButton
              bare
              label="Clear everything"
              value=""
              onPress={() =>
                Alert.alert(
                  "Clear everything?",
                  "Every calendar, event, friend and answer on this phone goes, including your own. Your name and settings stay. This can't be undone.",
                  [
                    { text: "Cancel", style: "cancel" },
                    {
                      text: "Clear",
                      style: "destructive",
                      onPress: () => clearAllData(),
                    },
                  ],
                )
              }
            />
          </Group>
        </View>

        <View style={{ gap: space.sm }}>
          <Text style={{ ...type.label, color: t.color.textMuted }}>
            About this build
          </Text>
          <Group>
            <RowButton
              bare
              label="Send feedback"
              value=""
              onPress={() => void sendFeedback()}
            />
            <RowButton bare label="Version" value={buildLabel()} onPress={() => {}} />
            <RowButton
              bare
              label="Server"
              value={server}
              onPress={() => void checkServer(setServer)}
            />
            <RowButton
              bare
              label="Account"
              value={account}
              onPress={() => void checkAccount(setAccount)}
            />
            <RowButton
              bare
              label="Show the welcome again"
              value={provider ? `Signed in with ${providerLabel(provider)}` : ""}
              onPress={() =>
                Alert.alert(
                  "Show the welcome again?",
                  "Replays the first run: the tour, how you sign in, your name and the light or dark choice. Your calendars are untouched.",
                  [
                    { text: "Cancel", style: "cancel" },
                    {
                      text: "Show it",
                      // Replay, then leave: the first run is an overlay in
                      // the root view, so it mounts under this sheet and is
                      // revealed as it goes. See profile.tsx for why it is not
                      // a Modal any more.
                      onPress: () => {
                        replayOnboarding();
                        router.dismissAll();
                        router.replace("/");
                      },
                    },
                  ],
                )
              }
            />
          </Group>
          <Muted>
            Something odd, something missing, something you liked: all useful.
            Tap Server to check this phone can reach {API_BASE.replace("https://", "")}.
          </Muted>
        </View>
      </ScrollView>
    </>
  );
}

/**
 * Ask the API what it is, and put the answer in the row.
 *
 * The interesting result is not "reachable". It is WHICH environment answered:
 * a build pointed at the wrong one gets a perfectly healthy 200 from somewhere
 * it has no business talking to, and nothing else in the app would ever say so.
 * So the row disagrees loudly when the environment that answered is not the one
 * this build thinks it belongs to.
 *
 * Failures are named rather than collapsed into "unavailable", because a tester
 * reporting "no signal" and a tester reporting "timed out" are telling us about
 * two different problems, and only one of them is ours.
 */
async function checkServer(set: (value: string) => void): Promise<void> {
  set("checking...");
  const result = await health();

  if (!result.ok) {
    const { error } = result;
    set(
      error.kind === "offline"
        ? "no connection"
        : error.kind === "timeout"
          ? "no answer"
          : error.kind === "status"
            ? `error ${error.status}`
            : "bad response",
    );
    return;
  }

  const answered = result.value.environment;
  set(
    answered === ENVIRONMENT
      ? `${answered}, ${result.value.commit.slice(0, 7)}`
      : `WRONG: ${answered}`,
  );
}

/**
 * Ask the API who this phone is.
 *
 * The end of the whole chain in one tap: a token in the Keychain, accepted by
 * API Gateway's authoriser, carrying a ULID that the Pre Token Generation
 * trigger minted on first sign-in and wrote to the table. If this shows an id,
 * every piece between the phone and DynamoDB is working.
 *
 * The states are told apart on purpose. Never signed in, signed in but expired,
 * and signed in and rejected are three different problems, and "not signed in"
 * for all three is how a token bug gets reported as a login bug.
 */
async function checkAccount(set: (value: string) => void): Promise<void> {
  set("checking...");
  const session = await loadSession();

  if (session === null) {
    set("Not signed in");
    return;
  }
  // Renews the hour-old token with the refresh token when it can. Null with a
  // session present means the refresh itself failed: offline, or a refresh
  // token that has lapsed and wants a sign-in.
  const token = await getIdToken();
  if (token === null) {
    set("Session expired");
    return;
  }

  const result = await me(token);
  if (!result.ok) {
    const { error } = result;
    set(
      error.kind === "status" && error.status === 401
        ? "Token rejected"
        : error.kind === "offline"
          ? "no connection"
          : error.kind === "timeout"
            ? "no answer"
            : "error",
    );
    return;
  }

  // The first eight characters of a ULID are its timestamp, so this is enough
  // to tell two accounts apart and to see that it is stable across sign-ins.
  set(result.value.userId?.slice(0, 8) ?? "no id in token");
}

/**
 * One line for a screen with a dozen switches on it.
 *
 * "On" would be true and useless when every group is muted and no reminder is
 * set, which is a state somebody can reach without meaning to. The summary
 * names whichever half is off so the row is worth reading.
 */
function notifySummary(prefs: NotifyPrefs): string {
  if (!prefs.enabled) return "Off";
  const silent = prefs.muted.length === NOTIFY_GROUPS.length;
  if (silent && prefs.remindAt.length === 0) return "Nothing on";
  if (silent) return "Reminders only";
  if (prefs.remindAt.length === 0) return "No reminders";
  return "On";
}
