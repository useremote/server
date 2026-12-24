// The setup code that creating the Owner needs on a dashboard other computers can reach (server/setup-secret.ts).
// The Remote Server app opens the dashboard with it in the fragment, /#setup=CODE, which the browser never sends to
// the server. It is read once, kept for this tab only, and taken out of the address bar so it isn't bookmarked or shared.
const KEY = "remote-setup-code";
let code = "";
try {
  const m = /^#setup=([A-Za-z0-9-]{20,80})$/.exec(location.hash);
  if (m) {
    code = m[1]!;
    sessionStorage.setItem(KEY, code);
    history.replaceState(history.state, "", location.pathname + location.search);
  } else code = sessionStorage.getItem(KEY) ?? "";
} catch {
  // No storage (private mode, tests): the code from the address still works for this page.
}

/** The code from the app's link, or "". */
export const setupCodeFromLink = () => code;

/** Forgets a code the server refused, so the page asks for it instead. Also once the Owner exists. */
export function forgetSetupCode() {
  code = "";
  try {
    sessionStorage.removeItem(KEY);
  } catch {}
}
