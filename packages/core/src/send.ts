/**
 * Send adapters: the one-click post at the end of a handoff note.
 *
 * One Send port with four adapters — clipboard, file write (HANDOFF.md),
 * Obsidian wikilink export, and webhook/mailto — plus an outbound allowlist
 * and `--dry-run` as the default: `sendNote` never touches a transport
 * unless the caller explicitly opts in with `dryRun: false`.
 *
 * Pure logic over injected ports (Fs, Clipboard, Http) — no Node imports.
 */
import type { ClipboardPort, FsPort, HttpPort } from "./ports.js";
import type { Note } from "./types.js";
import { renderNote, type RenderOptions } from "./render.js";

// ---------------------------------------------------------------------------
// Send port
// ---------------------------------------------------------------------------

/** The transport a note was sent through. */
export type SendTargetKind = "clipboard" | "file" | "obsidian" | "webhook" | "mailto";

/**
 * The Send port: one place a rendered note can go. Adapters implement this;
 * `sendNote` orchestrates allowlist checks and the dry-run default.
 */
export interface SendPort {
  /** Stable identifier of the target (path, URL, or "clipboard"). */
  readonly target: string;
  /** Which kind of transport this is. */
  readonly kind: SendTargetKind;
  /** Whether this target needs an outbound allowlist check. */
  readonly requiresAllowlist: boolean;
  /** Post the rendered markdown. Must not be called during a dry run. */
  send(markdown: string): Promise<void>;
}

/** Outcome of one adapter within a send run. */
export interface SendResult {
  /** The target the adapter posts to. */
  target: string;
  /** The transport kind. */
  kind: SendTargetKind;
  /** Whether the transport was actually invoked. */
  sent: boolean;
  /** Whether the run was a dry run (transport not invoked). */
  dryRun: boolean;
  /** Why the adapter was skipped, when it was. */
  skipped?: string;
}

/** Ports the send layer needs. Clipboard and Http are optional per target. */
export interface SendPorts {
  fs: FsPort;
  clipboard?: ClipboardPort;
  http?: HttpPort;
}

/** Options for `sendNote`. */
export interface SendOptions {
  /** Render options forwarded to `renderNote` (verification statuses etc.). */
  render?: RenderOptions;
  /**
   * Dry-run mode: the default. When true (or when this key is omitted),
   * no transport is invoked and every result reports `dryRun: true`.
   */
  dryRun?: boolean;
  /** Outbound allowlist; required for webhook/mailto targets. */
  allowlist?: readonly string[];
}

/** The full outcome of a send run. */
export interface SendReport {
  /** The rendered markdown that would be (or was) posted. */
  markdown: string;
  /** One result per requested target, in request order. */
  results: SendResult[];
  /** True when every target was sent (or dry-run) without being skipped. */
  ok: boolean;
}

// ---------------------------------------------------------------------------
// Outbound allowlist
// ---------------------------------------------------------------------------

/**
 * Normalize a URL for allowlist comparison: lowercase scheme and host,
 * drop the default port, drop the trailing slash and the fragment.
 * The path is kept as-is (case-sensitive).
 */
export function normalizeUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return input.trim().toLowerCase();
  }
  const scheme = url.protocol.replace(/:+$/, "").toLowerCase();
  // mailto: URLs have no host; compare the address itself.
  if (scheme === "mailto") {
    return `mailto:${url.pathname.toLowerCase()}`;
  }
  const host = url.hostname.toLowerCase();
  const port = url.port;
  const defaultPort = scheme === "https:" ? "443" : scheme === "http:" ? "80" : "";
  const portPart = port && port !== defaultPort ? `:${port}` : "";
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  return `${scheme}://${host}${portPart}${path}`;
}

/**
 * Check a URL against the outbound allowlist. A URL is allowed when its
 * normalized form matches an allowlist entry exactly, or when the entry is
 * a prefix of it (so `https://hooks.example.com` also allows
 * `https://hooks.example.com/deploy`).
 */
export function isUrlAllowed(url: string, allowlist: readonly string[]): boolean {
  const normalized = normalizeUrl(url);
  for (const entry of allowlist) {
    const allowed = normalizeUrl(entry);
    if (normalized === allowed || normalized.startsWith(`${allowed}/`)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Obsidian wikilink export
// ---------------------------------------------------------------------------

/**
 * Convert rendered markdown to Obsidian wikilink form:
 *
 * - `[label](#anchor)` internal links become `[[label|anchor]]`
 *   (the anchor is the proof id, which Obsidian resolves as a heading
 *   or block reference within the vault).
 * - `[label](url)` external links stay as-is.
 *
 * Pure function; deterministic.
 */
export function toObsidianWikilinks(markdown: string): string {
  return markdown.replace(/\[([^\]]+)\]\(#([^)]+)\)/g, "[[$1|$2]]");
}

// ---------------------------------------------------------------------------
// Adapter factories
// ---------------------------------------------------------------------------

/**
 * Clipboard adapter: writes the rendered note to the system clipboard
 * through the injected ClipboardPort.
 */
export function createClipboardSend(ports: SendPorts): SendPort {
  return {
    target: "clipboard",
    kind: "clipboard",
    requiresAllowlist: false,
    async send(markdown: string): Promise<void> {
      if (!ports.clipboard) {
        throw new Error("clipboard send target requires a ClipboardPort");
      }
      await ports.clipboard.writeText(markdown);
    },
  };
}

/**
 * File adapter: writes the rendered note to `path` (default `HANDOFF.md`,
 * relative to the repo root) through the Fs port.
 */
export function createFileSend(ports: SendPorts, path = "HANDOFF.md"): SendPort {
  return {
    target: path,
    kind: "file",
    requiresAllowlist: false,
    async send(markdown: string): Promise<void> {
      await ports.fs.writeFile(path, markdown);
    },
  };
}

/**
 * Obsidian adapter: converts the note to wikilink form and writes it to
 * `path` inside the vault through the Fs port.
 */
export function createObsidianSend(ports: SendPorts, path = "HANDOFF.md"): SendPort {
  return {
    target: path,
    kind: "obsidian",
    requiresAllowlist: false,
    async send(markdown: string): Promise<void> {
      await ports.fs.writeFile(path, toObsidianWikilinks(markdown));
    },
  };
}

/**
 * Webhook adapter: POSTs the rendered note as JSON to `url` through the
 * Http port. The URL must pass the outbound allowlist (enforced by
 * `sendNote`); the adapter itself re-checks when an allowlist is provided.
 */
export function createWebhookSend(
  ports: SendPorts,
  url: string,
  allowlist?: readonly string[],
): SendPort {
  return {
    target: url,
    kind: "webhook",
    requiresAllowlist: true,
    async send(markdown: string): Promise<void> {
      if (!ports.http) {
        throw new Error("webhook send target requires an HttpPort");
      }
      if (allowlist && !isUrlAllowed(url, allowlist)) {
        throw new Error(`webhook target ${url} is not on the outbound allowlist`);
      }
      const body = JSON.stringify({ text: markdown });
      const res = await ports.http.post(url, body, {
        headers: { "content-type": "application/json" },
      });
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`webhook ${url} responded with status ${res.status}`);
      }
    },
  };
}

/**
 * Mailto adapter: builds a `mailto:` URL with the note as the body and
 * POSTs it through the Http port (the mail transport is injected, so the
 * core never opens a mail client itself). The URL must pass the outbound
 * allowlist (enforced by `sendNote`).
 */
export function createMailtoSend(
  ports: SendPorts,
  to: string,
  options: { subject?: string; allowlist?: readonly string[] } = {},
): SendPort {
  const subject = options.subject ?? "Handoff note";
  return {
    target: `mailto:${to}`,
    kind: "mailto",
    requiresAllowlist: true,
    async send(markdown: string): Promise<void> {
      if (!ports.http) {
        throw new Error("mailto send target requires an HttpPort");
      }
      if (options.allowlist && !isUrlAllowed(`mailto:${to}`, options.allowlist)) {
        throw new Error(`mailto target ${to} is not on the outbound allowlist`);
      }
      const url = `mailto:${encodeURIComponent(to)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(markdown)}`;
      const res = await ports.http.post(url, markdown, {
        headers: { "content-type": "text/plain" },
      });
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`mailto transport for ${to} responded with status ${res.status}`);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

/**
 * Send a note through one or more adapters.
 *
 * - Renders the note deterministically with `renderNote`.
 * - Dry run by default: when `options.dryRun` is not explicitly `false`,
 *   no transport is invoked and every result reports `dryRun: true`.
 * - Webhook/mailto targets are checked against `options.allowlist`; a
 *   target that is not allowlisted is skipped (reported, never sent).
 * - A transport failure is reported as `skipped` with the error message;
 *   one failing target does not abort the others.
 */
export async function sendNote(
  ports: SendPorts,
  note: Note,
  targets: readonly SendPort[],
  options: SendOptions = {},
): Promise<SendReport> {
  const markdown = renderNote(note, options.render);
  const dryRun = options.dryRun !== false; // dry-run is the default
  const allowlist = options.allowlist ?? [];

  const results: SendResult[] = [];
  for (const target of targets) {
    if (target.requiresAllowlist && !isUrlAllowed(target.target, allowlist)) {
      results.push({
        target: target.target,
        kind: target.kind,
        sent: false,
        dryRun,
        skipped: `target ${target.target} is not on the outbound allowlist`,
      });
      continue;
    }
    if (dryRun) {
      results.push({ target: target.target, kind: target.kind, sent: false, dryRun: true });
      continue;
    }
    try {
      await target.send(markdown);
      results.push({ target: target.target, kind: target.kind, sent: true, dryRun: false });
    } catch (err) {
      results.push({
        target: target.target,
        kind: target.kind,
        sent: false,
        dryRun: false,
        skipped: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { markdown, results, ok: results.every((r) => r.sent || r.dryRun) };
}