import { useCallback, useEffect, useState } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Empty } from "@cloudflare/kumo/components/empty";
import { Table } from "@cloudflare/kumo/components/table";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import { ClockCountdownIcon, CopyIcon, DotsThreeIcon, LinkIcon, PencilSimpleIcon, SlidersHorizontalIcon, TrashIcon, UserMinusIcon, UserPlusIcon, UsersIcon } from "@phosphor-icons/react";
import { Text } from "@cloudflare/kumo/components/text";
import type { OutgoingInvitation, User } from "../lib/types";
import { accessLabel, isAdmin, isOwner } from "../lib/access";
import { backend } from "../lib/backend";
import { formatDateTime, formatExpiry } from "../lib/clock";
import { actions, failed, openDialog, run, toasts, useStore } from "../lib/store";
import { Avatar, Card, ConfirmDialog, copyText, DismissibleBanner, LocalTimestamp, PageHeader, SearchInput, cx } from "../components/common";
import { AppShell } from "../components/shell";
import { RoleBadge } from "../components/role-badge";
import { AppLink } from "../lib/router";
import { deviceIcon } from "../lib/icons";
import { UserPermissions } from "../components/access-permissions";
import { AccessPill, useNow } from "../components/access-countdown";
import { DeleteAccountDialog, UsernameDialog } from "../components/account-dialogs";

/** Grants that still count: the expired ones only show when nothing else is left. */
function liveGrants(person: User) {
  const grants = person.grants ?? [];
  const live = grants.filter((g) => g.status !== "Expired");
  return live.length ? live : grants;
}

const OWNED_SHOWN = 3;

/** The devices a non-Owner owns, as icons beside their role: name on hover and focus, a link to each, and the rest on request. */
function OwnedDevices({ person }: { person: User }) {
  const [all, setAll] = useState(false);
  const owned = person.role === "Owner" ? [] : person.owns ?? [];
  const reachable = useStore((s) => s.devices);
  if (!owned.length) return null;
  return (
    <span className={all ? "flex max-w-36 flex-wrap items-center gap-0.5" : "flex shrink-0 items-center gap-0.5"}>
      {(all ? owned : owned.slice(0, OWNED_SHOWN)).map((d) => {
        const Icon = deviceIcon(d.type);
        const label = `${d.name}, owned by ${person.name}`;
        // Only a device you can open is a link.
        const icon = reachable.some((x) => x.id === d.id)
          ? <AppLink href={`/devices/${d.id}`} aria-label={label} className="inline-flex size-6 items-center justify-center rounded-md text-kumo-default hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:outline-none"><Icon size={16} /></AppLink>
          : <span tabIndex={0} role="img" aria-label={label} className="inline-flex size-6 items-center justify-center rounded-md text-kumo-subtle focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:outline-none"><Icon size={16} /></span>;
        return <Tooltip key={d.id} content={d.name} render={icon} />;
      })}
      {!all && owned.length > OWNED_SHOWN && (
        <Button size="sm" variant="ghost" shape="square" aria-label={`Show all ${owned.length} devices ${person.name} owns`} icon={<DotsThreeIcon />} onClick={() => setAll(true)} />
      )}
    </span>
  );
}

/** The devices shared with a person, with View only said where that is all. */
function DevicesCell({ person }: { person: User }) {
  // The Owner has no icons beside their role, so what they own is listed here too.
  const mine = useStore((s) => s.devices);
  // Only the Owner is told about every device. Anyone else may be looking at someone with devices they can't see.
  const all = useStore((s) => isOwner(s.me));
  const owned = person.role === "Owner" ? (person.you ? mine.filter((d) => d.owns) : []).map((d) => d.name) : [];
  const shared = liveGrants(person).filter((g) => g.device).map((g) => g.access === "view" ? `${g.device} (View only)` : g.device!);
  const names = [...new Set([...owned, ...shared])];
  if (!names.length) return <span className="text-kumo-subtle">{person.owns?.length ? "Nothing shared with them" : all || person.you ? "No devices" : "None you can see"}</span>;
  return <span className="[overflow-wrap:anywhere]">{names.join(", ")}</span>;
}

/** Awaiting approval, Invited or Expired, beside the name. The link's end is on hover, so the row stays free of dates. */
function StatusBadge({ person }: { person: User }) {
  const status = person.status;
  if (!status || status === "Active") return null;
  const grant = (person.grants ?? []).find((g) => g.inviteUntil);
  const badge = <Badge variant={status === "Awaiting approval" ? "warning" : status === "Invited" ? "outline" : "secondary"}>{status === "Awaiting approval" ? "Waiting for approval" : status}</Badge>;
  if (status !== "Invited" || !grant?.inviteUntil) return badge;
  return <Tooltip content={`Link expires ${formatDateTime(grant.inviteUntil)}`} render={<span tabIndex={0} className="inline-flex rounded-full focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:outline-none">{badge}</span>} />;
}


/** "9:41": minutes and seconds left on a ten-minute link. Empty once it has passed. */
function linkLeft(iso: string, now: number) {
  const total = Math.floor((Date.parse(iso) - now) / 1000);
  if (!Number.isFinite(total) || total <= 0) return "";
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** The live countdown on an invitation. The exact time is on hover and focus. */
function LinkCountdown({ expiresAt, now }: { expiresAt: string; now: number }) {
  const left = linkLeft(expiresAt, now);
  const exact = formatExpiry(expiresAt, now);
  return (
    <Tooltip
      content={`Expires ${exact}`}
      render={
        <span role="timer" tabIndex={0} aria-label={left ? `Expires in ${left}, ${exact}` : "Expired"}
          className="inline-flex shrink-0 rounded-full focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:outline-none">
          <Badge variant={Date.parse(expiresAt) - now < 120_000 ? "warning" : "secondary"}>
            <ClockCountdownIcon size={14} className="mr-1 inline" aria-hidden />
            <span className="tabular-nums">{left || "Expired"}</span>
          </Badge>
        </span>
      }
    />
  );
}

const invitationName = (i: OutgoingInvitation) => (i.role === "Admin" ? "Admin invitation" : "Invitation");

/**
 * Invitations nobody has used yet, below the people. Nothing shows while there are none. The Owner sees every one, an Admin only their own; the server
 * decides. The link and PIN are never shown: Copy asks the server for one, after a recent confirmation.
 */
function OutgoingInvitations() {
  const users = useStore((s) => s.users);
  const [rows, setRows] = useState<OutgoingInvitation[] | null>(null);
  const [copying, setCopying] = useState("");
  const [deleting, setDeleting] = useState<OutgoingInvitation | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const now = useNow(1000);
  const [loadFailed, setLoadFailed] = useState(false);
  const refresh = useCallback(() => backend.listInvitations().then((list) => { setRows(list); setLoadFailed(false); },
    () => { setRows((old) => old ?? []); setLoadFailed(true); }), []);
  // Again whenever the people change (a new invitation, or one claimed), and every half minute.
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 30_000);
    return () => clearInterval(timer);
  }, [refresh, users]);
  const live = (rows ?? []).filter((i) => Date.parse(i.expiresAt) > now);

  const copy = async (i: OutgoingInvitation, what: "link" | "pin") => {
    setCopying(i.id + what);
    try {
      const value = await backend.copyInvitation(i.id, what);
      if (!(await copyText(value))) throw new Error("The browser didn't allow copying. Try again.");
      toasts.add({ title: what === "link" ? "Link copied" : "PIN copied", timeout: 3000 });
    } catch (e) {
      failed(what === "link" ? "Couldn't copy the link" : "Couldn't copy the PIN", e);
      void refresh();
    } finally {
      setCopying("");
    }
  };

  return (
    <>
      <DismissibleBanner
        show={loadFailed}
        variant="error"
        title="Couldn't load invitations"
        description="Links you made still work. Check your connection, then try again."
        action={<Button size="sm" onClick={() => void refresh()}>Try again</Button>}
      />
      {live.length > 0 && (
        <section aria-labelledby="invitations-heading" className="grid gap-3">
          <Text as="h2" variant="heading" id="invitations-heading">Invitations</Text>
          <Card className="@container">
            <div className="overflow-x-auto rounded-[inherit]">
              <Table>
                <Table.Header className="@max-2xl:hidden">
                  <Table.Row>
                    <Table.Head>Invitation</Table.Head>
                    <Table.Head className="whitespace-nowrap">Created by</Table.Head>
                    <Table.Head className="whitespace-nowrap">Expires in</Table.Head>
                    <Table.Head className="w-px"><span className="sr-only">Actions</span></Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body data-motion-list="">
                  {live.map((i) => {
                    const name = invitationName(i);
                    const devices = i.devices.join(", ") || "No devices";
                    return (
                      <Table.Row key={i.id} data-testid="invitation-row" className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 @max-2xl:px-3 @max-2xl:py-3 @2xl:table-row">
                        <Table.Cell className="col-start-1 row-start-1 min-w-0 @max-2xl:p-0! @2xl:w-full @2xl:max-w-0 @2xl:align-middle">
                          <div className="grid min-w-0">
                            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                              <span className="wrap-anywhere text-base text-kumo-default">{name}</span>
                              {i.role === "Admin" && <Badge variant="info">Admin</Badge>}
                            </span>
                            <span className="truncate text-base text-kumo-subtle">
                              {devices}{i.pinTries > 0 && `, ${i.pinTries} wrong ${i.pinTries === 1 ? "PIN" : "PINs"}`}
                            </span>
                          </div>
                        </Table.Cell>
                        <Table.Cell className="col-start-1 row-start-2 text-base @max-2xl:p-0! @max-2xl:text-kumo-subtle @2xl:align-middle @2xl:whitespace-nowrap">
                          <span className="@2xl:hidden">By </span>{i.createdBy.name || "Unknown"}{i.createdBy.you && <span className="text-kumo-subtle"> (you)</span>}
                        </Table.Cell>
                        <Table.Cell className="col-start-2 row-start-1 justify-self-end @max-2xl:p-0! @2xl:align-middle">
                          <LinkCountdown expiresAt={i.expiresAt} now={now} />
                        </Table.Cell>
                        <Table.Cell className="col-span-2 col-start-1 row-start-3 @max-2xl:p-0! @2xl:w-px @2xl:align-middle">
                          <div className="flex flex-wrap items-center gap-2 @2xl:flex-nowrap @2xl:justify-end">
                            {i.copyable ? (
                              <>
                                <Button size="sm" icon={<LinkIcon />} loading={copying === i.id + "link"} aria-label={`Copy link for ${name}`} onClick={() => void copy(i, "link")}>Copy link</Button>
                                <Button size="sm" icon={<CopyIcon />} loading={copying === i.id + "pin"} aria-label={`Copy PIN for ${name}`} onClick={() => void copy(i, "pin")}>Copy PIN</Button>
                              </>
                            ) : (
                              <Tooltip content="Made before invitations could be copied again. Delete it and create a new one if you need the link."
                                render={<span tabIndex={0} className="text-base whitespace-nowrap text-kumo-subtle">Can't copy</span>} />
                            )}
                            <Button size="sm" variant="secondary-destructive" icon={<TrashIcon />} aria-label={`Delete ${name}`}
                              onClick={() => { setDeleting(i); setDeleteOpen(true); }}>Delete</Button>
                          </div>
                        </Table.Cell>
                      </Table.Row>
                    );
                  })}
                </Table.Body>
              </Table>
            </div>
          </Card>
        </section>
      )}
      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title="Delete invitation?"
        description={deleting ? `The link and PIN for ${invitationName(deleting)} stop working now.` : ""}
        confirm="Delete invitation"
        onConfirm={async () => {
          if (deleting) await run(() => backend.deleteInvitation(deleting.id), "Couldn't delete the invitation", "Invitation deleted");
          void refresh();
        }}
      />
    </>
  );
}

export function UsersPage() {
  const everyone = useStore((s) => s.users);
  // Unclaimed links are listed under Invitations, not as people.
  const users = everyone.filter((u) => !u.accountId?.startsWith("link "));
  const admin = useStore((s) => isAdmin(s.me));
  const owner = useStore((s) => isOwner(s.me));
  /** The Owner manages everyone else; an Admin manages Users, never the Owner or another Admin. The server checks again. */
  const manages = (u: User) => !u.primaryOwner && u.role !== "Owner" && (owner || u.role === "User");
  const [search, setSearch] = useState("");
  const [permitting, setPermitting] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<User | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const [deleting, setDeleting] = useState<User | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [removing, setRemoving] = useState<User | null>(null);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [approving, setApproving] = useState<User | null>(null);
  const [approveOpen, setApproveOpen] = useState(false);
  const [declining, setDeclining] = useState<User | null>(null);
  const [declineOpen, setDeclineOpen] = useState(false);
  const devices = useStore((s) => s.devices);
  const q = search.trim().toLowerCase();
  const shown = users.filter((u) => !q || [u.name, u.username, u.role, u.status, ...(u.grants ?? []).map((g) => g.device), ...(u.owns ?? []).map((d) => d.name)].some((v) => v?.toLowerCase().includes(q)));
  const waitingFor = (u: User) => !!u.canApprove && (!!u.pendingApproval || !!u.grants?.some((g) => g.pendingApproval));
  const managedGrants = (u: User) => (u.grants ?? []).filter((g) => devices.some((d) => d.id === g.deviceId && d.manages));
  const whatTheyGet = (u: User) => {
    const list = (u.grants ?? []).filter((g) => g.pendingApproval).map((g) => `${accessLabel[g.access]} on ${g.device ?? "a device"}`);
    const hours = u.pendingHours ?? u.grants?.find((g) => g.pendingApproval)?.hours;
    return `${u.name}${u.username ? ` (${u.username})` : ""} gets ${list.length ? list.join(", ") : "an account with no devices yet"}${hours ? `, for ${hours} hours.` : "."}`;
  };

  return (
    <AppShell crumbs={[{ label: "Users" }]}>
      <PageHeader
        title="Users"
        description="Who has an account here, and which devices they can use."
        actions={
          admin && (
            <Button variant="primary" icon={<UserPlusIcon />} onClick={() => openDialog("invite")}>
              Invite someone
            </Button>
          )
        }
      />
      {users.length > 5 && <SearchInput label="Search users" value={search} onChange={setSearch} className="w-full sm:w-72" />}
      <Card className="@container">
        {shown.length === 0 ? (
          <Empty
            size="sm"
            icon={<UsersIcon size={32} className="text-kumo-inactive" />}
            title={users.length ? "Nobody matches" : "Nobody else uses Remote yet"}
            description={users.length ? undefined : admin ? "Invite someone to share your devices with them. You choose which devices and what they can do." : undefined}
            contents={users.length ? <Button onClick={() => setSearch("")}>Clear search</Button> : admin ? <Button variant="primary" icon={<UserPlusIcon />} onClick={() => openDialog("invite")}>Invite someone</Button> : undefined}
            className="py-12"
          />
        ) : (
          <div className="overflow-x-auto rounded-[inherit]">
            <Table>
              <Table.Header className="@max-3xl:hidden">
                <Table.Row>
                  <Table.Head>Name</Table.Head>
                  <Table.Head>Role</Table.Head>
                  <Table.Head>Devices</Table.Head>
                  <Table.Head className="hidden whitespace-nowrap @4xl:table-cell">Last sign-in</Table.Head>
                  <Table.Head className="w-px">
                    <span className="sr-only">Actions</span>
                  </Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body data-motion-list="">
                {shown.map((u) => {
                  const lastSignIn = Number.isFinite(Date.parse(u.lastActive ?? "")) ? <LocalTimestamp timestamp={u.lastActive!} /> : u.lastActive;
                  const mine = admin && manages(u);
                  const canPermit = mine && !u.you && !u.pendingApproval;
                  const canRemove = !u.you && !u.pendingApproval && managedGrants(u).length > 0;
                  const canRename = mine && !!u.accountId && !!u.username;
                  const canApprove = waitingFor(u);
                  const hasMenu = canPermit || canRemove || canRename;
                  return (
                    // Narrow cards: the person and their menu on the first line, then access, then devices. Wide: a plain table row.
                    <Table.Row key={u.id} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 @max-3xl:px-3 @max-3xl:py-3 @3xl:table-row">
                      <Table.Cell className={cx("col-start-1 row-start-1 min-w-0 @max-3xl:p-0! @3xl:min-w-60 @3xl:align-middle", canApprove ? "col-span-3" : "col-span-2")}>
                        <div className="flex items-center gap-2.5">
                          <Avatar initials={u.initials} />
                          <div className="grid min-w-0">
                            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                              <span className="wrap-anywhere text-base text-kumo-default">
                                {u.name} {u.you && <span className="text-kumo-subtle">(you)</span>}
                              </span>
                              <StatusBadge person={u} />
                            </span>
                            {u.username && u.username !== u.name && <span className="wrap-anywhere text-base text-kumo-subtle">{u.username}</span>}
                          </div>
                        </div>
                      </Table.Cell>
                      <Table.Cell className="col-start-1 row-start-2 @max-3xl:self-start @max-3xl:p-0! @max-3xl:pl-[34px]! @3xl:align-middle @3xl:whitespace-nowrap">
                        <span className="flex flex-wrap items-center gap-1.5 @3xl:flex-nowrap">
                          <RoleBadge role={u.primaryOwner ? "Owner" : u.role} />
                          {!u.primaryOwner && <AccessPill expiresAt={u.expiresAt} />}
                          <OwnedDevices person={u} />
                        </span>
                      </Table.Cell>
                      <Table.Cell className="col-start-2 row-start-2 min-w-0 @max-3xl:p-0! @max-3xl:text-kumo-subtle @3xl:w-full @3xl:max-w-0 @3xl:min-w-32 @3xl:align-middle">
                        <DevicesCell person={u} />
                      </Table.Cell>
                      <Table.Cell className="hidden whitespace-nowrap text-kumo-subtle @4xl:table-cell @4xl:align-middle">{lastSignIn}</Table.Cell>
                      <Table.Cell className={cx("@max-3xl:p-0! @3xl:w-px @3xl:align-middle",
                        canApprove ? "col-span-3 col-start-1 row-start-3 @max-3xl:pl-[34px]!" : "col-start-3 row-start-1")}>
                        <div className={cx("flex flex-wrap items-center gap-2 @3xl:flex-nowrap @3xl:justify-end", !canApprove && "justify-end")}>
                          {canApprove && (
                            <>
                              <Button size="sm" variant="primary" onClick={() => { setApproving(u); setApproveOpen(true); }}>Approve</Button>
                              <Button size="sm" variant="secondary-destructive" onClick={() => { setDeclining(u); setDeclineOpen(true); }}>Decline</Button>
                            </>
                          )}
                          {hasMenu && (
                            <DropdownMenu>
                              <DropdownMenu.Trigger render={<Button size="sm" variant="ghost" shape="square" aria-label={`More for ${u.name}`} icon={<DotsThreeIcon />} />} />
                              <DropdownMenu.Content align="end">
                                {canPermit && (
                                  <DropdownMenu.Item icon={<SlidersHorizontalIcon />} onClick={() => setPermitting(u.id)}>
                                    Permissions
                                  </DropdownMenu.Item>
                                )}
                                {canRename && (
                                  <DropdownMenu.Item icon={<PencilSimpleIcon />} onClick={() => { setRenaming(u); setRenameOpen(true); }}>
                                    Change username
                                  </DropdownMenu.Item>
                                )}
                                {(canPermit || canRename) && (canRemove || canRename) && <DropdownMenu.Separator />}
                                {canRemove && (
                                  <DropdownMenu.Item icon={<UserMinusIcon />} variant="danger" onClick={() => { setRemoving(u); setRemoveOpen(true); }}>
                                    Remove access
                                  </DropdownMenu.Item>
                                )}
                                {canRename && (
                                  <DropdownMenu.Item icon={<TrashIcon />} variant="danger" onClick={() => { setDeleting(u); setDeleteOpen(true); }}>
                                    Delete account
                                  </DropdownMenu.Item>
                                )}
                              </DropdownMenu.Content>
                            </DropdownMenu>
                          )}
                          {canPermit && <UserPermissions user={u} open={permitting === u.id} onOpenChange={(open) => setPermitting(open ? u.id : null)} />}
                        </div>
                      </Table.Cell>
                    </Table.Row>
                  );
                })}
              </Table.Body>
            </Table>
          </div>
        )}
      </Card>
      {admin && <OutgoingInvitations />}

      <ConfirmDialog
        open={approveOpen}
        onOpenChange={setApproveOpen}
        title={`Approve ${approving?.name ?? ""}?`}
        description={approving ? whatTheyGet(approving) : ""}
        confirm="Approve"
        tone="primary"
        onConfirm={() => approving?.accountId && actions.approveInvite(approving.accountId, approving.accountId)}
      />
      <ConfirmDialog
        open={declineOpen}
        onOpenChange={setDeclineOpen}
        title={`Decline ${declining?.name ?? ""}?`}
        description={declining?.pendingApproval ? "Their new account is deleted. Invite them again if you change your mind." : "They don't get the new access they're waiting for."}
        confirm="Decline"
        onConfirm={() => declining?.accountId && actions.declineInvite(declining.accountId, declining.accountId)}
      />
      <UsernameDialog open={renameOpen} onOpenChange={setRenameOpen} current={renaming?.username ?? ""} who={renaming?.name}
        onSave={username => renaming?.accountId ? actions.renameUser(renaming.accountId, username) : Promise.resolve(false)} />
      <DeleteAccountDialog open={deleteOpen} onOpenChange={setDeleteOpen} username={deleting?.username ?? ""} name={deleting?.name ?? ""}
        devices={deleting?.unpairs?.map((d) => d.name)}
        onDelete={typed => deleting?.accountId ? actions.deleteUser(deleting.accountId, typed) : Promise.resolve(false)} />
      <ConfirmDialog
        open={removeOpen}
        onOpenChange={setRemoveOpen}
        title={`Remove ${removing?.name ?? ""}'s access?`}
        description={removing ? `They can't use ${managedGrants(removing).map((g) => g.device).join(", ")} any more. Their account stays.` : ""}
        confirm="Remove access"
        onConfirm={() => removing?.accountId && actions.saveUserPermissions(removing.accountId, { devices: [] })}
      />
    </AppShell>
  );
}
