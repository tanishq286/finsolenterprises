import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RTA_DIRECTORY } from "@finsol/shared";

import { briefChecklist, briefCompany, CITATIONS, splitCompanies, type CompanyRow } from "../src/modules/brief/brief.rules.js";
import { digitTokens, validateSummary, writeSummary, type AskClaude } from "../src/modules/brief/brief-summary.js";
import { summaryFacts } from "../src/modules/brief/brief.service.js";
import { resolveSopDir, SopLibrary, SopRetriever, splitSections } from "../src/modules/brief/sop-retriever.js";

/** Fictional companies and identifiers only: these tests never touch real records. */
const FACTS = {
  claimType: "STANDARD_IEPF5",
  companies: [{ name: "Example Cement Limited", isin: "INE000X01011", nseSymbol: "EXCEM", bseCode: "999001" }],
  amount: "125000",
  citations: ["Companies Act, 2013, Section 124(5): unpaid dividend for seven years moves to the IEPF."],
};

describe("validateSummary", () => {
  it("accepts numbers and identifiers that are in the facts", () => {
    const text = "Example Cement Limited (INE000X01011, NSE EXCEM, BSE 999001) holds ₹1,25,000 under Section 124(5).";
    expect(validateSummary(text, FACTS)).toEqual({ ok: true });
  });

  it("reads rupee signs and digit-group commas alike", () => {
    expect(digitTokens("₹1,25,000 and 125000")).toEqual(["125000", "125000"]);
    expect(digitTokens("ine000x01011")).toEqual(["INE000X01011"]);
  });

  it("rejects an invented amount", () => {
    expect(validateSummary("The holder is owed ₹2,50,000.", FACTS)).toMatchObject({ ok: false });
  });

  it("rejects an invented ISIN or share count", () => {
    expect(validateSummary("Its old ISIN was INE000X01029.", FACTS).ok).toBe(false);
    expect(validateSummary("About 400 shares are due.", FACTS).ok).toBe(false);
  });

  it("rejects PAN shapes, emails and web addresses even if the facts had them", () => {
    const facts = { ...FACTS, note: "ABCDE1234F asha@example.test https://example.test" };
    expect(validateSummary("PAN ABCDE1234F is on file.", facts)).toEqual({ ok: false, reason: "PAN-shaped token" });
    expect(validateSummary("Write to asha@example.test.", facts)).toEqual({ ok: false, reason: "email or web address" });
    expect(validateSummary("See www.example.test for details.", facts).ok).toBe(false);
  });

  it("rejects spelled-out numbers not in the facts, allows ones that are", () => {
    expect(validateSummary("The holder has fifteen certificates.", FACTS).ok).toBe(false);
    expect(validateSummary("Dividends unpaid for seven years move to the IEPF.", FACTS)).toEqual({ ok: true });
    expect(validateSummary("One company is involved.", FACTS)).toEqual({ ok: true });
  });

  it("rejects empty and overlong text", () => {
    expect(validateSummary("   ", FACTS)).toEqual({ ok: false, reason: "empty summary" });
    expect(validateSummary("word ".repeat(400), FACTS)).toEqual({ ok: false, reason: "summary too long" });
  });
});

describe("writeSummary", () => {
  const reply =
    (text: string, stopReason: string | null = "end_turn"): AskClaude =>
    async () => ({ text, stopReason, model: "claude-opus-5-5" });

  it("is disabled without a key", async () => {
    expect(await writeSummary(FACTS, null)).toMatchObject({ status: "disabled", text: null });
  });

  it("sends the facts as JSON and returns a validated summary", async () => {
    let sent = "";
    const ask: AskClaude = async (_system, user) => {
      sent = user;
      return { text: "Example Cement Limited holds the claim.", stopReason: "end_turn", model: "claude-opus-5-5" };
    };
    const res = await writeSummary(FACTS, ask);
    expect(JSON.parse(sent)).toEqual(FACTS);
    expect(res).toEqual({ status: "ok", text: "Example Cement Limited holds the claim.", reason: null, model: "claude-opus-5-5" });
  });

  it("throws away a summary with an invented number, without returning its text", async () => {
    const res = await writeSummary(FACTS, reply("About 400 shares are due."));
    expect(res.status).toBe("rejected");
    expect(res.text).toBeNull();
    expect(res.reason).not.toContain("400");
  });

  it("reports refusals, cut-off answers and failures without throwing", async () => {
    expect((await writeSummary(FACTS, reply("", "refusal"))).status).toBe("refused");
    expect(await writeSummary(FACTS, reply("Example Cement", "max_tokens"))).toMatchObject({
      status: "rejected",
      reason: "summary was cut off",
    });
    const failing: AskClaude = async () => {
      throw new Error("socket hang up");
    };
    expect(await writeSummary(FACTS, failing)).toMatchObject({ status: "error", reason: "request failed" });
  });
});

describe("briefChecklist", () => {
  const ids = (cl: ReturnType<typeof briefChecklist>) => cl.notes.flatMap((n) => n.cites);

  it("always cites the IEPF transfer and claim clauses", () => {
    const cl = briefChecklist({ relationship: "SELF", certificateStatus: "AVAILABLE" });
    expect(cl.scenario).toBe("STANDARD_IEPF5");
    expect(ids(cl)).toEqual(expect.arrayContaining(["CA2013_S124_5", "CA2013_S124_6", "IEPF_R7"]));
    expect(cl.items.length).toBeGreaterThan(0);
    expect(cl.items.every((i) => i.label.length > 0)).toBe(true);
  });

  it("treats an heir's claim as a transmission", () => {
    const cl = briefChecklist({ relationship: "LEGAL_HEIR", certificateStatus: "AVAILABLE" });
    expect(cl.scenario).toBe("DECEASED_TRANSMISSION");
    expect(ids(cl)).toContain("SEBI_LOC_2022");
  });

  it("adds the Letter of Confirmation note for lost or partial certificates", () => {
    for (const certificateStatus of ["LOST", "PARTIAL"] as const) {
      const cl = briefChecklist({ relationship: "SELF", certificateStatus });
      expect(cl.notes.some((n) => n.text.includes("Letter of Confirmation"))).toBe(true);
    }
  });

  it("plans for certificates in hand when the status is unknown, and says to ask", () => {
    const unknown = briefChecklist({ relationship: "SELF", certificateStatus: "UNKNOWN" });
    const missing = briefChecklist({ relationship: "SELF" });
    const available = briefChecklist({ relationship: "SELF", certificateStatus: "AVAILABLE" });
    expect(unknown.items).toEqual(available.items);
    expect(missing.items).toEqual(available.items);
    expect(unknown.notes.some((n) => n.text.startsWith("Ask whether"))).toBe(true);
    expect(available.notes.some((n) => n.text.startsWith("Ask whether"))).toBe(false);
  });

  it("only cites clauses that exist", () => {
    for (const relationship of ["SELF", "FAMILY", "AUTHORISED_REPRESENTATIVE", "LEGAL_HEIR"] as const)
      for (const id of ids(briefChecklist({ relationship, certificateStatus: "LOST" }))) expect(CITATIONS[id]).toBeDefined();
  });
});

describe("splitCompanies", () => {
  it("splits on commas, semicolons, slashes and new lines, dropping repeats and fragments", () => {
    expect(splitCompanies("Example Cement, example  cement; Sample Mills/ X\nDemo Paper Ltd")).toEqual([
      "Example Cement",
      "Sample Mills",
      "Demo Paper Ltd",
    ]);
    expect(splitCompanies(undefined)).toEqual([]);
  });

  it("keeps at most ten names", () => {
    expect(splitCompanies(Array.from({ length: 15 }, (_, i) => `Company ${i}`).join(","))).toHaveLength(10);
  });
});

describe("briefCompany", () => {
  const row: CompanyRow = {
    id: "00000000-0000-4000-8000-000000000001",
    slug: "example-cement",
    name: "Example Cement Limited",
    isin: "INE000X01011",
    legacyIsins: [],
    tickerNse: "EXCEM",
    tickerBse: "999001",
    rtaName: "KFIN",
    rtaDisplayName: null,
    rtaWebsite: null,
    registers: [],
  };

  it("falls back to the registrar directory's website", () => {
    const c = briefCompany(row);
    expect(c.rta.website).toBe(RTA_DIRECTORY.KFIN.website);
    expect(c.rta.unknown).toBe(false);
    expect(c.identifiers).toMatchObject({ isin: "INE000X01011", nseSymbol: "EXCEM", bseCode: "999001" });
  });

  it("flags an unknown registrar, and uses a source register's registrar when there is one", () => {
    expect(briefCompany({ ...row, rtaName: "OTHER" }).rta.unknown).toBe(true);
    const withRegister = briefCompany({
      ...row,
      rtaName: "OTHER",
      registers: [
        { registrar: null, registrarBasis: null },
        { registrar: "Example Registrars", registrarBasis: "issuer page" },
      ],
    });
    expect(withRegister.rta.unknown).toBe(false);
    expect(withRegister.rta.register).toEqual({ registrar: "Example Registrars", basis: "issuer page" });
  });

  it("feeds the summary no database ids, slugs or typed text", () => {
    const company = { ...briefCompany(row), typed: "exmple cemnt", otherMatches: 0 };
    const facts = summaryFacts(
      briefChecklist({ relationship: "SELF" }),
      [CITATIONS.CA2013_S125],
      [company],
      2,
      [],
      { relationship: "SELF" },
    );
    const json = JSON.stringify(facts);
    expect(json).not.toContain(row.id);
    expect(json).not.toContain(row.slug);
    expect(json).not.toContain("exmple");
    expect(facts).toMatchObject({ certificateStatus: "NOT_GIVEN", companiesNamedButNotMatched: 2 });
  });
});

describe("SOP retriever", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sop-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("splits a file at its headings, filing the preamble under the file name", () => {
    const s = splitSections("intake.md", "Read first.\n# Lost certificates\nAsk for an indemnity.\n## Heirs ##\nTransmission.");
    expect(s.map((x) => x.heading)).toEqual(["intake", "Lost certificates", "Heirs"]);
  });

  it("ranks the section that shares the rarer words, heading words first", async () => {
    await writeFile(
      join(dir, "claims.md"),
      "# Lost certificates\nRequest a letter of confirmation from the registrar.\n# Heirs\nCollect the succession certificate for transmission.\n",
    );
    await writeFile(join(dir, "notes.txt"), "# Ignored\nNot markdown: transmission transmission.");
    const sop = await SopRetriever.load(dir);
    const hits = sop.search("transmission heirs", 3);
    expect(hits[0]).toMatchObject({ cite: "claims.md#Heirs", heading: "Heirs" });
    expect(hits.every((h) => h.cite.startsWith("claims.md#"))).toBe(true);
    expect(sop.search("dematerialisation", 3)).toEqual([]);
  });

  it("returns nothing for a missing folder, and its digest changes with the text", async () => {
    const none = await SopRetriever.load(join(dir, "missing"));
    expect(none.search("transmission")).toEqual([]);
    expect((await SopRetriever.load(null)).sections).toEqual([]);
    await writeFile(join(dir, "a.md"), "# One\nfirst text");
    const before = (await SopRetriever.load(dir)).digest;
    await writeFile(join(dir, "a.md"), "# One\nchanged text");
    expect((await SopRetriever.load(dir)).digest).not.toBe(before);
  });

  it("re-reads the folder after five minutes", async () => {
    let now = 0;
    const lib = new SopLibrary(dir, () => now);
    const first = await lib.get();
    await writeFile(join(dir, "b.md"), "# New\nadded later");
    expect(await lib.get()).toBe(first);
    now = 5 * 60_000;
    expect((await lib.get()).search("added later")[0]?.cite).toBe("b.md#New");
  });

  it("uses SOP_DIR when set, otherwise the nearest docs/sop", () => {
    expect(resolveSopDir("custom/sop", "/srv/app")).toBe("/srv/app/custom/sop");
    expect(resolveSopDir(undefined, dir)).toBeNull();
  });
});
