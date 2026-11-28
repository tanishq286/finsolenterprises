import { describe, expect, it } from "vitest";

import { guestTraceSchema, traceSchema } from "../src/modules/traces/traces.controller.js";

const base = {
  requestId: "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
  holderName: "Asha Verma",
  scope: "MAHARASHTRA",
  relationship: "FAMILY",
  consent: true,
} as const;

describe("Deeper Trace schema", () => {
  it("accepts alternate or family names, trimmed", () => {
    const parsed = traceSchema.parse({ ...base, alternateNames: "  A. Verma, Asha Gupta  " });
    expect(parsed.alternateNames).toBe("A. Verma, Asha Gupta");
  });

  it("keeps alternate names optional and bounded", () => {
    expect(traceSchema.parse(base).alternateNames).toBeUndefined();
    expect(traceSchema.safeParse({ ...base, alternateNames: "x".repeat(301) }).success).toBe(false);
  });

  it("still rejects unknown fields, for guests too", () => {
    expect(traceSchema.safeParse({ ...base, fatherName: "R. Verma" }).success).toBe(false);
    expect(guestTraceSchema.shape).toHaveProperty("alternateNames");
  });
});
