import { describe, expect, it } from "vitest";
import { CORE_NAME, CORE_VERSION, SMOKE_OK } from "../src/index.js";

describe("core barrel smoke test", () => {
  it("imports cleanly and exposes the barrel exports", () => {
    expect(SMOKE_OK).toBe(true);
    expect(CORE_NAME).toBe("@receipts/core");
    expect(CORE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});