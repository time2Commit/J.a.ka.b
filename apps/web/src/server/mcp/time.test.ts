import { describe, expect, it } from "vitest";
import { inRange, parseLocal, parseRange, spanOut, toLocal } from "./time";

const ROME = "Europe/Rome";
const utc = (value: string, zone = ROME) => parseLocal(value, zone)?.instant.toISOString();

describe("parseLocal", () => {
  it("reads times of the workspace time zone, on both sides of the clock change", () => {
    expect(utc("2027-01-15T09:30")).toBe("2027-01-15T08:30:00.000Z");
    expect(utc("2027-07-15T09:30")).toBe("2027-07-15T07:30:00.000Z");
    expect(utc("2027-01-15")).toBe("2027-01-14T23:00:00.000Z");
    expect(utc("2027-01-15T09:30", "America/New_York")).toBe("2027-01-15T14:30:00.000Z");
    // Clocks go forward at 02:00 on 28 March 2027: midnight and the afternoon keep their offset.
    expect(utc("2027-03-28")).toBe("2027-03-27T23:00:00.000Z");
    expect(utc("2027-03-28T15:00")).toBe("2027-03-28T13:00:00.000Z");
  });

  it("refuses what is not a date, or not on the calendar", () => {
    for (const bad of [
      "",
      "tomorrow",
      "2027-02-30",
      "2027-13-01",
      "2027-01-15T25:00",
      "15/01/27",
    ]) {
      expect(parseLocal(bad, ROME), bad).toBeNull();
    }
  });
});

describe("ranges", () => {
  const range = parseRange("2027-01-10", "2027-01-12", ROME)!;

  it("include the end day, and refuse an end before the start", () => {
    expect(range.from.toISOString()).toBe("2027-01-09T23:00:00.000Z");
    expect(range.to.toISOString()).toBe("2027-01-12T23:00:00.000Z");
    expect([range.fromDate, range.endDate]).toEqual(["2027-01-10", "2027-01-13"]);
    expect(parseRange("2027-01-12", "2027-01-10", ROME)).toBeNull();
    expect(parseRange("2027-01-12", "9999-12-31", ROME)).toBeNull();
    expect(parseRange("2027-01-10T10:00", "2027-01-10T10:00", ROME)).toBeNull();
  });

  it("compare all-day entries by day and timed ones by instant", () => {
    const day = (first: string, after: string) => ({
      start: `${first}T00:00:00.000Z`,
      end: `${after}T00:00:00.000Z`,
      allDay: true,
    });
    expect(inRange(day("2027-01-12", "2027-01-13"), range)).toBe(true);
    expect(inRange(day("2027-01-13", "2027-01-14"), range)).toBe(false);
    expect(inRange(day("2027-01-09", "2027-01-10"), range)).toBe(false);
    const timed = (start: string, end: string) => ({ start, end, allDay: false });
    expect(inRange(timed("2027-01-09T23:30:00.000Z", "2027-01-10T00:00:00.000Z"), range)).toBe(
      true,
    );
    expect(inRange(timed("2027-01-12T23:00:00.000Z", "2027-01-13T00:00:00.000Z"), range)).toBe(
      false,
    );
  });

  it("show all-day entries up to their last day and timed ones in local time", () => {
    expect(
      spanOut(
        { start: "2027-01-10T00:00:00.000Z", end: "2027-01-12T00:00:00.000Z", allDay: true },
        ROME,
      ),
    ).toEqual({ allDay: true, start: "2027-01-10", end: "2027-01-11" });
    expect(toLocal(new Date("2027-07-01T22:30:00Z"), ROME)).toBe("2027-07-02T00:30");
  });
});
