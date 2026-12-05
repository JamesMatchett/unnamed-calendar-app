import Constants, { ExecutionEnvironment } from "expo-constants";
import { PICTURE_MAX_EDGE, PICTURE_QUALITY } from "@calder/core";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import * as ImagePicker from "expo-image-picker";
import { Alert, Linking, Platform } from "react-native";

/**
 * Pick a cover image, permissions and all.
 *
 * Shared rather than written per screen: the create form and the calendar
 * settings both need it, and the interesting part is not the picker call but
 * everything around a refusal. Two copies of that drift, which is how one screen
 * ends up explaining itself and the other silently doing nothing.
 *
 * Returns the URI of a copy shrunk for sending, or null if nothing was picked.
 * The URI is a file on this phone. For a calendar's cover the sync uploads it
 * and swaps it for a reference (§3.4); until then the local row holds it, so
 * the picture shows at once and offline.
 */
export async function pickCoverImage(): Promise<string | null> {
  // iOS shows its permission sheet exactly ONCE. After a Deny, every later
  // request resolves as denied with nothing appearing on screen, so asking again
  // gives a button that visibly does nothing. Reading the current state first
  // tells us which case we are in.
  const existing = await ImagePicker.getMediaLibraryPermissionsAsync();
  const permission = existing.canAskAgain
    ? await ImagePicker.requestMediaLibraryPermissionsAsync()
    : existing;

  if (!permission.granted) {
    if (!permission.canAskAgain) explainRefusal();
    // Otherwise the system sheet was just dismissed, and someone who tapped Deny
    // a second ago does not need a dialogue arguing with the choice they made.
    return null;
  }

  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ["images"],
    allowsEditing: true,
    aspect: [2, 1],
    quality: 0.8,
  });

  if (result.canceled) return null;
  const asset = result.assets?.[0];
  if (asset === undefined) return null;
  return shrink(asset.uri, asset.width, asset.height);
}

/**
 * A picture no bigger than it needs to be, as a JPEG.
 *
 * A phone camera's photograph is twelve megapixels and several megabytes, and
 * a cover is drawn a few hundred points wide. Sent as taken, it would cost the
 * sender's data and every member's, each time, to show detail no screen here
 * can draw. PICTURE_MAX_EDGE on the long side is sharp on a tablet and comes
 * out at a few hundred kilobytes.
 *
 * Always saved again, even when it is already small enough, so that what is
 * sent is always a JPEG whatever was picked: a HEIC is something half the
 * phones that might join a calendar cannot open.
 *
 * If shrinking fails the picture as picked is returned. It still shows on
 * this phone, and the server's size limit is the backstop for the upload.
 */
async function shrink(uri: string, width: number, height: number): Promise<string> {
  try {
    const context = ImageManipulator.manipulate(uri);
    // Only ever down. Resizing by the long side keeps the shape.
    if (Math.max(width, height) > PICTURE_MAX_EDGE) {
      context.resize(width >= height ? { width: PICTURE_MAX_EDGE } : { height: PICTURE_MAX_EDGE });
    }
    const rendered = await context.renderAsync();
    const saved = await rendered.saveAsync({ compress: PICTURE_QUALITY, format: SaveFormat.JPEG });
    return saved.uri;
  } catch (cause) {
    if (__DEV__) console.warn("[pictures] could not shrink the picture", cause);
    return uri;
  }
}

/**
 * Linking.openSettings opens "app-settings:", which lands on the app's OWN page
 * in Settings. That is as deep as iOS allows: the only URLs that reach a
 * specific toggle are the private App-Prefs ones, which App Review rejects.
 *
 * Two caveats worth knowing when this looks like it is not working:
 *   - In Expo Go the photo permission belongs to EXPO GO, not to Cal&der, so the
 *     link goes to Expo Go's page. A dev build or TestFlight build shows Cal&der's.
 *   - The page only lists a Photos row once the app has actually asked, and only
 *     if NSPhotoLibraryUsageDescription is set. That string comes from the
 *     expo-image-picker config plugin in app.json.
 *
 * So the message names the exact path rather than leaving someone hunting.
 */
function explainRefusal(): void {
  Alert.alert("Photos access is off", directions(), [
    { text: "Not now", style: "cancel" },
    { text: "Open Settings", onPress: () => void Linking.openSettings() },
  ]);
}

/**
 * In Expo Go the permission belongs to EXPO GO, not to Cal&der: there is no Cal&der
 * entry in Settings to open, so iOS drops you at the top level. Saying "Cal&der's
 * own page" there would be a straightforward lie, and the person would hunt for
 * a row that does not exist. Development builds do not have this problem.
 */
const inExpoGo =
  Constants.executionEnvironment === ExecutionEnvironment.StoreClient;

function directions(): string {
  if (inExpoGo) {
    return "You're running in Expo Go, so the permission belongs to Expo Go rather than Cal&der. In Settings, go to Privacy & Security, then Photos, then Expo Go.";
  }

  return Platform.OS === "ios"
    ? "Settings will open on Cal&der's own page. Tap Photos, then choose Full Access or Limited Access."
    : "Settings will open on Cal&der's own page. Tap Permissions, then Photos and videos, and choose Allow.";
}
