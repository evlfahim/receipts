/**
 * Tests for the evidence collector.
 *
 * Pure helpers are unit-tested directly; the full `collectEvidence` flow is
 * driven against a real fixture repo in the OS temp folder (deleted in
 * afterAll) with a real Fs port backed by node:fs, covering first-run and
 * incremental runs.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  buildChangedClaims,
  buildPickupClaims,
  buildProofIndexClaims,
  claimId,
  collectEvidence,
  createGitAdapter,
  formatMarker,
  HANDOFF_DIR,
  MARKER_PATH,
  parseMarker,
  readMarker,
  type ExecPort,
  type FsPort,
  type Section,
  type TestCommand,
  validateNote,
} from "./index.js";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Real Fs port backed by node:fs (paths are used as given)
// ---------------------------------------------------------------------------

const realFs: FsPort = {
  async readFile(path) {
    return readFile(path, "utf8");
  },
  async writeFile(path, content) {
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, content);
  },
  async appendFile(path, content) {
    await mkdir(join(path, ".."), { recursive: true });
    const { appendFile } = await import("node:fs/promises");
    await appendFile(path, content);
  },
  async atomicWriteFile(path, content) {
    const { rename } = await import("node:fs/promises");
    await mkdir(join(path, ".."), { recursive: true });
    const tmp = `${path}.tmp`;
    await writeFile(tmp, content);
    await rename(tmp, path);
  },
  async exists(path) {
    try {
      await readFile(path);
      return true;
    } catch {
      return false;
    }
  },
  async isDirectory(path) {
    const { stat } = await import("node:fs/promises");
    try {
      return (await stat(path)).isDirectory();
    } catch {
      return false;
    }
  },
  async listDir(path) {
    const { readdir } = await import("node:fs/promises");
    return readdir(path);
  },
  async mkdirp(path) {
    await mkdir(path, { recursive: true });
  },
  async rmFile(path) {
    await rm(path, { force: true });
  },
};

// ---------------------------------------------------------------------------
// Real Exec port (delegates to child_process; exit codes are data)
// ---------------------------------------------------------------------------

const realExec: ExecPort = {
  async run(command, args, options) {
    try {
      const { stdout, stderr } = await execFileAsync(command, args, {
        cwd: options?.cwd,
        env: { ...process.env, ...(options?.env ?? {}) } as NodeJS.ProcessEnv,
      });
      return { exit: 0, stdout: stdout.replace(/\n$/, ""), stderr: stderr.replace(/\n$/, "") };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { exit: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    }
  },
};

// A fake exec for test-command capture: scripted by "program args" so
// empty-arg commands like `true` are matched.
const TESTS: readonly TestCommand[] = [
  { program: "true", args: [], label: "true" },
  { program: "false", args: [], label: "false" },
];

const TEST_SCRIPT: Record<string, { exit: number; stdout?: string }> = {
  true: { exit: 0 },
  false: { exit: 1 },
};

function fakeExecByLabel(script: Record<string, { exit: number; stdout?: string }>): ExecPort {
  return {
    async run(command, args) {
      // Git plumbing goes through the real exec; only test commands are scripted.
      if (command !== "git") {
        const key = [command, ...args].join(" ").trim();
        const entry = script[key];
        if (!entry) throw new Error(`unexpected command: ${key}`);
        return { exit: entry.exit, stdout: entry.stdout ?? "", stderr: "" };
      }
      return realExec.run(command, args);
    },
  };
}

// ---------------------------------------------------------------------------
// Pure helper tests
// ---------------------------------------------------------------------------

describe("parseMarker / formatMarker", () => {
  it("round-trips a valid marker", () => {
    const marker = {
      version: 1 as const,
      headSha: "DCB60E9ABCDEF",
      recordedAt: "2026-12-07T12:00:00Z",
    };
    const parsed = parseMarker(formatMarker(marker));
    expect(parsed).toEqual({ version: 1, headSha: "dcb60e9abcdef", recordedAt: "2026-12-07T12:00:00Z" });
  });

  it("rejects malformed markers", () => {
    expect(parseMarker("not json")).toBeNull();
    expect(parseMarker(JSON.stringify({ version: 2, headSha: "abc1234", recordedAt: "x" }))).toBeNull();
    expect(parseMarker(JSON.stringify({ version: 1, headSha: "zzz", recordedAt: "x" }))).toBeNull();
    expect(parseMarker(JSON.stringify({ version: 1, recordedAt: "x" }))).toBeNull();
    expect(parseMarker(JSON.stringify({ version: 1, headSha: "abc1234" }))).toBeNull();
  });
});

describe("buildChangedClaims", () => {
  it("proves each commit with its short sha and each file with file:<path>:1", () => {
    const claims = buildChangedClaims(
      [{ shortSha: "aaa1111", subject: "add types" }],
      ["src/types.ts", "README.md"],
    );
    expect(claims).toEqual([
      {
        id: "commit:aaa1111",
        text: "add types",
        proofs: [{ kind: "git", sha: "aaa1111" }],
      },
      {
        id: "file:src/types.ts",
        text: "changed src/types.ts",
        proofs: [{ kind: "file", path: "src/types.ts", line: 1 }],
      },
      {
        id: "file:README.md",
        text: "changed README.md",
        proofs: [{ kind: "file", path: "README.md", line: 1 }],
      },
    ]);
  });

  it("returns an empty list when there is no evidence", () => {
    expect(buildChangedClaims([], [])).toEqual([]);
  });
});

describe("buildPickupClaims", () => {
  it("only failing commands become pickup claims with cmd proofs", () => {
    const claims = buildPickupClaims([
      { exit: 0, label: "npm test" },
      { exit: 1, label: "npm run lint" },
    ]);
    expect(claims).toEqual([
      {
        id: "pickup:npm run lint",
        text: "failing check: `npm run lint` exits with 1",
        proofs: [{ kind: "cmd", exit: 1, command: "npm run lint" }],
      },
    ]);
  });
});

describe("buildProofIndexClaims", () => {
  it("collects unique refs across sections in order", () => {
    const sections: Section[] = [
      {
        id: "changed",
        title: "What changed",
        claims: [
          {
            id: "c1",
            text: "a",
            proofs: [{ kind: "git", sha: "aaa1111" }, { kind: "file", path: "a.ts", line: 1 }],
          },
          {
            id: "c2",
            text: "b",
            // Duplicate ref: must not appear twice in the index.
            proofs: [{ kind: "git", sha: "aaa1111" }],
          },
        ],
      },
    ];
    const claims = buildProofIndexClaims(sections);
    expect(claims).toHaveLength(2);
    expect(claims[0]?.text).toBe("commit aaa1111");
    expect(claims[1]?.text).toBe("file a.ts");
  });
});

describe("claimId", () => {
  it("is deterministic and namespaced", () => {
    expect(claimId("commit", "aaa1111")).toBe("commit:aaa1111");
    expect(claimId("commit", "aaa1111")).toBe(claimId("commit", "aaa1111"));
  });
});

// ---------------------------------------------------------------------------
// Fixture repo for the full collectEvidence flow
// ---------------------------------------------------------------------------

let repoDir: string;
let firstSha: string;
let secondSha: string;

async function gitIn(dir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd: dir });
  return stdout.trim();
}

async function commitAll(dir: string, message: string): Promise<string> {
  await gitIn(dir, ["add", "-A"]);
  await gitIn(dir, ["commit", "-m", message]);
  return gitIn(dir, ["rev-parse", "HEAD"]);
}

beforeAll(async () => {
  repoDir = await mkdtemp(join(tmpdir(), "receipts-collect-fixture-"));
  await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
  for (const args of [
    ["config", "user.name", "Fixture"],
    ["config", "user.email", "fixture@example.com"],
    ["config", "commit.gpgsign", "false"],
  ]) {
    await execFileAsync("git", args, { cwd: repoDir });
  }
  await writeFile(join(repoDir, "a.txt"), "one\n");
  firstSha = await commitAll(repoDir, "first commit");
  await writeFile(join(repoDir, "b.txt"), "two\n");
  secondSha = await commitAll(repoDir, "second commit");
});

afterAll(async () => {
  if (repoDir) {
    await rm(repoDir, { recursive: true, force: true });
  }
});

describe("collectEvidence (real fixture repo)", () => {
  it("first run: no marker means the whole history is reported", async () => {
    const git = createGitAdapter(realExec);
    const result = await collectEvidence(
      { fs: realFs, git, exec: fakeExecByLabel(TEST_SCRIPT) },
      { cwd: repoDir, generatedAt: "2026-12-07T12:00:00Z", testCommands: TESTS },
    );

    expect(result.firstRun).toBe(true);
    const validation = validateNote(result.note);
    expect(validation.ok).toBe(true);

    const changed = result.note.sections[0];
    expect(changed?.id).toBe("changed");
    // Both commits appear on a first run.
    const commitIds = changed!.claims.filter((c) => c.id.startsWith("commit:")).map((c) => c.id);
    expect(commitIds).toHaveLength(2);
    // Every commit claim carries a git proof.
    for (const claim of changed!.claims.filter((c) => c.id.startsWith("commit:"))) {
      expect(claim.proofs[0]).toMatchObject({ kind: "git" });
    }

    // The failing test command became a pickup claim with a cmd proof.
    const pickup = result.note.sections[2];
    expect(pickup?.claims).toHaveLength(1);
    expect(pickup?.claims[0]?.proofs[0]).toEqual({ kind: "cmd", exit: 1, command: "false" });

    // The proof index covers every unique ref.
    const index = result.note.sections[3];
    expect(index?.claims.length).toBeGreaterThan(0);
    const indexTexts = index!.claims.map((c) => c.text);
    expect(indexTexts).toContain("command `false` (exit 1)");
    expect(indexTexts).toContain("command `true` (exit 0)");

    // The next-run marker points at current HEAD.
    expect(result.marker).toEqual({
      version: 1,
      headSha: secondSha,
      recordedAt: "2026-12-07T12:00:00Z",
    });
  });

  it("incremental run: only commits since the marker are reported", async () => {
    const git = createGitAdapter(realExec);
    // Write the marker so the run is incremental.
    await mkdir(join(repoDir, HANDOFF_DIR), { recursive: true });
    await writeFile(
      join(repoDir, MARKER_PATH),
      formatMarker({ version: 1, headSha: firstSha, recordedAt: "2026-12-07T11:00:00Z" }),
    );

    const result = await collectEvidence(
      { fs: realFs, git, exec: fakeExecByLabel(TEST_SCRIPT) },
      { cwd: repoDir, generatedAt: "2026-12-07T12:00:00Z", testCommands: TESTS },
    );

    expect(result.firstRun).toBe(false);
    const changed = result.note.sections[0];
    const commitClaims = changed!.claims.filter((c) => c.id.startsWith("commit:"));
    expect(commitClaims).toHaveLength(1);
    expect(commitClaims[0]?.text).toBe("second commit");
    expect(commitClaims[0]?.proofs[0]).toMatchObject({ kind: "git" });

    // Marker read back from disk matches what was written.
    const onDisk = parseMarker(await readFile(join(repoDir, MARKER_PATH), "utf8"));
    expect(onDisk?.headSha).toBe(firstSha);
  });

  it("readMarker returns null when the marker file is missing or malformed", async () => {
    expect(await readMarker(realFs, repoDir)).not.toBeNull(); // written above
    await rm(join(repoDir, MARKER_PATH));
    expect(await readMarker(realFs, repoDir)).toBeNull();

    await writeFile(join(repoDir, MARKER_PATH), "garbage");
    expect(await readMarker(realFs, repoDir)).toBeNull();
    await rm(join(repoDir, MARKER_PATH));
  });

  it("skipTests omits cmd proofs and pickup claims", async () => {
    const git = createGitAdapter(realExec);
    const result = await collectEvidence(
      { fs: realFs, git, exec: fakeExecByLabel({}) },
      { cwd: repoDir, generatedAt: "2026-12-07T12:00:00Z", testCommands: TESTS, skipTests: true },
    );
    expect(result.note.sections[2]?.claims).toEqual([]);
    const indexTexts = result.note.sections[3]!.claims.map((c) => c.text);
    expect(indexTexts.every((t) => !t.startsWith("command"))).toBe(true);
  });

  it("is deterministic: the same state produces byte-identical notes", async () => {
    const git = createGitAdapter(realExec);
    const ports = {
      fs: realFs,
      git,
      exec: fakeExecByLabel(TEST_SCRIPT),
    };
    const opts = {
      cwd: repoDir,
      generatedAt: "2026-12-07T12:00:00Z",
      testCommands: TESTS,
      marker: { version: 1 as const, headSha: firstSha, recordedAt: "2026-12-07T11:00:00Z" },
    };
    const a = await collectEvidence(ports, opts);
    const b = await collectEvidence(ports, opts);
    expect(JSON.stringify(a.note)).toBe(JSON.stringify(b.note));
    expect(a.marker).toEqual(b.marker);
  });
});