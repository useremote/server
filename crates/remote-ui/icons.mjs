// Draws both apps' icon.png and icon.ico from their icon.svg: the useremote logo on a transparent background.
//   REMOTE_CHROMIUM=<chromium> node packages/remote-ui/icons.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const browser = await chromium.launch({ executablePath: process.env.REMOTE_CHROMIUM });
const page = await browser.newPage();
for (const app of ["desktop", "server/desktop"]) {
  const dir = fileURLToPath(new URL(`../../apps/${app}/icons/`, import.meta.url));
  const svg = readFileSync(dir + "icon.svg", "utf8");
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
  writeFileSync(dir + "icon.ico", Buffer.concat([head, ...images]));
  writeFileSync(dir + "icon.png", images.at(-1));
}
await browser.close();
