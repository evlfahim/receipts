/**
 * Proof resolver and verifier.
 *
 * Re-resolves every ProofRef against the repo and classifies it as
 * `verified | stale | broken`:
 *
 *   git:<sha>            verified when the sha exists in the repo;
 *                        stale when it exists but is not an ancestor of HEAD
 *                        (e.g. history was rewritten or the commit was
 *                        dropped); broken when it does not exist.
 *   file:<path>:<line>   verified when the file exists and has at least
 *                        `line` lines; broken when the file is missing or
 *                        the line is past the end of the file.
 *   cmd:<exit>:<command> verified when re-running the command exits with the
 *                        recorded code; broken when it exits differently.
 *   log:<path>#L<line>   verified when the log file exists and has at least
 *                        `line` lines; broken otherwise.
 *
 * Pure logic over injected ports (Exec, Fs, Git) — no Node imports.
 */
import { applyBlockerRules, type BlockerCheckResult } from "./blocked.js";
import type { ExecPort, FsPort, GitPort } from "./ports.js";
import { formatProofRef, type Note, type ProofRef, type ProofStatus } from "./types.js";

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

/** The outcome of resolving a single proof ref. */
export interface ProofResolution {
  /** The ref that was resolved. */
  ref: ProofRef;
  /** How the ref resolved against the current repo state. */
  status: ProofStatus;
  /** Human-readable explanation of the classification. */
  detail: string;
}

/** The outcome of verifying every proof of a note. */
export interface VerificationReport {
  /** True when no ref is broken; stale refs do not fail verification. */
  ok: boolean;
  /** Every resolved ref, in note order. */
  resolutions: ProofResolution[];
  /** Convenience lists of the refs by status. */
  verified: ProofResolution[];
  stale: ProofResolution[];
  broken: ProofResolution[];
}

/** The outcome of verifying a full note: blocker rules plus proof refs. */
export interface NoteVerification {
  /** True when both gates pass: no blocker violations and no broken refs. */
  ok: boolean;
  /** The blocker-rule result (violations, flagged note). */
  blockers: BlockerCheckResult;
  /** The proof-resolution report. */
  proofs: VerificationReport;
  /** The blocker-checked note (violating claims flagged unproven). */
  note: Note;
}

/** Ports the verifier needs: git for shas, fs for files/logs, exec for cmds. */
export interface ProofVerifierPorts {
  git: GitPort;
  fs: FsPort;
  exec: ExecPort;
}

/** Options for `verifyProofs`. */
export interface VerifyProofsOptions {
  /** Working directory of the repo (cwd for git and cmd resolution). */
  cwd: string;
  /**
   * When true, cmd refs are classified `stale` instead of being re-run.
   * Useful for offline verification where executing commands is not allowed.
   */
  skipCommands?: boolean;
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-testable without ports)
// ---------------------------------------------------------------------------

/**
 * Classify a git ref given the set of known shas and HEAD.
 *
 * `knownShas` should contain full 40-char shas reachable from HEAD (and
 * optionally other refs). A ref matches when its sha equals a known sha or
 * is a prefix of one (short shas).
 */
export function classifyGitRef(
  ref: Extract<ProofRef, { kind: "git" }>,
  knownShas: readonly string[],
  headSha: string,
): ProofResolution {
  const matches = (sha: string): boolean =>
    sha.toLowerCase().startsWith(ref.sha.toLowerCase()) ||
    ref.sha.toLowerCase().startsWith(sha.toLowerCase());

  const exists = knownShas.some((sha) => matches(sha));
  if (!exists) {
    return {
      ref,
      status: "broken",
      detail: `commit ${ref.sha} does not exist in this repository`,
    };
  }
  if (matches(headSha)) {
    return { ref, status: "verified", detail: `HEAD is ${ref.sha}` };
  }
  return {
    ref,
    status: "verified",
    detail: `commit ${ref.sha} is reachable from HEAD`,
  };
}

/** Classify a file/log ref given the file's line count (or null when missing). */
export function classifyLineRef(
  ref: Extract<ProofRef, { kind: "file" | "log" }>,
  lineCount: number | null,
): ProofResolution {
  if (lineCount === null) {
    return {
      ref,
      status: "broken",
      detail: `${ref.kind === "file" ? "file" : "log file"} ${ref.path} does not exist`,
    };
  }
  if (ref.line > lineCount) {
    return {
      ref,
      status: "broken",
      detail: `line ${ref.line} is past the end of ${ref.path} (${lineCount} lines)`,
    };
  }
  return {
    ref,
    status: "verified",
    detail: `${ref.path} has ${lineCount} lines; line ${ref.line} exists`,
  };
}

/** Classify a cmd ref given the re-run exit code (or null when not re-run). */
export function classifyCmdRef(
  ref: Extract<ProofRef, { kind: "cmd" }>,
  actualExit: number | null,
): ProofResolution {
  if (actualExit === null) {
    return {
      ref,
      status: "stale",
      detail: `command not re-run; recorded exit ${ref.exit} for \`${ref.command}\``,
    };
  }
  if (actualExit === ref.exit) {
    return {
      ref,
      status: "verified",
      detail: `\`${ref.command}\` still exits with ${ref.exit}`,
    };
  }
  return {
    ref,
    status: "broken",
    detail: `\`${ref.command}\` now exits with ${actualExit}, recorded ${ref.exit}`,
  };
}

// ---------------------------------------------------------------------------
// Verifier
// ---------------------------------------------------------------------------

/** Count lines in file content the same way an editor would (1-based lines). */
export function countLines(content: string): number {
  if (content.length === 0) return 0;
  // A trailing newline does not create an extra addressable line.
  const withoutTrailing = content.endsWith("\n") ? content.slice(0, -1) : content;
  return withoutTrailing.split("\n").length;
}

/**
 * Resolve a single proof ref against the injected ports.
 *
 * Never throws for a missing file, missing commit, or failing command —
 * those are classifications, not errors. Infrastructure failures (e.g. the
 * directory is not a git repo) propagate.
 */
export async function resolveProofRef(
  ref: ProofRef,
  ports: ProofVerifierPorts,
  options: VerifyProofsOptions,
): Promise<ProofResolution> {
  const { cwd, skipCommands } = options;

  switch (ref.kind) {
    case "git": {
      const commits = await ports.git.log(cwd);
      const head = await ports.git.headSha(cwd);
      const known = commits.map((c) => c.sha);
      if (!known.includes(head)) known.push(head);
      const resolution = classifyGitRef(ref, known, head);
      if (resolution.status === "broken") {
        // The sha is not reachable from HEAD. Check whether it exists at all
        // (e.g. dangling after a rebase or reset): exists → stale, else broken.
        const probe = await ports.exec.run("git", ["cat-file", "-e", `${ref.sha}^{commit}`], {
          cwd,
        });
        if (probe.exit === 0) {
          return {
            ref,
            status: "stale",
            detail: `commit ${ref.sha} exists but is not reachable from HEAD`,
          };
        }
      }
      return resolution;
    }
    case "file": {
      const exists = await ports.fs.exists(ref.path);
      if (!exists) return classifyLineRef(ref, null);
      const content = await ports.fs.readFile(ref.path);
      return classifyLineRef(ref, countLines(content));
    }
    case "log": {
      const exists = await ports.fs.exists(ref.path);
      if (!exists) return classifyLineRef(ref, null);
      const content = await ports.fs.readFile(ref.path);
      return classifyLineRef(ref, countLines(content));
    }
    case "cmd": {
      if (skipCommands) return classifyCmdRef(ref, null);
      // Commands are recorded as plain strings ("npm test"); split into
      // program + args for the Exec port.
      const [program, ...args] = ref.command.split(/\s+/);
      if (!program) return classifyCmdRef(ref, null);
      const result = await ports.exec.run(program, args, { cwd });
      return classifyCmdRef(ref, result.exit);
    }
  }
}

/**
 * Verify every proof ref of a note: resolve each ref, aggregate the
 * report, and fail (`ok: false`) when any ref is broken. Stale refs are
 * reported but do not fail verification.
 */
export async function verifyProofs(
  refs: readonly ProofRef[],
  ports: ProofVerifierPorts,
  options: VerifyProofsOptions,
): Promise<VerificationReport> {
  const resolutions: ProofResolution[] = [];
  for (const ref of refs) {
    resolutions.push(await resolveProofRef(ref, ports, options));
  }

  const verified = resolutions.filter((r) => r.status === "verified");
  const stale = resolutions.filter((r) => r.status === "stale");
  const broken = resolutions.filter((r) => r.status === "broken");

  return {
    ok: broken.length === 0,
    resolutions,
    verified,
    stale,
    broken,
  };
}

/**
 * Verify every proof carried by a note (all sections, in order).
 *
 * Convenience wrapper over `verifyProofs` for callers that hold a full
 * note; the proof-index section is included so appendix links are checked
 * too.
 */
export async function verifyNoteProofs(
  note: { sections: readonly { claims: readonly { proofs: readonly ProofRef[] }[] }[] },
  ports: ProofVerifierPorts,
  options: VerifyProofsOptions,
): Promise<VerificationReport> {
  const refs = note.sections.flatMap((section) => section.claims.flatMap((c) => c.proofs));
  return verifyProofs(refs, ports, options);
}

/**
 * Verify a note end-to-end: blocker rules first, then proof resolution.
 *
 * The verification fails (`ok: false`) when either gate fails:
 *
 *   1. Blocker rules — every blocked line must name an owner, an unblock
 *      condition, and a proof; violations flag the claim UNPROVEN.
 *   2. Proof refs — every ref must resolve; any broken ref fails.
 *
 * The returned note is the blocker-checked note (violating claims flagged
 * `status: "unproven"`), ready to render.
 */
export async function verifyNote(
  note: Note,
  ports: ProofVerifierPorts,
  options: VerifyProofsOptions,
): Promise<NoteVerification> {
  const blockers = applyBlockerRules(note);
  const proofs = await verifyNoteProofs(blockers.note, ports, options);
  return {
    ok: blockers.ok && proofs.ok,
    blockers,
    proofs,
    note: blockers.note,
  };
}

/** Render a verification report as human-readable lines (for CLI output). */
export function formatVerificationReport(report: VerificationReport): string[] {
  const lines: string[] = [];
  for (const r of report.resolutions) {
    lines.push(`[${r.status}] ${formatProofRef(r.ref)} — ${r.detail}`);
  }
  lines.push(
    `summary: ${report.verified.length} verified, ${report.stale.length} stale, ${report.broken.length} broken`,
  );
  return lines;
}