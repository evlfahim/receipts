import { describe, expect, it } from "vitest";
import {
  SECTION_IDS,
  formatProofRef,
  parseProofRef,
  proofRefFromString,
  validateBlockedClaim,
  validateClaim,
  validateNote,
  validateProofRef,
  validateSection,
  type Claim,
  type Note,
  type ProofRef,
  type Section,
} from "./types.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeClaim(overrides: Partial<Claim> = {}): Claim {
  return {
    id: "c1",
    text: "Fixed the parser bug",
    proofs: [{ kind: "git", sha: "dcb60e9" }],
    ...overrides,
  };
}

function makeSection(overrides: Partial<Section> = {}): Section {
  return {
    id: "changed",
    title: "What changed",
    claims: [makeClaim()],
    ...overrides,
  };
}

function makeNote(overrides: Partial<Note> = {}): Note {
  return {
    version: 1,
    generatedAt: "2026-12-07T15:00:00Z",
    branch: "main",
    sections: [
      makeSection(),
      makeSection({ id: "blocked", title: "What's blocked", claims: [] }),
      makeSection({ id: "pickup", title: "What to pick up", claims: [] }),
      makeSection({ id: "proof-index", title: "Proof index", claims: [] }),
    ],
    ...overrides,
  };
}

function errorsOf(result: { ok: boolean; errors?: string[] }): string {
  return result.ok ? "" : (result.errors ?? []).join(" | ");
}

// ---------------------------------------------------------------------------
// Proof ref parsing
// ---------------------------------------------------------------------------

describe("parseProofRef", () => {
  it("accepts a git sha ref", () => {
    expect(parseProofRef("git:dcb60e9")).toEqual({ kind: "git", sha: "dcb60e9" });
    expect(parseProofRef("git:0123456789abcdef0123456789abcdef01234567")).toEqual({
      kind: "git",
      sha: "0123456789abcdef0123456789abcdef01234567",
    });
    // sha is normalized to lowercase
    expect(parseProofRef("git:DCB60E9")).toEqual({ kind: "git", sha: "dcb60e9" });
  });

  it("accepts a file:line ref", () => {
    expect(parseProofRef("file:src/types.ts:42")).toEqual({
      kind: "file",
      path: "src/types.ts",
      line: 42,
    });
    // path may contain colons; split on the LAST colon
    expect(parseProofRef("file:a:b/c.ts:7")).toEqual({ kind: "file", path: "a:b/c.ts", line: 7 });
  });

  it("accepts a cmd:exit:command ref", () => {
    expect(parseProofRef("cmd:0:npm test")).toEqual({ kind: "cmd", exit: 0, command: "npm test" });
    // command may contain colons; split on the FIRST colon after the kind
    expect(parseProofRef("cmd:1:node --flag=a:b")).toEqual({
      kind: "cmd",
      exit: 1,
      command: "node --flag=a:b",
    });
  });

  it("accepts a log:path#Lline ref", () => {
    expect(parseProofRef("log:.handoff/run.log#L12")).toEqual({
      kind: "log",
      path: ".handoff/run.log",
      line: 12,
    });
  });

  it("rejects malformed refs", () => {
    const bad = [
      "",
      "git:", // missing sha
      "git:not-a-sha!!", // non-hex
      "git:12345", // too short
      "file:src/types.ts", // missing line
      "file::42", // missing path
      "file:src/types.ts:0", // line must be >= 1
      "file:src/types.ts:07", // no leading zeros
      "cmd:npm test", // missing exit
      "cmd:-1:npm test", // negative exit
      "cmd:0:", // missing command
      "log:run.log", // missing #L
      "log:run.log#L0", // line must be >= 1
      "log:#L12", // missing path
      "jira:ABC-123", // unknown kind
      "no-colon-here", // no kind separator
      ":git:abc", // empty kind
      "git:abc:extra", // trailing junk
    ];
    for (const ref of bad) {
      expect(parseProofRef(ref), `expected ${JSON.stringify(ref)} to be rejected`).toBeNull();
    }
  });

  it("rejects non-string input", () => {
    expect(parseProofRef(null as unknown as string)).toBeNull();
    expect(parseProofRef(42 as unknown as string)).toBeNull();
  });
});

describe("formatProofRef", () => {
  it("round-trips every ref kind", () => {
    const refs: ProofRef[] = [
      { kind: "git", sha: "dcb60e9" },
      { kind: "file", path: "src/types.ts", line: 42 },
      { kind: "cmd", exit: 0, command: "npm test" },
      { kind: "log", path: ".handoff/run.log", line: 12 },
    ];
    for (const ref of refs) {
      expect(parseProofRef(formatProofRef(ref))).toEqual(ref);
    }
  });
});

describe("validateProofRef", () => {
  it("accepts well-formed ref objects", () => {
    expect(validateProofRef({ kind: "git", sha: "dcb60e9" }).ok).toBe(true);
    expect(validateProofRef({ kind: "file", path: "a.ts", line: 1 }).ok).toBe(true);
    expect(validateProofRef({ kind: "cmd", exit: 0, command: "npm test" }).ok).toBe(true);
    expect(validateProofRef({ kind: "log", path: "run.log", line: 3 }).ok).toBe(true);
  });

  it("rejects malformed ref objects", () => {
    expect(errorsOf(validateProofRef(null))).toMatch(/must be an object/);
    expect(errorsOf(validateProofRef({ kind: "git" }))).toMatch(/hex sha/);
    expect(errorsOf(validateProofRef({ kind: "git", sha: "xyz" }))).toMatch(/hex sha/);
    expect(errorsOf(validateProofRef({ kind: "file", path: "a.ts", line: 0 }))).toMatch(/positive integer line/);
    expect(errorsOf(validateProofRef({ kind: "file", path: "a.ts", line: 1.5 }))).toMatch(/positive integer line/);
    expect(errorsOf(validateProofRef({ kind: "cmd", exit: -1, command: "x" }))).toMatch(/non-negative/);
    expect(errorsOf(validateProofRef({ kind: "log", path: "", line: 1 }))).toMatch(/non-empty path/);
    expect(errorsOf(validateProofRef({ kind: "jira", id: 1 }))).toMatch(/unknown proof ref kind/);
  });
});

describe("proofRefFromString", () => {
  it("accepts a valid string and rejects a malformed one with a helpful error", () => {
    const good = proofRefFromString("git:dcb60e9");
    expect(good.ok).toBe(true);
    const bad = proofRefFromString("jira:ABC-1");
    expect(bad.ok).toBe(false);
    expect(errorsOf(bad)).toMatch(/malformed proof ref/);
  });
});

// ---------------------------------------------------------------------------
// Claims
// ---------------------------------------------------------------------------

describe("validateClaim", () => {
  it("accepts a well-formed claim", () => {
    const r = validateClaim(makeClaim());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.proofs).toHaveLength(1);
  });

  it("accepts a claim with multiple proofs and optional fields", () => {
    const r = validateClaim(
      makeClaim({
        proofs: [
          { kind: "git", sha: "dcb60e9" },
          { kind: "cmd", exit: 0, command: "npm test" },
        ],
        status: "proven",
        owner: "ana",
        unblock: "waiting on review",
      }),
    );
    expect(r.ok).toBe(true);
  });

  it("rejects a claim with no proofs", () => {
    const r = validateClaim(makeClaim({ proofs: [] }));
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toMatch(/at least one proof/);
  });

  it("rejects a claim missing id or text", () => {
    expect(errorsOf(validateClaim({ text: "x", proofs: [{ kind: "git", sha: "dcb60e9" }] }))).toMatch(/non-empty id/);
    expect(errorsOf(validateClaim({ id: "c1", proofs: [{ kind: "git", sha: "dcb60e9" }] }))).toMatch(/non-empty text/);
  });

  it("rejects a claim whose proofs contain a malformed ref", () => {
    const r = validateClaim(makeClaim({ proofs: [{ kind: "git", sha: "nope" }] }));
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toMatch(/proofs\[0\]/);
    expect(errorsOf(r)).toMatch(/hex sha/);
  });

  it("rejects a claim with an invalid status", () => {
    expect(errorsOf(validateClaim(makeClaim({ status: "maybe" as Claim["status"] })))).toMatch(/status/);
  });

  it("rejects non-object input", () => {
    expect(errorsOf(validateClaim("hello"))).toMatch(/must be an object/);
  });
});

describe("validateBlockedClaim", () => {
  it("accepts a blocked claim with owner, unblock, and proof", () => {
    const r = validateBlockedClaim(
      makeClaim({ owner: "ana", unblock: "needs staging credentials" }),
    );
    expect(r.ok).toBe(true);
  });

  it("flags a blocked claim missing owner as UNPROVEN-worthy failure", () => {
    const r = validateBlockedClaim(makeClaim({ unblock: "waiting" }));
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toMatch(/must name an owner/);
  });

  it("flags a blocked claim missing unblock condition", () => {
    const r = validateBlockedClaim(makeClaim({ owner: "ana" }));
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toMatch(/unblock condition/);
  });

  it("flags a blocked claim with no proof", () => {
    const r = validateBlockedClaim(makeClaim({ owner: "ana", unblock: "waiting", proofs: [] }));
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toMatch(/at least one proof/);
  });
});

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

describe("validateSection", () => {
  it("accepts a well-formed section", () => {
    const r = validateSection(makeSection());
    expect(r.ok).toBe(true);
  });

  it("accepts a section with an empty claims array", () => {
    expect(validateSection(makeSection({ claims: [] })).ok).toBe(true);
  });

  it("rejects an unknown section id", () => {
    const r = validateSection(makeSection({ id: "random" as Section["id"] }));
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toMatch(/section id must be one of/);
  });

  it("rejects duplicate claim ids within a section", () => {
    const r = validateSection(
      makeSection({ claims: [makeClaim(), makeClaim({ text: "second line" })] }),
    );
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toMatch(/duplicate claim id c1/);
  });

  it("rejects a section missing claims array", () => {
    expect(errorsOf(validateSection({ id: "changed", title: "x" }))).toMatch(/claims array/);
  });

  it("exposes exactly the three fixed sections plus the proof index", () => {
    expect(SECTION_IDS).toEqual(["changed", "blocked", "pickup", "proof-index"]);
  });
});

// ---------------------------------------------------------------------------
// Notes
// ---------------------------------------------------------------------------

describe("validateNote", () => {
  it("accepts a well-formed note", () => {
    expect(validateNote(makeNote()).ok).toBe(true);
  });

  it("rejects a wrong version", () => {
    const r = validateNote(makeNote({ version: 2 as Note["version"] }));
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toMatch(/version must be 1/);
  });

  it("rejects a non-ISO generatedAt timestamp", () => {
    expect(errorsOf(validateNote(makeNote({ generatedAt: "yesterday" })))).toMatch(/ISO-8601/);
    expect(validateNote(makeNote({ generatedAt: "2026-12-07T15:00:00+01:00" })).ok).toBe(true);
  });

  it("rejects a missing branch", () => {
    expect(errorsOf(validateNote(makeNote({ branch: "" })))).toMatch(/branch/);
  });

  it("rejects sections out of canonical order", () => {
    const note = makeNote();
    const r = validateNote({
      ...note,
      sections: [note.sections[1], note.sections[0], note.sections[2], note.sections[3]],
    });
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toMatch(/canonical order/);
  });

  it("rejects duplicate section ids", () => {
    const note = makeNote();
    const r = validateNote({
      ...note,
      sections: [note.sections[0], note.sections[0], note.sections[2], note.sections[3]],
    });
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toMatch(/duplicate section id changed/);
  });

  it("rejects non-object input", () => {
    expect(errorsOf(validateNote(7))).toMatch(/must be an object/);
  });
});