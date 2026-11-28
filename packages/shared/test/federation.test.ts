import { describe, expect, it } from "vitest";

import {
  dedupeExternal,
  holderMatchClass,
  holdingKey,
  kagEntityFor,
  presentExternal,
  rankByMatchClass,
  type ExternalHolding,
} from "../src/index.js";

const holding = (over: Partial<ExternalHolding> = {}): ExternalHolding => ({
  holderName: "Asha Verma",
  fatherOrHusbandName: null,
  companyName: "Example Industries Limited",
  folioOrClientId: "EX-0001",
  isin: null,
  state: "MAHARASHTRA",
  city: "Pune",
  country: "INDIA",
  address: "1 Example Road",
  shares: 100,
  amountPaise: 25_000,
  financialYear: "2015-16",
  sourceRecordId: null,
  ...over,
});

const provenance = { source: "nseinfo" as const, fetchedAt: "2026-11-28T00:00:00.000Z", cached: false };

describe("holdingKey", () => {
  it("is the same for one holding however each source spells it", () => {
    expect(holdingKey("Example Industries Ltd.", "ex 0001", "Mrs. asha  verma")).toBe(
      holdingKey("EXAMPLE INDUSTRIES LIMITED", "EX-0001", "ASHA VERMA"),
    );
    expect(holdingKey("Example Industries", "EX-0002", "Asha Verma")).not.toBe(
      holdingKey("Example Industries", "EX-0001", "Asha Verma"),
    );
  });
});

describe("dedupeExternal", () => {
  it("drops holdings our records already list, and repeats within the answer", () => {
    const known = new Set([holdingKey("Example Industries", "EX0001", "ASHA VERMA")]);
    const other = holding({ folioOrClientId: "EX-0009" });
    expect(dedupeExternal([holding(), other, { ...other }], known)).toEqual([other]);
  });

  it("keeps company-less holdings unless they repeat one source record", () => {
    const a = holding({ companyName: null, folioOrClientId: null, sourceRecordId: "1" });
    const b = holding({ companyName: null, folioOrClientId: null, sourceRecordId: "2" });
    expect(dedupeExternal([a, { ...a }, b], new Set())).toEqual([a, b]);
  });
});

describe("holderMatchClass and ranking", () => {
  it("grades whole-word matches", () => {
    expect(holderMatchClass("ASHA KUMARI VERMA", ["Asha", "Verma"])).toBe("exact");
    expect(holderMatchClass("ASHA KUMARI VERMA", ["Asha"])).toBe("partial");
    expect(holderMatchClass("ASHU VERMA", ["Asha", "Verma"])).toBe("variant");
    expect(holderMatchClass("ASHA VERMA", [])).toBe("variant");
  });

  it("puts exact matches first and keeps the order within a class", () => {
    const rows = [
      { id: "a", matchClass: "variant" as const },
      { id: "b", matchClass: "exact" as const },
      { id: "c", matchClass: "partial" as const },
      { id: "d", matchClass: "exact" as const },
    ];
    expect(rankByMatchClass(rows).map((r) => r.id)).toEqual(["b", "d", "c", "a"]);
  });
});

describe("presentExternal", () => {
  it("masks the company and folio and hides amounts from the public", () => {
    const r = presentExternal(holding(), "public", provenance, ["Asha", "Verma"], "x1");
    expect(r.companyName).not.toBe("Example Industries Limited");
    expect(r.folioOrClientId).not.toBe("EX-0001");
    expect(r.shares).toBeNull();
    expect(r.amountPaise).toBeNull();
    expect(r.matchClass).toBe("exact");
    expect(r.provenance).toEqual(provenance);
  });

  it("shows members the company and amounts with the folio still masked; staff everything", () => {
    const m = presentExternal(holding(), "member", provenance, ["Asha"], "x1");
    expect(m.companyName).toBe("Example Industries Limited");
    expect(m.shares).toBe(100);
    expect(m.folioOrClientId).not.toBe("EX-0001");
    const s = presentExternal(holding(), "staff", provenance, ["Asha"], "x1");
    expect(s.folioOrClientId).toBe("EX-0001");
  });

  it("keeps a missing company missing, and shows the address to staff only", () => {
    const h = holding({ companyName: null });
    expect(presentExternal(h, "public", provenance, [], "x").companyName).toBeNull();
    expect(presentExternal(h, "member", provenance, [], "x").address).toBeNull();
    expect(presentExternal(h, "staff", provenance, [], "x").address).toBe("1 Example Road");
  });

  it("keeps a missing folio missing", () => {
    expect(presentExternal(holding({ folioOrClientId: null }), "staff", provenance, [], "x").folioOrClientId).toBeNull();
  });
});

describe("kagEntityFor", () => {
  it("finds JK Lakshmi Cement by its ISIN, in any case", () => {
    expect(kagEntityFor([null, "ine786a01032"])?.legalName).toBe("JK Lakshmi Cement Limited");
    expect(kagEntityFor(["INE000000000"])).toBeNull();
  });
});
