import { describe, expect, it } from "vitest";
import { ALL_INDIA, holdingKey, presentExternal, type ExternalHolding } from "@finsol/shared";

import { TtlCache } from "../src/common/ttl-cache.js";
import { loadEnv } from "../src/config/env.js";
import { adaptNseInfoAnswer } from "../src/modules/search/federation/nseinfo.adapter.js";
import {
  NseInfoProvider,
  nseinfoBase,
  nseinfoQuery,
  type ExternalAnswer,
  type ExternalQuery,
  type NseInfoConfig,
} from "../src/modules/search/federation/nseinfo.provider.js";
import { FederatedSearchService } from "../src/modules/search/federation/federated-search.service.js";

/** Fictional holders only: these tests never touch real records. */
const HOLDING: ExternalHolding = {
  holderName: "ASHA TESTHOLDER",
  fatherOrHusbandName: "RAVI TESTHOLDER",
  companyName: "Example Cement Limited",
  folioOrClientId: "EX0001234",
  isin: null,
  state: "MAHARASHTRA",
  city: "PUNE",
  country: "INDIA",
  address: "1 EXAMPLE ROAD PUNE",
  shares: 100,
  amountPaise: 125_050,
  financialYear: "2015-16",
  sourceRecordId: "r1",
};

describe("TtlCache", () => {
  it("expires entries after the ttl", () => {
    let t = 1_000;
    const c = new TtlCache<number>(100, 10, () => t);
    c.set("a", 1);
    expect(c.get("a")).toBe(1);
    t += 99;
    expect(c.get("a")).toBe(1);
    t += 1;
    expect(c.get("a")).toBeUndefined();
    expect(c.size).toBe(0);
  });

  it("evicts the oldest write when full", () => {
    const c = new TtlCache<number>(60_000, 2);
    c.set("a", 1);
    c.set("b", 2);
    c.set("a", 3); // rewriting makes "a" the newest
    c.set("c", 4);
    expect(c.get("b")).toBeUndefined();
    expect(c.get("a")).toBe(3);
    expect(c.get("c")).toBe(4);
    expect(c.size).toBe(2);
  });

  it("stores nothing when the ttl is zero", () => {
    const c = new TtlCache<number>(0);
    c.set("a", 1);
    expect(c.get("a")).toBeUndefined();
    expect(c.size).toBe(0);
  });
});

/** One nseinfo /v1/search record, as documented (fictional values). */
const ROW = {
  id: 3025004,
  first_name: "ASHA",
  middle_name: "KUMARI",
  last_name: "TESTHOLDER",
  father_husband_name: "RAVI  TESTHOLDER",
  recovery_values: 96014,
  address: "1 EXAMPLE ROAD",
  country: "INDIA",
  state: "MAHARASHTRA",
  city: "PUNE",
};
const answerOf = (results: unknown[]) => ({ query: "asha", limit: 10, offset: 0, count: results.length, results });

describe("adaptNseInfoAnswer", () => {
  it("maps the documented fields; nseinfo names no company, folio or shares", () => {
    expect(adaptNseInfoAnswer(answerOf([ROW])).holdings).toEqual([
      {
        holderName: "ASHA KUMARI TESTHOLDER",
        fatherOrHusbandName: "RAVI TESTHOLDER",
        companyName: null,
        folioOrClientId: null,
        isin: null,
        state: "MAHARASHTRA",
        city: "PUNE",
        country: "INDIA",
        address: "1 EXAMPLE ROAD",
        shares: null,
        amountPaise: 9_601_400,
        financialYear: null,
        sourceRecordId: "3025004",
      },
    ]);
  });

  it("joins whichever name parts are present and keeps missing fields null", () => {
    const [h] = adaptNseInfoAnswer(
      answerOf([{ id: 7, first_name: "ASHA", middle_name: "DHAE", last_name: null, father_husband_name: null, recovery_values: "1,250.50", state: "OUT OF INDIA", country: "SAUDI ARABIA", city: null }]),
    ).holdings;
    expect(h).toMatchObject({ holderName: "ASHA DHAE", fatherOrHusbandName: null, city: null, amountPaise: 125_050, country: "SAUDI ARABIA" });
  });

  it("drops and counts records with no name, and non-objects; never guesses amounts or ids", () => {
    const out = adaptNseInfoAnswer(
      answerOf([ROW, { id: 2, first_name: null, last_name: " " }, "a string", null, { ...ROW, id: "x1", recovery_values: -5 }]),
    );
    expect(out.holdings).toHaveLength(2);
    expect(out.dropped).toBe(3);
    expect(out.holdings[1]).toMatchObject({ amountPaise: null, sourceRecordId: null });
  });

  it("throws when there is no result array", () => {
    expect(() => adaptNseInfoAnswer({ message: "ok" })).toThrow(/^answer has no result array$/);
    expect(() => adaptNseInfoAnswer([ROW])).toThrow(/^answer has no result array$/);
    expect(() => adaptNseInfoAnswer("nope")).toThrow(/^answer has no result array$/);
  });
});

describe("nseinfo query and base URL", () => {
  it("sends the name with spaces collapsed, and skips names with fewer than 3 letters or digits", () => {
    expect(nseinfoQuery("  Asha   Testholder ")).toBe("Asha Testholder");
    expect(nseinfoQuery("A. B")).toBeNull();
    expect(nseinfoQuery("A-B-C")).toBe("A-B-C");
    expect(nseinfoQuery("x".repeat(101))).toBeNull();
  });

  it("drops a trailing /api and slashes from the base URL", () => {
    for (const u of ["https://nseinfo.example/api", "https://nseinfo.example/api/", "https://nseinfo.example/", "https://nseinfo.example"])
      expect(nseinfoBase(u)).toBe("https://nseinfo.example");
  });
});

const CONFIG: NseInfoConfig = {
  baseUrl: "https://source.example.test/api/",
  apiKey: "sk_test_secret",
  limit: 10,
  timeoutMs: 2_000,
  retries: 2,
  cacheTtlMs: 60_000,
};

type Call = { url: string; init: RequestInit };

/** A fetch that answers from a script, one entry per call, and records each call. */
function scriptedFetch(script: Array<() => Response | Promise<Response>>) {
  const calls: Call[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const step = script[Math.min(calls.length - 1, script.length - 1)]!;
    return step();
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const ok = (body: unknown) => () => new Response(JSON.stringify(body), { status: 200 });
const Q: ExternalQuery = { name: "Asha Testholder", state: "MAHARASHTRA" };
const OK = ok(answerOf([ROW]));

describe("NseInfoProvider", () => {
  it("is disabled without both a base URL and a key, and never calls out", async () => {
    const { fn, calls } = scriptedFetch([OK]);
    for (const cfg of [{ ...CONFIG, apiKey: null }, { ...CONFIG, baseUrl: null }]) {
      const p = new NseInfoProvider(cfg, fn);
      const a = await p.search(Q);
      expect(a.status.status).toBe("disabled");
      expect(a.holdings).toEqual([]);
      expect(a.fetchedAt).toBeNull();
    }
    expect(calls).toHaveLength(0);
  });

  it("calls GET /v1/search with only the name in q, the key only in X-API-Key", async () => {
    const { fn, calls } = scriptedFetch([OK]);
    const a = await new NseInfoProvider(CONFIG, fn).search(Q);
    expect(a.status).toMatchObject({ source: "nseinfo", status: "ok", count: 1 });
    expect(a.holdings[0]).toMatchObject({ holderName: "ASHA KUMARI TESTHOLDER", companyName: null });
    expect(a.fetchedAt).not.toBeNull();
    const url = new URL(calls[0]!.url);
    expect(url.origin + url.pathname).toBe("https://source.example.test/v1/search");
    expect([...url.searchParams.keys()].sort()).toEqual(["limit", "q", "state"]);
    expect(url.searchParams.get("q")).toBe("Asha Testholder");
    expect(url.searchParams.get("state")).toBe("MAHARASHTRA");
    expect(url.searchParams.get("limit")).toBe("10");
    expect(calls[0]!.url).not.toContain("sk_test_secret");
    expect(calls[0]!.init.method).toBe("GET");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers["X-API-Key"]).toBe("sk_test_secret");
    expect(headers).not.toHaveProperty("Authorization");
  });

  it("sends a state by name, omits it for All India, and caps the limit at 20", async () => {
    const { fn, calls } = scriptedFetch([OK]);
    const p = new NseInfoProvider({ ...CONFIG, limit: 50 }, fn);
    await p.search({ name: "Asha Testholder", state: "ANDHRA_PRADESH" });
    await p.search({ name: "Asha Testholder", state: null });
    const [first, second] = calls.map((c) => new URL(c.url).searchParams);
    expect(first!.get("state")).toBe("ANDHRA PRADESH");
    expect(first!.get("limit")).toBe("20");
    expect(second!.has("state")).toBe(false);
  });

  it("does not call nseinfo for a name with fewer than 3 letters or digits", async () => {
    const { fn, calls } = scriptedFetch([OK]);
    const a = await new NseInfoProvider(CONFIG, fn).search({ name: "A. B", state: null });
    expect(calls).toHaveLength(0);
    expect(a).toMatchObject({ status: { status: "ok", count: 0 }, holdings: [], fetchedAt: null });
  });

  it("answers a repeat query from the cache, whatever its case or spacing", async () => {
    const { fn, calls } = scriptedFetch([OK]);
    const p = new NseInfoProvider(CONFIG, fn);
    const first = await p.search(Q);
    const again = await p.search({ name: "  asha   TESTHOLDER ", state: "MAHARASHTRA" });
    expect(calls).toHaveLength(1);
    expect(again.status.cached).toBe(true);
    expect(again.fetchedAt).toBe(first.fetchedAt);
    expect(again.holdings).toEqual(first.holdings);
  });

  it("retries a 503 and a network error, then answers", async () => {
    const { fn, calls } = scriptedFetch([
      () => new Response("down", { status: 503 }),
      () => Promise.reject(new TypeError("socket hang up")),
      OK,
    ]);
    const a = await new NseInfoProvider(CONFIG, fn).search(Q);
    expect(calls).toHaveLength(3);
    expect(a.status.status).toBe("ok");
  });

  it("gives up at once when Retry-After would pass the deadline", async () => {
    const { fn, calls } = scriptedFetch([
      () => new Response("slow down", { status: 429, headers: { "retry-after": "30" } }),
      OK,
    ]);
    const started = Date.now();
    const a = await new NseInfoProvider(CONFIG, fn).search(Q);
    expect(calls).toHaveLength(1);
    expect(a.status.status).toBe("degraded");
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("does not retry a 4xx, and does not cache a failure", async () => {
    const { fn, calls } = scriptedFetch([() => new Response("no", { status: 401 }), OK]);
    const p = new NseInfoProvider(CONFIG, fn);
    expect((await p.search(Q)).status.status).toBe("degraded");
    expect(calls).toHaveLength(1);
    expect((await p.search(Q)).status.status).toBe("ok");
    expect(calls).toHaveLength(2);
  });

  it("marks the source degraded when it answers after the deadline", async () => {
    const hang = (async (_url: string, init: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      })) as unknown as typeof fetch;
    const started = Date.now();
    const a = await new NseInfoProvider({ ...CONFIG, timeoutMs: 80 }, hang).search(Q);
    expect(a.status.status).toBe("degraded");
    expect(a.holdings).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("treats non-JSON and shapeless answers as degraded", async () => {
    for (const body of ["<html>", JSON.stringify({ message: "ok" }), JSON.stringify([ROW])]) {
      const { fn } = scriptedFetch([() => new Response(body, { status: 200 })]);
      expect((await new NseInfoProvider(CONFIG, fn).search(Q)).status.status).toBe("degraded");
    }
  });
});

describe("presentExternal", () => {
  const prov = { source: "nseinfo" as const, fetchedAt: "2026-11-28T00:00:00.000Z", cached: false };

  it("masks company, folio and value for the public, folio only for members", () => {
    const pub = presentExternal(HOLDING, "public", prov, ["Asha"], "nseinfo:0");
    expect(pub.companyName).not.toBe(HOLDING.companyName);
    expect(pub.folioOrClientId).not.toBe(HOLDING.folioOrClientId);
    expect(pub.shares).toBeNull();
    expect(pub.amountPaise).toBeNull();
    expect(pub.matchClass).toBe("partial");

    const member = presentExternal(HOLDING, "member", prov, ["Asha", "Testholder"], "nseinfo:0");
    expect(member.companyName).toBe(HOLDING.companyName);
    expect(member.folioOrClientId).not.toBe(HOLDING.folioOrClientId);
    expect(member.shares).toBe(100);
    expect(member.matchClass).toBe("exact");

    expect(member.address).toBeNull();
    expect(pub.fatherOrHusbandName).toBe("RAVI TESTHOLDER");

    const staff = presentExternal(HOLDING, "staff", prov, ["Asho"], "nseinfo:0");
    expect(staff.folioOrClientId).toBe(HOLDING.folioOrClientId);
    expect(staff.address).toBe(HOLDING.address);
    expect(staff.matchClass).toBe("variant");
    expect(staff.provenance).toEqual(prov);
  });
});

describe("FederatedSearchService", () => {
  function build(
    ext: ExternalAnswer,
    access: "public" | "member" | "staff" = "public",
    parts: string[] = ["Asha"],
  ) {
    const asked: ExternalQuery[] = [];
    // Spelled differently from HOLDING on purpose: LTD vs Limited, folio case, name case.
    const known = new Set([holdingKey("EXAMPLE CEMENT LTD", "ex0001234", "Asha Testholder")]);
    const local = {
      searchLocal: async () => ({
        response: { access, tookMs: 4, total: 1, results: [{ id: "local-1" }] },
        keys: known,
        parts,
      }),
    };
    const provider = {
      id: "nseinfo" as const,
      search: async (q: ExternalQuery) => {
        asked.push(q);
        return ext;
      },
    };
    return { svc: new FederatedSearchService(local as never, provider), asked };
  }

  const answer = (holdings: ExternalHolding[]): ExternalAnswer => ({
    status: { source: "nseinfo", status: "ok", tookMs: 12, count: holdings.length },
    holdings,
    fetchedAt: "2026-11-28T00:00:00.000Z",
  });

  it("drops holdings we already list, masks the rest and reports both sources", async () => {
    const fresh = { ...HOLDING, folioOrClientId: "EX0009999", sourceRecordId: "r2" };
    const { svc, asked } = build(answer([HOLDING, fresh, fresh]));
    const res = await svc.search({ fullName: "Asha", state: ALL_INDIA, company: "Example Cement" }, {});
    expect(asked[0]).toEqual({ name: "Asha", state: null });
    expect(res.results).toEqual([{ id: "local-1" }]);
    expect(res.external).toHaveLength(1);
    expect(res.external![0]!.companyName).not.toBe(HOLDING.companyName);
    expect(res.external![0]!.shares).toBeNull();
    expect(res.external![0]!.provenance).toMatchObject({ source: "nseinfo", cached: false });
    expect(res.sources).toEqual([
      { source: "local-iepf", status: "ok", tookMs: 4, count: 1 },
      { source: "nseinfo", status: "ok", tookMs: 12, count: 1 },
    ]);
  });

  it("joins name parts and keeps a state, and still answers when the source is degraded", async () => {
    const { svc, asked } = build({
      status: { source: "nseinfo", status: "degraded", tookMs: 2_500, count: 0 },
      holdings: [],
      fetchedAt: null,
    });
    const res = await svc.search(
      { firstName: "Asha", lastName: "Testholder", state: "MAHARASHTRA" } as never,
      {},
    );
    expect(asked[0]).toEqual({ name: "Asha Testholder", state: "MAHARASHTRA" });
    expect(res.total).toBe(1);
    expect(res.external).toEqual([]);
    expect(res.sources![1]).toMatchObject({ status: "degraded", count: 0 });
  });

  it("ranks exact matches before variants and shows staff the folio", async () => {
    const partial = { ...HOLDING, holderName: "ASHA OTHERNAME", folioOrClientId: "EX1" };
    const exact = { ...HOLDING, holderName: "ASHA TESTHOLDER", folioOrClientId: "EX2" };
    const { svc } = build(answer([partial, exact]), "staff", ["Asha", "Testholder"]);
    const res = await svc.search({ fullName: "Asha Testholder", state: ALL_INDIA }, {});
    expect(res.external!.map((r) => [r.folioOrClientId, r.matchClass])).toEqual([
      ["EX2", "exact"],
      ["EX1", "variant"],
    ]);
  });

  it("keeps company-less records, collapsing only repeats of one source record", async () => {
    const none = { ...HOLDING, companyName: null, folioOrClientId: null, sourceRecordId: "3025004" };
    const other = { ...none, sourceRecordId: "3025005" };
    const { svc } = build(answer([none, { ...none }, other]), "member");
    const res = await svc.search({ fullName: "Asha", state: ALL_INDIA }, {});
    expect(res.external!.map((r) => r.companyName)).toEqual([null, null]);
    expect(res.external![0]!.amountPaise).toBe(HOLDING.amountPaise);
  });
});

describe("malformed nseinfo settings", () => {
  const JWT = "j".repeat(40);
  const prod = (extra: Record<string, string>) =>
    loadEnv({ NODE_ENV: "production", JWT_SECRET: JWT, NSEINFO_API_KEY: "sk_test_secret", ...extra });

  it("switches nseinfo off instead of stopping the API", async () => {
    for (const bad of ["nseinfo.me/api", '"https://nseinfo.example/api"', "ftp://nseinfo.example"]) {
      const env = prod({ NSEINFO_API_BASE_URL: bad });
      expect(env.NSEINFO_CONFIG_ERRORS).toEqual(["NSEINFO_API_BASE_URL"]);
      expect(env.NSEINFO_API_BASE_URL).toBeUndefined();
      expect(env.NSEINFO_API_KEY).toBeUndefined();
      const provider = NseInfoProvider.fromEnv(env);
      expect(provider.enabled).toBe(false);
      const answer = await provider.search({ name: "Asha Testholder" });
      expect(answer.status.status).toBe("disabled");
    }
  });

  it("names the bad variables without their values, and keeps the other settings", () => {
    const env = prod({ NSEINFO_API_BASE_URL: "https://nseinfo.example/api", NSEINFO_TIMEOUT_MS: "fast", NSEINFO_LIMIT: "sk_live_leak" });
    expect(env.NSEINFO_CONFIG_ERRORS).toEqual(["NSEINFO_LIMIT", "NSEINFO_TIMEOUT_MS"]);
    expect(JSON.stringify(env.NSEINFO_CONFIG_ERRORS)).not.toContain("sk_live_leak");
    expect(env.NSEINFO_TIMEOUT_MS).toBe(2500);
    expect(env.NSEINFO_LIMIT).toBe(10);
    expect(env.JWT_SECRET).toBe(JWT);
  });

  it("keeps a valid configuration on, capping NSEINFO_LIMIT at 20", () => {
    const env = prod({ NSEINFO_API_BASE_URL: "https://nseinfo.example/api", NSEINFO_LIMIT: "50" });
    expect(env.NSEINFO_CONFIG_ERRORS).toEqual([]);
    expect(env.NSEINFO_LIMIT).toBe(20);
    expect(NseInfoProvider.fromEnv(env).enabled).toBe(true);
  });
});
