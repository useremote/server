import { encoderTuning, readEncoderGpu, resolutionLimit } from "@remote/engine-client";
import { allows, deviceFields, globalFields, personalFields, sessionFields, type Field } from "../src/lib/settings.ts";
import { normalizeSettings, defaultSessionSettings, type PersonalSettings, type SettingValue } from "../src/lib/types.ts";
import { HttpError, cookies, jsonBody, send, type Routes } from "./http.ts";
import { config } from "./config.ts";
import { accountFor } from "./members.ts";
import { NOT_SERVER, PREFERENCES } from "./stored-settings.ts";
import { identity, memberAccount, ownerUserId, update, type AuthData, type Person } from "./store.ts";
import { focusTimingsProblem } from "../src/lib/stream-focus.ts";
import { presetOf } from "../src/lib/stream-policy.ts";

// Settings of the old Moonlight Web engine. Old clients and saved files may still send them; they are dropped.
const removedKeys = new Set(["instance_name", "http_port", "https_port", "autostart_enabled", "cert_auth_enabled", "pair_request_internet", "internet_access_enabled", "upnp_enabled", "ice_udp_mux", "stun_server", "transport_mode", "packet_marking", "auto_ip_detection", "lan_http_short_approval", "lan_http_short_hours", "multi_session_enabled", "multi_session_level", "viewer_mic_allowed", "virtual_display_exclusive", "remote_desktop_return", "keyboard_host_layout", "gaming_mode", "debug_mode", "verbose_logs", "quit_app_on_stop", "others_off", "mic_enabled", "mic_quality", "touch_pad_mode", "touch_pad_scale", "touch_pad_opacity", "touch_pad_vibrate", "touch_pad_outside"]);

function valid(field: Field, value: unknown) {
  switch (field.control) {
    case "number": {
      if (typeof value !== "number") return false;
      // A named value outside the range, such as 0 for Never. It is stored as it always was.
      if (field.off && value === field.off.value) return true;
      const n = value / (field.scale ?? 1);
      const min = field.min ?? 0;
      const steps = (n - min) / (field.step ?? 1);
      return n >= min && n <= (field.max ?? 16384) && Math.abs(steps - Math.round(steps)) < 1e-7;
    }
    case "select": return (field.key === "encoder_gpu" && readEncoderGpu(value) !== undefined) || (field.key === "audio_source" && typeof value === "string" && /^app:[a-z0-9_.-]{1,96}\.exe$/i.test(value)) || allows(field, value);
    case "switch": return typeof value === "boolean";
    case "text": return typeof value === "string" && value.length <= (field.maxLength ?? 256);
  }
}

// Viewer preferences are untrusted even when the dashboard supplied valid defaults.
// Strip every host-only option before evaluating the upstream sizing helpers.
export function viewerSettings(raw: Record<string, unknown>) {
  const prefs = normalizeSettings(defaultSessionSettings, raw);
  const safe: Record<string, SettingValue> = {};
  for (const field of sessionFields) {
    const v = prefs[field.key as keyof typeof prefs];
    if (valid(field, v)) safe[field.key] = v;
  }
  safe.stream_bitrate_preset = prefs.stream_bitrate_preset;
  for (const key of ["screenWidth", "screenHeight"]) {
    const value = raw[key];
    if (typeof value === "number" && Number.isInteger(value)) safe[key] = value;
  }
  return safe;
}

export function checkedSettings(scope: "global" | "device", raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HttpError(400, "Invalid settings.");
  const fields = scope === "global" ? globalFields : deviceFields;
  const out: Record<string, SettingValue> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (removedKeys.has(key) || (scope === "global" && NOT_SERVER.has(key))) continue;
    const field = fields.find(f => f.key === key);
    if (!field || !valid(field, value)) throw new HttpError(400, "Unknown or invalid setting.");
    try {
      if (key === "max_allowed_stream_resolution") resolutionLimit(value);
      if (key === "native_tuning") encoderTuning(value);
    } catch (e) {
      throw new HttpError(400, e instanceof Error ? e.message : "Invalid settings.");
    }
    out[key] = value;
  }
  if (scope === "global") {
    const problem = focusTimingsProblem(out);
    if (problem) throw new HttpError(400, problem);
  }
  return out;
}

/** What the page gets: the person's preferences over the defaults, and whether to tell them about updates. */
export function preferences(d: AuthData, person: Person): Omit<PersonalSettings, "connect_access" | "clock"> {
  const owner = person.id === ownerUserId(d);
  const saved = owner ? d.ownerPreferences : memberAccount(d, person.id)?.preferences;
  const kept = normalizeSettings({ ...defaultSessionSettings, theme: "system" }, saved);
  // The engine's bitrate profile follows the preset, so it is never stored.
  return { ...kept, stream_bitrate_preset: presetOf(kept), check_updates: owner && d.server.check_updates !== false, fullscreen_on_start: false } as Omit<PersonalSettings, "connect_access" | "clock">;
}

/** Preferences the page once had, or that follow from another one. A page that still sends them: ignored. */
const removedPreferences = new Set([...[...personalFields, ...sessionFields].map(f => f.key).filter(key => !PREFERENCES.has(key)), "clock", "connect_access", "check_updates", "fullscreen_on_start", "stream_bitrate_preset", "touch_input", "touch_screen", "touch_sensitivity"]);

export const preferenceRoutes: Routes = {
  "PUT /api/preferences": async (req, res) => {
    const raw = await jsonBody<Record<string, unknown>>(req);
    const next: Record<string, SettingValue> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (removedPreferences.has(key)) continue;
      const field = [...personalFields, ...sessionFields].find(f => f.key === key);
      if (!field || !valid(field, value)) throw new HttpError(400, "Unknown or invalid personal preference.");
      next[key] = value as SettingValue;
    }
    const token = cookies(req)[config.sessionCookie];
    const saved = update(d => {
      const person = identity(token, d);
      if (!person) throw new HttpError(401, "Sign in again.");
      if (person.id === ownerUserId(d)) d.ownerPreferences = { ...d.ownerPreferences, ...next };
      else {
        const member = accountFor(d, person.id);
        member.preferences = { ...member.preferences, ...next };
      }
      return preferences(d, person);
    });
    send(res, 200, saved);
  },
};
