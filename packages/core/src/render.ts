/**
 * Deterministic markdown renderer for handoff notes.
 *
 * Renders a Note as the three fixed sections (What changed / What's blocked /
 * What to pick up) plus a Proof index appendix. Every rendered claim line
 * ends with its proof link(s) — a markdown link to the proof index anchor —
 * so a later reader can click through and re-verify.
 *
 * The same Note always produces byte-identical markdown: no timestamps,
 * randomness, or map-iteration surprises (sections and claims render in the
 * order they appear in the note).
 *
 * Pure function — no Node imports, no ports.
 */
import { formatProofRef, type Claim, type Note, type ProofRef, type ProofStatus } from "./types.js";

// ---------------------------------------------------------------------------
// Proof links and anchors
// ---------------------------------------------------------------------------

/**
 * The anchor id for a proof ref, e.g. `git:dcb60e9` -> `proof-git-dcb60e9`.
 * Deterministic: lowercase, every run of non-alphanumerics collapses to a
 * single `-`, leading/trailing `-` trimmed.
 */
export function proofAnchor(ref: ProofRef): string {
  const slug = formatProofRef(ref)
    .toLowerCase()
    // Keep the `#L<line>` marker intact so `log:path#L12` slugs to
    // `...-l12` rather than collapsing `#L` into a separator.
    .replace(/#l(?=\d)/g, "-l")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `proof-${slug}`;
}

/**
 * The markdown proof link for a ref, e.g. `[git:dcb60e9](#proof-git-dcb60e9)`.
 * When a verification status is provided it is appended as a marker:
 * ` ⚠stale` or ` ✗broken`.
 */
export function proofLink(ref: ProofRef, status?: ProofStatus): string {
  const label = formatProofRef(ref);
  const marker =
    status === "stale" ? " ⚠stale" : status === "broken" ? " ✗broken" : "";
  return `[${label}${marker}](#${proofAnchor(ref)})`;
}

// ---------------------------------------------------------------------------
// Render options
// ---------------------------------------------------------------------------

/** Options for `renderNote`. */
export interface RenderOptions {
  /**
   * Optional verification statuses keyed by the canonical ref string
   * (as produced by `formatProofRef`). Refs present here get a stale/broken
   * marker on their links; refs absent from the map render unmarked.
   */
  statuses?: Readonly<Record<string, ProofStatus>>;
}

// ---------------------------------------------------------------------------
// Claim rendering
// ---------------------------------------------------------------------------

/**
 * Render one claim as a markdown list line. The line always ends with its
 * proof link(s) joined by ` · `. Blocked-claim metadata (owner, unblock)
 * renders between the text and the links when present; an `unproven` claim
 * is flagged with a leading `**UNPROVEN**`.
 */
export function renderClaimLine(claim: Claim, options: RenderOptions = {}): string {
  const parts: string[] = [];
  if (claim.status === "unproven") parts.push("**UNPROVEN**");
  parts.push(claim.text);
  if (claim.owner !== undefined) parts.push(`owner: ${claim.owner}`);
  if (claim.unblock !== undefined) parts.push(`unblock: ${claim.unblock}`);

  const links = claim.proofs.map((ref) =>
    proofLink(ref, options.statuses?.[formatProofRef(ref)]),
  );
  // Every claim line ends with its proof link(s).
  return `- ${[...parts, links.join(" · ")].join(" — ")}`;
}

// ---------------------------------------------------------------------------
// Section rendering
// ---------------------------------------------------------------------------

/** Render one section: a `##` heading plus its claim lines (or `(none)`). */
function renderSection(section: Note["sections"][number], options: RenderOptions): string[] {
  const lines: string[] = [`## ${section.title}`, ""];
  if (section.claims.length === 0) {
    lines.push("- (none)", "");
    return lines;
  }
  for (const claim of section.claims) {
    lines.push(renderClaimLine(claim, options));
  }
  lines.push("");
  return lines;
}

/** Render the Proof index appendix: one anchored entry per unique ref. */
function renderProofIndex(
  section: Note["sections"][number],
  options: RenderOptions,
): string[] {
  const lines: string[] = [`## ${section.title}`, ""];
  if (section.claims.length === 0) {
    lines.push("- (none)", "");
    return lines;
  }
  for (const claim of section.claims) {
    const ref = claim.proofs[0];
    if (ref === undefined) continue; // validated notes always carry proofs
    // HTML anchor so the claim-line links resolve to this entry.
    lines.push(`<a id="${proofAnchor(ref)}"></a>`);
    lines.push(renderClaimLine(claim, options));
  }
  lines.push("");
  return lines;
}

// ---------------------------------------------------------------------------
// Note rendering
// ---------------------------------------------------------------------------

/**
 * Render a full note to deterministic markdown.
 *
 * Structure:
 *
 *     # Handoff note
 *
 *     - Branch: <branch>
 *     - Generated: <generatedAt>
 *
 *     ## What changed
 *     - <claim> — [git:<sha>](#proof-git-<sha>)
 *     ...
 *     ## What's blocked
 *     ...
 *     ## What to pick up
 *     ...
 *     ## Proof index
 *     <a id="proof-git-<sha>"></a>
 *     - commit <sha> — [git:<sha>](#proof-git-<sha>)
 *     ...
 *
 * The output always ends with exactly one trailing newline.
 */
export function renderNote(note: Note, options: RenderOptions = {}): string {
  const lines: string[] = [];
  lines.push("# Handoff note", "");
  lines.push(`- Branch: ${note.branch}`);
  lines.push(`- Generated: ${note.generatedAt}`, "");

  for (const section of note.sections) {
    if (section.id === "proof-index") {
      lines.push(...renderProofIndex(section, options));
    } else {
      lines.push(...renderSection(section, options));
    }
  }

  // Join with newlines and guarantee exactly one trailing newline.
  return lines.join("\n").replace(/\n+$/, "") + "\n";
}