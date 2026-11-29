import { describe, expect, it } from "vitest";
import { secAtKm, timeTick, timeTicks } from "./chart-x";

describe("time axis", () => {
  it("puts ticks on round minutes and hours", () => {
    expect(timeTicks(0, 2 * 3600 + 600)).toEqual([0, 1800, 3600, 5400, 7200]);
    expect(timeTicks(125, 700)).toEqual([240, 360, 480, 600]);
    expect(timeTicks(10, 10)).toEqual([10]);
  });
  it("reads as hours and minutes", () => {
    expect(timeTick(0)).toBe("0m");
    expect(timeTick(45 * 60)).toBe("45m");
    expect(timeTick(5400)).toBe("1h 30m");
    expect(timeTick(150)).toBe("2m 30s");
  });
  it("finds when the activity passed a distance", () => {
    const pts = [
      { km: 0, sec: 0 },
      { km: 1, sec: 100 },
      { km: 1, sec: 400 }, // a stop
      { km: 3, sec: 600 },
    ];
    expect(secAtKm(pts, 0.5)).toBe(50);
    expect(secAtKm(pts, 2)).toBe(500);
    expect(secAtKm(pts, 9)).toBe(600);
    expect(secAtKm(pts, -1)).toBe(0);
  });
});
