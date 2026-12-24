/**
 * Whether the signed-in account is the one that owns this dashboard. Roles are Owner, Admin and User, and an
 * older dashboard sends the owner as "Admin" with `primaryOwner` set, so both are read. What only the owner may see
 * (the host's engine counters, the encoder) is never drawn for anyone else.
 */
export const isOwnerAccount = (me: { role?: string; primaryOwner?: boolean } | null | undefined) =>
  !!me && (me.primaryOwner === true || me.role === "Owner");
