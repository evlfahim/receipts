/**
 * Tests for the send adapters: clipboard, file write, Obsidian wikilink
 * export, and webhook/mailto — with an outbound allowlist and --dry-run
 * as the default. Every transport is a fake; nothing real is touched.
 */
import { describe, expect, it } from "vitest";

import {
  createClipboardSend,
  createFileSend,
  createMailtoSend,
  createObsidianSend,
  createWebhookSend,
  isUrlAllowed,
  normalizeUrl,
  sendNote,
  toObsidianWikilinks,
  type ClipboardPort,
  type FsPort,
  type HttpPort,
  type HttpResponse,
  type Note,
  type SendPort,
} from "./index.js";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** In-memory Fs port that records every write. */
function fakeFs(): FsPort & { writes: Map<string, string> } {
  const writes = new Map<string, string>();
  return {
    writes,
    async readFile(path) {
      const content = writes.get(path);
      if (content === undefined) throw new Error(`no such file: ${path}`);
      return content;
    },
    async writeFile(path, content) {
      writes.set(path, content);
    },
    async appendFile(path, content) {
      writes.set(path, (writes.get(path) ?? "") + content);
    },
    async atomicWriteFile(path, content) {
      writes.set(path, content);
    },
    async exists(path) {
      return writes.has(path);
    },
    async isDirectory() {
      return false;
    },
    async listDir() {
      return [];
    },
    async mkdirp() {},
    async rmFile(path) {
      writes.delete(path);
    },
  };
}

/** Clipboard fake that records what was written. */
function fakeClipboard(): ClipboardPort & { written: string[] } {
  const written: string[] = [];
  return {
    written,
    async writeText(text) {
      written.push(text);
    },
  };
}

/** Http fake that records requests and replies with a canned response. */
function fakeHttp(response: Partial<HttpResponse> = {}): HttpPort & {
  requests: { url: string; body: string; headers?: Record<string, string> }[];
} {
  const requests: { url: string; body: string; headers?: Record<string, string> }[] = [];
  return {
    requests,
    async post(url, body, options) {
      requests.push({ url, body, headers: options?.headers });
      return { status: response.status ?? 200, body: response.body ?? "" };
    },
  };
}

// ---------------------------------------------------------------------------
// Fixture note
// ---------------------------------------------------------------------------

const NOTE: Note = {
  version: 1,
  generatedAt: "2026-12-07T12:00:00Z",
  branch: "main",
  sections: [
    {
      id: "changed",
      title: "What changed",
      claims: [
        {
          id: "commit:abc1234",
          text: "Add send adapters",
          proofs: [{ kind: "git", sha: "abc1234" }],
        },
      ],
    },
    { id: "blocked", title: "What's blocked", claims: [] },
    { id: "pickup", title: "What to pick up", claims: [] },
    {
      id: "proof-index",
      title: "Proof index",
      claims: [
        {
          id: "proof:git",
          text: "commit abc1234",
          proofs: [{ kind: "git", sha: "abc1234" }],
        },
      ],
    },
  ],
};

// ---------------------------------------------------------------------------
// Allowlist
// ---------------------------------------------------------------------------

describe("outbound allowlist", () => {
  it("normalizes URLs: lowercase scheme/host, drop default port and trailing slash", () => {
    expect(normalizeUrl("HTTPS://Hooks.Example.COM:443/deploy/")).toBe(
      "https://hooks.example.com/deploy",
    );
    expect(normalizeUrl("http://example.com:80")).toBe("http://example.com");
    expect(normalizeUrl("http://example.com:8080")).toBe("http://example.com:8080");
    expect(normalizeUrl("mailto:Dev@Example.com")).toBe("mailto:dev@example.com");
  });

  it("matches exact entries and prefix entries", () => {
    const allow = ["https://hooks.example.com", "mailto:team@example.com"];
    expect(isUrlAllowed("https://hooks.example.com", allow)).toBe(true);
    expect(isUrlAllowed("https://hooks.example.com/deploy", allow)).toBe(true);
    expect(isUrlAllowed("mailto:team@example.com", allow)).toBe(true);
  });

  it("rejects non-allowlisted and lookalike hosts", () => {
    const allow = ["https://hooks.example.com"];
    expect(isUrlAllowed("https://evil.com", allow)).toBe(false);
    expect(isUrlAllowed("https://hooks.example.com.evil.com", allow)).toBe(false);
    expect(isUrlAllowed("https://hooks.example.com:8443", allow)).toBe(false);
    expect(isUrlAllowed("https://hooks.example.com", [])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Obsidian wikilink conversion
// ---------------------------------------------------------------------------

describe("toObsidianWikilinks", () => {
  it("converts internal anchor links to wikilinks and leaves external links alone", () => {
    const md = "see [git:abc1234](#proof-git-abc1234) and [docs](https://example.com)\n";
    expect(toObsidianWikilinks(md)).toBe(
      "see [[git:abc1234|proof-git-abc1234]] and [docs](https://example.com)\n",
    );
  });

  it("is deterministic and idempotent", () => {
    const once = toObsidianWikilinks("a [x](#y) b");
    expect(toObsidianWikilinks(once)).toBe(once);
  });
});

// ---------------------------------------------------------------------------
// Adapters with fake transports
// ---------------------------------------------------------------------------

describe("send adapters", () => {
  it("clipboard adapter writes the rendered note through the ClipboardPort", async () => {
    const clip = fakeClipboard();
    const target = createClipboardSend({ fs: fakeFs(), clipboard: clip });
    expect(target.kind).toBe("clipboard");
    expect(target.requiresAllowlist).toBe(false);

    await target.send("hello note");
    expect(clip.written).toEqual(["hello note"]);
  });

  it("clipboard adapter fails clearly without a ClipboardPort", async () => {
    const target = createClipboardSend({ fs: fakeFs() });
    await expect(target.send("x")).rejects.toThrow(/ClipboardPort/);
  });

  it("file adapter writes HANDOFF.md through the Fs port", async () => {
    const fs = fakeFs();
    const target = createFileSend({ fs });
    expect(target.target).toBe("HANDOFF.md");

    await target.send("# note\n");
    expect(fs.writes.get("HANDOFF.md")).toBe("# note\n");
  });

  it("obsidian adapter writes wikilink form through the Fs port", async () => {
    const fs = fakeFs();
    const target = createObsidianSend({ fs }, "vault/HANDOFF.md");
    expect(target.kind).toBe("obsidian");

    await target.send("see [git:abc1234](#proof-git-abc1234)\n");
    expect(fs.writes.get("vault/HANDOFF.md")).toBe(
      "see [[git:abc1234|proof-git-abc1234]]\n",
    );
  });

  it("webhook adapter POSTs JSON with a content-type header", async () => {
    const http = fakeHttp();
    const target = createWebhookSend({ fs: fakeFs(), http }, "https://hooks.example.com/x");

    await target.send("# note\n");
    expect(http.requests).toHaveLength(1);
    expect(http.requests[0].url).toBe("https://hooks.example.com/x");
    expect(http.requests[0].headers?.["content-type"]).toBe("application/json");
    expect(JSON.parse(http.requests[0].body)).toEqual({ text: "# note\n" });
  });

  it("webhook adapter throws on non-2xx responses", async () => {
    const http = fakeHttp({ status: 500 });
    const target = createWebhookSend({ fs: fakeFs(), http }, "https://hooks.example.com/x");
    await expect(target.send("# note\n")).rejects.toThrow(/status 500/);
  });

  it("webhook adapter re-checks its own allowlist when given one", async () => {
    const http = fakeHttp();
    const target = createWebhookSend(
      { fs: fakeFs(), http },
      "https://evil.com/x",
      ["https://hooks.example.com"],
    );
    await expect(target.send("# note\n")).rejects.toThrow(/allowlist/);
    expect(http.requests).toHaveLength(0);
  });

  it("mailto adapter builds a mailto URL with subject and body", async () => {
    const http = fakeHttp();
    const target = createMailtoSend({ fs: fakeFs(), http }, "team@example.com", {
      subject: "Handoff: main",
    });
    expect(target.target).toBe("mailto:team@example.com");
    expect(target.requiresAllowlist).toBe(true);

    await target.send("body text\n");
    expect(http.requests).toHaveLength(1);
    const url = new URL(http.requests[0].url);
    expect(url.protocol).toBe("mailto:");
    expect(url.pathname).toBe("team%40example.com");
    expect(url.searchParams.get("subject")).toBe("Handoff: main");
    expect(url.searchParams.get("body")).toBe("body text\n");
  });
});

// ---------------------------------------------------------------------------
// sendNote orchestration
// ---------------------------------------------------------------------------

describe("sendNote", () => {
  it("dry-runs by default: no transport is invoked", async () => {
    const fs = fakeFs();
    const clip = fakeClipboard();
    const http = fakeHttp();
    const ports = { fs, clipboard: clip, http };

    const report = await sendNote(ports, NOTE, [
      createClipboardSend(ports),
      createFileSend(ports),
      createObsidianSend(ports),
      createObsidianSend(ports, "vault/HANDOFF.md"),
      createWebhookSend(ports, "https://hooks.example.com/x"),
    ], { allowlist: ["https://hooks.example.com"] });

    expect(report.ok).toBe(true);
    expect(report.results).toHaveLength(5);
    for (const r of report.results) {
      expect(r.sent).toBe(false);
      expect(r.dryRun).toBe(true);
      expect(r.skipped).toBeUndefined();
    }
    // Nothing was written or posted.
    expect(fs.writes.size).toBe(0);
    expect(clip.written).toHaveLength(0);
    expect(http.requests).toHaveLength(0);
    // The markdown was still rendered.
    expect(report.markdown).toContain("# Handoff note");
    expect(report.markdown).toContain("[git:abc1234](#proof-git-abc1234)");
  });

  it("explicit dryRun: true also skips transports", async () => {
    const fs = fakeFs();
    const ports = { fs };
    const report = await sendNote(ports, NOTE, [createFileSend(ports)], { dryRun: true });
    expect(report.results[0]).toMatchObject({ sent: false, dryRun: true });
    expect(fs.writes.size).toBe(0);
  });

  it("dryRun: false sends through every adapter with fake transports", async () => {
    const fs = fakeFs();
    const clip = fakeClipboard();
    const http = fakeHttp();
    const ports = { fs, clipboard: clip, http };

    const report = await sendNote(
      ports,
      NOTE,
      [
        createClipboardSend(ports),
        createFileSend(ports),
        createObsidianSend(ports, "vault/HANDOFF.md"),
        createWebhookSend(ports, "https://hooks.example.com/x", ["https://hooks.example.com"]),
      ],
      { dryRun: false, allowlist: ["https://hooks.example.com"] },
    );

    expect(report.ok).toBe(true);
    expect(report.results.map((r) => r.sent)).toEqual([true, true, true, true]);
    // File and Obsidian writes happened with the right content.
    expect(fs.writes.get("HANDOFF.md")).toBe(report.markdown);
    expect(fs.writes.get("HANDOFF.md")).toContain("[git:abc1234](#proof-git-abc1234)");
    expect(fs.writes.get("vault/HANDOFF.md")).not.toBe(report.markdown);
    expect(fs.writes.get("vault/HANDOFF.md")).toContain("[[git:abc1234|proof-git-abc1234]]");
    // Clipboard got the rendered markdown; webhook got JSON.
    expect(clip.written).toEqual([report.markdown]);
    expect(http.requests).toHaveLength(1);
    expect(JSON.parse(http.requests[0].body)).toEqual({ text: report.markdown });
  });

  it("skips webhook targets that are not allowlisted, even with dryRun: false", async () => {
    const fs = fakeFs();
    const http = fakeHttp();
    const ports = { fs, http };

    const report = await sendNote(
      ports,
      NOTE,
      [createWebhookSend(ports, "https://evil.com/x")],
      { dryRun: false, allowlist: ["https://hooks.example.com"] },
    );

    expect(report.ok).toBe(false);
    expect(report.results[0].sent).toBe(false);
    expect(report.results[0].skipped).toMatch(/allowlist/);
    expect(http.requests).toHaveLength(0);
  });

  it("reports transport failures as skipped without aborting other targets", async () => {
    const fs = fakeFs();
    const http = fakeHttp({ status: 500 });
    const ports = { fs, http };

    const report = await sendNote(
      ports,
      NOTE,
      [
        createWebhookSend(ports, "https://hooks.example.com/x"),
        createFileSend(ports),
      ],
      { dryRun: false, allowlist: ["https://hooks.example.com"] },
    );

    expect(report.ok).toBe(false);
    expect(report.results[0].sent).toBe(false);
    expect(report.results[0].skipped).toMatch(/status 500/);
    // The second target still ran.
    expect(report.results[1].sent).toBe(true);
    expect(fs.writes.get("HANDOFF.md")).toBe(report.markdown);
  });

  it("forwards render options (verification statuses) into the posted markdown", async () => {
    const fs = fakeFs();
    const ports = { fs };
    const report = await sendNote(ports, NOTE, [createFileSend(ports)], {
      dryRun: false,
      render: { statuses: { "git:abc1234": "broken" } },
    });
    expect(report.markdown).toContain("✗broken");
    expect(fs.writes.get("HANDOFF.md")).toBe(report.markdown);
  });
});

// ---------------------------------------------------------------------------
// Custom SendPort implementations
// ---------------------------------------------------------------------------

describe("custom SendPort", () => {
  it("accepts any SendPort implementation (the port is the seam)", async () => {
    const sent: string[] = [];
    const custom: SendPort = {
      target: "custom://sink",
      kind: "webhook",
      requiresAllowlist: false,
      async send(markdown) {
        sent.push(markdown);
      },
    };
    const report = await sendNote({ fs: fakeFs() }, NOTE, [custom], { dryRun: false });
    expect(report.ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("# Handoff note");
  });
});