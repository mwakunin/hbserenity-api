/**
 * Whether a host's colour can be read where their site uses it.
 *
 * The site puts white text on it, for buttons, and uses it as text on its own
 * pale backgrounds. One rule covers both: against the darkest of those
 * backgrounds, which is harder than white, it needs the 4.5:1 that WCAG asks of
 * ordinary text.
 */

/** `--surface-container` in the web app: the darkest ground this text is put on. */
const DARKEST_BACKGROUND = "#eceef2";
const READABLE = 4.5;

/** Relative luminance, as WCAG 2 defines it. Takes `#rrggbb`. */
function luminance(hex: string): number {
  const [red, green, blue] = [1, 3, 5].map((start) => {
    const channel = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });

  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

export function contrast(one: string, other: string): number {
  const [dark, light] = [luminance(one), luminance(other)].sort((a, b) => a - b);
  return (light + 0.05) / (dark + 0.05);
}

export function isReadableColour(hex: string): boolean {
  return contrast(hex, DARKEST_BACKGROUND) >= READABLE;
}
