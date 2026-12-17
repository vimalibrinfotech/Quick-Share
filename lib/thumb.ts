// A photo request carries a tiny picture of each of its first few photos, so the receiver sees
// what is coming before saying yes. No imports: tests load this file on its own.

// The longest data URL accepted, about 12 KB of image: enough for a 128-pixel square.
export const THUMB_CHARS = 16_000;
// Photos per request that get a thumbnail.
export const THUMBS_PER_REQUEST = 6;
const SIDE = 128;
// Larger photos are not read just to draw a thumbnail (the same limit as the file chips).
const MAX_SOURCE_BYTES = 30 * 1024 * 1024;
const THUMB_URL = /^data:image\/(?:jpeg|webp|png);base64,[A-Za-z0-9+/]+={0,2}$/;

// The thumbnail if it is a small JPEG, WebP or PNG data URL, otherwise nothing. SVG, HTML and
// every other type are refused, so what comes in can only ever be drawn as a picture.
export function validThumb(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length <= THUMB_CHARS &&
    THUMB_URL.test(value)
    ? value
    : undefined;
}

// A 128-pixel square thumbnail of a photo, cropped from the middle. Gives nothing, and never
// throws, when the file is too big, not a picture this browser can read, or SVG: the photo is
// then sent without one.
export async function makeThumb(file: File): Promise<string | undefined> {
  if (
    file.size > MAX_SOURCE_BYTES ||
    /svg/i.test(file.type) ||
    /\.svgz?$/i.test(file.name) ||
    typeof createImageBitmap !== "function"
  )
    return;
  try {
    const bitmap = await createImageBitmap(file);
    try {
      const side = Math.min(bitmap.width, bitmap.height);
      if (!side) return;
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = SIDE;
      const draw = canvas.getContext("2d");
      if (!draw) return;
      // JPEG has no transparency: put see-through PNGs on white.
      draw.fillStyle = "#fff";
      draw.fillRect(0, 0, SIDE, SIDE);
      draw.drawImage(
        bitmap,
        (bitmap.width - side) / 2,
        (bitmap.height - side) / 2,
        side,
        side,
        0,
        0,
        SIDE,
        SIDE,
      );
      for (const quality of [0.7, 0.5, 0.35]) {
        const url = validThumb(canvas.toDataURL("image/jpeg", quality));
        if (url) return url;
      }
    } finally {
      bitmap.close();
    }
  } catch {}
}
