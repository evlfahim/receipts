/**
  * Tests for the local store: the append-only JSONL event log and the
  * atomically written `last.json` marker under `.handoff/`.
  *
  * The full flow is driven against a real fixture repo in the OS temp folder
  * (deleted in afterAll) with a real Fs port, proving that a second run
  * reports only new work.
  */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  appendEvent,
  collectEvidence,
  countClaims,
  createGitAdapter,
  EVENTS_PATH,
  formatEvent,
  formatMarker,
  HANDOFF_DIR,
  MARKER_PATH,
  parseEvent,
  parseEventLog,
  parseMarker,
  readEventLog,
  readMarker,
  recordHandoff,
  writeMarker,
  type ExecPort,
  type FsPort,
  type StoreEvent,
  type TestCommand,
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

// Fake exec: only test commands are scripted; git goes through the real exec.
const TESTS: readonly TestCommand[] = [{ program: "true", args: [], label: "true" }];
const TEST_SCRIPT: Record<string, { exit: number }> = { true: { exit: 0 } };

function fakeExecByLabel(script: Record<string, { exit: number }>): ExecPort {
  return {
    async run(command, args) {
      if (command !== "git") {
        const key = [command, ...args].join(" ").trim();
        const entry = script[key];
        if (!entry) throw new Error(`unexpected command: ${key}`);
        return { exit: entry.exit, stdout: "", stderr: "" };
      }
      return realExec.run(command, args);
    },
  };
}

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
// Pure helper tests
// ---------------------------------------------------------------------------

describe("parseEvent / formatEvent", () => {
  it("round-trips a draft event", () => {
    const event: StoreEvent = {
      kind: "draft",
      at: "2026-12-07T12:00:00Z",
      headSha: "DCB60E9",
      branch: "main",
      claims: 4,
    };
    expect(parseEvent(JSON.parse(formatEvent(event)))).toEqual({
      kind: "draft",
      at: "2026-12-07T12:00:00Z",
      headSha: "dcb60e9",
      branch: "main",
      claims: 4,
    });
  });

  it("accepts verify and post events with their extra fields", () => {
    expect(parseEvent({ kind: "verify", at: "t", headSha: "aaa1111", branch: "main", ok: true })?.ok).toBe(true);
    expect(parseEvent({ kind: "post", at: "t", headSha: "aaa1111", branch: "main", target: "clipboard" })?.target).toBe("clipboard");
  });

  it("rejects malformed events", () => {
    expect(parseEvent(null)).toBeNull();
    expect(parseEvent("string")).toBeNull();
    expect(parseEvent({ kind: "nope", at: "t", headSha: "aaa1111", branch: "main" })).toBeNull();
    expect(parseEvent({ kind: "draft", headSha: "aaa1111", branch: "main" })).toBeNull();
    expect(parseEvent({ kind: "draft", at: "t", headSha: "zzz", branch: "main" })).toBeNull();
    expect(parseEvent({ kind: "draft", at: "t", headSha: "aaa1111" })).toBeNull();
    expect(parseEvent({ kind: "draft", at: "t", headSha: "aaa1111", branch: "main", claims: -1 })).toBeNull();
  });
});

describe("parseEventLog", () => {
  it("parses one event per line and skips malformed lines", () => {
    const good = formatEvent({ kind: "draft", at: "t1", headSha: "aaa1111", branch: "main" });
    const content = `${good}\nnot json\n\n${formatEvent({ kind: "post", at: "t2", headSha: "bbb2222", branch: "main", target: "file" })}`;
    const events = parseEventLog(content);
    expect(events).toHaveLength(2);
    expect(events[0]?.kind).toBe("draft");
    expect(events[1]?.kind).toBe("post");
  });

  it("returns an empty list for empty content", () => {
    expect(parseEventLog("")).toEqual([]);
    expect(parseEventLog("\n\n")).toEqual([]);
  });
});

describe("countClaims", () => {
  it("sums claims across sections", () => {
    // Built via the collector in the fixture tests below; here a literal note.
    const note = {
      version: 1 as const,
      generatedAt: "2026-12-07T12:00:00Z",
      branch: "main",
      sections: [
        { id: "changed" as const, title: "What changed", claims: [{ id: "a", text: "x", proofs: [{ kind: "git" as const, sha: "aaa1111" }] }] },
        { id: "blocked" as const, title: "What's blocked", claims: [] },
        { id: "pickup" as const, title: "What to pick up", claims: [] },
        { id: "proof-index" as const, title: "Proof index", claims: [{ id: "p", text: "y", proofs: [{ kind: "git" as const, sha: "aaa1111" }] }] },
      ],
    };
    expect(countClaims(note)).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Fixture repo for the full store flow
// ---------------------------------------------------------------------------

let repoDir: string;
let firstSha: string;
let secondSha: string;
let thirdSha: string;
let headSha: string;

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
  repoDir = await mkdtemp(join(tmpdir(), "receipts-store-fixture-"));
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
  await writeFile(join(repoDir, "c.txt"), "three\n");
  thirdSha = await commitAll(repoDir, "third commit");
  // Clean the tree so the collector's HEAD-based evidence matches the shas.
  await writeFile(join(repoDir, "d.txt"), "four\n");
  await gitIn(repoDir, ["add", "-A"]);
  await gitIn(repoDir, ["commit", "-m", "chore: record handoffs"]);
  headSha = await gitIn(repoDir, ["rev-parse", "HEAD"]);
});

afterAll(async () => {
  if (repoDir) {
    await rm(repoDir, { recursive: true, force: true });
  }
});

describe("store (real fixture repo)", () => {
  it("recordHandoff writes the event log and the marker atomically", async () => {
    const git = createGitAdapter(realExec);
    const result = await collectEvidence(
      { fs: realFs, git, exec: fakeExecByLabel(TEST_SCRIPT) },
      { cwd: repoDir, generatedAt: "2026-12-07T12:00:00Z", testCommands: TESTS },
    );
    await recordHandoff(realFs, repoDir, result.note, result.marker);

    // Marker on disk matches the recorded handoff point (HEAD at record time).
    const marker = parseMarker(await readFile(join(repoDir, MARKER_PATH), "utf8"));
    expect(marker?.headSha).toBe(headSha);

    // Event log holds exactly one draft event.
    const events = await readEventLog(realFs, repoDir);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      kind: "draft",
      at: "2026-12-07T12:00:00Z",
      headSha: headSha,
      branch: "main",
      claims: countClaims(result.note),
    });

    // No temp files left behind by the atomic write.
    const entries = await realFs.listDir(join(repoDir, HANDOFF_DIR));
    expect(entries.sort()).toEqual(["events.jsonl", "last.json"]);
  });

  it("a second run reports only new work since the recorded handoff", async () => {
    const git = createGitAdapter(realExec);
    const ports = { fs: realFs, git, exec: fakeExecByLabel(TEST_SCRIPT) };

    // New work lands after the first handoff was recorded.
    await writeFile(join(repoDir, "e.txt"), "five\n");
    const newWorkSha = await commitAll(repoDir, "new work after handoff");

    // Second collect: the marker from the first run scopes the evidence, so
    // only the new commit is reported — not the earlier fixture commits.
    const second = await collectEvidence(ports, {
      cwd: repoDir,
      generatedAt: "2026-12-07T13:00:00Z",
      testCommands: TESTS,
    });
    expect(second.firstRun).toBe(false);
    const changed = second.note.sections[0]!;
    const commitClaims = changed.claims.filter((c) => c.id.startsWith("commit:"));
    expect(commitClaims).toHaveLength(1);
    expect(commitClaims[0]?.text).toBe("new work after handoff");

    await recordHandoff(realFs, repoDir, second.note, second.marker);

    // Marker advanced to the new HEAD; the log now holds both drafts, append-only.
    const marker = parseMarker(await readFile(join(repoDir, MARKER_PATH), "utf8"));
    expect(marker?.headSha).toBe(newWorkSha);
    const events = await readEventLog(realFs, repoDir);
    expect(events.map((e) => e.at)).toEqual(["2026-12-07T12:00:00Z", "2026-12-07T13:00:00Z"]);

    // A third run with no new commits reports no commit claims at all.
    const third = await collectEvidence(ports, {
      cwd: repoDir,
      generatedAt: "2026-12-07T14:00:00Z",
      testCommands: TESTS,
    });
    const thirdChanged = third.note.sections[0]!;
    expect(thirdChanged.claims.filter((c) => c.id.startsWith("commit:"))).toHaveLength(0);
  });

  it("appendEvent never rewrites existing lines", async () => {
    const before = await readFile(join(repoDir, EVENTS_PATH), "utf8");
    expect(parseEventLog(before)).toHaveLength(2); // two drafts from the previous test
    await appendEvent(realFs, repoDir, {
      kind: "verify",
      at: "2026-12-07T15:00:00Z",
      headSha: headSha,
      branch: "main",
      ok: true,
    });
    const after = await readFile(join(repoDir, EVENTS_PATH), "utf8");
    expect(after.startsWith(before)).toBe(true);
    expect(parseEventLog(after)).toHaveLength(3);
  });

  it("writeMarker replaces the marker without leaving temp files", async () => {
    await writeMarker(realFs, repoDir, {
      version: 1,
      headSha: firstSha,
      recordedAt: "2026-12-07T16:00:00Z",
    });
    const marker = await readMarker(realFs, repoDir);
    expect(marker?.headSha).toBe(firstSha);
    const entries = await realFs.listDir(join(repoDir, HANDOFF_DIR));
    expect(entries.sort()).toEqual(["events.jsonl", "last.json"]);
  });

  it("readEventLog returns an empty list before the store exists", async () => {
    const fresh = await mkdtemp(join(tmpdir(), "receipts-store-empty-"));
    try {
      expect(await readEventLog(realFs, fresh)).toEqual([]);
      expect(await readMarker(realFs, fresh)).toBeNull();
    } finally {
      await rm(fresh, { recursive: true, force: true });
    }
  });
});