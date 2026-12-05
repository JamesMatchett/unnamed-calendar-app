import { Ionicons } from "@expo/vector-icons";
import { looksLikePictureRef } from "@calder/core";
import { type ReactNode, useEffect, useState } from "react";
import { Image, Text, View } from "react-native";

import { coverSource } from "@/lib/images";
import { cachedPicture, fetchPicture } from "@/lib/pictures";
import { radius, space, type, useTheme } from "@/theme";

/**
 * A calendar's cover, or an event's photo.
 *
 * Sits above the title rather than behind it: text over an arbitrary photograph
 * needs a scrim and still fails on some images, and a calendar's name is the one
 * thing on the screen that must always be readable.
 */
export function Cover({
  value,
  height = 150,
  radiusSize = radius.md,
  fallback = null,
  eventId,
}: {
  value: string | null | undefined;
  height?: number;
  radiusSize?: number;
  /**
   * Drawn in place of a picture that will not load. For where the picture is
   * also the thing you tap to change it: drawn as nothing there, it leaves no
   * way to choose another.
   */
  fallback?: ReactNode;
  /**
   * The event whose photo this is. An uploaded picture is fetched by asking
   * what a calendar or an event shows now (§3.4), so a photo drawn without
   * its event is asked for as the calendar's cover and does not come.
   */
  eventId?: string;
}) {
  const t = useTheme();
  // Which value failed, rather than a flag, so choosing another picture is not
  // hidden by the last one's failure.
  const [failed, setFailed] = useState<string | null>(null);
  const uploaded = typeof value === "string" && looksLikePictureRef(value);
  const fetched = useUploadedPicture(uploaded ? value : null, eventId);

  // An uploaded picture this phone is still fetching. Its space is held, so
  // the screen does not jump when it lands; a picture that turns out not to
  // be available falls through to nothing, like any other that will not load.
  if (uploaded && fetched === undefined) {
    return (
      <View
        style={{
          width: "100%",
          height,
          borderRadius: radiusSize,
          backgroundColor: t.color.surfaceAlt,
        }}
      />
    );
  }

  const source = uploaded ? (fetched ? { uri: fetched } : null) : coverSource(value);
  // A picture that will not load is drawn as no picture. A cover not yet
  // uploaded is a path into this phone's storage (§3.4) and iOS moves that
  // storage on a reinstall, so the path can outlive the file; an empty grey
  // box where the picture was reads as the app being broken.
  if (!source || failed === value) return fallback;

  return (
    <Image
      source={source}
      onError={() => setFailed(value ?? null)}
      resizeMode="cover"
      accessibilityIgnoresInvertColors
      style={{
        width: "100%",
        height,
        borderRadius: radiusSize,
        backgroundColor: t.color.surfaceAlt,
      }}
    />
  );
}

/**
 * The file on this phone for an uploaded picture's reference.
 *
 * Undefined while it is being fetched, null when it cannot be had, and the
 * file's address once it is here. Read from the cache first and in the same
 * render, so a cover this phone already holds never shows as loading.
 */
function useUploadedPicture(ref: string | null, eventId?: string): string | null | undefined {
  const [state, setState] = useState<{ ref: string | null; uri: string | null | undefined }>(() => ({
    ref,
    uri: ref === null ? null : (cachedPicture(ref) ?? undefined),
  }));

  useEffect(() => {
    if (ref === null) return;
    const have = cachedPicture(ref);
    if (have !== null) {
      setState({ ref, uri: have });
      return;
    }
    let current = true;
    setState({ ref, uri: undefined });
    void fetchPicture(ref, eventId).then((uri) => {
      if (current) setState({ ref, uri });
    });
    return () => {
      current = false;
    };
  }, [ref, eventId]);

  if (ref === null) return null;
  // The state still describes the last reference for one render after a change.
  return state.ref === ref ? state.uri : (cachedPicture(ref) ?? undefined);
}

/** Shown where a cover would be, when there is not one yet. */
export function CoverPlaceholder({
  label,
  height = 150,
}: {
  label: string;
  height?: number;
}) {
  const t = useTheme();
  return (
    <View
      style={{
        width: "100%",
        height,
        borderRadius: radius.md,
        backgroundColor: t.color.surfaceAlt,
        alignItems: "center",
        justifyContent: "center",
        gap: space.xs,
      }}
    >
      <Ionicons name="image-outline" size={22} color={t.color.textMuted} />
      <Text style={{ ...type.caption, color: t.color.textMuted }}>{label}</Text>
    </View>
  );
}
