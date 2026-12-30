import { describe, expect, it } from "vitest";

import { contrast, isReadableColour } from "./colour";

describe("a host's colour", () => {
  it("measures contrast as WCAG does", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#ffffff", "#ffffff")).toBe(1);
    // A pair with a published value, the same whichever comes first.
    expect(contrast("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
    expect(contrast("#ffffff", "#777777")).toBeCloseTo(4.48, 2);
  });

  it.each(["#001e40", "#7a2e1d", "#1f5c3f", "#000000"])("accepts %s", (colour) => {
    expect(isReadableColour(colour)).toBe(true);
  });

  it.each(["#ffffff", "#ffd400", "#ff7f50", "#777777"])("refuses %s, which text cannot be read on", (colour) => {
    expect(isReadableColour(colour)).toBe(false);
  });
});
