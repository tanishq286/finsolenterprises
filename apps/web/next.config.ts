import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const root = fileURLToPath(new URL("../..", import.meta.url));

const nextConfig: NextConfig = {
  turbopack: { root },
  outputFileTracingRoot: root,
  // The 3-Minute Check and the Deeper Trace are now one page. Old links keep
  // working: 308s that carry the query string (name, state, company, ref) over.
  async redirects() {
    return [
      { source: "/search", destination: "/recovery-trace", permanent: true },
      { source: "/3-minute-check", destination: "/recovery-trace", permanent: true },
      { source: "/deeper-trace", destination: "/recovery-trace?stage=deeper", permanent: true },
    ];
  },
};

export default nextConfig;
