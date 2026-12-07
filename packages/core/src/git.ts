/**
  * Git adapter: implements the GitPort interface on top of an injected
  * ExecPort. Pure logic — no direct Node imports — so it stays usable from
  * the CLI, the MCP server, and the Obsidian plugin alike.
  */
import type {
  ExecPort,
  GitCollectOptions,
  GitCommit,
  GitEvidence,
  GitPort,
  GitStatusEntry,
} from "./ports.js";

/** Separator used in `git log --format` output; unlikely to appear in data. */
const LOG_FIELD_SEP = "\x1f";
const LOG_RECORD_SEP = "\x1e";

/** Parse one `git status --porcelain` line into a typed entry. */
export function parseStatusLine(line: string): GitStatusEntry | null {
  if (line.length < 4) return null;
  const code = line.slice(0, 2);
  const path = line.slice(3);
  if (path.length === 0) return null;
  return { code, path };
}

/** Parse the full stdout of `git status --porcelain` into entries. */
export function parseStatusOutput(stdout: string): GitStatusEntry[] {
  return stdout
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0)
    .map(parseStatusLine)
    .filter((e): e is GitStatusEntry => e !== null);
}

/** Parse one `git log` record (fields separated by \x1f) into a commit. */
function parseLogRecord(record: string): GitCommit | null {
  const fields = record.split(LOG_FIELD_SEP);
  if (fields.length < 6) return null;
  const [sha, shortSha, author, email, date, subject] = fields;
  if (!sha || !shortSha) return null;
  return {
    sha: sha.trim(),
    shortSha: shortSha.trim(),
    author: (author ?? "").trim(),
    email: (email ?? "").trim(),
    date: (date ?? "").trim(),
    subject: (subject ?? "").trim(),
  };
}

/** Parse the full stdout of `git log --format=...` into commits. */
export function parseLogOutput(stdout: string): GitCommit[] {
  return stdout
    .split(LOG_RECORD_SEP)
    .map((r) => r.trim())
    .filter((r) => r.length > 0)
    .map(parseLogRecord)
    .filter((c): c is GitCommit => c !== null);
}

/** Split `git diff --name-only` stdout into a list of paths. */
export function parseDiffOutput(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/**
 * Build a GitPort implementation backed by the given ExecPort.
 *
 * Every method returns typed data; non-zero git exits surface as thrown
 * `GitError`s with the stderr attached, so callers can distinguish "no repo"
 * from "empty result".
 */
export function createGitAdapter(exec: ExecPort): GitPort {
  async function git(cwd: string, args: string[]): Promise<string> {
    const result = await exec.run("git", args, { cwd });
    if (result.exit !== 0) {
      throw new GitError(
        `git ${args.join(" ")} failed (exit ${result.exit}): ${result.stderr.trim()}`,
        result.exit,
        result.stderr,
      );
    }
    return result.stdout;
  }

  const LOG_FORMAT = ["%H", "%h", "%an", "%ae", "%aI", "%s"].join(LOG_FIELD_SEP) + LOG_RECORD_SEP;

  async function currentBranch(cwd: string): Promise<string> {
    const out = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    return out.trim();
  }

  async function headSha(cwd: string): Promise<string> {
    const out = await git(cwd, ["rev-parse", "HEAD"]);
    return out.trim();
  }

  async function status(cwd: string): Promise<GitStatusEntry[]> {
    const out = await git(cwd, ["status", "--porcelain"]);
    return parseStatusOutput(out);
  }

  async function log(cwd: string, since?: string): Promise<GitCommit[]> {
    const args = ["log", `--format=${LOG_FORMAT}`];
    if (since) args.push(`${since}..HEAD`);
    const out = await git(cwd, args);
    return parseLogOutput(out);
  }

  async function diffNameOnly(cwd: string, since?: string): Promise<string[]> {
    const args = ["diff", "--name-only"];
    if (since) args.push(since);
    const out = await git(cwd, args);
    return parseDiffOutput(out);
  }

  async function collect(options: GitCollectOptions): Promise<GitEvidence> {
    const { cwd, since } = options;
    const [branch, head, statusEntries, commits, changedFiles] = await Promise.all([
      currentBranch(cwd),
      headSha(cwd),
      status(cwd),
      log(cwd, since),
      diffNameOnly(cwd, since),
    ]);
    return {
      branch,
      headSha: head,
      dirty: statusEntries.length > 0,
      status: statusEntries,
      commits,
      changedFiles,
    };
  }

  return { currentBranch, headSha, status, log, diffNameOnly, collect };
}

/** Error thrown when a git command exits non-zero. */
export class GitError extends Error {
  constructor(
    message: string,
    readonly exit: number,
    readonly stderr: string,
  ) {
    super(message);
    this.name = "GitError";
  }
}