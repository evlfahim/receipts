/**
 * Receipts core domain types: Claim / Proof / Section / Note.
 *
 * Pure types plus hand-rolled validators (no zod, no runtime deps).
 * Validators return a `ValidationResult` instead of throwing so callers
 * (CLI, MCP server, Obsidian plugin) can collect and report every error.
 */

// ---------------------------------------------------------------------------
// Result helper
// ---------------------------------------------------------------------------

/** Outcome of a validation pass: either a typed value or a list of errors. */
export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: string[] };

function ok<T>(value: T): ValidationResult<T> {
  return { ok: true, value };
}

function fail<T>(errors: string[]): ValidationResult<T> {
  return { ok: false, errors };
}

// ---------------------------------------------------------------------------
// Proof refs
// ---------------------------------------------------------------------------

/**
 * A proof reference is a re-resolvable pointer to evidence.
 *
 * String forms (round-trip stable via `formatProofRef`):
 *   git:<sha>                 e.g. git:dcb60e9
 *   file:<path>:<line>        e.g. file:packages/core/src/types.ts:42
 *   cmd:<exit>:<command>      e.g. cmd:0:npm test
 *   log:<path>#L<line>        e.g. log:.handoff/run.log#L12
 */
export type ProofRef =
  | { kind: "git"; sha: string }
  | { kind: "file"; path: string; line: number }
  | { kind: "cmd"; exit: number; command: string }
  | { kind: "log"; path: string; line: number };

/** How a proof ref resolved when re-verified against the repo. */
export type ProofStatus = "verified" | "stale" | "broken";

const GIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const LINE_RE = /^[1-9][0-9]*$/;
const EXIT_RE = /^(?:0|[1-9][0-9]*)$/;

/** True when `value` is a non-empty string with no control characters. */
function isNonEmptyString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

/** Parse a proof ref string into a `ProofRef`, or null when malformed. */
export function parseProofRef(input: string): ProofRef | null {
  if (!isNonEmptyString(input)) return null;

  const colon = input.indexOf(":");
  if (colon <= 0) return null;
  const kind = input.slice(0, colon);
  const rest = input.slice(colon + 1);

  switch (kind) {
    case "git": {
      if (!GIT_SHA_RE.test(rest)) return null;
      return { kind: "git", sha: rest.toLowerCase() };
    }
    case "file": {
      // file:<path>:<line> — split on the LAST colon so paths may contain colons.
      const last = rest.lastIndexOf(":");
      if (last <= 0 || last === rest.length - 1) return null;
      const path = rest.slice(0, last);
      const line = rest.slice(last + 1);
      if (!LINE_RE.test(line) || !isNonEmptyString(path)) return null;
      return { kind: "file", path, line: Number(line) };
    }
    case "cmd": {
      // cmd:<exit>:<command> — exit first so commands may contain colons.
      const first = rest.indexOf(":");
      if (first <= 0 || first === rest.length - 1) return null;
      const exit = rest.slice(0, first);
      const command = rest.slice(first + 1);
      if (!EXIT_RE.test(exit) || !isNonEmptyString(command)) return null;
      return { kind: "cmd", exit: Number(exit), command };
    }
    case "log": {
      // log:<path>#L<line>
      const hash = rest.lastIndexOf("#L");
      if (hash <= 0 || hash === rest.length - 2) return null;
      const path = rest.slice(0, hash);
      const line = rest.slice(hash + 2);
      if (!LINE_RE.test(line) || !isNonEmptyString(path)) return null;
      return { kind: "log", path, line: Number(line) };
    }
    default:
      return null;
  }
}

/** Render a `ProofRef` back to its canonical string form. */
export function formatProofRef(ref: ProofRef): string {
  switch (ref.kind) {
    case "git":
      return `git:${ref.sha}`;
    case "file":
      return `file:${ref.path}:${ref.line}`;
    case "cmd":
      return `cmd:${ref.exit}:${ref.command}`;
    case "log":
      return `log:${ref.path}#L${ref.line}`;
  }
}

/** Validate an already-parsed `ProofRef` object (shape + field sanity). */
export function validateProofRef(value: unknown): ValidationResult<ProofRef> {
  if (typeof value !== "object" || value === null) {
    return fail(["proof ref must be an object"]);
  }
  const ref = value as Record<string, unknown>;
  switch (ref.kind) {
    case "git":
      if (!isNonEmptyString(ref.sha) || !GIT_SHA_RE.test(ref.sha)) {
        return fail(["git proof ref needs a 7-40 char hex sha"]);
      }
      return ok({ kind: "git", sha: ref.sha.toLowerCase() });
    case "file":
    case "log": {
      if (!isNonEmptyString(ref.path)) return fail([`${ref.kind} proof ref needs a non-empty path`]);
      if (typeof ref.line !== "number" || !Number.isInteger(ref.line) || ref.line < 1) {
        return fail([`${ref.kind} proof ref needs a positive integer line`]);
      }
      return ok({ kind: ref.kind, path: ref.path, line: ref.line });
    }
    case "cmd": {
      if (!isNonEmptyString(ref.command)) return fail(["cmd proof ref needs a non-empty command"]);
      if (typeof ref.exit !== "number" || !Number.isInteger(ref.exit) || ref.exit < 0) {
        return fail(["cmd proof ref needs a non-negative integer exit code"]);
      }
      return ok({ kind: "cmd", exit: ref.exit, command: ref.command });
    }
    default:
      return fail([`unknown proof ref kind: ${JSON.stringify(ref.kind)}`]);
  }
}

// ---------------------------------------------------------------------------
// Claims
// ---------------------------------------------------------------------------

/** Whether a claim currently carries enough proof to be trusted. */
export type ClaimStatus = "proven" | "unproven";

/**
 * A single line of a handoff note. Every claim carries one or more proof
 * refs; blocked claims must additionally name an owner and an unblock
 * condition (enforced by `validateBlockedClaim`, step 7).
 */
export interface Claim {
  /** Stable id, unique within a note. */
  id: string;
  /** The claim text itself. */
  text: string;
  /** One or more proof refs backing this claim. */
  proofs: ProofRef[];
  /** Trust status; defaults to "proven" when proofs are present. */
  status?: ClaimStatus | undefined;
  /** Required when the claim lives in the blocked section. */
  owner?: string | undefined;
  /** Required when the claim lives in the blocked section. */
  unblock?: string | undefined;
}

/** Validate a `Claim` object: id, text, and at least one valid proof. */
export function validateClaim(value: unknown): ValidationResult<Claim> {
  if (typeof value !== "object" || value === null) {
    return fail(["claim must be an object"]);
  }
  const raw = value as Record<string, unknown>;
  const errors: string[] = [];

  if (!isNonEmptyString(raw.id)) errors.push("claim needs a non-empty id");
  if (!isNonEmptyString(raw.text)) errors.push("claim needs non-empty text");

  let proofs: ProofRef[] = [];
  if (!Array.isArray(raw.proofs) || raw.proofs.length === 0) {
    errors.push("claim needs at least one proof ref");
  } else {
    for (const [i, p] of raw.proofs.entries()) {
      const r = validateProofRef(p);
      if (r.ok) proofs.push(r.value);
      else errors.push(`proofs[${i}]: ${r.errors.join("; ")}`);
    }
  }

  if (raw.status !== undefined && raw.status !== "proven" && raw.status !== "unproven") {
    errors.push(`claim status must be "proven" or "unproven", got ${JSON.stringify(raw.status)}`);
  }
  if (raw.owner !== undefined && !isNonEmptyString(raw.owner)) {
    errors.push("claim owner must be a non-empty string when present");
  }
  if (raw.unblock !== undefined && !isNonEmptyString(raw.unblock)) {
    errors.push("claim unblock condition must be a non-empty string when present");
  }

  if (errors.length > 0) return fail(errors);
  return ok({
    id: raw.id as string,
    text: raw.text as string,
    proofs,
    status: raw.status as ClaimStatus | undefined,
    owner: raw.owner as string | undefined,
    unblock: raw.unblock as string | undefined,
  });
}

/**
 * Validate a claim that lives in the blocked section: owner, unblock
 * condition, and at least one proof are all mandatory.
 */
export function validateBlockedClaim(value: unknown): ValidationResult<Claim> {
  const base = validateClaim(value);
  if (!base.ok) return base;
  const claim = base.value;
  const errors: string[] = [];
  if (!claim.owner) errors.push("blocked claim must name an owner");
  if (!claim.unblock) errors.push("blocked claim must state an unblock condition");
  if (claim.proofs.length === 0) errors.push("blocked claim must carry at least one proof");
  if (errors.length > 0) return fail(errors);
  return ok(claim);
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

/** The fixed section ids of a handoff note. */
export type SectionId = "changed" | "blocked" | "pickup" | "proof-index";

export const SECTION_IDS: readonly SectionId[] = ["changed", "blocked", "pickup", "proof-index"];

/** A section of a note: a title plus its claims. */
export interface Section {
  id: SectionId;
  title: string;
  claims: Claim[];
}

/** Validate a `Section` object. */
export function validateSection(value: unknown): ValidationResult<Section> {
  if (typeof value !== "object" || value === null) {
    return fail(["section must be an object"]);
  }
  const raw = value as Record<string, unknown>;
  const errors: string[] = [];

  if (!SECTION_IDS.includes(raw.id as SectionId)) {
    errors.push(`section id must be one of ${SECTION_IDS.join(", ")}, got ${JSON.stringify(raw.id)}`);
  }
  if (!isNonEmptyString(raw.title)) errors.push("section needs a non-empty title");

  let claims: Claim[] = [];
  if (!Array.isArray(raw.claims)) {
    errors.push("section needs a claims array");
  } else {
    const seen = new Set<string>();
    for (const [i, c] of raw.claims.entries()) {
      const r = validateClaim(c);
      if (r.ok) {
        if (seen.has(r.value.id)) errors.push(`claims[${i}]: duplicate claim id ${r.value.id}`);
        seen.add(r.value.id);
        claims.push(r.value);
      } else {
        errors.push(`claims[${i}]: ${r.errors.join("; ")}`);
      }
    }
  }

  if (errors.length > 0) return fail(errors);
  return ok({ id: raw.id as SectionId, title: raw.title as string, claims });
}

// ---------------------------------------------------------------------------
// Note
// ---------------------------------------------------------------------------

/** A full handoff note: metadata plus the fixed sections in order. */
export interface Note {
  /** Schema version of the note document. */
  version: 1;
  /** ISO-8601 timestamp of when the note was drafted. */
  generatedAt: string;
  /** Git branch the note describes. */
  branch: string;
  /** Sections in canonical order: changed, blocked, pickup, proof-index. */
  sections: Section[];
}

const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Validate a `Note` object: version, timestamp, branch, ordered sections. */
export function validateNote(value: unknown): ValidationResult<Note> {
  if (typeof value !== "object" || value === null) {
    return fail(["note must be an object"]);
  }
  const raw = value as Record<string, unknown>;
  const errors: string[] = [];

  if (raw.version !== 1) errors.push(`note version must be 1, got ${JSON.stringify(raw.version)}`);
  if (!isNonEmptyString(raw.generatedAt) || !ISO_DATE_RE.test(raw.generatedAt)) {
    errors.push("note needs an ISO-8601 generatedAt timestamp");
  }
  if (!isNonEmptyString(raw.branch)) errors.push("note needs a non-empty branch");

  let sections: Section[] = [];
  if (!Array.isArray(raw.sections)) {
    errors.push("note needs a sections array");
  } else {
    const seen = new Set<SectionId>();
    for (const [i, s] of raw.sections.entries()) {
      const r = validateSection(s);
      if (r.ok) {
        if (seen.has(r.value.id)) errors.push(`sections[${i}]: duplicate section id ${r.value.id}`);
        seen.add(r.value.id);
        sections.push(r.value);
      } else {
        errors.push(`sections[${i}]: ${r.errors.join("; ")}`);
      }
    }
    // Canonical order check: sections must appear in SECTION_IDS order.
    const positions = sections.map((s) => SECTION_IDS.indexOf(s.id));
    for (let i = 1; i < positions.length; i++) {
      if ((positions[i] ?? 0) < (positions[i - 1] ?? 0)) {
        errors.push("sections must appear in canonical order: changed, blocked, pickup, proof-index");
        break;
      }
    }
  }

  if (errors.length > 0) return fail(errors);
  return ok({
    version: 1,
    generatedAt: raw.generatedAt as string,
    branch: raw.branch as string,
    sections,
  });
}

/** Build an empty proof ref from a string, failing with a readable error. */
export function proofRefFromString(input: string): ValidationResult<ProofRef> {
  const ref = parseProofRef(input);
  if (ref === null) {
    return fail([
      `malformed proof ref ${JSON.stringify(input)}; expected git:<sha>, file:<path>:<line>, cmd:<exit>:<command>, or log:<path>#L<line>`,
    ]);
  }
  return ok(ref);
}