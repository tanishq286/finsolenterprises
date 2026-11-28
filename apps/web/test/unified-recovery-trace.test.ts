import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { DEEPER_TRACE_HREF, TRACE_PATH, deeperTraceHref } from "../components/site/cta";
import nextConfig from "../next.config";

const read = (path: string) => readFileSync(resolve(import.meta.dirname, path), "utf8");

describe("one Unified Recovery Trace", () => {
  it("redirects every old entry point permanently, so old links never 404", async () => {
    const redirects = await nextConfig.redirects!();
    const by = Object.fromEntries(redirects.map((r) => [r.source, r]));
    expect(by["/search"]).toMatchObject({ destination: TRACE_PATH, permanent: true });
    expect(by["/3-minute-check"]).toMatchObject({ destination: TRACE_PATH, permanent: true });
    expect(by["/deeper-trace"]).toMatchObject({
      destination: `${TRACE_PATH}?stage=deeper`,
      permanent: true,
    });
  });

  it("links to Stage 2 with non-sensitive prefill only", () => {
    expect(DEEPER_TRACE_HREF).toBe("/recovery-trace?stage=deeper#deeper-trace");
    expect(deeperTraceHref({ company: "JK Lakshmi Cement", name: "" })).toBe(
      "/recovery-trace?stage=deeper&company=JK+Lakshmi+Cement#deeper-trace",
    );
  });

  it("offers one trace entry in the header and footer navigation", () => {
    for (const file of ["../components/site/marketing-header.tsx", "../components/site/site-footer.tsx"]) {
      const src = read(file);
      expect(src.match(/TRACE_PATH, (label: )?"Recovery Trace"/g)).toHaveLength(1);
      expect(src).not.toMatch(/"\/search"|"\/deeper-trace"|3-Minute Check/);
    }
  });

  it("renders Stage 2 inline below the results with one company label", () => {
    const page = read("../app/(marketing)/recovery-trace/page.tsx");
    expect(page).toContain('id="deeper-trace"');
    expect(page).toContain("Stage 2 · Deeper Trace");
    expect(page.match(/<DeeperTrace\b/g)).toHaveLength(1);
    const trace = read("../components/search/deeper-trace.tsx");
    expect(trace).not.toContain("Suspected Companies");
    expect(read("../components/search/coverage-panel.tsx")).not.toContain("Companies with records");
  });
});
