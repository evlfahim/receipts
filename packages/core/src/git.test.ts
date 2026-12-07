/**
  * Tests for the Exec/Fs/Git ports and the git adapter.
  *
  * The adapter is exercised against a real fixture repo created in the OS
  * temp folder (deleted in afterAll), driven through a recording fake Exec
  * that delegates to a scripted command table and captures every call.
  */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  createGitAdapter,
  GitError,
  parseDiffOutput,
  parseLogOutput,
  parseStatusLine,
  parseStatusOutput,
  type ExecPort,
  type ExecResult,
} from "./index.js";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Fake Exec port: scripted responses + call recording
// ---------------------------------------------------------------------------

interface ScriptedCall {
  command: string;
  args: string[];
  result: ExecResult;
}

function createFakeExec(script: ScriptedCall[]): { port: ExecPort; calls: ScriptedCall[] } {
  const calls: ScriptedCall[] = [];
  const port: ExecPort = {
    async run(command, args) {
      const entry = script.find(
        (s) => s.command === command && s.args.join(" ") === args.join(" "),
      );
      if (!entry) {
        throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
      }
      calls.push(entry);
      return entry.result;
    },
  };
  return { port, calls };
}

function ok(stdout: string): ExecResult {
  return { exit: 0, stdout, stderr: "" };
}

function fail(exit: number, stderr: string): ExecResult {
  return { exit, stdout: "", stderr };
}

// ---------------------------------------------------------------------------
// Pure parser tests
// ---------------------------------------------------------------------------

describe("parseStatusLine / parseStatusOutput", () => {
  it("parses modified, added, and untracked entries", () => {
    const out = " M src/a.ts\nA  src/b.ts\n?? src/new.ts\n";
    expect(parseStatusOutput(out)).toEqual([
      { code: " M", path: "src/a.ts" },
      { code: "A ", path: "src/b.ts" },
      { code: "??", path: "src/new.ts" },
    ]);
  });

  it("returns null for malformed lines", () => {
    expect(parseStatusLine("xy")).toBeNull();
    expect(parseStatusLine(" M ")).toBeNull();
  });

  it("handles empty output", () => {
    expect(parseStatusOutput("")).toEqual([]);
    expect(parseStatusOutput("\n\n")).toEqual([]);
  });
});

describe("parseLogOutput", () => {
  it("parses records with the field separators", () => {
    const fs = "\x1f";
    const rs = "\x1e";
    const out =
      ["aaa111", "aaa1111", "Ada", "ada@example.com", "2026-12-07T10:00:00+00:00", "first commit"]
        .join(fs) +
      rs +
      ["bbb222", "bbb2222", "Bob", "bob@example.com", "2026-12-07T11:00:00+00:00", "second commit"]
        .join(fs) +
      rs;
    expect(parseLogOutput(out)).toEqual([
      {
        sha: "aaa111",
        shortSha: "aaa1111",
        author: "Ada",
        email: "ada@example.com",
        date: "2026-12-07T10:00:00+00:00",
        subject: "first commit",
      },
      {
        sha: "bbb222",
        shortSha: "bbb2222",
        author: "Bob",
        email: "bob@example.com",
        date: "2026-12-07T11:00:00+00:00",
        subject: "second commit",
      },
    ]);
  });

  it("returns empty for empty output and skips malformed records", () => {
    expect(parseLogOutput("")).toEqual([]);
    expect(parseLogOutput("only\x1fthree\x1ffields")).toEqual([]);
  });
});

describe("parseDiffOutput", () => {
  it("splits paths and drops blanks", () => {
    expect(parseDiffOutput("a.ts\nb.ts\n\n")).toEqual(["a.ts", "b.ts"]);
    expect(parseDiffOutput("")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Git adapter against a fake Exec (command-shape tests)
// ---------------------------------------------------------------------------

describe("createGitAdapter (fake exec)", () => {
  it("invokes rev-parse for branch and HEAD", async () => {
    const { port, calls } = createFakeExec([
      { command: "git", args: ["rev-parse", "--abbrev-ref", "HEAD"], result: ok("main\n") },
      { command: "git", args: ["rev-parse", "HEAD"], result: ok("dcb60e9abc\n") },
    ]);
    const git = createGitAdapter(port);
    expect(await git.currentBranch("/repo")).toBe("main");
    expect(await git.headSha("/repo")).toBe("dcb60e9abc");
    expect(calls.map((c) => c.args.join(" "))).toEqual([
      "rev-parse --abbrev-ref HEAD",
      "rev-parse HEAD",
    ]);
  });

  it("passes cwd through to exec", async () => {
    const seen: Array<string | undefined> = [];
    const port: ExecPort = {
      async run(_command, _args, options) {
        seen.push(options?.cwd);
        return ok("main\n");
      },
    };
    const git = createGitAdapter(port);
    await git.currentBranch("/some/repo");
    expect(seen).toEqual(["/some/repo"]);
  });

  it("uses <since>..HEAD for log when a marker is given", async () => {
    const recorded: string[][] = [];
    const port: ExecPort = {
      async run(_command, args) {
        recorded.push(args);
        return ok("");
      },
    };
    const git = createGitAdapter(port);
    await git.log("/repo", "abc1234");
    expect(recorded[0]?.[0]).toBe("log");
    expect(recorded[0]?.[1]).toMatch(/^--format=/);
    expect(recorded[0]?.[2]).toBe("abc1234..HEAD");
  });

  it("throws GitError with stderr on non-zero exit", async () => {
    const { port } = createFakeExec([
      { command: "git", args: ["rev-parse", "HEAD"], result: fail(128, "fatal: not a git repository") },
    ]);
    const git = createGitAdapter(port);
    await expect(git.headSha("/repo")).rejects.toThrow(GitError);
    await expect(git.headSha("/repo")).rejects.toThrow(/not a git repository/);
  });

  it("collect() aggregates branch, head, status, commits, and changed files", async () => {
    const fs = "\x1f";
    const rs = "\x1e";
    const logOut = ["c1", "c1", "A", "a@e.com", "2026-01-01T00:00:00Z", "commit one"].join(fs) + rs;
    const flex: ExecPort = {
      async run(_command, args) {
        if (args[0] === "log") return ok(logOut);
        if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return ok("feat/x\n");
        if (args[0] === "rev-parse") return ok("c1full\n");
        if (args[0] === "status") return ok(" M a.ts\n?? b.ts\n");
        if (args[0] === "diff") return ok("a.ts\nb.ts\n");
        throw new Error(`unexpected: ${args.join(" ")}`);
      },
    };
    const git = createGitAdapter(flex);
    const evidence = await git.collect({ cwd: "/repo", since: "base123" });
    expect(evidence).toEqual({
      branch: "feat/x",
      headSha: "c1full",
      dirty: true,
      status: [
        { code: " M", path: "a.ts" },
        { code: "??", path: "b.ts" },
      ],
      commits: [
        {
          sha: "c1",
          shortSha: "c1",
          author: "A",
          email: "a@e.com",
          date: "2026-01-01T00:00:00Z",
          subject: "commit one",
        },
      ],
      changedFiles: ["a.ts", "b.ts"],
    });
  });
});

// ---------------------------------------------------------------------------
// Shared real Exec port: delegates to child_process, never throws on exit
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

// ---------------------------------------------------------------------------
// Git adapter against a real fixture repo in the OS temp folder
// ---------------------------------------------------------------------------

let repoDir: string;
let firstCommitSha: string;
let secondCommitSha: string;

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
  repoDir = await mkdtemp(join(tmpdir(), "receipts-git-fixture-"));
  // Deterministic identity so the fixture never depends on the host config.
  await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
  const setupCommands: string[][] = [
    ["config", "user.name", "Fixture"],
    ["config", "user.email", "fixture@example.com"],
    ["config", "commit.gpgsign", "false"],
  ];
  for (const args of setupCommands) {
    await execFileAsync("git", args, { cwd: repoDir });
  }
  await writeFile(join(repoDir, "a.txt"), "one\n");
  firstCommitSha = await commitAll(repoDir, "first commit");
  await writeFile(join(repoDir, "b.txt"), "two\n");
  secondCommitSha = await commitAll(repoDir, "second commit");
});

afterAll(async () => {
  if (repoDir) {
    await rm(repoDir, { recursive: true, force: true });
  }
});

describe("createGitAdapter (real fixture repo)", () => {
  it("reads branch and HEAD from the fixture", async () => {
    const git = createGitAdapter(realExec);
    expect(await git.currentBranch(repoDir)).toBe("main");
    expect(await git.headSha(repoDir)).toBe(secondCommitSha);
  });

  it("lists commits newest-first and filters by since marker", async () => {
    const git = createGitAdapter(realExec);

    const all = await git.log(repoDir);
    expect(all).toHaveLength(2);
    expect(all[0]?.sha).toBe(secondCommitSha);
    expect(all[0]?.subject).toBe("second commit");
    expect(all[1]?.sha).toBe(firstCommitSha);
    expect(all[1]?.subject).toBe("first commit");

    const since = await git.log(repoDir, firstCommitSha);
    expect(since).toHaveLength(1);
    expect(since[0]?.sha).toBe(secondCommitSha);
  });

  it("reports a clean tree and empty diff when nothing changed", async () => {
    const git = createGitAdapter(realExec);
    expect(await git.status(repoDir)).toEqual([]);
    expect(await git.diffNameOnly(repoDir, firstCommitSha)).toEqual(["b.txt"]);
    expect(await git.diffNameOnly(repoDir)).toEqual([]);
  });

  it("detects dirty tree and untracked files via status --porcelain", async () => {
    await writeFile(join(repoDir, "c.txt"), "three\n");
    await writeFile(join(repoDir, "a.txt"), "one modified\n");
    const git = createGitAdapter(realExec);
    const entries = await git.status(repoDir);
    expect(entries).toContainEqual({ code: " M", path: "a.txt" });
    expect(entries).toContainEqual({ code: "??", path: "c.txt" });

    // Restore clean state for any later tests.
    await gitIn(repoDir, ["checkout", "--", "a.txt"]);
    await rm(join(repoDir, "c.txt"), { force: true });
    expect(await git.status(repoDir)).toEqual([]);
  });

  it("collect() returns full evidence for an incremental run", async () => {
    const git = createGitAdapter(realExec);
    const evidence = await git.collect({ cwd: repoDir, since: firstCommitSha });
    expect(evidence.branch).toBe("main");
    expect(evidence.headSha).toBe(secondCommitSha);
    expect(evidence.dirty).toBe(false);
    expect(evidence.commits).toHaveLength(1);
    expect(evidence.commits[0]?.sha).toBe(secondCommitSha);
    expect(evidence.changedFiles).toEqual(["b.txt"]);
  });

  it("collect() without a marker reports the whole history", async () => {
    const git = createGitAdapter(realExec);
    const evidence = await git.collect({ cwd: repoDir });
    expect(evidence.commits).toHaveLength(2);
    expect(evidence.changedFiles).toEqual([]);
  });

  it("throws GitError when the directory is not a repo", async () => {
    const plainDir = await mkdtemp(join(tmpdir(), "receipts-not-a-repo-"));
    try {
      const git = createGitAdapter(realExec);
      await expect(git.headSha(plainDir)).rejects.toThrow(GitError);
    } finally {
      await rm(plainDir, { recursive: true, force: true });
    }
  });
});