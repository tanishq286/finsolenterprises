import { Logger } from "@nestjs/common";
import {
  isIndianState,
  STATE_LABELS,
  type ExternalHolding,
  type SearchSourceId,
  type SourceStatus,
} from "@finsol/shared";

import type { Env } from "../../../config/env.js";
import { TtlCache } from "../../../common/ttl-cache.js";
import { adaptNseInfoAnswer } from "./nseinfo.adapter.js";

export const NSEINFO_PROVIDER = Symbol("NSEINFO_PROVIDER");

export interface ExternalQuery {
  /** The shareholder's own name as typed (first, middle, last); never a company or relative. */
  name: string;
  /** One of our state values; omitted for All India. */
  state?: string | null;
}

export interface ExternalAnswer {
  status: SourceStatus;
  holdings: ExternalHolding[];
  /** When the source answered; null when it did not. */
  fetchedAt: string | null;
}

/** A live source searched beside our own records. */
export interface ExternalSearchProvider {
  readonly id: SearchSourceId;
  search(q: ExternalQuery): Promise<ExternalAnswer>;
}

export interface NseInfoConfig {
  baseUrl: string | null;
  apiKey: string | null;
  /** Results asked for per search; clamped to 1..20. */
  limit: number;
  timeoutMs: number;
  retries: number;
  cacheTtlMs: number;
}

/** At most this many holdings are kept from one answer, and this many bytes read. */
const MAX_HOLDINGS = 50;
const MAX_BODY_BYTES = 2_000_000;

const SEARCH_PATH = "/v1/search";
const MAX_LIMIT = 20;
const MAX_QUERY = 100;
const MIN_ALNUM = 3;

/** "https://nseinfo.me/api/" -> "https://nseinfo.me": the endpoints are rooted at the host. */
export function nseinfoBase(url: string): string {
  return url.trim().replace(/\/+$/, "").replace(/\/api$/i, "").replace(/\/+$/, "");
}

/**
 * The `q` nseinfo is sent: the name with spaces collapsed, or null (no call)
 * when it has fewer than 3 letters or digits or is over 100 characters.
 */
export function nseinfoQuery(name: string): string | null {
  const q = name.replace(/\s+/g, " ").trim();
  if (q.length > MAX_QUERY) return null;
  return (q.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= MIN_ALNUM ? q : null;
}

/** nseinfo takes a state's name ("ANDHRA PRADESH"), not our code ("ANDHRA_PRADESH"). */
function stateName(state: string): string {
  return (isIndianState(state) ? STATE_LABELS[state] : state).toUpperCase();
}

class RetryableError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * nseinfo.me, called from this server only. One deadline (timeoutMs) covers
 * every attempt, so a slow source never holds a search up for longer than
 * that; the search then answers from our own records with this source marked
 * degraded. Answers are cached in memory only.
 */
export class NseInfoProvider implements ExternalSearchProvider {
  readonly id = "nseinfo" as const;
  private readonly log = new Logger("NseInfoProvider");
  private readonly cache: TtlCache<{ holdings: ExternalHolding[]; fetchedAt: string }>;
  /** The base URL with any trailing "/api" dropped; null when unset. */
  private readonly base: string | null;

  constructor(
    private readonly config: NseInfoConfig,
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    this.cache = new TtlCache(config.cacheTtlMs, 500);
    this.base = config.baseUrl ? nseinfoBase(config.baseUrl) : null;
  }

  static fromEnv(env: Env): NseInfoProvider {
    // Names only: a malformed value may be a pasted key, so it never reaches the log.
    if (env.NSEINFO_CONFIG_ERRORS.length)
      new Logger("NseInfoProvider").warn(
        `nseinfo disabled: invalid ${env.NSEINFO_CONFIG_ERRORS.join(", ")}; search answers from local records only`,
      );
    return new NseInfoProvider({
      baseUrl: env.NSEINFO_API_BASE_URL ?? null,
      apiKey: env.NSEINFO_API_KEY ?? null,
      limit: env.NSEINFO_LIMIT,
      timeoutMs: env.NSEINFO_TIMEOUT_MS,
      retries: env.NSEINFO_RETRIES,
      cacheTtlMs: env.NSEINFO_CACHE_TTL_MS,
    });
  }

  get enabled(): boolean {
    return Boolean(this.base && this.config.apiKey);
  }

  async search(q: ExternalQuery): Promise<ExternalAnswer> {
    const started = Date.now();
    const status = (s: SourceStatus["status"], count = 0, cached?: boolean): SourceStatus => ({
      source: this.id,
      status: s,
      tookMs: Date.now() - started,
      count,
      ...(cached ? { cached } : {}),
    });
    if (!this.enabled) return { status: status("disabled"), holdings: [], fetchedAt: null };

    const query = nseinfoQuery(q.name);
    // Too short to search on: nseinfo is not asked, and that is not a failure.
    if (!query) return { status: status("ok"), holdings: [], fetchedAt: null };
    const state = q.state ? stateName(q.state) : null;

    const key = `${query.toLowerCase()}|${state ?? ""}`;
    const hit = this.cache.get(key);
    if (hit) return { status: status("ok", hit.holdings.length, true), holdings: hit.holdings, fetchedAt: hit.fetchedAt };

    try {
      const holdings = (await this.fetchWithRetry(this.url(query, state))).slice(0, MAX_HOLDINGS);
      const fetchedAt = new Date().toISOString();
      this.cache.set(key, { holdings, fetchedAt });
      return { status: status("ok", holdings.length), holdings, fetchedAt };
    } catch (e) {
      // The key and the searched name stay out of the log.
      this.log.warn(`nseinfo degraded: ${(e as Error).message}`);
      return { status: status("degraded"), holdings: [], fetchedAt: null };
    }
  }

  /** Only the shareholder's name goes in `q`; the company is never sent. */
  private url(query: string, state: string | null): string {
    const u = new URL(`${this.base}${SEARCH_PATH}`);
    u.searchParams.set("q", query);
    if (state) u.searchParams.set("state", state);
    u.searchParams.set("limit", String(Math.min(MAX_LIMIT, Math.max(1, Math.trunc(this.config.limit) || 1))));
    return u.toString();
  }

  private async fetchWithRetry(url: string): Promise<ExternalHolding[]> {
    const deadline = Date.now() + this.config.timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.once(url, controller.signal);
        } catch (e) {
          if (controller.signal.aborted) throw new Error(`timed out after ${this.config.timeoutMs} ms`);
          if (!(e instanceof RetryableError) || attempt >= this.config.retries) throw e;
          const backoff = e.retryAfterMs ?? 150 * 2 ** attempt + Math.floor(Math.random() * 100);
          if (Date.now() + backoff >= deadline) throw e;
          await sleep(backoff);
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private async once(url: string, signal: AbortSignal): Promise<ExternalHolding[]> {
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: "GET",
        headers: { "X-API-Key": this.config.apiKey ?? "", Accept: "application/json" },
        signal,
      });
    } catch (e) {
      if (signal.aborted) throw e;
      throw new RetryableError(`network error: ${(e as Error).message}`);
    }
    if (res.status === 429 || res.status >= 500) {
      const after = Number(res.headers.get("retry-after"));
      throw new RetryableError(`HTTP ${res.status}`, Number.isFinite(after) && after > 0 ? after * 1000 : null);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.text();
    if (body.length > MAX_BODY_BYTES) throw new Error("answer too large");
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      throw new Error("answer is not JSON");
    }
    const { holdings, dropped } = adaptNseInfoAnswer(json);
    if (dropped) this.log.warn(`nseinfo: dropped ${dropped} record(s) without a name`);
    return holdings;
  }
}
