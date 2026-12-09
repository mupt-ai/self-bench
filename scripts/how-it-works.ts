// Records scripts/how-it-works/scene.html into docs/media/how-it-works.gif: `bun scripts/how-it-works.ts`.
// Needs Playwright's Chromium (`bunx playwright install chromium`) and ffmpeg on the PATH.
// Pass `--frames 1.2,8,14` to write stills at those seconds instead, for checking a change.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";

const FPS = 15;
const root = resolve(import.meta.dir, "..");
const scene = pathToFileURL(join(import.meta.dir, "how-it-works/scene.html")).href;
const output = join(root, "docs/media/how-it-works.gif");
const stillsAt = process.argv.includes("--frames")
  ? process.argv[process.argv.indexOf("--frames") + 1]?.split(",").map(Number)
  : undefined;

// CHROMIUM_PATH points at another Chromium when Playwright's own build is not installed.
const executablePath = process.env.CHROMIUM_PATH;
const browser = await chromium.launch(executablePath ? { executablePath } : {});
const page = await browser.newPage({ viewport: { width: 1200, height: 640 } });
await page.goto(scene);
await page.evaluate(() => document.fonts.ready);
const duration = await page.evaluate(() => (window as unknown as { duration: number }).duration);

const frames = mkdtempSync(join(tmpdir(), "how-it-works-"));
const times = stillsAt ?? Array.from({ length: Math.round(duration * FPS) }, (_, i) => i / FPS);
for (const [i, time] of times.entries()) {
  await page.evaluate((t) => (window as unknown as { render(t: number): void }).render(t), time);
  await page.screenshot({
    path: join(frames, `${String(i).padStart(4, "0")}.png`),
  });
}
await browser.close();

if (stillsAt) {
  console.log(`Stills in ${frames}`);
} else {
  mkdirSync(join(root, "docs/media"), { recursive: true });
  const ffmpeg = spawnSync(
    "ffmpeg",
    [
      "-y",
      "-v",
      "error",
      "-framerate",
      String(FPS),
      "-i",
      join(frames, "%04d.png"),
      "-filter_complex",
      "split[a][b];[a]palettegen=max_colors=256:stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle",
      "-loop",
      "0",
      output,
    ],
    { stdio: "inherit" },
  );
  rmSync(frames, { recursive: true, force: true });
  if (ffmpeg.status !== 0) process.exit(ffmpeg.status ?? 1);
  console.log(`Wrote ${output}`);
}
