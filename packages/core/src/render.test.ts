/**
 * Tests for the deterministic markdown renderer.
 *
 * Covers: snapshot stability (byte-identical output for the same note),
 * the "every claim line ends with its proof link" invariant, proof anchors
 * and links, blocked-claim metadata, UNPROVEN flags, verification status
 * markers, and empty sections.
 */
import { describe, expect, it } from "vitest";
import {
  formatProofRef,
  proofAnchor,
  proofLink,
  renderClaimLine,
  renderNote,
  type Claim,
  type Note,
  type ProofRef,
  type ProofStatus,
  type Section,
} from "./index.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const GIT_REF: ProofRef = { kind: "git", sha: "dcb60e9" };
const FILE_REF: ProofRef = { kind: "file", path: "packages/core/src/types.ts", line: 42 };
const CMD_REF: ProofRef = { kind: "cmd", exit: 1, command: "npm test" };
const LOG_REF: ProofRef = { kind: "log", path: ".handoff/run.log", line: 12 };

function claim(id: string, text: string, proofs: ProofRef[], extra: Partial<Claim> = {}): Claim {
  return { id, text, proofs, ...extra };
}

function makeNote(overrides: Partial<Note> = {}): Note {
  const changed: Section = {
    id: "changed",
    title: "What changed",
    claims: [
      claim("commit:dcb60e9", "Step 5: evidence collector", [GIT_REF]),
      claim("file:README.md", "changed README.md", [FILE_REF]),
    ],
  };
  const blocked: Section = {
    id: "blocked",
    title: "What's blocked",
    claims: [
      claim("blocked:webhook", "webhook delivery is disabled", [LOG_REF], {
        owner: "ops",
        unblock: "allowlist destination in config",
      }),
    ],
  };
  const pickup: Section = {
    id: "pickup",
    title: "What to pick up",
    claims: [claim("pickup:npm test", "failing check: `npm test` exits with 1", [CMD_REF])],
  };
  const proofIndex: Section = {
    id: "proof-index",
    title: "Proof index",
    claims: [
      claim("proof:git", "commit dcb60e9", [GIT_REF]),
      claim("proof:file", "file packages/core/src/types.ts", [FILE_REF]),
      claim("proof:cmd", "command `npm test` (exit 1)", [CMD_REF]),
      claim("proof:log", "log .handoff/run.log#L12", [LOG_REF]),
    ],
  };
  return {
    version: 1,
    generatedAt: "2026-12-07T12:00:00Z",
    branch: "main",
    sections: [changed, blocked, pickup, proofIndex],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Anchors and links
// ---------------------------------------------------------------------------

describe("proofAnchor", () => {
  it("slugifies each ref kind deterministically", () => {
    expect(proofAnchor(GIT_REF)).toBe("proof-git-dcb60e9");
    expect(proofAnchor(FILE_REF)).toBe("proof-file-packages-core-src-types-ts-42");
    expect(proofAnchor(CMD_REF)).toBe("proof-cmd-1-npm-test");
    expect(proofAnchor(LOG_REF)).toBe("proof-log-handoff-run-log-l12");
  });

  it("is stable across calls and case-insensitive", () => {
    expect(proofAnchor({ kind: "git", sha: "DCB60E9" })).toBe(proofAnchor(GIT_REF));
  });
});

describe("proofLink", () => {
  it("renders a markdown link to the anchor", () => {
    expect(proofLink(GIT_REF)).toBe("[git:dcb60e9](#proof-git-dcb60e9)");
  });

  it("appends stale and broken markers", () => {
    expect(proofLink(GIT_REF, "stale")).toBe("[git:dcb60e9 ⚠stale](#proof-git-dcb60e9)");
    expect(proofLink(GIT_REF, "broken")).toBe("[git:dcb60e9 ✗broken](#proof-git-dcb60e9)");
    expect(proofLink(GIT_REF, "verified")).toBe("[git:dcb60e9](#proof-git-dcb60e9)");
  });
});

// ---------------------------------------------------------------------------
// Claim lines
// ---------------------------------------------------------------------------

describe("renderClaimLine", () => {
  it("ends every claim line with its proof link", () => {
    const line = renderClaimLine(claim("c1", "did a thing", [GIT_REF]));
    expect(line).toBe("- did a thing — [git:dcb60e9](#proof-git-dcb60e9)");
    expect(line.endsWith(")")).toBe(true);
    expect(line).toContain("[git:dcb60e9](#proof-git-dcb60e9)");
  });

  it("joins multiple proof links with ·", () => {
    const line = renderClaimLine(claim("c2", "two proofs", [GIT_REF, FILE_REF]));
    expect(line).toBe(
      "- two proofs — [git:dcb60e9](#proof-git-dcb60e9) · [file:packages/core/src/types.ts:42](#proof-file-packages-core-src-types-ts-42)",
    );
  });

  it("renders owner and unblock between text and links", () => {
    const line = renderClaimLine(
      claim("c3", "blocked thing", [LOG_REF], { owner: "ops", unblock: "get creds" }),
    );
    expect(line).toBe(
      "- blocked thing — owner: ops — unblock: get creds — [log:.handoff/run.log#L12](#proof-log-handoff-run-log-l12)",
    );
  });

  it("flags unproven claims", () => {
    const line = renderClaimLine(claim("c4", "no proof yet", [GIT_REF], { status: "unproven" }));
    expect(line.startsWith("- **UNPROVEN** ")).toBe(true);
    expect(line.endsWith("[git:dcb60e9](#proof-git-dcb60e9)")).toBe(true);
  });

  it("applies verification status markers from options", () => {
    const line = renderClaimLine(claim("c5", "stale thing", [GIT_REF]), {
      statuses: { [formatProofRef(GIT_REF)]: "stale" },
    });
    expect(line).toBe("- stale thing — [git:dcb60e9 ⚠stale](#proof-git-dcb60e9)");
  });
});

// ---------------------------------------------------------------------------
// Full note rendering
// ---------------------------------------------------------------------------

describe("renderNote", () => {
  it("renders the three sections plus the proof index appendix", () => {
    const md = renderNote(makeNote());
    expect(md).toContain("# Handoff note");
    expect(md).toContain("- Branch: main");
    expect(md).toContain("- Generated: 2026-12-07T12:00:00Z");
    expect(md).toContain("## What changed");
    expect(md).toContain("## What's blocked");
    expect(md).toContain("## What to pick up");
    expect(md).toContain("## Proof index");
    // Section order is preserved.
    const order = ["## What changed", "## What's blocked", "## What to pick up", "## Proof index"].map(
      (h) => md.indexOf(h),
    );
    expect(order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1]))).toBe(true);
  });

  it("is deterministic: the same note renders byte-identical markdown", () => {
    const note = makeNote();
    const a = renderNote(note);
    const b = renderNote(note);
    expect(a).toBe(b);
    // Also stable across a structurally identical but distinct object.
    expect(renderNote(makeNote())).toBe(a);
  });

  it("snapshot: full note output is stable", () => {
    const md = renderNote(makeNote());
    expect(md).toBe(
      [
        "# Handoff note",
        "",
        "- Branch: main",
        "- Generated: 2026-12-07T12:00:00Z",
        "",
        "## What changed",
        "",
        "- Step 5: evidence collector — [git:dcb60e9](#proof-git-dcb60e9)",
        "- changed README.md — [file:packages/core/src/types.ts:42](#proof-file-packages-core-src-types-ts-42)",
        "",
        "## What's blocked",
        "",
        "- webhook delivery is disabled — owner: ops — unblock: allowlist destination in config — [log:.handoff/run.log#L12](#proof-log-handoff-run-log-l12)",
        "",
        "## What to pick up",
        "",
        "- failing check: `npm test` exits with 1 — [cmd:1:npm test](#proof-cmd-1-npm-test)",
        "",
        "## Proof index",
        "",
        '<a id="proof-git-dcb60e9"></a>',
        "- commit dcb60e9 — [git:dcb60e9](#proof-git-dcb60e9)",
        '<a id="proof-file-packages-core-src-types-ts-42"></a>',
        "- file packages/core/src/types.ts — [file:packages/core/src/types.ts:42](#proof-file-packages-core-src-types-ts-42)",
        '<a id="proof-cmd-1-npm-test"></a>',
        "- command `npm test` (exit 1) — [cmd:1:npm test](#proof-cmd-1-npm-test)",
        '<a id="proof-log-handoff-run-log-l12"></a>',
        "- log .handoff/run.log#L12 — [log:.handoff/run.log#L12](#proof-log-handoff-run-log-l12)",
        "",
      ].join("\n"),
    );
  });

  it("every rendered claim line ends with its proof link", () => {
    const md = renderNote(makeNote());
    const claimLines = md
      .split("\n")
      .filter((l) => l.startsWith("- ") && !l.startsWith("- Branch:") && !l.startsWith("- Generated:") && l !== "- (none)");
    expect(claimLines.length).toBeGreaterThan(0);
    for (const line of claimLines) {
      // Ends with a markdown link (possibly after a · separator).
      expect(line).toMatch(/\]\(#proof-[a-z0-9-]+\)$/);
    }
  });

  it("every claim-line link resolves to an anchor in the proof index", () => {
    const md = renderNote(makeNote());
    const anchors = new Set(
      [...md.matchAll(/<a id="([^"]+)"><\/a>/g)].map((m) => m[1]),
    );
    const links = [...md.matchAll(/\]\(#([^)]+)\)/g)].map((m) => m[1]);
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(anchors.has(link)).toBe(true);
    }
  });

  it("renders empty sections as (none)", () => {
    const note = makeNote({
      sections: makeNote().sections.map((s) => ({ ...s, claims: [] })),
    });
    const md = renderNote(note);
    expect(md.match(/- \(none\)/g)).toHaveLength(4);
  });

  it("ends with exactly one trailing newline", () => {
    const md = renderNote(makeNote());
    expect(md.endsWith("\n")).toBe(true);
    expect(md.endsWith("\n\n")).toBe(false);
  });

  it("marks stale and broken refs when statuses are provided", () => {
    const statuses: Record<string, ProofStatus> = {
      [formatProofRef(GIT_REF)]: "stale",
      [formatProofRef(CMD_REF)]: "broken",
    };
    const md = renderNote(makeNote(), { statuses });
    expect(md).toContain("[git:dcb60e9 ⚠stale](#proof-git-dcb60e9)");
    expect(md).toContain("[cmd:1:npm test ✗broken](#proof-cmd-1-npm-test)");
    // Unmarked refs stay clean.
    expect(md).toContain("[log:.handoff/run.log#L12](#proof-log-handoff-run-log-l12)");
  });
});