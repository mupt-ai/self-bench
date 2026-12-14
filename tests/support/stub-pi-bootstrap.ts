import { afterEach, beforeEach, spyOn } from "bun:test";
import * as piBootstrap from "../../src/harnesses/native/agents/pi-bootstrap.js";

/** Evaluation fixtures simulate an already-staged Pi; bootstrap has its own tests. */
export function stubPiBootstrap(): void {
  let preparePi: ReturnType<typeof spyOn<typeof piBootstrap, "preparePi">>;
  beforeEach(() => {
    preparePi = spyOn(piBootstrap, "preparePi").mockResolvedValue("pi");
  });
  afterEach(() => preparePi.mockRestore());
}
