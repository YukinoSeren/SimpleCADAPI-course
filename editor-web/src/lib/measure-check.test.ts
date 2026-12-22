import { expect, it } from "vitest";
import { checkDimension } from "./measure-check";

it.each([
  ["8.00", "0", true], ["7.80", "+0.20", false], ["7.90", "+0.10", true],
  ["8.10", "−0.10", true], ["7.8999", "+0.1001", false],
] as const)("checks 8.00 mm against %s ± 0.10 mm", (design, deviation, pass) => {
  expect(checkDimension(8, design, "0.10")).toEqual({ deviation, pass });
});

it("keeps digits beyond display precision, including scientific notation from the kernel", () => {
  expect(checkDimension(8.000001, "7.9", ".1")).toEqual({ deviation: "+0.100001", pass: false });
  expect(checkDimension(1e-7, "0", "0")).toEqual({ deviation: "+0.0000001", pass: false });
  expect(checkDimension(10, "10", "0")?.pass).toBe(true);
  expect(checkDimension(20, "20.01", "0.01")).toEqual({ deviation: "−0.01", pass: true });
  for (const bad of ["", "  ", ".", "NaN", "-0.1", "1.1.2", "0x11", "Infinity", "1e9999"]) {
    expect(checkDimension(8, bad, "0")).toBeNull();
    expect(checkDimension(8, "8", bad)).toBeNull();
  }
});
