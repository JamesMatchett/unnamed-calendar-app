import { Ionicons } from "@expo/vector-icons";
import { useEffect, useRef, useState } from "react";
import {
  Alert,
  Image,
  KeyboardAvoidingView,
  StyleSheet,
  Platform,
  Pressable,
  ScrollView,
  Text,
  useWindowDimensions,
  View,
} from "react-native";

import { useSafeAreaInsets } from "react-native-safe-area-context";

import { PrimaryButton, TextField } from "@/components/form";
import { Muted } from "@/components/ui";
import { handleHint } from "@/lib/handles";
import {
  handleAvailable,
  normaliseHandle,
  setAppearance,
  restoreIdentity,
  setAuthProvider,
  setIdentity,
  suggestHandle,
} from "@/db/repo";
import type { Account, Provider } from "@/lib/auth";
import { apiConfig, saveProfile, type ApiConfig } from "@/lib/api";
import { PROVIDER_LABEL, SignInFailed, getIdToken, providersFrom, signIn } from "@/lib/auth";
import { LOCAL_ONLY } from "@/config";
import type { Appearance } from "@/theme";
import { radius, space, type, useTheme } from "@/theme";

/**
 * The four things worth showing before anyone has any data of their own.
 *
 * Each is a thing the app does that a calendar app usually does not, in the
 * order somebody meets them: everything together, answering, deciding together,
 * and the one that needs two people. The pictures are drawn by
 * tools/onboarding.py from the app's own tokens rather than screenshotted, so
 * they cannot go stale against a corner radius.
 */
const SLIDES = [
  {
    key: "one-place",
    image: require("../../assets/onboarding/one-place.png"),
    title: "Everything, in one place",
    body: "Every calendar you are part of, in one list, in the order it happens.",
  },
  {
    key: "everyone-answers",
    image: require("../../assets/onboarding/everyone-answers.png"),
    title: "One tap to answer",
    body: "Going, maybe or can't, from the list. Everyone can see who is actually coming.",
  },
  {
    key: "pick-together",
    image: require("../../assets/onboarding/pick-together.png"),
    title: "Pick a date together",
    body: "Put a few evenings up and let people answer, instead of guessing for everyone.",
  },
  {
    key: "both-free",
    image: require("../../assets/onboarding/both-free.png"),
    title: "Find a time you are both free",
    body: "Cal&der works out the gaps in two calendars, so nobody has to negotiate by message.",
  },
] as const;

type Step = "welcome" | "signin" | "identity" | "appearance";

/**
 * The first open (§3.5).
 *
 * One flow rather than three sheets in a row: welcome, how you get in, who you
 * are, how it looks. It ends with a person who has a name, a handle and a
 * calendar of their own, which is the least you can have and still be able to
 * do anything.
 *
 * The appearance step is last and previews live, so the choice is made against
 * an app that already has their name in it.
 */
export function Onboarding({
  appearance,
  onPreviewAppearance,
}: {
  /** The appearance being previewed while the last step is open. */
  appearance: Appearance;
  onPreviewAppearance: (next: Appearance) => void;
}) {
  const [step, setStep] = useState<Step>("welcome");
  const [provider, setProvider] = useState<Provider | null>(null);
  // What the provider called them, when it said. Null is the ordinary case.
  const [given, setGiven] = useState<string | null>(null);

  return (
    // An overlay inside the root view, NOT a <Modal>.
    //
    // A Modal is a presented view controller, and iOS silently discards a
    // presentation requested while another controller is mid-dismiss. Replaying
    // the first run from a sheet — signing out, deleting a profile, "show the
    // welcome again" — did exactly that: the gate opened, this component
    // rendered, and nothing appeared. The screen behind it stayed put, which
    // reads as a button that does nothing.
    //
    // As an overlay there is no presentation to lose. It mounts underneath the
    // sheet and is revealed when the sheet goes, so the order of the two stops
    // mattering and no waiting is needed. It has to be the LAST child of the
    // root view to paint above the Stack.
    //
    // Android note: a Modal also swallows the hardware back button and this
    // does not. Worth a BackHandler before Android is a target.
    <View style={StyleSheet.absoluteFill}>
      {step === "welcome" ? <Welcome onNext={() => setStep("signin")} /> : null}
      {step === "signin" ? (
        <SignIn
          onBack={() => setStep("welcome")}
          onPicked={(p, account) => {
            setProvider(p);
            setGiven(account?.displayName ?? null);
            // Signing back in on a phone that already knows this person. The
            // sign-in has just adopted their server id, so if a name and
            // handle sit under it the question has been answered: skip to the
            // appearance step, and if that was answered too the overlay is
            // already gone by the time this renders.
            setStep(restoreIdentity() ? "appearance" : "identity");
          }}
        />
      ) : null}
      {step === "identity" ? (
        <Identity provider={provider} given={given} onDone={() => setStep("appearance")} />
      ) : null}
      {step === "appearance" ? (
        <AppearanceStep value={appearance} onPreview={onPreviewAppearance} />
      ) : null}
    </View>
  );
}

// --- 1. welcome ---------------------------------------------------------------

function Welcome({ onNext }: { onNext: () => void }) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const [page, setPage] = useState(0);
  // The slide is sized from the window rather than fixed, so it is not a
  // postage stamp on a Pro Max or clipped on an SE.
  const cardWidth = Math.min(width - space.xl * 4, 300);

  return (
    <View style={{ flex: 1, backgroundColor: t.color.bg, paddingTop: space.xxl * 2 }}>
      <View style={{ alignItems: "center", gap: space.xs, paddingHorizontal: space.xl }}>
        <Text style={{ ...type.title, fontSize: 32, color: t.color.text }}>
          Welcome to Cal&amp;der
        </Text>
        {/* The ampersand is the mark, and this is how it reads out loud. It is
            also the domain, which is the other thing people ask. */}
        <Text style={{ ...type.body, color: t.color.textMuted, letterSpacing: 1 }}>
          Calandder
        </Text>
      </View>

      <ScrollView
        horizontal
        pagingEnabled
        showsHorizontalScrollIndicator={false}
        onMomentumScrollEnd={(e) =>
          setPage(Math.round(e.nativeEvent.contentOffset.x / width))
        }
        style={{ flexGrow: 0, marginTop: space.lg }}
      >
        {SLIDES.map((slide) => (
          <View
            key={slide.key}
            style={{ width, alignItems: "center", paddingHorizontal: space.xl, gap: space.lg }}
          >
            <Image
              source={slide.image}
              accessibilityIgnoresInvertColors
              accessibilityLabel={slide.title}
              style={{
                width: cardWidth,
                height: cardWidth * (900 / 560),
                borderRadius: radius.lg,
                // The drawn screen has its own light ground, so on a dark theme
                // it needs an edge or it floats.
                borderWidth: t.dark ? 1 : 0,
                borderColor: t.color.border,
              }}
              resizeMode="contain"
            />
            <View style={{ gap: space.xs, alignItems: "center" }}>
              <Text
                style={{ ...type.heading, fontSize: 19, color: t.color.text, textAlign: "center" }}
              >
                {slide.title}
              </Text>
              <Text
                style={{
                  ...type.body,
                  fontSize: 15,
                  color: t.color.textMuted,
                  textAlign: "center",
                }}
              >
                {slide.body}
              </Text>
            </View>
          </View>
        ))}
      </ScrollView>

      <View
        style={{
          flexDirection: "row",
          gap: 6,
          justifyContent: "center",
          paddingVertical: space.lg,
        }}
      >
        {SLIDES.map((slide, i) => (
          <View
            key={slide.key}
            style={{
              width: i === page ? 18 : 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: i === page ? t.color.accent : t.color.border,
            }}
          />
        ))}
      </View>

      {/* space.lg below the button plus whatever the phone reserves for the
          home indicator. Without the inset the button sits in the gesture area:
          it looks clipped, and a tap near its lower edge is taken by the OS. */}
      <View
        style={{
          marginTop: "auto",
          padding: space.lg,
          paddingBottom: space.lg + insets.bottom,
          gap: space.sm,
        }}
      >
        <PrimaryButton label="Get started" onPress={onNext} />
      </View>
    </View>
  );
}

// --- 2. how you get in --------------------------------------------------------

const BUTTONS: Record<
  Provider,
  { label: string; icon: keyof typeof Ionicons.glyphMap }
> = {
  apple: { label: "Sign in with Apple", icon: "logo-apple" },
  google: { label: "Sign in with Google", icon: "logo-google" },
  // Not "with email": nobody can make themselves one of these. It is an
  // account an administrator made, offered only where the server lists it.
  email: { label: "Sign in as a test user", icon: "flask-outline" },
};

function SignIn({
  onBack,
  onPicked,
}: {
  onBack: () => void;
  onPicked: (provider: Provider, account: Account | null) => void;
}) {
  const t = useTheme();
  const [busy, setBusy] = useState<Provider | null>(null);

  // Which providers the server has actually configured. Null while asking, and
  // null for good if it cannot be reached — in which case the platform's own
  // list is used, because the app works offline and onboarding should not be
  // the one screen that does not.
  const [config, setConfig] = useState<ApiConfig | null>(null);
  useEffect(() => {
    let live = true;
    void apiConfig().then((result) => {
      if (live && result.ok) setConfig(result.value);
    });
    return () => {
      live = false;
    };
  }, []);

  const choose = async (provider: Provider) => {
    setBusy(provider);
    try {
      const account = await signIn(provider);
      if (!account) return; // They backed out of the provider's own sheet.
      setAuthProvider(provider);
      onPicked(provider, account);
    } catch (cause) {
      // Saying nothing is the worst option: a failed sign-in and a cancelled
      // one look identical from an unchanged screen, and somebody will tap the
      // button again rather than tell us it broke.
      Alert.alert(
        `Could not sign in with ${PROVIDER_LABEL[provider]}`,
        cause instanceof SignInFailed
          ? cause.detail
          : "Something went wrong. Please try again.",
      );
    } finally {
      setBusy(null);
    }
  };

  return (
    <View style={{ flex: 1, backgroundColor: t.color.bg, padding: space.lg }}>
      <Pressable
        onPress={onBack}
        hitSlop={12}
        accessibilityRole="button"
        accessibilityLabel="Back"
        style={{ paddingTop: space.xxl, paddingBottom: space.lg }}
      >
        <Ionicons name="chevron-back" size={26} color={t.color.text} />
      </Pressable>

      <View style={{ gap: space.xs, paddingBottom: space.xl }}>
        <Text style={{ ...type.title, color: t.color.text }}>Get started</Text>
        <Text style={{ ...type.body, color: t.color.textMuted }}>
          One account, so your plans follow you to a new phone and your friends
          can find you.
        </Text>
      </View>

      <View style={{ gap: space.md }}>
        {providersFrom(config).map((provider) => {
          const { label, icon } = BUTTONS[provider];
          // Apple's button is black on white and white on black, and is the one
          // whose look is not ours to invent. Google's is a light surface with
          // a border. Email is ours, so it takes the app's own outline.
          const dark = provider === "apple";
          const background = dark
            ? t.dark
              ? "#FFFFFF"
              : "#000000"
            : t.color.surface;
          const foreground = dark
            ? t.dark
              ? "#000000"
              : "#FFFFFF"
            : t.color.text;

          return (
            <Pressable
              key={provider}
              onPress={() => void choose(provider)}
              disabled={busy !== null}
              accessibilityRole="button"
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: space.sm,
                paddingVertical: space.lg - 2,
                borderRadius: radius.pill,
                backgroundColor: background,
                borderWidth: dark ? 0 : 1,
                borderColor: t.color.border,
                opacity: busy !== null && busy !== provider ? 0.5 : 1,
              }}
            >
              <Ionicons name={icon} size={19} color={foreground} />
              <Text style={{ ...type.label, fontSize: 16, color: foreground }}>
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {LOCAL_ONLY ? (
        <View
          style={{
            flexDirection: "row",
            gap: space.md,
            alignItems: "flex-start",
            marginTop: space.xl,
            padding: space.lg,
            borderRadius: radius.md,
            backgroundColor: t.color.surfaceAlt,
          }}
        >
          <Ionicons name="flask-outline" size={18} color={t.color.textMuted} />
          <Text style={{ ...type.caption, flex: 1, color: t.color.textMuted }}>
            Accounts arrive with the next build. In this alpha whichever you pick
            keeps everything on this phone, and asks you for a name on the next
            screen.
          </Text>
        </View>
      ) : null}

      <Muted>
        {"\n"}By continuing you agree to be one of the first people to use this,
        which mostly means telling us when it is wrong.
      </Muted>
    </View>
  );
}

// --- 3. who you are -----------------------------------------------------------

function Identity({
  provider,
  given,
  onDone,
}: {
  provider: Provider | null;
  /** What the provider called them, or null. */
  given: string | null;
  onDone: () => void;
}) {
  const t = useTheme();
  // Prefilled, not locked. Whatever Apple or Google calls somebody is not
  // necessarily what their friends do, and this is the name that goes on plans.
  const [name, setName] = useState(given ?? "");
  const [handle, setHandle] = useState("");
  const [touchedHandle, setTouchedHandle] = useState(false);
  // Handles the server has refused this session. The local directory only
  // knows about people this phone has met, so the answer that matters comes
  // back as a 409 from the claim itself, and it belongs on the field rather
  // than in an alert: it is the same sentence the local check would say.
  const [refused, setRefused] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const scroller = useRef<ScrollView>(null);

  const effectiveHandle = touchedHandle ? normaliseHandle(handle) : suggestHandle(name);
  const nameOk = name.trim().length >= 2;
  // One lookup, not two: handleAvailable is a database read and it used to run
  // once for "free" and again for "taken" on every keystroke.
  const hint = handleHint(
    effectiveHandle,
    !handleAvailable(effectiveHandle) || refused.includes(effectiveHandle),
  );

  /**
   * Claim it with the server first, when there is one to ask.
   *
   * Three ways out. Accepted: written locally as confirmed, nothing queued.
   * Refused as taken: the field says so and nothing is written, because a
   * handle the server has already given somebody else is not theirs to keep
   * even locally. Anything else (offline, a timeout, a 5xx, a stale token):
   * written locally and queued, exactly as every other write behaves when the
   * server cannot be reached, and the queue's retry carries it later.
   */
  const claim = async () => {
    setSaving(true);
    try {
      const token = LOCAL_ONLY ? null : await getIdToken();
      if (token === null) {
        setIdentity(name, effectiveHandle);
        onDone();
        return;
      }
      const result = await saveProfile(token, { displayName: name.trim(), handle: effectiveHandle });
      if (!result.ok && result.error.kind === "status" && result.error.status === 409) {
        setRefused((prior) => [...prior, effectiveHandle]);
        return;
      }
      setIdentity(name, effectiveHandle, result.ok ? "confirmed" : "chosen");
      onDone();
    } finally {
      setSaving(false);
    }
  };

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={{ flex: 1, backgroundColor: t.color.bg }}
    >
      <ScrollView
        ref={scroller}
        contentContainerStyle={{ padding: space.lg, paddingTop: space.xxl * 2, gap: space.md }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        <View style={{ gap: space.xs, paddingBottom: space.md }}>
          <Text style={{ ...type.title, color: t.color.text }}>
            What should people call you?
          </Text>
          <Text style={{ ...type.body, color: t.color.textMuted }}>
            {given === null
              ? "This goes on the plans you add."
              : `This goes on the plans you add. ${provider ? PROVIDER_LABEL[provider] : "Your account"} gave us this one, so change it if it is not what your friends call you.`}
          </Text>
        </View>

        <TextField
          value={name}
          onChange={setName}
          placeholder="Your name"
          autoCapitalize="words"
          maxLength={40}
        />

        <TextField
          value={touchedHandle ? handle : effectiveHandle}
          onChange={(v) => {
            setTouchedHandle(true);
            setHandle(v);
          }}
          prefix="&"
          placeholder="handle"
          autoCapitalize="none"
          maxLength={24}
        />
        {/* Three colours for three meanings. Grey used to say "taken" in the
            same voice as "letters, numbers and dots", next to a button that had
            quietly stopped working; and "free" was never said at all, only
            implied by nothing being wrong. A handle is the one thing here
            somebody invents while a stranger might already have it, so the
            answer belongs on the screen. */}
        <Text
          style={{
            ...type.caption,
            color:
              hint.tone === "bad"
                ? t.color.danger
                : hint.tone === "good"
                  ? t.color.success
                  : t.color.textMuted,
          }}
        >
          {hint.message}
        </Text>

        <View style={{ paddingTop: space.md }}>
          <PrimaryButton
            label={saving ? "One moment" : "That's me"}
            disabled={!nameOk || !hint.ok || saving}
            onPress={() => void claim()}
          />
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

// --- 4. how it looks ----------------------------------------------------------

const APPEARANCE_CHOICES: {
  value: Appearance;
  label: string;
  detail: string;
  icon: keyof typeof Ionicons.glyphMap;
}[] = [
  {
    value: "system",
    label: "Match my phone",
    detail: "Follows your phone's own light and dark setting.",
    icon: "phone-portrait-outline",
  },
  { value: "light", label: "Always light", detail: "", icon: "sunny-outline" },
  { value: "dark", label: "Always dark", detail: "", icon: "moon-outline" },
];

/**
 * Last, and previewing live: the choice is about how it looks, so the honest
 * preview is the app itself, already carrying their name.
 *
 * "Match my phone" leads and is the default, because it is the only answer that
 * keeps being right when they change their mind at the OS level.
 */
function AppearanceStep({
  value,
  onPreview,
}: {
  value: Appearance;
  onPreview: (next: Appearance) => void;
}) {
  const t = useTheme();
  const insets = useSafeAreaInsets();

  return (
    <View style={{ flex: 1, backgroundColor: t.color.bg, padding: space.lg }}>
      <View style={{ gap: space.xs, paddingTop: space.xxl * 2, paddingBottom: space.lg }}>
        <Text style={{ ...type.title, color: t.color.text }}>Light or dark?</Text>
        <Text style={{ ...type.body, color: t.color.textMuted }}>
          Tap one to see it. You can change this any time in settings.
        </Text>
      </View>

      <View style={{ gap: space.sm }}>
        {APPEARANCE_CHOICES.map((choice) => {
          const selected = choice.value === value;
          return (
            <Pressable
              key={choice.value}
              onPress={() => onPreview(choice.value)}
              accessibilityRole="radio"
              accessibilityState={{ selected }}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: space.md,
                padding: space.lg,
                borderRadius: radius.md,
                borderWidth: selected ? 2 : 1,
                borderColor: selected ? t.color.accent : t.color.border,
                backgroundColor: selected ? t.color.accentSoft : t.color.surface,
              }}
            >
              <Ionicons
                name={choice.icon}
                size={20}
                color={selected ? t.color.accent : t.color.textMuted}
              />
              <View style={{ flex: 1 }}>
                <Text
                  style={{
                    ...type.body,
                    fontWeight: selected ? "600" : "400",
                    color: selected ? t.color.accent : t.color.text,
                  }}
                >
                  {choice.label}
                </Text>
                {choice.detail ? (
                  <Text style={{ ...type.caption, color: t.color.textMuted }}>
                    {choice.detail}
                  </Text>
                ) : null}
              </View>
              {selected ? (
                <Ionicons name="checkmark" size={18} color={t.color.accent} />
              ) : null}
            </Pressable>
          );
        })}
      </View>

      {/* As in the tour step: clear of the home indicator, not just of the
          screen edge. */}
      <View style={{ marginTop: "auto", gap: space.sm, paddingBottom: insets.bottom }}>
        <PrimaryButton
          // Whatever is being previewed is the answer, including the default
          // nobody touched: there is no way out of here without having decided.
          label="Start planning"
          onPress={() => setAppearance(value)}
        />
      </View>
    </View>
  );
}
