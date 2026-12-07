/**
 * Tests for the proof resolver and verifier.
 *
 * Covers all four ref kinds (git:sha, file:line, cmd:exit, log:path#L12),
 * the verified | stale | broken classification, and the key guarantee that
 * a broken ref fails verification. The git case is exercised against a real
 * fixture repo created in the OS temp folder (deleted in afterAll); file,
 * log, and cmd cases use in-memory fake Fs/Exec ports.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  classifyCmdRef,
  classifyGitRef,
  classifyLineRef,
  countLines,
  createGitAdapter,
  formatVerificationReport,
  parseProofRef,
  resolveProofRef,
  verifyNoteProofs,
  verifyProofs,
  type ExecPort,
  type ExecResult,
  type FsPort,
  type ProofRef,
  type ProofVerifierPorts,
} from "./index.js";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Shared real Exec port: delegates to child_process, never throws on exit
// ---------------------------------------------------------------------------

const realExec: ExecPort = {
  async run(command, args, options) {
    try {
      const { stdout, stderr } = await execFileAsync(command, args, { cwd: options?.cwd });
      return { exit: 0, stdout: stdout.replace(/\n$/, ""), stderr: stderr.replace(/\n$/, "") };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { exit: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    }
  },
};

// ---------------------------------------------------------------------------
// Fake ports
// ---------------------------------------------------------------------------

/** In-memory Fs port backed by a Map of path → content. */
function createFakeFs(files: Record<string, string>): FsPort {
  const store = new Map(Object.entries(files));
  return {
    async readFile(path) {
      const content = store.get(path);
      if (content === undefined) throw new Error(`ENOENT: ${path}`);
      return content;
    },
    async writeFile(path, content) {
      store.set(path, content);
    },
    async exists(path) {
      return store.has(path);
    },
    async isDirectory() {
      return false;
    },
    async listDir() {
      return [];
    },
    async mkdirp() {},
    async rmFile(path) {
      store.delete(path);
    },
  };
}

/** Exec port backed by a script of "program args" → exit code. */
function createFakeExec(script: Record<string, number>): { port: ExecPort; calls: string[][] } {
  const calls: string[][] = [];
  const port: ExecPort = {
    async run(command, args): Promise<ExecResult> {
      const key = [command, ...args].join(" ");
      calls.push([command, ...args]);
      const exit = script[key];
      if (exit === undefined) {
        return { exit: 127, stdout: "", stderr: `command not found: ${command}` };
      }
      return { exit, stdout: "", stderr: "" };
    },
  };
  return { port, calls };
}

/** Exec port that always fails (used where exec is never expected to run). */
const neverExec: ExecPort = {
  async run(command) {
    throw new Error(`exec should not have been called: ${command}`);
  },
};

function ref(input: string): ProofRef {
  const parsed = parseProofRef(input);
  if (parsed === null) throw new Error(`bad test ref: ${input}`);
  return parsed;
}

// ---------------------------------------------------------------------------
// Pure classifier tests
// ---------------------------------------------------------------------------

describe("classifyGitRef", () => {
  it("verifies a sha that matches HEAD", () => {
    const r = classifyGitRef({ kind: "git", sha: "abc1234" }, ["abc1234def"], "abc1234def");
    expect(r.status).toBe("verified");
    expect(r.detail).toContain("HEAD");
  });

  it("verifies a reachable ancestor sha", () => {
    const r = classifyGitRef({ kind: "git", sha: "def5678" }, ["abc1234def", "def5678aaa"], "abc1234def");
    expect(r.status).toBe("verified");
    expect(r.detail).toContain("reachable");
  });

  it("reports broken when the sha is unknown", () => {
    const r = classifyGitRef({ kind: "git", sha: "9999999" }, ["abc1234def"], "abc1234def");
    expect(r.status).toBe("broken");
    expect(r.detail).toContain("does not exist");
  });
});

describe("classifyLineRef", () => {
  it("verifies a line within the file", () => {
    const r = classifyLineRef({ kind: "file", path: "a.ts", line: 3 }, 10);
    expect(r.status).toBe("verified");
  });

  it("verifies the last line of the file", () => {
    const r = classifyLineRef({ kind: "file", path: "a.ts", line: 10 }, 10);
    expect(r.status).toBe("verified");
  });

  it("reports broken when the line is past the end", () => {
    const r = classifyLineRef({ kind: "file", path: "a.ts", line: 11 }, 10);
    expect(r.status).toBe("broken");
    expect(r.detail).toContain("past the end");
  });

  it("reports broken when the file is missing", () => {
    const r = classifyLineRef({ kind: "log", path: "run.log", line: 1 }, null);
    expect(r.status).toBe("broken");
    expect(r.detail).toContain("does not exist");
  });
});

describe("classifyCmdRef", () => {
  it("verifies when the re-run exit matches", () => {
    const r = classifyCmdRef({ kind: "cmd", exit: 0, command: "npm test" }, 0);
    expect(r.status).toBe("verified");
  });

  it("reports broken when the re-run exit differs", () => {
    const r = classifyCmdRef({ kind: "cmd", exit: 0, command: "npm test" }, 1);
    expect(r.status).toBe("broken");
    expect(r.detail).toContain("now exits with 1");
  });

  it("reports stale when the command was not re-run", () => {
    const r = classifyCmdRef({ kind: "cmd", exit: 0, command: "npm test" }, null);
    expect(r.status).toBe("stale");
  });
});

describe("countLines", () => {
  it("counts lines without a phantom trailing line", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("one\n")).toBe(1);
    expect(countLines("one\ntwo\n")).toBe(2);
    expect(countLines("one\ntwo")).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Resolver against fake ports (file, log, cmd)
// ---------------------------------------------------------------------------

describe("resolveProofRef (fake ports)", () => {
  const files = {
    "src/types.ts": "line one\nline two\nline three\n",
    ".handoff/run.log": "boot\nstep\nok\n",
  };

  it("verifies a file:line ref inside the file", async () => {
    const ports: ProofVerifierPorts = {
      git: {} as never,
      fs: createFakeFs(files),
      exec: createFakeExec({}) as never,
    };
    const r = await resolveProofRef(ref("file:src/types.ts:2"), ports, { cwd: "/repo" });
    expect(r.status).toBe("verified");
  });

  it("reports broken for a file:line ref past the end", async () => {
    const ports: ProofVerifierPorts = {
      git: {} as never,
      fs: createFakeFs(files),
      exec: createFakeExec({}) as never,
    };
    const r = await resolveProofRef(ref("file:src/types.ts:99"), ports, { cwd: "/repo" });
    expect(r.status).toBe("broken");
  });

  it("reports broken for a missing file ref", async () => {
    const ports: ProofVerifierPorts = {
      git: {} as never,
      fs: createFakeFs(files),
      exec: createFakeExec({}) as never,
    };
    const r = await resolveProofRef(ref("file:nope.ts:1"), ports, { cwd: "/repo" });
    expect(r.status).toBe("broken");
  });

  it("verifies a log:path#L12 ref inside the log", async () => {
    const ports: ProofVerifierPorts = {
      git: {} as never,
      fs: createFakeFs(files),
      exec: createFakeExec({}) as never,
    };
    const r = await resolveProofRef(ref("log:.handoff/run.log#L2"), ports, { cwd: "/repo" });
    expect(r.status).toBe("verified");
  });

  it("reports broken for a log ref past the end", async () => {
    const ports: ProofVerifierPorts = {
      git: {} as never,
      fs: createFakeFs(files),
      exec: createFakeExec({}) as never,
    };
    const r = await resolveProofRef(ref("log:.handoff/run.log#L12"), ports, { cwd: "/repo" });
    expect(r.status).toBe("broken");
  });

  it("re-runs a cmd ref and verifies a matching exit", async () => {
    const { port, calls } = createFakeExec({ "npm test": 0 });
    const ports: ProofVerifierPorts = {
      git: {} as never,
      fs: createFakeFs(files),
      exec: port,
    };
    const r = await resolveProofRef(ref("cmd:0:npm test"), ports, { cwd: "/repo" });
    expect(r.status).toBe("verified");
    expect(calls).toEqual([["npm", "test"]]);
  });

  it("reports broken when a cmd ref now fails", async () => {
    const ports: ProofVerifierPorts = {
      git: {} as never,
      fs: createFakeFs(files),
      exec: createFakeExec({ "npm test": 1 }).port,
    };
    const r = await resolveProofRef(ref("cmd:0:npm test"), ports, { cwd: "/repo" });
    expect(r.status).toBe("broken");
  });

  it("marks cmd refs stale when skipCommands is set", async () => {
    const ports: ProofVerifierPorts = {
      git: {} as never,
      fs: createFakeFs(files),
      exec: createFakeExec({ "npm test": 0 }),
    };
    const r = await resolveProofRef(ref("cmd:0:npm test"), ports, {
      cwd: "/repo",
      skipCommands: true,
    });
    expect(r.status).toBe("stale");
  });
});

// ---------------------------------------------------------------------------
// verifyProofs aggregation: broken refs fail verification
// ---------------------------------------------------------------------------

describe("verifyProofs", () => {
  const files = { "a.ts": "one\ntwo\n" };

  it("passes when every ref is verified", async () => {
    const ports: ProofVerifierPorts = {
      git: {} as never,
      fs: createFakeFs(files),
      exec: createFakeExec({ "npm test": 0 }).port,
    };
    const report = await verifyProofs(
      [ref("file:a.ts:1"), ref("cmd:0:npm test"), ref("log:a.ts#L2")],
      ports,
      { cwd: "/repo" },
    );
    expect(report.ok).toBe(true);
    expect(report.broken).toEqual([]);
    expect(report.verified).toHaveLength(3);
  });

  it("fails when any ref is broken", async () => {
    const ports: ProofVerifierPorts = {
      git: {} as never,
      fs: createFakeFs(files),
      exec: createFakeExec({ "npm test": 1 }).port,
    };
    const report = await verifyProofs(
      [ref("file:a.ts:1"), ref("file:missing.ts:1"), ref("cmd:0:npm test")],
      ports,
      { cwd: "/repo" },
    );
    expect(report.ok).toBe(false);
    expect(report.broken).toHaveLength(2);
    expect(report.broken.map((b) => b.ref)).toEqual([
      ref("file:missing.ts:1"),
      ref("cmd:0:npm test"),
    ]);
  });

  it("does not fail on stale refs alone", async () => {
    const ports: ProofVerifierPorts = {
      git: {} as never,
      fs: createFakeFs(files),
      exec: createFakeExec({}).port,
    };
    const report = await verifyProofs([ref("cmd:0:npm test")], ports, {
      cwd: "/repo",
      skipCommands: true,
    });
    expect(report.ok).toBe(true);
    expect(report.stale).toHaveLength(1);
  });

  it("verifyNoteProofs collects refs from every section in order", async () => {
    const ports: ProofVerifierPorts = {
      git: {} as never,
      fs: createFakeFs(files),
      exec: createFakeExec({ "npm test": 0 }).port,
    };
    const note = {
      sections: [
        { claims: [{ proofs: [ref("file:a.ts:1")] }, { proofs: [ref("cmd:0:npm test")] }] },
        { claims: [{ proofs: [ref("file:a.ts:2")] }] },
      ],
    };
    const report = await verifyNoteProofs(note, ports, { cwd: "/repo" });
    expect(report.resolutions.map((r) => r.ref)).toEqual([
      ref("file:a.ts:1"),
      ref("cmd:0:npm test"),
      ref("file:a.ts:2"),
    ]);
    expect(report.ok).toBe(true);
  });

  it("formatVerificationReport renders one line per ref plus a summary", async () => {
    const ports: ProofVerifierPorts = {
      git: {} as never,
      fs: createFakeFs(files),
      exec: neverExec,
    };
    const report = await verifyProofs([ref("file:a.ts:1"), ref("file:gone.ts:1")], ports, {
      cwd: "/repo",
    });
    const lines = formatVerificationReport(report);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^\[verified\] file:a\.ts:1/);
    expect(lines[1]).toMatch(/^\[broken\] file:gone\.ts:1/);
    expect(lines[2]).toBe("summary: 1 verified, 0 stale, 1 broken");
  });
});

// ---------------------------------------------------------------------------
// git:sha resolution against a real fixture repo
// ---------------------------------------------------------------------------

let repoDir: string;
let firstCommitSha: string;
let secondCommitSha: string;

async function gitIn(dir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd: dir });
  return stdout.trim();
}

beforeAll(async () => {
  repoDir = await mkdtemp(join(tmpdir(), "receipts-proof-fixture-"));
  await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
  for (const args of [
    ["config", "user.name", "Fixture"],
    ["config", "user.email", "fixture@example.com"],
    ["config", "commit.gpgsign", "false"],
  ]) {
    await execFileAsync("git", args, { cwd: repoDir });
  }
  await writeFile(join(repoDir, "a.txt"), "one\n");
  await gitIn(repoDir, ["add", "-A"]);
  await gitIn(repoDir, ["commit", "-m", "first commit"]);
  firstCommitSha = await gitIn(repoDir, ["rev-parse", "HEAD"]);

  await writeFile(join(repoDir, "b.txt"), "two\n");
  await gitIn(repoDir, ["add", "-A"]);
  await gitIn(repoDir, ["commit", "-m", "second commit"]);
  secondCommitSha = await gitIn(repoDir, ["rev-parse", "HEAD"]);
});

afterAll(async () => {
  if (repoDir) {
    await rm(repoDir, { recursive: true, force: true });
  }
});

describe("resolveProofRef (git refs, real fixture repo)", () => {
  const git = createGitAdapter(realExec);

  function portsFor(files: Record<string, string> = {}): ProofVerifierPorts {
    return { git, fs: createFakeFs(files), exec: realExec };
  }

  it("verifies HEAD by full sha", async () => {
    const r = await resolveProofRef(ref(`git:${secondCommitSha}`), portsFor(), { cwd: repoDir });
    expect(r.status).toBe("verified");
    expect(r.detail).toContain("HEAD");
  });

  it("verifies HEAD by short sha", async () => {
    const r = await resolveProofRef(
      ref(`git:${secondCommitSha.slice(0, 7)}`),
      portsFor(),
      { cwd: repoDir },
    );
    expect(r.status).toBe("verified");
  });

  it("verifies an ancestor commit", async () => {
    const r = await resolveProofRef(ref(`git:${firstCommitSha}`), portsFor(), { cwd: repoDir });
    expect(r.status).toBe("verified");
    expect(r.detail).toContain("reachable");
  });

  it("reports broken for a sha that never existed", async () => {
    const r = await resolveProofRef(ref("git:deadbeef"), portsFor(), { cwd: repoDir });
    expect(r.status).toBe("broken");
    expect(r.detail).toContain("does not exist");
  });

  it("reports stale for a commit that exists but is unreachable (rewritten history)", async () => {
    // Create a commit, then reset --hard past it so it is unreachable from
    // HEAD but still present in the object database.
    await writeFile(join(repoDir, "c.txt"), "three\n");
    await gitIn(repoDir, ["add", "-A"]);
    await gitIn(repoDir, ["commit", "-m", "doomed commit"]);
    const doomedSha = await gitIn(repoDir, ["rev-parse", "HEAD"]);
    await gitIn(repoDir, ["reset", "--hard", secondCommitSha]);

    const r = await resolveProofRef(ref(`git:${doomedSha}`), portsFor(), { cwd: repoDir });
    expect(r.status).toBe("stale");
    expect(r.detail).toContain("not reachable");

    // Restore the fixture for any later tests.
    await gitIn(repoDir, ["reset", "--hard", doomedSha]);
    await gitIn(repoDir, ["reset", "--hard", secondCommitSha]);
    await rm(join(repoDir, "c.txt"), { force: true });
  });

  it("a broken git ref fails the whole verification", async () => {
    const report = await verifyProofs(
      [ref(`git:${secondCommitSha}`), ref("git:deadbeef")],
      portsFor(),
      { cwd: repoDir },
    );
    expect(report.ok).toBe(false);
    expect(report.broken).toHaveLength(1);
    expect(report.verified).toHaveLength(1);
  });
});