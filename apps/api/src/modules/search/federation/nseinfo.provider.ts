import { Logger } from "@nestjs/common";
import {
  normalizeName,
  type ExternalHolding,
  type SearchSourceId,
  type SourceStatus,
} from "@finsol/shared";

import type { Env } from "../../../config/env.js";
import { TtlCache } from "../../../common/ttl-cache.js";
import { adaptNseInfoAnswer } from "./nseinfo.adapter.js";
import { nseinfoStates, parseStateList } from "./nseinfo.states.js";

export const NSEINFO_PROVIDER = Symbol("NSEINFO_PROVIDER");

export interface ExternalQuery {
  /** The shareholder's own name as typed (first, middle, last); never a company or relative. */
  name: string;
  /** One of our state values; null for All India (nseinfo is then not asked). */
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
const STATES_PATH = "/v1/states";
const MAX_LIMIT = 20;
const MAX_QUERY = 100;
const MIN_ALNUM = 3;
/** How long the live state list is kept, and how soon a failed fetch of it is retried. */
const STATES_TTL_MS = 24 * 3_600_000;
const STATES_RETRY_MS = 5 * 60_000;
const USER_AGENT = "FinsolRecoveryOS/1.0";

/** "https://nseinfo.me/api/" -> "https://nseinfo.me": the endpoints are rooted at the host. */
export function nseinfoBase(url: string): string {
  return url.trim().replace(/\/+$/, "").replace(/\/api$/i, "").replace(/\/+$/, "");
}

export interface NseInfoName {
  /** Sent as `first_name`: the first word typed. */
  firstName: string;
  /** The other words, normalized; returned rows are narrowed by them here. */
  rest: string[];
}

/**
 * What nseinfo is asked for a typed name: its first word as `first_name`, or
 * null (no call) when that word has fewer than 3 letters or digits or the
 * name is over 100 characters.
 */
export function nseinfoName(name: string): NseInfoName | null {
  const words = name.replace(/\s+/g, " ").trim().split(" ");
  const firstName = words[0] ?? "";
  if (name.length > MAX_QUERY || (firstName.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < MIN_ALNUM) return null;
  const rest = words.slice(1).flatMap((w) => normalizeName(w).split(" ")).filter(Boolean);
  return { firstName, rest };
}

/**
 * Keeps the rows whose name holds at least one of the other typed words
 * (all rows when only one word was typed). Ranking by how well each row
 * matches is left to the search, as for every source.
 */
export function narrowByName(holdings: ExternalHolding[], rest: string[]): ExternalHolding[] {
  if (!rest.length) return holdings;
  return holdings.filter((h) => {
    const words = new Set(normalizeName(h.holderName).split(" "));
    return rest.some((t) => words.has(t));
  });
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
  /** The live /v1/states list, shared by concurrent searches; null inside when it could not be read. */
  private states: { at: number; ttl: number; list: Promise<Set<string> | null> } | null = null;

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

    const name = nseinfoName(q.name);
    // Too short to search on: nseinfo is not asked, and that is not a failure.
    if (!name) return { status: status("ok"), holdings: [], fetchedAt: null };
    // nseinfo requires a state, so an All India search does not ask it.
    if (!q.state) return { status: { ...status("ok"), hint: "select_state" }, holdings: [], fetchedAt: null };

    try {
      const states = nseinfoStates(q.state, await this.validStates());
      if (!states.length) return { status: status("ok"), holdings: [], fetchedAt: null };
      // With more words to narrow by, ask for the most rows nseinfo gives.
      const limit = name.rest.length ? MAX_LIMIT : Math.min(MAX_LIMIT, Math.max(1, Math.trunc(this.config.limit) || 1));
      const key = `${name.firstName.toLowerCase()}|${states.join("+")}|${limit}`;
      let entry = this.cache.get(key);
      const cached = Boolean(entry);
      if (!entry) {
        const answers = await Promise.all(
          states.map((state) =>
            this.fetchWithRetry(this.url(SEARCH_PATH, { first_name: name.firstName, state, limit: String(limit) })),
          ),
        );
        entry = { holdings: answers.flatMap((a) => this.adapt(a)), fetchedAt: new Date().toISOString() };
        this.cache.set(key, entry);
      }
      const holdings = narrowByName(entry.holdings, name.rest).slice(0, MAX_HOLDINGS);
      return { status: status("ok", holdings.length, cached), holdings, fetchedAt: entry.fetchedAt };
    } catch (e) {
      // The key and the searched name stay out of the log.
      this.log.warn(`nseinfo degraded: ${(e as Error).message}`);
      return { status: status("degraded"), holdings: [], fetchedAt: null };
    }
  }

  /** The state names nseinfo accepts, from /v1/states; null (use our defaults) when unreadable. */
  private validStates(): Promise<Set<string> | null> {
    if (this.states && Date.now() - this.states.at < this.states.ttl) return this.states.list;
    const entry = { at: Date.now(), ttl: STATES_TTL_MS, list: Promise.resolve<Set<string> | null>(null) };
    entry.list = this.fetchWithRetry(this.url(STATES_PATH, {}))
      .then(parseStateList)
      .catch((e: Error) => {
        this.log.warn(`nseinfo state list unavailable: ${e.message}`);
        return null;
      })
      .then((list) => {
        if (!list) entry.ttl = STATES_RETRY_MS;
        return list;
      });
    this.states = entry;
    return entry.list;
  }

  private url(path: string, params: Record<string, string>): string {
    const u = new URL(`${this.base}${path}`);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return u.toString();
  }

  private adapt(json: unknown): ExternalHolding[] {
    const { holdings, dropped } = adaptNseInfoAnswer(json);
    if (dropped) this.log.warn(`nseinfo: dropped ${dropped} record(s) without a name`);
    return holdings;
  }

  private async fetchWithRetry(url: string): Promise<unknown> {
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

  private async once(url: string, signal: AbortSignal): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: "GET",
        headers: { "X-API-Key": this.config.apiKey ?? "", Accept: "application/json", "User-Agent": USER_AGENT },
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
    try {
      return JSON.parse(body) as unknown;
    } catch {
      throw new Error("answer is not JSON");
    }
  }
}
