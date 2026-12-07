/**
  * Local store: the append-only JSONL event log and the `last.json` marker
  * under `.handoff/`.
  *
  * The store is idempotent about coverage: every recorded handoff appends an
  * event to `.handoff/events.jsonl` and atomically replaces `.handoff/last.json`
  * with the marker for the new handoff point. Because the collector scopes git
  * evidence to the marker, a second run reports only work done since the first.
  *
  * Pure logic over the injected Fs port — no Node imports.
  */
import type { FsPort } from "./ports.js";
import type { Note } from "./types.js";
import {
  formatMarker,
  HANDOFF_DIR,
  MARKER_PATH,
  parseMarker,
  readMarker,
  type HandoffMarker,
} from "./collect.js";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/** Path of the append-only event log relative to the repo root. */
export const EVENTS_PATH = `${HANDOFF_DIR}/events.jsonl`;

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/** The kinds of events the store records. */
export type StoreEventKind = "draft" | "verify" | "post";

/** One line of the JSONL event log. */
export interface StoreEvent {
  /** Event kind. */
  kind: StoreEventKind;
  /** ISO-8601 timestamp of the event. */
  at: string;
  /** Full sha of HEAD the event refers to. */
  headSha: string;
  /** Branch the event refers to. */
  branch: string;
  /** Number of claims in the note (draft events). */
  claims?: number | undefined;
  /** Verification outcome (verify events). */
  ok?: boolean | undefined;
  /** Send target (post events). */
  target?: string | undefined;
}

/** Validate a parsed event object; returns null when malformed. */
export function parseEvent(value: unknown): StoreEvent | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (raw.kind !== "draft" && raw.kind !== "verify" && raw.kind !== "post") return null;
  if (typeof raw.at !== "string" || raw.at.length === 0) return null;
  if (typeof raw.headSha !== "string" || !/^[0-9a-f]{7,40}$/i.test(raw.headSha)) return null;
  if (typeof raw.branch !== "string" || raw.branch.length === 0) return null;
  if (raw.claims !== undefined && (typeof raw.claims !== "number" || raw.claims < 0)) return null;
  if (raw.ok !== undefined && typeof raw.ok !== "boolean") return null;
  if (raw.target !== undefined && typeof raw.target !== "string") return null;
  const event: StoreEvent = {
    kind: raw.kind,
    at: raw.at,
    headSha: (raw.headSha as string).toLowerCase(),
    branch: raw.branch as string,
  };
  if (raw.claims !== undefined) event.claims = raw.claims as number;
  if (raw.ok !== undefined) event.ok = raw.ok as boolean;
  if (raw.target !== undefined) event.target = raw.target as string;
  return event;
}

/** Serialize an event to its canonical JSONL line (with trailing newline). */
export function formatEvent(event: StoreEvent): string {
  return JSON.stringify(event) + "\n";
}

/**
 * Parse the JSONL log content into events. Malformed lines are skipped, not
 * fatal: the log is append-only and a truncated last line (crash mid-write)
 * must never break reads.
 */
export function parseEventLog(content: string): StoreEvent[] {
  const events: StoreEvent[] = [];
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const event = parseEvent(parsed);
    if (event !== null) events.push(event);
  }
  return events;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** Read the event log; returns an empty list when it does not exist yet. */
export async function readEventLog(fs: FsPort, cwd: string): Promise<StoreEvent[]> {
  const path = `${cwd}/${EVENTS_PATH}`;
  if (!(await fs.exists(path))) return [];
  try {
    return parseEventLog(await fs.readFile(path));
  } catch {
    return [];
  }
}

/** Read the last-handoff marker; re-exported for convenience. */
export { readMarker };

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/**
 * Append one event to the JSONL log, creating the `.handoff/` directory and
 * the log file as needed. Existing lines are never rewritten.
 */
export async function appendEvent(fs: FsPort, cwd: string, event: StoreEvent): Promise<void> {
  await fs.mkdirp(`${cwd}/${HANDOFF_DIR}`);
  await fs.appendFile(`${cwd}/${EVENTS_PATH}`, formatEvent(event));
}

/**
 * Write the last-handoff marker atomically: the marker is serialized to a
 * temporary file and renamed over `.handoff/last.json`, so a reader never
 * observes a partially written marker.
 */
export async function writeMarker(fs: FsPort, cwd: string, marker: HandoffMarker): Promise<void> {
  await fs.mkdirp(`${cwd}/${HANDOFF_DIR}`);
  await fs.atomicWriteFile(`${cwd}/${MARKER_PATH}`, formatMarker(marker));
}

/** Count the claims in a note across all sections. */
export function countClaims(note: Note): number {
  return note.sections.reduce((sum, section) => sum + section.claims.length, 0);
}

/**
 * Record a completed handoff: append a `draft` event for the note and
 * atomically advance the marker to the new handoff point.
 *
 * Safe to re-run: events only ever accumulate, and the marker write is
 * atomic, so a crash between the two leaves either the old marker (and a
 * duplicate event on the retry) or the new one — never a corrupt store.
 */
export async function recordHandoff(
  fs: FsPort,
  cwd: string,
  note: Note,
  marker: HandoffMarker,
): Promise<void> {
  await appendEvent(fs, cwd, {
    kind: "draft",
    at: note.generatedAt,
    headSha: marker.headSha,
    branch: note.branch,
    claims: countClaims(note),
  });
  await writeMarker(fs, cwd, marker);
}