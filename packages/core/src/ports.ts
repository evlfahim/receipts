/**
  * Receipts core ports: Exec, Fs, and Git.
  *
  * The domain layer never imports Node APIs. All I/O arrives through these
  * interfaces; adapters (CLI, MCP server, Obsidian plugin) construct concrete
  * implementations and inject them.
  */

// ---------------------------------------------------------------------------
// Exec port
// ---------------------------------------------------------------------------

/** Options for a single command execution. */
export interface ExecOptions {
  /** Working directory for the command. */
  cwd?: string;
  /** Extra environment variables merged over the process environment. */
  env?: Record<string, string>;
  /** Abort after this many milliseconds. */
  timeoutMs?: number;
}

/** Result of a single command execution. */
export interface ExecResult {
  /** Process exit code. */
  exit: number;
  /** Standard output, trimmed of trailing newlines. */
  stdout: string;
  /** Standard error, trimmed of trailing newlines. */
  stderr: string;
}

/**
 * The Exec port: run one command and capture its result.
 * Implementations must never throw for non-zero exits — the exit code is data.
 */
export interface ExecPort {
  run(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;
}

// ---------------------------------------------------------------------------
// Fs port
// ---------------------------------------------------------------------------

/** Options for `FsPort.readFile`. */
export interface ReadFileOptions {
  /** Treat the file as UTF-8 text (default). Set false for binary reads. */
  encoding?: "utf8";
}

/**
 * The Fs port: the file operations the core needs.
 * Paths are relative to the working directory unless absolute.
 */
export interface FsPort {
  /** Read a file; rejects when the file does not exist. */
  readFile(path: string, options?: ReadFileOptions): Promise<string>;
  /** Write a file, creating parent directories as needed. */
  writeFile(path: string, content: string): Promise<void>;
  /**
   * Append to a file, creating it (and parent directories) when missing.
   * Used for the append-only JSONL event log.
   */
  appendFile(path: string, content: string): Promise<void>;
  /**
   * Atomically replace the file at `path` with `content`: the content is
   * written to a temporary file in the same directory and then renamed over
   * the target, so readers never observe a partially written file.
   */
  atomicWriteFile(path: string, content: string): Promise<void>;
  /** Whether a path exists (file or directory). */
  exists(path: string): Promise<boolean>;
  /** Whether a path exists and is a directory. */
  isDirectory(path: string): Promise<boolean>;
  /** List directory entries (names only, no paths). */
  listDir(path: string): Promise<string[]>;
  /** Create a directory (and parents); no-op when it already exists. */
  mkdirp(path: string): Promise<void>;
  /** Remove a file; no-op when it does not exist. */
  rmFile(path: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Clipboard port
// ---------------------------------------------------------------------------

/**
 * The Clipboard port: write text to the system clipboard.
 * Implementations wrap platform clipboard tooling (pbcopy / xclip /
 * Electron clipboard); the core never touches them directly.
 */
export interface ClipboardPort {
  /** Replace the clipboard contents with `text`. */
  writeText(text: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Http port
// ---------------------------------------------------------------------------

/** Options for `HttpPort.post`. */
export interface HttpRequestOptions {
  /** Request headers, e.g. `content-type`. */
  headers?: Record<string, string>;
  /** Abort after this many milliseconds. */
  timeoutMs?: number;
}

/** Result of an HTTP request. Non-2xx statuses are data, never thrown. */
export interface HttpResponse {
  /** HTTP status code. */
  status: number;
  /** Response body (truncated by the adapter if it chooses). */
  body: string;
}

/**
 * The Http port: the only network surface the core has. Implementations
 * (fetch-based, allowlist-enforcing) are constructed by adapters; the
 * outbound allowlist in send.ts gates every call.
 */
export interface HttpPort {
  /** POST `body` to `url`; never throws for non-2xx statuses. */
  post(url: string, body: string, options?: HttpRequestOptions): Promise<HttpResponse>;
}

// ---------------------------------------------------------------------------
// Git port
// ---------------------------------------------------------------------------

/** One commit as reported by `git log`. */
export interface GitCommit {
  /** Full 40-char sha. */
  sha: string;
  /** Short (7-char) sha. */
  shortSha: string;
  /** Commit subject line. */
  subject: string;
  /** Author name. */
  author: string;
  /** Author email. */
  email: string;
  /** ISO-8601 author date. */
  date: string;
}

/** One entry of `git status --porcelain`. */
export interface GitStatusEntry {
  /** Porcelain status code, e.g. "M", "??", "A ", "MM". */
  code: string;
  /** Path of the entry. */
  path: string;
}

/** Aggregate repo state collected by the Git port. */
export interface GitEvidence {
  /** Current branch name. */
  branch: string;
  /** Full sha of HEAD. */
  headSha: string;
  /** Whether the working tree has uncommitted changes. */
  dirty: boolean;
  /** Porcelain status entries. */
  status: GitStatusEntry[];
  /** Commits reachable from HEAD but not from `since` (exclusive of `since`). */
  commits: GitCommit[];
  /** Files changed between `since` (or HEAD when no since) and the working tree. */
  changedFiles: string[];
}

/** Options for `GitPort.collect`. */
export interface GitCollectOptions {
  /** Working directory of the repo. */
  cwd: string;
  /**
   * A commit sha (or ref) marking the previous handoff. Commits after it and
   * files changed since it are collected. When omitted, the whole reachable
   * history is reported.
   */
  since?: string;
}

/**
 * The Git port: read repo evidence. Implementations wrap the Exec port and
 * translate git plumbing into typed results.
 */
export interface GitPort {
  /** Current branch name (e.g. "main"). */
  currentBranch(cwd: string): Promise<string>;
  /** Full sha of HEAD. */
  headSha(cwd: string): Promise<string>;
  /** `git status --porcelain` entries. */
  status(cwd: string): Promise<GitStatusEntry[]>;
  /** `git log` commits, newest first; `since` is exclusive when given. */
  log(cwd: string, since?: string): Promise<GitCommit[]>;
  /** `git diff --name-only` between `since` (or HEAD) and the working tree. */
  diffNameOnly(cwd: string, since?: string): Promise<string[]>;
  /** Collect all of the above into one `GitEvidence` object. */
  collect(options: GitCollectOptions): Promise<GitEvidence>;
}