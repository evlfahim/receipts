/**
 * @receipts/core barrel.
 *
 * The domain layer of Receipts: pure functions over injected ports.
 * No Node-only or DOM imports live here — all I/O arrives through the
 * Exec, Fs, Git, Clipboard, and Http port interfaces (added in later steps).
 */

export * from "./types.js";
export * from "./ports.js";
export * from "./git.js";
export * from "./proof.js";
export * from "./blocked.js";
export * from "./collect.js";
export * from "./store.js";
export * from "./render.js";
export * from "./send.js";

export const CORE_NAME = "@receipts/core";

/** Version of the core package, kept in sync with package.json. */
export const CORE_VERSION = "0.1.0";

/** Marker proving the barrel loaded cleanly; asserted by the smoke test. */
export const SMOKE_OK = true;