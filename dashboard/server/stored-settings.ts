// What the account file keeps of a person's preferences and of the server's settings. Older versions kept more: what no
// page offers any more goes when the file is read (store.ts load), and the next save writes the result.
import { QUALITY, sessionFields } from "../src/lib/settings.ts";
import { migrateStreamSettings } from "../src/lib/stream-policy.ts";
import { defaultDeviceSettings, defaultSessionSettings } from "../src/lib/types.ts";

/** A person's preferences: the theme, and the streaming settings every device starts from. */
export const PREFERENCES: ReadonlySet<string> = new Set(["theme", ...sessionFields.filter(f => f.section === QUALITY).map(f => f.key)]);

/** Stream settings belong to a person or a device. The server only keeps limits. */
export const NOT_SERVER: ReadonlySet<string> = new Set([...Object.keys(defaultSessionSettings), ...Object.keys(defaultDeviceSettings), "fullscreen_on_start"]);

type Settings = Record<string, unknown>;
export const keptPreferences = (saved: Settings) => Object.fromEntries(Object.entries(migrateStreamSettings(saved)).filter(([key]) => PREFERENCES.has(key)));
export const keptServer = (saved: Settings) => Object.fromEntries(Object.entries(saved).filter(([key]) => !NOT_SERVER.has(key)));
