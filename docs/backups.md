# Backups

What a backup holds, and how to make, restore, move and delete one.

## Make a backup

Remote Server backs up once a day at 3:00 AM by default. In **Backups**, turn on **Automatic backups** and choose **Edit schedule**. Set an interval in hours, days or weeks. Day and week schedules follow the server's local time. Hourly schedules use elapsed time. After a missed run, Remote Server makes one backup when it next runs and counts the next interval from that backup.

This command schedules a backup every two weeks at 4:30 AM.

```sh
remote-server config set backups.daily true backups.every 2 backups.unit weeks backups.hour 4 backups.minute 30
```

Remote Server removes automatic backups after 30 days in a new setup. Earlier setups may use 14 days. To change this, use **Keep automatic backups for** in the app's settings, or run `remote-server config set backups.keepDays 30` with the number of days you want. The latest automatic backup stays until a newer one exists, even when the retention period is shorter than the interval.

To make one now, choose **Back up now** under **Backups** in the app, or run:

```sh
remote-server backup create
```

Backups you make yourself stay until you delete them, and leave the automatic schedule in place. Backups made before a restore also stay until you delete them. Each is one `.rsbak` file in the `backups` folder of the [data folder](configuration.md#data-folder).

## Delete a backup

In **Backups**, choose the trash button beside a backup and confirm. **Refresh backups** rereads the saved list. In a terminal, run `remote-server backup list` to find the ID, then run `remote-server backup delete <id>` and confirm.

## Restore a backup

In the app, open **Backups** and choose **Restore** beside a backup, or **Open a backup** for a file. In a terminal:

```sh
remote-server backup list
remote-server backup restore <id>
```

The current data is backed up first, so you can go back. A running server stops and starts again.

Restoring also brings back anything you revoked since the backup was made. Remove those devices and sign out those sessions again.

## Move to another computer

1. On the old computer choose **Save a copy** beside a backup, or run `remote-server backup export <id> <file>`. Then stop the server there.
2. Install Remote Server on the new one and start it once.
3. There, choose **Open a backup** and pick the file, or run `remote-server backup restore <file>`.

If computers connect over your home network, the address changes and they need pairing again, unless you give the new computer the old address.

## Keep backups private

A backup holds every secret the server has: password hashes, authenticator secrets, session and device credential hashes, and the private key of the server's certificate. Backups and exported copies are readable only by your Windows account and SYSTEM. Keep copies you move elsewhere private too.

## What is in the file

A `.rsbak` file is a gzip stream of `RSBAK\n`, a 4-byte big-endian header length, a JSON header (`format`, `createdAt`, `kind`, `version`, and each file's `name`, `size` and `sha256`), then the files:

| File | Most it may hold |
| --- | --- |
| `auth.json` | 32 MB |
| The activity database, a consistent copy made with `VACUUM INTO` while the server writes | 448 MB |
| `server.json` | 1 MB |
| The TLS key and certificate | 64 KB each |

The sizes are capped, about 512 MB unpacked in all, so a damaged or crafted file can't exhaust memory. A larger file is refused before it is read, and unpacking stops at the cap. If the database is too large to back up, run `remote-server db compact`.

## How a restore works

1. It takes `maintenance.lock`, so nothing can start the server until the files are in place.
2. It checks the whole file: format, sizes, checksums, only the five known names, and a data version this Remote Server reads.
3. It stops the server if it runs, and saves the current data as a `before-restore` backup.
4. It writes every file to a temporary one beside its target and checks the database there.
5. Only then does it move each current file aside, with the database's `-wal`, `-shm` and `-journal` files, and the new one into place.

If a step fails, everything moved is put back and the error says nothing changed. A server that was running starts again, on the restored data, or on the old data after a failed restore. If it doesn't start, the error says so and names the `before-restore` backup. `server.json` and the TLS files are replaced only when the backup has them.

The `auth.json.backup-*` files in the data folder are something else: copies made before a [data migration](releases.md#data-versions-and-rollback).
