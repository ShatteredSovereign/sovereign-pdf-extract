/**
 * Registers the bundled DejaVu Sans Bold test font under a fixed family name.
 *
 * Synthetic raster fixtures (scanned receipts, PNG inputs) must render with the
 * same glyphs on Linux, macOS and Windows. Asking for a generic family such as
 * "sans-serif" lets each OS pick a different font, and Tesseract then reads the
 * same digits differently (Windows read "145.00" as "143.00"). The font is
 * DejaVu Sans Bold, redistributed under the Bitstream Vera license; see
 * LICENSE-DejaVu.txt next to it.
 */
import { GlobalFonts } from "@napi-rs/canvas";
import { fileURLToPath } from "node:url";

/** Font family name to use in canvas `font` strings for synthetic fixtures. */
export const TEST_FONT_FAMILY = "SovereignTestSans";

const registered = GlobalFonts.registerFromPath(
  fileURLToPath(new URL("./DejaVuSans-Bold.ttf", import.meta.url)),
  TEST_FONT_FAMILY,
);
if (registered === null) {
  throw new Error("Could not register the bundled DejaVu Sans Bold test font.");
}
