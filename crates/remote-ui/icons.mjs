// Draws an app's icon.png and icon.ico from its icon.svg: the useremote logo on a transparent background.
// Needs playwright-core, which the useremote/server repository installs, so run it there for either app:
//   REMOTE_CHROMIUM=<chromium> node crates/remote-ui/icons.mjs <icons folder>
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";

const dir = process.argv[2];
if (!dir) throw new Error("Give the folder with icon.svg.");
const SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const browser = await chromium.launch({ executablePath: process.env.REMOTE_CHROMIUM });
const page = await browser.newPage();
const svg = readFileSync(join(dir, "icon.svg"), "utf8");
const images = [];
for (const size of SIZES) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<style>*{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`);
  images.push(await page.screenshot({ omitBackground: true }));
}
// ICO: a header, one 16-byte entry per size, then the PNGs.
const head = Buffer.alloc(6 + 16 * SIZES.length);
head.writeUInt16LE(1, 2);
head.writeUInt16LE(SIZES.length, 4);
let at = head.length;
images.forEach((png, i) => {
  const e = 6 + 16 * i;
  head[e] = head[e + 1] = SIZES[i] % 256;
  head.writeUInt16LE(1, e + 4);
  head.writeUInt16LE(32, e + 6);
  head.writeUInt32LE(png.length, e + 8);
  head.writeUInt32LE(at, e + 12);
  at += png.length;
});
writeFileSync(join(dir, "icon.ico"), Buffer.concat([head, ...images]));
writeFileSync(join(dir, "icon.png"), images.at(-1));
await browser.close();
