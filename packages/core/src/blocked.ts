/**
 * Blocker rules.
 *
 * A blocked line must name an owner, an unblock condition, and carry at
 * least one proof. Anything else is flagged UNPROVEN and fails verification:
 * unproven claims can never ship silently.
 *
 * Pure logic — no Node imports, no ports.
 */
import { verifyProofs, type ProofVerifierPorts, type VerifyProofsOptions } from "./proof.js";
import { formatProofRef, type Claim, type Note, type Section } from "./types.js";

// ---------------------------------------------------------------------------
// Rule result types
// ---------------------------------------------------------------------------

/** Why a blocked claim violates the blocker rules. */
export type BlockerViolationKind = "missing-owner" | "missing-unblock" | "missing-proof";

/** A single blocker-rule violation on a blocked claim. */
export interface BlockerViolation {
  /** Id of the offending claim. */
  claimId: string;
  /** What is missing. */
  kind: BlockerViolationKind;
  /** Human-readable explanation. */
  detail: string;
}

/** The outcome of applying the blocker rules to a note. */
export interface BlockerCheckResult {
  /** True when every blocked claim names an owner, an unblock condition, and a proof. */
  ok: boolean;
  /** Every violation found, in note order. */
  violations: BlockerViolation[];
  /** The note with violating claims flagged `status: "unproven"`. */
  note: Note;
}

// ---------------------------------------------------------------------------
// Pure rule helpers
// ---------------------------------------------------------------------------

/** True when a string is present and not blank after trimming. */
function isPresent(value: string | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Check one blocked claim against the blocker rules.
 *
 * Returns one violation per missing requirement (owner, unblock condition,
 * proof); an empty array means the claim is fully proven.
 */
export function checkBlockedClaim(claim: Claim): BlockerViolation[] {
  const violations: BlockerViolation[] = [];
  if (!isPresent(claim.owner)) {
    violations.push({
      claimId: claim.id,
      kind: "missing-owner",
      detail: `blocked claim ${claim.id} does not name an owner`,
    });
  }
  if (!isPresent(claim.unblock)) {
    violations.push({
      claimId: claim.id,
      kind: "missing-unblock",
      detail: `blocked claim ${claim.id} does not state an unblock condition`,
    });
  }
  if (claim.proofs.length === 0) {
    violations.push({
      claimId: claim.id,
      kind: "missing-proof",
      detail: `blocked claim ${claim.id} carries no proof ref`,
    });
  }
  return violations;
}

/**
 * Apply the blocker rules to a note.
 *
 * Every claim in the `blocked` section is checked; claims with violations
 * are flagged `status: "unproven"` in the returned note (the renderer turns
 * that into a `**UNPROVEN**` marker). The result is `ok: false` whenever any
 * violation exists, so callers can fail the build on unproven blockers.
 *
 * The input note is never mutated: a new note with new claim objects is
 * returned.
 */
export function applyBlockerRules(note: Note): BlockerCheckResult {
  const violations: BlockerViolation[] = [];
  const sections: Section[] = note.sections.map((section) => {
    if (section.id !== "blocked") return section;
    const claims = section.claims.map((claim) => {
      const claimViolations = checkBlockedClaim(claim);
      if (claimViolations.length === 0) return claim;
      violations.push(...claimViolations);
      return { ...claim, status: "unproven" as const };
    });
    return { ...section, claims };
  });

  return {
    ok: violations.length === 0,
    violations,
    note: { ...note, sections },
  };
}

/**
 * Check a note's blocked section without rewriting it.
 *
 * Convenience for callers that only need the verdict (e.g. a CLI that wants
 * to report violations before rendering); equivalent to
 * `applyBlockerRules(note).ok`.
 */
export function checkBlockers(note: Note): { ok: boolean; violations: BlockerViolation[] } {
  const result = applyBlockerRules(note);
  return { ok: result.ok, violations: result.violations };
}

/** Render blocker violations as human-readable lines (for CLI output). */
export function formatBlockerViolations(violations: readonly BlockerViolation[]): string[] {
  return violations.map((v) => `[unproven] ${v.detail}`);
}

/**
 * Render a full blocker report: one line per violation plus a summary.
 * Returns an empty list when there are no violations.
 */
export function formatBlockerReport(result: BlockerCheckResult): string[] {
  const lines = formatBlockerViolations(result.violations);
  if (lines.length > 0) {
    lines.push(
      `summary: ${result.violations.length} unproven blocker violation(s); blocked lines must name an owner, an unblock condition, and a proof`,
    );
  }
  return lines;
}

/**
 * Collect the proof refs of every claim flagged unproven by a blocker check.
 *
 * Useful for verification pipelines that want to surface the offending
 * claims' refs alongside broken refs in the report.
 */
export function unprovenProofRefs(note: Note): string[] {
  const refs: string[] = [];
  for (const section of note.sections) {
    for (const claim of section.claims) {
      if (claim.status === "unproven") {
        for (const ref of claim.proofs) refs.push(formatProofRef(ref));
      }
    }
  }
  return refs;
}