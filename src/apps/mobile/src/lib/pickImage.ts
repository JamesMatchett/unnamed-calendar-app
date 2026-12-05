import { PICTURE_MAX_EDGE, PICTURE_QUALITY } from "@calder/core";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import * as ImagePicker from "expo-image-picker";
import { Alert } from "react-native";

/**
 * Pick a cover image.
 *
 * Shared rather than written per screen: the create form, the calendar
 * settings, the event forms and the profile all need it.
 *
 * NO PERMISSION IS ASKED FOR, because none is needed. The system's picker runs
 * outside the app and hands over only the one picture the person chose, so the
 * app never sees the library. Asking anyway put a permission sheet in front of
 * the picker, and for someone who had chosen "limited access" it put a "select
 * more photos" prompt there too.
 *
 * NO CROP STEP. `allowsEditing` is what gave one, and it makes the picker
 * library fall back to the system's old picker, which is slow to open on a
 * phone with a real photo library. Without it the current picker is used. A
 * cover is drawn filling its box and cut to the middle, so a picture of any
 * shape works; what is lost is choosing which part shows.
 *
 * Returns the URI of a copy shrunk for sending, or null if nothing was picked.
 * The URI is a file on this phone. For a calendar's cover the sync uploads it
 * and swaps it for a reference (§3.4); until then the local row holds it, so
 * the picture shows at once and offline.
 */
export async function pickCoverImage(): Promise<string | null> {
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ["images"],
    // These two together make the picker hand over the file as it is stored,
    // with no decoding and re-saving of its own. shrink() does that once,
    // below; doing it here as well was the same work twice.
    quality: 1,
    preferredAssetRepresentationMode:
      ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Current,
  });

  if (result.canceled) return null;
  const asset = result.assets?.[0];
  if (asset === undefined) return null;

  const shrunk = await shrink(asset.uri, asset.width, asset.height);
  if (shrunk === null) {
    Alert.alert("That picture can't be used", "Try a different one.");
  }
  return shrunk;
}

/**
 * A picture no bigger than it needs to be, as a JPEG. Null if it cannot be
 * made into one.
 *
 * A phone camera's photograph is twelve megapixels and several megabytes, and
 * a cover is drawn a few hundred points wide. Sent as taken, it would cost the
 * sender's data and every member's, each time, to show detail no screen here
 * can draw. PICTURE_MAX_EDGE on the long side is sharp on a tablet and comes
 * out at a few hundred kilobytes.
 *
 * Always saved again, even when it is already small enough, for two reasons.
 * What is sent is always a JPEG whatever was picked: a HEIC is something half
 * the phones that might join a calendar cannot open. And the saved copy is
 * drawn afresh, so it carries none of what the camera wrote into the original
 * file, above all where the photograph was taken.
 *
 * That second reason is why a failure gives null and not the picture as
 * picked: the original is the one file here that may say where somebody lives.
 */
async function shrink(uri: string, width: number, height: number): Promise<string | null> {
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
    return null;
  }
}
