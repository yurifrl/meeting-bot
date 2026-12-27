import { expect, test } from "bun:test";
import { aloneTimer } from "./alone.js";

test("an uninterrupted five minutes alone triggers departure by default", () => {
  const leave = aloneTimer({});
  expect(leave(false, 0)).toBe(false);
  expect(leave(false, 299_999)).toBe(false);
  expect(leave(false, 300_000)).toBe(true);
});

test("a returning participant or uncertain roster resets the whole interval", () => {
  for (const roster of [true, undefined, null, 0, "false"]) {
    const leave = aloneTimer({ FOLIO_MEET_ALONE_MINUTES: "0.5" });
    expect(leave(false, 100)).toBe(false);
    expect(leave(roster, 30_100)).toBe(false);
    expect(leave(false, 50_000)).toBe(false);
    expect(leave(false, 79_999)).toBe(false);
    expect(leave(false, 80_000)).toBe(true);
  }
});

test("invalid intervals fall back to five minutes", () => {
  for (const value of ["", "0", "-1", "NaN", "Infinity", "1441", "5 minutes"]) {
    const leave = aloneTimer({ FOLIO_MEET_ALONE_MINUTES: value });
    expect(leave(false, 0)).toBe(false);
    expect(leave(false, 299_999)).toBe(false);
    expect(leave(false, 300_000)).toBe(true);
  }
});

test("sessions track their own time up to the one-day limit", () => {
  const env = { FOLIO_MEET_ALONE_MINUTES: "1440" };
  const first = aloneTimer(env);
  const second = aloneTimer(env);
  expect(first(false, 0)).toBe(false);
  expect(first(false, 86_399_999)).toBe(false);
  expect(second(false, 86_399_999)).toBe(false);
  expect(first(false, 86_400_000)).toBe(true);
  expect(second(false, 86_400_000)).toBe(false);
});
