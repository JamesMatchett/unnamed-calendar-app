import { Ionicons } from "@expo/vector-icons";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";

import { PrimaryButton } from "@/components/form";
import { Card, EmptyState, Muted } from "@/components/ui";
import { getCalendar } from "@/db/repo";
import { syncNow } from "@/db/sync";
import { formatDateRange } from "@/lib/format";
import { joinByInvite, previewInvite } from "@/lib/invites";
import type { JoinOutcome, PreviewOutcome } from "@/lib/invites";
import { radius, space, type, useTheme } from "@/theme";

/**
 * What someone sees when they open an invite: "Join Priya's Glastonbury 2027?"
 *
 * Counts only. No member names, no event titles. An invite link is a bearer
 * token that gets forwarded and screenshotted, so everything here has to be safe
 * in the hands of a stranger (§3.5) — and the web version of this page carries a
 * `noindex`, because an indexed invite is a private calendar in search results.
 *
 * It is also the acquisition surface: this is the first thing a person who has
 * never heard of the app will see, so it says what they are being asked to join
 * rather than what the app is.
 *
 * Everything on it is the server's answer (decision 49). The calendar is one
 * this phone does not hold, so there is nothing local to draw until the
 * server has been asked, and whether the button lets you in or leaves you
 * waiting is decided there when it is pressed.
 */
export default function JoinScreen() {
  const t = useTheme();
  const router = useRouter();
  const { token } = useLocalSearchParams<{ token: string }>();

  // Null while the server is being asked. `attempt` is how "Try again" asks.
  const [preview, setPreview] = useState<PreviewOutcome | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [outcome, setOutcome] = useState<JoinOutcome | null>(null);
  const [joining, setJoining] = useState(false);
  const [opening, setOpening] = useState(false);

  useEffect(() => {
    let current = true;
    void previewInvite(token).then((answer) => {
      if (current) setPreview(answer);
    });
    return () => {
      current = false;
    };
  }, [token, attempt]);

  const retry = () => {
    setPreview(null);
    setOutcome(null);
    setAttempt((n) => n + 1);
  };

  const join = async () => {
    setJoining(true);
    setOutcome(await joinByInvite(token));
    setJoining(false);
  };

  // What the button said, when it said anything other than "you are in" or
  // "you are waiting", is drawn in place of the invite: same three sentences.
  const state: PreviewOutcome | null =
    outcome?.kind === "gone" || outcome?.kind === "signed-out" || outcome?.kind === "unreachable"
      ? { kind: outcome.kind }
      : preview;

  if (state === null) {
    return (
      <>
        <Stack.Screen options={{ title: "Invite" }} />
        <EmptyState title="Looking up this invite" body="One moment." />
      </>
    );
  }

  if (state.kind === "gone") {
    return (
      <>
        <Stack.Screen options={{ title: "Invite" }} />
        <EmptyState
          title="This invite has expired"
          body="The link may have been replaced. Ask whoever sent it for a new one."
        />
      </>
    );
  }

  if (state.kind === "signed-out" || state.kind === "unreachable") {
    return (
      <>
        <Stack.Screen options={{ title: "Invite" }} />
        <EmptyState
          title={state.kind === "signed-out" ? "Sign in to see this invite" : "Can't reach Cal&der"}
          body={
            state.kind === "signed-out"
              ? "An invite is for an account. Sign in from Settings, then open the link again."
              : "Check your connection and try again. The invite will still be here."
          }
          {...(state.kind === "unreachable" ? { actionLabel: "Try again", onAction: retry } : {})}
        />
      </>
    );
  }

  const invite = state.invite;
  const invitedBy = invite.invitedByName.trim() === "" ? "Someone" : invite.invitedByName;
  const range = formatDateRange(invite.startDate, invite.endDate);

  const calendarId =
    outcome !== null && (outcome.kind === "joined" || outcome.kind === "already")
      ? outcome.calendarId
      : invite.calendarId;

  const open = async () => {
    if (calendarId === undefined) return;
    // Somebody an owner has let in since this phone last synced is told they
    // are in by the server before the phone holds the calendar. Fetch it
    // first: the calendar's screen has nothing to draw otherwise.
    if (getCalendar(calendarId) === null) {
      setOpening(true);
      await syncNow();
      setOpening(false);
      if (getCalendar(calendarId) === null) {
        setPreview({ kind: "unreachable" });
        return;
      }
    }
    router.dismissAll();
    router.navigate({
      pathname: "/calendar/[calendarId]",
      params: { calendarId },
    });
  };

  if (calendarId !== undefined) {
    return (
      <>
        <Stack.Screen options={{ title: "Invite" }} />
        <ScrollView contentContainerStyle={{ padding: space.lg, gap: space.lg }}>
          <Header
            name={invite.name}
            subtitle={outcome?.kind === "joined" ? "You're in." : "You're already in this one."}
          />
          <PrimaryButton
            label={opening ? "One moment" : "Open it"}
            disabled={opening}
            onPress={() => void open()}
          />
        </ScrollView>
      </>
    );
  }

  if (outcome?.kind === "requested" || invite.requestPending) {
    return (
      <>
        <Stack.Screen options={{ title: "Invite" }} />
        <ScrollView contentContainerStyle={{ padding: space.lg, gap: space.lg }}>
          <Header
            name={invite.name}
            subtitle="An owner needs to let you in."
          />
          <Card style={{ flexDirection: "row", gap: space.md, alignItems: "center" }}>
            <Ionicons name="time-outline" size={19} color={t.color.maybe} />
            <Text style={{ ...type.body, color: t.color.text, flex: 1 }}>
              Asked to join. The calendar will appear in your list once
              someone lets you in.
            </Text>
          </Card>
        </ScrollView>
      </>
    );
  }

  return (
    <>
      <Stack.Screen options={{ title: "Invite" }} />
      <ScrollView contentContainerStyle={{ padding: space.lg, gap: space.xl }}>
        <Header
          name={invite.name}
          subtitle={`${invitedBy} invited you`}
        />

        <Card style={{ gap: space.md }}>
          <Fact
            icon={invite.mode === "bounded" ? "calendar-outline" : "infinite-outline"}
            value={range ?? "Ongoing, with no end date"}
          />
          <Fact
            icon="people-outline"
            value={`${invite.memberCount} ${invite.memberCount === 1 ? "person" : "people"}`}
          />
          <Fact
            icon="list-outline"
            value={`${invite.eventCount} ${invite.eventCount === 1 ? "event" : "events"} planned`}
          />
        </Card>

        <View style={{ gap: space.sm }}>
          <PrimaryButton
            label={joining ? "One moment" : invite.requiresApproval ? "Ask to join" : "Join"}
            disabled={joining}
            onPress={() => void join()}
          />
          {invite.requiresApproval ? (
            <Muted>
              An owner approves everyone who joins, however they were invited.
            </Muted>
          ) : null}
        </View>

        <Muted>
          You'll be able to see what's planned and say whether you're coming. Only
          people in the calendar can see your answers.
        </Muted>
      </ScrollView>
    </>
  );
}

function Header({ name, subtitle }: { name: string; subtitle: string }) {
  const t = useTheme();
  return (
    <View style={{ gap: space.xs, alignItems: "center", paddingTop: space.lg }}>
      <View
        style={{
          width: 56,
          height: 56,
          borderRadius: radius.lg,
          backgroundColor: t.color.accentSoft,
          alignItems: "center",
          justifyContent: "center",
          marginBottom: space.sm,
        }}
      >
        <Ionicons name="calendar" size={28} color={t.color.accent} />
      </View>
      <Text style={{ ...type.title, color: t.color.text, textAlign: "center" }}>
        {name}
      </Text>
      <Text style={{ ...type.body, color: t.color.textMuted, textAlign: "center" }}>
        {subtitle}
      </Text>
    </View>
  );
}

function Fact({
  icon,
  value,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  value: string;
}) {
  const t = useTheme();
  return (
    <View style={{ flexDirection: "row", gap: space.md, alignItems: "center" }}>
      <Ionicons name={icon} size={19} color={t.color.textMuted} />
      <Text style={{ ...type.body, color: t.color.text, flex: 1 }}>{value}</Text>
    </View>
  );
}
