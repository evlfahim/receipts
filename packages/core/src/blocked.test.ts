/**
 * Tests for the blocker rules (step 7).
 *
 * Covers both paths:
 *   - pass: a blocked line with owner + unblock condition + proof passes
 *     blocker rules and full note verification;
 *   - fail: a blocked line missing any of the three is flagged UNPROVEN,
 *     the rendered line carries the **UNPROVEN** marker, and verification
 *     fails (ok: false) even when every proof ref resolves cleanly.
 */
import { describe, expect, it } from "vitest";

import {
  applyBlockerRules,
  buildBlockedClaims,
  checkBlockers,
  checkBlockedClaim,
  collectEvidence,
  formatBlockerReport,
  formatBlockerViolations,
  renderNote,
  unprovenProofRefs,
  validateNote,
  verifyNote,
  type BlockerViolation,
  type Claim,
  type ExecPort,
  type FsPort,
  type GitPort,
  type Note,
  type ProofRef,
} from "./index.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ref: ProofRef = { kind: "git", sha: "dcb60e9" };

function makeClaim(overrides: Partial<Claim> = {}): Claim {
  return {
    id: "blocked:api",
    text: "API deploy is waiting on the staging database",
    proofs: [ref],
    owner: "ana",
    unblock: "staging database restored",
    ...overrides,
  };
}

function makeNote(claims: Claim[]): Note {
  return {
    version: 1,
    generatedAt: "2026-12-07T12:00:00Z",
    branch: "main",
    sections: [
      { id: "changed", title: "What changed", claims: [] },
      { id: "blocked", title: "What's blocked", claims },
      { id: "pickup", title: "What to pick up", claims: [] },
      {
        id: "proof-index",
        title: "Proof index",
        claims: [
          { id: "proof:git", text: "commit dcb60e9", proofs: [ref] },
        ],
      },
    ],
  };
}

/** Ports that resolve everything cleanly: no broken refs, ever. */
const cleanPorts = {
  git: {
    async log() {
      return [{ sha: "dcb60e9".padEnd(40, "0"), shortSha: "dcb60e9", subject: "x" }];
    },
    async headSha() {
      return "dcb60e9".padEnd(40, "0");
    },
    async branch() {
      return "main";
    },
    async diffNameOnly() {
      return [];
    },
    async statusPorcelain() {
      return [];
    },
    async collect() {
      return {
        branch: "main",
        headSha: "dcb60e9".padEnd(40, "0"),
        commits: [{ sha: "dcb60e9".padEnd(40, "0"), shortSha: "dcb60e9", subject: "x" }],
        changedFiles: [],
      };
    },
  } as unknown as GitPort,
  fs: {
    async exists() {
      return true;
    },
    async readFile() {
      return "line1\nline2\nline3\n";
    },
  } as unknown as FsPort,
  exec: {
    async run() {
      return { exit: 0, stdout: "", stderr: "" };
    },
  } as unknown as ExecPort,
};

// ---------------------------------------------------------------------------
// checkBlockedClaim (pure rule)
// ---------------------------------------------------------------------------

describe("checkBlockedClaim", () => {
  it("passes a claim with owner, unblock, and proof", () => {
    expect(checkBlockedClaim(makeClaim())).toEqual([]);
  });

  it("flags a missing owner", () => {
    const v = checkBlockedClaim(makeClaim({ owner: undefined }));
    expect(v).toHaveLength(1);
    expect(v[0].kind).toBe("missing-owner");
    expect(v[0].claimId).toBe("blocked:api");
  });

  it("flags a missing unblock condition", () => {
    const v = checkBlockedClaim(makeClaim({ unblock: undefined }));
    expect(v.map((x) => x.kind)).toEqual(["missing-unblock"]);
  });

  it("flags a missing proof", () => {
    const v = checkBlockedClaim(makeClaim({ proofs: [] }));
    expect(v.map((x) => x.kind)).toEqual(["missing-proof"]);
  });

  it("treats blank owner/unblock strings as missing", () => {
    const v = checkBlockedClaim(makeClaim({ owner: "   ", unblock: "" }));
    expect(v.map((x) => x.kind)).toEqual(["missing-owner", "missing-unblock"]);
  });

  it("reports every violation at once", () => {
    const v = checkBlockedClaim(makeClaim({ owner: undefined, unblock: undefined, proofs: [] }));
    expect(v.map((x) => x.kind)).toEqual(["missing-owner", "missing-unblock", "missing-proof"]);
  });
});

// ---------------------------------------------------------------------------
// applyBlockerRules
// ---------------------------------------------------------------------------

describe("applyBlockerRules", () => {
  it("passes a fully proven blocked section", () => {
    const note = makeNote([makeClaim()]);
    const result = applyBlockerRules(note);
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.note.sections[1].claims[0].status).toBeUndefined();
  });

  it("flags a violating claim as unproven and fails", () => {
    const note = makeNote([makeClaim({ owner: undefined })]);
    const result = applyBlockerRules(note);
    expect(result.ok).toBe(false);
    expect(result.violations).toHaveLength(1);
    expect(result.note.sections[1].claims[0].status).toBe("unproven");
  });

  it("leaves non-blocked sections untouched", () => {
    const changedClaim = makeClaim({ id: "commit:x", owner: undefined, unblock: undefined });
    const note = makeNote([]);
    note.sections[0].claims = [changedClaim];
    const result = applyBlockerRules(note);
    // A claim without owner in the changed section is NOT a blocker violation.
    expect(result.ok).toBe(true);
    expect(result.note.sections[0].claims[0].status).toBeUndefined();
  });

  it("does not mutate the input note", () => {
    const note = makeNote([makeClaim({ unblock: undefined })]);
    const result = applyBlockerRules(note);
    expect(note.sections[1].claims[0].status).toBeUndefined();
    expect(result.note).not.toBe(note);
  });

  it("checkBlockers reports the same verdict without rewriting", () => {
    const good = makeNote([makeClaim()]);
    const bad = makeNote([makeClaim({ proofs: [] })]);
    expect(checkBlockers(good).ok).toBe(true);
    const badResult = checkBlockers(bad);
    expect(badResult.ok).toBe(false);
    expect(badResult.violations[0].kind).toBe("missing-proof");
  });
});

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

describe("blocker report formatting", () => {
  it("renders one line per violation plus a summary", () => {
    const violations: BlockerViolation[] = [
      { claimId: "blocked:api", kind: "missing-owner", detail: "blocked claim blocked:api does not name an owner" },
    ];
    const lines = formatBlockerViolations(violations);
    expect(lines[0]).toBe("[unproven] blocked claim blocked:api does not name an owner");
  });

  it("formatBlockerReport is empty when there are no violations", () => {
    const result = applyBlockerRules(makeNote([makeClaim()]));
    expect(formatBlockerReport(result)).toEqual([]);
  });

  it("formatBlockerReport ends with a summary line", () => {
    const result = applyBlockerRules(makeNote([makeClaim({ owner: undefined })]));
    const lines = formatBlockerReport(result);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("summary: 1 unproven blocker violation(s)");
  });

  it("unprovenProofRefs lists the refs of unproven claims", () => {
    const note = makeNote([makeClaim({ owner: undefined })]);
    const flagged = applyBlockerRules(note).note;
    expect(unprovenProofRefs(flagged)).toEqual(["git:dcb60e9"]);
  });
});

// ---------------------------------------------------------------------------
// verifyNote: blocker gate + proof gate
// ---------------------------------------------------------------------------

describe("verifyNote", () => {
  it("passes when the blocked line is fully proven and refs resolve", async () => {
    const note = makeNote([makeClaim()]);
    const result = await verifyNote(note, cleanPorts, { cwd: "/repo" });
    expect(result.ok).toBe(true);
    expect(result.blockers.violations).toEqual([]);
    expect(result.proofs.ok).toBe(true);
  });

  it("fails on a blocker violation even when every ref resolves", async () => {
    const note = makeNote([makeClaim({ unblock: undefined })]);
    const result = await verifyNote(note, cleanPorts, { cwd: "/repo" });
    expect(result.ok).toBe(false);
    expect(result.blockers.ok).toBe(false);
    expect(result.proofs.ok).toBe(true); // refs are fine; the blocker gate fails
  });

  it("fails when both gates fail", async () => {
    const note = makeNote([makeClaim({ owner: undefined })]);
    const result = await verifyNote(note, cleanPorts, { cwd: "/repo" });
    expect(result.ok).toBe(false);
    expect(result.blockers.ok).toBe(false);
  });

  it("returns the flagged note ready to render", async () => {
    const note = makeNote([makeClaim({ proofs: [] })]);
    const result = await verifyNote(note, cleanPorts, { cwd: "/repo" });
    expect(result.note.sections[1].claims[0].status).toBe("unproven");
  });
});

// ---------------------------------------------------------------------------
// Rendered output carries the UNPROVEN marker
// ---------------------------------------------------------------------------

describe("rendered blocked lines", () => {
  it("marks a violating blocked line UNPROVEN", () => {
    const note = makeNote([makeClaim({ owner: undefined })]);
    const md = renderNote(applyBlockerRules(note).note);
    expect(md).toContain("**UNPROVEN**");
    expect(md).toContain("API deploy is waiting on the staging database");
  });

  it("does not mark a fully proven blocked line", () => {
    const md = renderNote(makeNote([makeClaim()]));
    expect(md).not.toContain("**UNPROVEN**");
  });
});

// ---------------------------------------------------------------------------
// Collector integration: buildBlockedClaims + collectEvidence
// ---------------------------------------------------------------------------

describe("buildBlockedClaims", () => {
  it("builds proven claims from complete entries", () => {
    const claims = buildBlockedClaims([
      { id: "api", text: "API deploy blocked", owner: "ana", unblock: "db restored", proofs: [ref] },
    ]);
    expect(claims).toHaveLength(1);
    expect(claims[0].status).toBeUndefined();
    expect(claims[0].owner).toBe("ana");
    expect(claims[0].unblock).toBe("db restored");
    expect(claims[0].id).toBe("blocked:api");
  });

  it("flags incomplete entries as unproven", () => {
    const claims = buildBlockedClaims([
      { id: "api", text: "API deploy blocked", proofs: [ref] }, // no owner, no unblock
    ]);
    expect(claims[0].status).toBe("unproven");
    expect(claims[0].owner).toBeUndefined();
    expect(claims[0].unblock).toBeUndefined();
  });

  it("defaults to an empty list", () => {
    expect(buildBlockedClaims()).toEqual([]);
  });
});

describe("collectEvidence with blockers", () => {
  it("carries blocked entries into the note and passes blocker rules when complete", async () => {
    const result = await collectEvidence(
      { fs: cleanPorts.fs, git: cleanPorts.git, exec: cleanPorts.exec },
      {
        cwd: "/repo",
        generatedAt: "2026-12-07T12:00:00Z",
        skipTests: true,
        blocked: [
          { id: "api", text: "API deploy blocked", owner: "ana", unblock: "db restored", proofs: [ref] },
        ],
      },
    );
    const validated = validateNote(result.note);
    expect(validated.ok).toBe(true);
    const check = applyBlockerRules(result.note);
    expect(check.ok).toBe(true);
    expect(result.note.sections[1].claims[0].text).toBe("API deploy blocked");
  });

  it("an incomplete blocked entry fails blocker rules after collection", async () => {
    const result = await collectEvidence(
      { fs: cleanPorts.fs, git: cleanPorts.git, exec: cleanPorts.exec },
      {
        cwd: "/repo",
        generatedAt: "2026-12-07T12:00:00Z",
        skipTests: true,
        blocked: [{ id: "api", text: "API deploy blocked", proofs: [ref] }],
      },
    );
    const check = applyBlockerRules(result.note);
    expect(check.ok).toBe(false);
    expect(check.violations.map((v) => v.kind)).toEqual(["missing-owner", "missing-unblock"]);
    expect(result.note.sections[1].claims[0].status).toBe("unproven");
  });
});