import { Badge } from "@cloudflare/kumo/components/badge";
import type { Role } from "../lib/types";

/** The Owner, an Admin or a User, wherever a person is named. */
export function RoleBadge({ role }: { role: Role }) {
  const variant = role === "Owner" ? "success" : role === "Admin" ? "info" : "secondary";
  return <Badge variant={variant}>{role}</Badge>;
}
