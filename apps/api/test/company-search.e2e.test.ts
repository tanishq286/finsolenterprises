import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/bootstrap.js";

/**
 * Name + company search ("Manan" in "JK laxmi"). The holders are fictional
 * test fixtures (packages/db/src/fixtures/test-fixtures.ts): one filed with
 * the whole name in the first-name column, one split normally.
 */
let app: INestApplication;
let http: Parameters<typeof request>[0];

beforeAll(async () => {
  app = await createApp({ logger: false });
  await app.init();
  http = app.getHttpServer();
});

afterAll(async () => {
  await app?.close();
});

const search = (query: Record<string, string>) =>
  request(http).get("/api/v1/search/unclaimed").query(query).expect(200);

const names = (body: { results: { investorFullName: string }[] }) => body.results.map((r) => r.investorFullName);

describe("GET /search/unclaimed with a company", () => {
  it('finds both "Manan" holders in JK Lakshmi Cement for "JK laxmi", across India', async () => {
    const res = await search({ fullName: "Manan", state: "ALL_INDIA", company: "JK laxmi" });
    // The filter echoes the normalized query: J.K. -> JK, laxmi -> lakshmi.
    expect(res.body.companyFilter).toEqual({ query: "jk lakshmi", matched: true });
    expect(names(res.body)).toEqual(expect.arrayContaining(["Manan Testholder", "Manan Fixtureson"]));
    expect(res.body.results).toHaveLength(2);
    // Public results stay masked.
    expect(JSON.stringify(res.body)).not.toContain("JKL0000123456");
    expect(JSON.stringify(res.body)).not.toContain("Lakshmi Cement");
  });

  it("reads J.K., Lakshmi and the ticker alike", async () => {
    for (const company of ["J.K. Lakshmi Cement Ltd", "jk lakshmi", "JKLAKSHMI"]) {
      const res = await search({ fullName: "Manan", state: "ALL_INDIA", company });
      expect(res.body.companyFilter?.matched).toBe(true);
      expect(res.body.results).toHaveLength(2);
    }
  });

  it("limits the search to the state when one is given", async () => {
    const res = await search({ fullName: "Manan", state: "GUJARAT", company: "JK laxmi" });
    expect(names(res.body)).toContain("Manan Testholder");
    expect(names(res.body)).not.toContain("Manan Fixtureson");
  });

  it("finds nobody named Manan in another company, and says when a company is unknown", async () => {
    const other = await search({ fullName: "Manan", state: "ALL_INDIA", company: "Reliance Industries" });
    expect(other.body.companyFilter).toEqual({ query: "reliance industries", matched: true });
    expect(names(other.body)).not.toContain("Manan Testholder");
    const unknown = await search({ fullName: "Manan", state: "ALL_INDIA", company: "Nowhere Widgets" });
    expect(unknown.body.companyFilter).toEqual({ query: "nowhere widgets", matched: false });
  });
});
