import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  getEnumValues,
  getMax,
  getMaxDate,
  getMaxLength,
  getMin,
  getMinDate,
  getMinLength,
  getSchemaForPath,
  getStep,
  OptionalEnum,
  optionalNumber,
} from "@/lib/utils";

// The form controls derive their HTML constraints from the field's Zod schema
// through these helpers. They read Zod's own structure, which changed between
// v3 and v4 — these tests pin what they return on Zod 4.

describe("form schema helpers (zod 4)", () => {
  it("reads string lengths through optional, nullable and default", () => {
    const name = z.string().min(3).max(40);
    for (const schema of [name, name.optional(), name.nullable(), name.default("abc")]) {
      expect(getMinLength(schema)).toBe(3);
      expect(getMaxLength(schema)).toBe(40);
    }
    expect(getMaxLength(z.string())).toBeUndefined();
    expect(getMaxLength(z.number().max(4))).toBeUndefined();
  });

  it("reads explicit number bounds and step, not the safe-integer range of .int()", () => {
    const n = z.number().int().min(2).max(9).multipleOf(0.5);
    expect(getMin(n)).toBe(2);
    expect(getMax(n)).toBe(9);
    expect(getStep(n)).toBe(0.5);

    const int = z.number().int();
    expect(getMin(int)).toBeUndefined();
    expect(getMax(int)).toBeUndefined();
    expect(getStep(int)).toBeUndefined();
  });

  it("sees through z.preprocess", () => {
    const n = optionalNumber(1, 10);
    expect(getMin(n)).toBe(1);
    expect(getMax(n)).toBe(10);
    expect(getEnumValues(OptionalEnum(["a", "b"] as const))).toEqual(["a", "b"]);
  });

  it("lists enum options", () => {
    expect(getEnumValues(z.enum(["x", "y"]).optional())).toEqual(["x", "y"]);
    expect(getEnumValues(z.string())).toBeUndefined();
  });

  it("reads date bounds", () => {
    const from = new Date("2020-01-01T00:00:00Z");
    const to = new Date("2030-01-01T00:00:00Z");
    const d = z.date().min(from).max(to).optional();
    expect(getMinDate(d)?.toISOString()).toBe(from.toISOString());
    expect(getMaxDate(d)?.toISOString()).toBe(to.toISOString());
    expect(getMinDate(z.date())).toBeUndefined();
  });

  it("finds a field by path through objects and arrays", () => {
    const root = z.object({ degree: z.array(z.object({ degree_type: z.enum(["bsc", "msc"]) })) });
    expect(getEnumValues(getSchemaForPath(root, "degree[0].degree_type")!)).toEqual(["bsc", "msc"]);
    expect(getSchemaForPath(root, "missing.path")).toBeUndefined();
  });

  it("keeps .refine() on the object, so a refined form schema still has a shape", () => {
    const form = z.object({ a: z.string().max(5) }).refine((v) => v.a !== "x");
    expect(form).toBeInstanceOf(z.ZodObject);
    expect(getMaxLength(form.shape.a)).toBe(5);
  });
});
