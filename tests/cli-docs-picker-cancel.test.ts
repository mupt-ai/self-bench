import { expect, test } from "bun:test";
import { selectDocs } from "../src/api/cli/docs-picker.js";

test("Escape cancels alone or before a batched arrow without typing its suffix", async () => {
  for (const keys of [["\x1b"], ["\x1b\x1b[A"], ["\x1b", "\x1b[B"]]) {
    let renders = 0;
    await expect(
      selectDocs(
        {
          width: 80,
          render() {
            if (++renders > 1) throw new Error("unexpected redraw");
          },
          async keys() {
            return keys.shift();
          },
        },
        ["docs/"],
      ),
    ).rejects.toThrow("canceled");
  }
});
