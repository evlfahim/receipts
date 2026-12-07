#!/usr/bin/env node
/**
 * Receipts CLI entry point.
 *
 * Step 1 scaffold: a minimal placeholder that proves the workspace wiring
 * (cli -> core) works. The full draft | verify | render | send | watch
 * command surface lands in step 11.
 */
import { CORE_NAME, CORE_VERSION } from "@receipts/core";

const args = process.argv.slice(2);

if (args.includes("--help") || args.includes("-h") || args.length === 0) {
  console.log(`receipts — local-first handoff notes with proof links (${CORE_NAME} v${CORE_VERSION})

Usage:
  receipts <command> [options]

Commands (wired up in later steps):
  draft    Collect evidence and draft a handoff note
  verify   Re-resolve every proof ref; exit non-zero on broken refs
  render   Render the note deterministically to markdown
  send     Post the note via an allowlisted adapter (--dry-run by default)
  watch    Re-draft on repo changes`);
} else {
  console.log(`receipts scaffold: ${CORE_NAME} v${CORE_VERSION} loaded. Full commands arrive in step 11.`);
}