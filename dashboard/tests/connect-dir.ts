// The Remote Connect checkout (useremote/connect) that the tests of both apps together use: REMOTE_CONNECT_DIR, or a
// folder named connect beside this repository.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const connectDir = resolve(process.env.REMOTE_CONNECT_DIR || fileURLToPath(new URL("../../../connect", import.meta.url)));
if (!existsSync(join(connectDir, "src", "bridge.rs"))) {
  console.error(`No Remote Connect checkout at ${connectDir}. Clone https://github.com/useremote/connect there, or name its folder in REMOTE_CONNECT_DIR.`);
  process.exit(1);
}
