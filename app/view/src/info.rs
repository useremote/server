//! What the info button beside each setting says, on Settings and Backups. One table, in the order of the pages. Say what the setting does
//! and what happens when it's on or off, in one to three plain sentences, and only what the code does.

use crate::Msg;
use remote_ui::kumo::node::Node;
use remote_ui::kumo_native::ui::Cx;
use remote_ui::Info;

pub const INFO: &[Info] = &[
    // General.
    Info { key: "startup", name: "Start with Windows", text: "Opens Remote Server in the notification area and starts the server when you sign in to Windows. When it's off, the dashboard is offline after a restart until you start the server." },
    Info { key: "appearance", name: "Appearance", text: "The colors of this window. System follows the light or dark mode of Windows. The dashboard has its own setting." },
    // On the Backups page.
    Info { key: "keep", name: "Keep automatic backups for", text: "Automatic backups older than this are deleted, except the newest one. Backups you make yourself, and the ones made before a restore, stay until you delete them. A backup holds passwords and keys, so keep any copy private." },
    Info { key: "keep-days", name: "Days to keep", text: "How many days automatic backups are kept, from 1 to 365." },
    // Updates.
    Info { key: "version", name: "Version", text: "The version of Remote Server on this computer. Dev marks a build for testing, which gets its updates from the Dev releases." },
    Info { key: "update-status", name: "Status", text: "What the last check for a newer version found. Check for updates looks again now. Nothing is installed until you choose it." },
    Info { key: "auto-update", name: "Automatically check for updates", text: "Looks for a newer version when Remote Server starts and about once a day. It never installs one by itself. When it's off, this app looks only when you choose Check for updates." },
    // Advanced.
    Info { key: "port", name: "Port", text: "The number at the end of the dashboard's address on this computer and your home network. Change it when another program uses the same one. It's used after the server restarts, and a tunnel or proxy that points here needs the new number too." },
    Info { key: "lan", name: "This computer's address", text: "The address other devices on your home network use to open the dashboard. Automatic picks it for you. Choose one yourself when this computer is on more than one network. It's used after the server restarts." },
    Info { key: "data-folder", name: "Data folder", text: "Where Remote Server keeps accounts, devices, settings and backups. Keep it private, because it holds the sign-in data and keys." },
    Info { key: "database", name: "Activity database", text: "The history of sessions and events that the dashboard shows. It's a SQLite file, which apps such as DB Browser for SQLite open." },
];

pub fn find(key: &str) -> Option<&'static Info> {
    INFO.iter().find(|i| i.key == key)
}

/// Puts the info button beside the name in the row of the setting `key`.
pub fn about(cx: &mut Cx<Msg>, key: &str, row: Node) -> Node {
    match find(key) {
        Some(info) => remote_ui::with_info(cx, row, info, Msg::Info(Some(info.key))),
        None => row,
    }
}
