import { Ionicons } from "@expo/vector-icons";
import { useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { Alert, Pressable, ScrollView, Text, View } from "react-native";
import QRCode from "react-native-qrcode-svg";

import { Card, EmptyState, Muted } from "@/components/ui";
import {
  getCalendar,
  getInviteLink,
  listMembers,
  myMembership,
} from "@/db/repo";
import { SITE } from "@/config";
import { OWN_PLANS_ID } from "@/db/seed";
import { type Unanswered, fetchInviteLink, linkProblem } from "@/lib/invites";
import { shareLink } from "@/lib/share";
import { useQuery } from "@/lib/useQuery";
import { radius, space, type, useTheme } from "@/theme";

/** Where a scanned or tapped invite lands. Universal links point here (§7.1). */
const inviteUrl = (token: string) => `${SITE}/join/${token}`;

/**
 * The share screen.
 *
 * The QR is for the moment people are stood together, which is when a shared
 * calendar actually gets its second member. The share sheet is for everyone
 * else, and is where most of the reach comes from.
 *
 * One rotating link for the whole calendar rather than one per person: groups
 * paste links into group chats and six people tap them, and per-person tokens
 * fight that. Attribution still works because the token records who made it.
 *
 * The link is the server's (decision 49). Opening this screen asks for it, so
 * every owner's phone draws the same code, and the copy kept on this phone is
 * only there so the code can be drawn before the answer arrives.
 */
export default function InviteScreen() {
  const t = useTheme();
  const { calendarId } = useLocalSearchParams<{ calendarId: string }>();

  const calendar = useQuery(`calendar:${calendarId}`, () => getCalendar(calendarId));
  const members = useQuery(`members:${calendarId}`, () => listMembers(calendarId));
  const me = useQuery(`me:${calendarId}`, () => myMembership(calendarId));
  const link = useQuery(`link:${calendarId}`, () => getInviteLink(calendarId));

  const mayInvite =
    calendar !== null &&
    me !== null &&
    calendarId !== OWN_PLANS_ID &&
    (me.role === "owner" || calendar.allow_member_invites === 1);

  // Why the server gave no link, when it did not. Null while asking, and once
  // it has answered.
  const [problem, setProblem] = useState<Unanswered | null>(null);
  useEffect(() => {
    if (!mayInvite) return;
    let current = true;
    void fetchInviteLink(calendarId).then((answer) => {
      if (current) setProblem(answer.ok ? null : answer.why);
    });
    return () => {
      current = false;
    };
  }, [calendarId, mayInvite]);

  if (!calendar || !me) {
    return <EmptyState title="Not found" body="This calendar is no longer available." />;
  }

  // Nothing in the app leads here for your own plans. A link somebody typed
  // or an old screen left open still could, and a code drawn for it would
  // invite people into the one calendar that is nobody else's.
  if (calendarId === OWN_PLANS_ID) {
    return (
      <EmptyState
        title="This one is just yours"
        body="Nobody can be invited to your own plans. To plan with other people, make a calendar and invite them to that."
      />
    );
  }

  if (!mayInvite) {
    return (
      <>
        <EmptyState
          title="Only owners can invite"
          body={`${calendar.name} is set up so that only its owners bring people in. Ask one of them.`}
        />
      </>
    );
  }

  if (!link) {
    return problem === null ? (
      <EmptyState title="Making a link" body="One moment." />
    ) : (
      <EmptyState title="No link yet" body={linkProblem(problem)} />
    );
  }

  const current = link;
  const url = inviteUrl(current.token);

  const share = () => {
    void shareLink({
      // The second sentence is for as long as a tapped link has nowhere to
      // land: the website does not yet tell iOS the link belongs to the app,
      // so the person at the other end needs telling where to paste it. It
      // comes out when the site serves that file.
      text: `Join ${calendar.name} on Cal&der. If the link doesn't open the app, copy it, then open Calendars and tap Join.`,
      url,
      subject: `Join ${calendar.name} on Cal&der`,
    });
  };

  const rotate = () =>
    Alert.alert(
      "Replace the link?",
      "The old link stops working immediately, for everyone you've already sent it to.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Replace",
          style: "destructive",
          onPress: () =>
            void fetchInviteLink(calendarId, true).then((answer) => {
              if (!answer.ok) Alert.alert("The link wasn't replaced", linkProblem(answer.why));
            }),
        },
      ],
    );

  return (
    <>
      <ScrollView contentContainerStyle={{ padding: space.lg, gap: space.xl }}>
        <View style={{ alignItems: "center", gap: space.md }}>
          <Text style={{ ...type.title, color: t.color.text, textAlign: "center" }}>
            {calendar.name}
          </Text>
          <Muted>
            {members.length} {members.length === 1 ? "person" : "people"} so far
          </Muted>

          <View
            style={{
              padding: space.lg,
              backgroundColor: "#fff",
              borderRadius: radius.lg,
            }}
          >
            {/* Always on white regardless of theme: a dark-mode QR with an
                inverted quiet zone is unreadable to most scanners. */}
            <QRCode value={url} size={220} backgroundColor="#fff" color="#000" />
          </View>

          <Muted>Point a camera at this to join</Muted>
        </View>

        <View style={{ gap: space.sm }}>
          <Pressable
            onPress={share}
            accessibilityRole="button"
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: space.sm,
              paddingVertical: space.lg - 2,
              borderRadius: radius.pill,
              backgroundColor: t.color.accentFill,
            }}
          >
            <Ionicons name="share-outline" size={19} color={t.color.onAccent} />
            <Text style={{ ...type.label, fontSize: 16, color: t.color.onAccent }}>
              Send the link instead
            </Text>
          </Pressable>

          <Card style={{ gap: space.xs }}>
            <Text
              selectable
              style={{ ...type.caption, color: t.color.textMuted }}
            >
              {url}
            </Text>
          </Card>
        </View>

        <View style={{ gap: space.sm }}>
          <Text style={{ ...type.label, color: t.color.textMuted }}>
            What happens next
          </Text>
          <Card style={{ gap: space.sm }}>
            <Row
              icon={calendar.require_approval === 1 ? "shield-checkmark-outline" : "enter-outline"}
              text={
                calendar.require_approval === 1
                  ? "Everyone who uses this link needs approving by an owner, however they got it."
                  : "Anyone with this link joins straight away, without approval."
              }
            />
            <Row
              icon="people-outline"
              text={`Used ${current.uses} ${current.uses === 1 ? "time" : "times"} so far.`}
            />
          </Card>

          <Pressable onPress={rotate} accessibilityRole="button">
            <Text style={{ ...type.caption, color: t.color.accent }}>
              Replace this link
            </Text>
          </Pressable>
          <Muted>
            One link for the whole calendar. Replacing it revokes every copy at
            once.
          </Muted>
        </View>
      </ScrollView>
    </>
  );
}

function Row({
  icon,
  text,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  text: string;
}) {
  const t = useTheme();
  return (
    <View style={{ flexDirection: "row", gap: space.md, alignItems: "flex-start" }}>
      <Ionicons name={icon} size={17} color={t.color.textMuted} style={{ marginTop: 1 }} />
      <Text style={{ ...type.caption, color: t.color.text, flex: 1 }}>{text}</Text>
    </View>
  );
}
