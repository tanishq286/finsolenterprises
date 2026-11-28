import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/**
 * The retrieval half of the brief: Finsol's written SOPs, as markdown files
 * in docs/sop/ (or SOP_DIR). Each file is split at its headings and sections
 * are scored by word overlap with the question, rarer words counting more.
 * No folder, or an empty one, returns nothing: the brief then cites the
 * statutory clauses alone. Files are re-read every few minutes, so a new SOP
 * is picked up without a restart.
 */

export interface SopSection {
  file: string;
  heading: string;
  text: string;
  words: Set<string>;
}

export interface SopHit {
  /** "file.md#Heading", for staff to open the source. */
  cite: string;
  heading: string;
  excerpt: string;
  score: number;
}

const MAX_FILES = 200;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_EXCERPT = 600;
const RELOAD_MS = 5 * 60_000;
const STOP = new Set(
  "the and for with from that this are was were has have had not but you your our their its into any all can may must will shall per who what when where which how also than then them they".split(" "),
);

export function words(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []).filter((w) => w.length >= 3 && !STOP.has(w));
}

/** Splits one markdown file at its headings; text before the first heading is filed under the file name. */
export function splitSections(file: string, markdown: string): SopSection[] {
  const sections: SopSection[] = [];
  let heading = file.replace(/\.md$/i, "");
  let lines: string[] = [];
  const flush = () => {
    const text = lines.join("\n").trim();
    if (text) sections.push({ file, heading, text, words: new Set(words(`${heading} ${text}`)) });
  };
  for (const line of markdown.split(/\r?\n/)) {
    const h = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (h?.[1]) {
      flush();
      heading = h[1];
      lines = [];
    } else lines.push(line);
  }
  flush();
  return sections;
}

/** SOP_DIR when set; otherwise the nearest docs/sop at or above the working directory. */
export function resolveSopDir(configured: string | undefined, cwd = process.cwd()): string | null {
  if (configured) return resolve(cwd, configured);
  for (const up of [".", "..", "../.."]) {
    const dir = resolve(cwd, up, "docs", "sop");
    if (existsSync(dir) && statSync(dir).isDirectory()) return dir;
  }
  return null;
}

export class SopRetriever {
  private constructor(
    readonly sections: SopSection[],
    /** Changes whenever any SOP's text changes; part of the brief cache key. */
    readonly digest: string,
  ) {}

  static fromSections(sections: SopSection[]): SopRetriever {
    const hash = createHash("sha256");
    for (const s of sections) hash.update(`${s.file}\0${s.heading}\0${s.text}\0`);
    return new SopRetriever(sections, hash.digest("hex").slice(0, 16));
  }

  /** Reads every .md file in dir (not sub-folders). A missing or unreadable folder gives an empty retriever. */
  static async load(dir: string | null): Promise<SopRetriever> {
    if (!dir) return SopRetriever.fromSections([]);
    let names: string[];
    try {
      names = (await readdir(dir)).filter((n) => /\.md$/i.test(n)).sort().slice(0, MAX_FILES);
    } catch {
      return SopRetriever.fromSections([]);
    }
    const sections: SopSection[] = [];
    for (const name of names) {
      const path = join(dir, name);
      try {
        if (statSync(path).size > MAX_FILE_BYTES) continue;
        sections.push(...splitSections(name, await readFile(path, "utf8")));
      } catch {
        // A file removed while reading is simply skipped.
      }
    }
    return SopRetriever.fromSections(sections);
  }

  /** The k best sections for a question; sections sharing no word with it are left out. */
  search(question: string, k = 3): SopHit[] {
    const q = [...new Set(words(question))];
    if (!q.length || !this.sections.length) return [];
    const n = this.sections.length;
    const idf = new Map(q.map((w) => [w, Math.log(1 + n / (1 + this.sections.filter((s) => s.words.has(w)).length))]));
    return this.sections
      .map((s) => {
        const heading = new Set(words(s.heading));
        let score = 0;
        for (const w of q) if (s.words.has(w)) score += (idf.get(w) ?? 0) * (heading.has(w) ? 2 : 1);
        return { s, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.s.file.localeCompare(b.s.file))
      .slice(0, k)
      .map(({ s, score }) => ({
        cite: `${s.file}#${s.heading}`,
        heading: s.heading,
        excerpt: s.text.length > MAX_EXCERPT ? `${s.text.slice(0, MAX_EXCERPT).trimEnd()}…` : s.text,
        score: Math.round(score * 1000) / 1000,
      }));
  }
}

/** Keeps one retriever per folder, re-read every few minutes. */
export class SopLibrary {
  private current: { at: number; value: Promise<SopRetriever> } | null = null;

  constructor(
    private readonly dir: string | null,
    private readonly now: () => number = Date.now,
  ) {}

  get(): Promise<SopRetriever> {
    if (!this.current || this.now() - this.current.at >= RELOAD_MS)
      this.current = { at: this.now(), value: SopRetriever.load(this.dir) };
    return this.current.value;
  }
}
