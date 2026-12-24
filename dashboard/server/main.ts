// Serves the built dashboard and the auth API. Run `npm run build` first, then `npm start`, or let the remote-server
// CLI (apps/server/cli) run it in the background.
import type { Server } from "node:https";
import { config } from "./config.ts";
import { startServer } from "./app.ts";
import { DataError, prepareDataDir } from "./data-dir.ts";
import { load } from "./store.ts";
import { buildLabel } from "@remote/shared/releases";
import { installLogFile, startManaged } from "./managed.ts";
import { dataDirOf } from "./server-config.ts";
import { ensureCertificate, namesFor } from "./tls.ts";
import { clearSetupSecret, ensureSetupSecret, setupSecretPath } from "./setup-secret.ts";
import { maintenanceHolder } from "./maintenance.ts";
import { PrivateFileError } from "./private-files.ts";
import { serverPin, setServerPin } from "./pairing-pin.ts";
import { onCertificateReissued } from "./diagnostics-routes.ts";

// The CLI asks for a log file; everything printed from here on goes there (managed.ts).
if (process.env.REMOTE_LOG_FILE) installLogFile(process.env.REMOTE_LOG_FILE);

const dataDir = dataDirOf(config.authFile);
// Never while `remote-server backup restore` is replacing the data folder's files (maintenance.ts).
const busy = maintenanceHolder(dataDir);
if (busy) {
  console.error(`Remote Server is busy ${busy.what} (process ${busy.pid}). Start it when that finishes.`);
  process.exit(1);
}
// One server per data folder, and never one older than its data (data-dir.ts).
try {
  prepareDataDir(config.authFile);
} catch (e) {
  if (!(e instanceof DataError)) throw e;
  console.error(e.message);
  process.exit(1);
}

// lan mode: HTTPS with the data folder's self-signed certificate, reissued with the same key when needed (tls.ts). Its
// names include the origin's host, a DNS name when REMOTE_ORIGIN gives one, and the chosen lan address.
const extraNames = config.tls ? namesFor(config.origin, config.host) : [];
let certificate: ReturnType<typeof ensureCertificate> | null = null;
try {
  certificate = config.tls ? ensureCertificate(dataDir, { extraNames }) : null;
} catch (e) {
  if (!(e instanceof PrivateFileError)) throw e;
  console.error(e.message);
  process.exit(1);
}
if (certificate?.reissued) console.log(`Certificate issued because ${certificate.reissued}.`);

let server;
try {
  server = await startServer({ tls: certificate ? { key: certificate.key, cert: certificate.cert } : undefined });
} catch (e) {
  const code = (e as NodeJS.ErrnoException).code;
  console.error(code === "EADDRINUSE" ? `Port ${config.port} is already in use on ${config.host}. Stop the program using it, or choose another port.`
    : code === "EACCES" ? `Not allowed to listen on ${config.host}:${config.port}. Choose a port above 1024.`
    : code === "EADDRNOTAVAIL" ? `${config.host} isn't one of this computer's addresses any more. Choose the address again in Remote Server.`
    : `Can't listen on ${config.host}:${config.port}: ${(e as Error).message}`);
  process.exit(1);
}
// Hosts pin this key when they pair (pairing-pin.ts). No pin when a proxy or nothing terminates TLS here.
setServerPin(certificate?.pin ?? null);
const useCertificate = (next: { key: string; cert: string }) => (server as unknown as Server).setSecureContext({ key: next.key, cert: next.cert, minVersion: "TLSv1.2" });
if (certificate) onCertificateReissued(useCertificate);

startManaged({
  dataDir, authFile: config.authFile, server, version: config.version, mode: config.mode, origin: config.origin,
  listen: [config.host, ...config.extraHosts].map((h) => `${h}:${config.port}`).join(", "), pin: serverPin,
  renewCertificate: certificate ? () => {
    const next = ensureCertificate(dataDir, { extraNames });
    if (next.reissued) useCertificate(next);
    return next.reissued;
  } : undefined,
});

console.log(`${buildLabel(config.version, config.buildChannel)} on ${config.origin} (listening on ${[config.host, ...config.extraHosts].join(" and ")} port ${config.port}, ${config.mode} mode)`);
if (certificate) console.log(`Certificate pin ${certificate.pin}, valid until ${certificate.info.notAfter.toISOString().slice(0, 10)}.`);
// Until the Owner exists, creating it needs the setup code (setup-secret.ts). The code itself is never logged.
if (load().owner) clearSetupSecret(dataDir);
else {
  ensureSetupSecret(dataDir);
  console.log(`No owner yet. Open the dashboard from the Remote Server app to create the owner account, or use the setup code in ${setupSecretPath(dataDir)}.`);
}
