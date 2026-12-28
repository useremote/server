//! What the info button beside a setting says, for the few whose name and control don't say enough. One table, in the
//! order of the pages. One to four plain sentences, and only what the code does.

use crate::Msg;
use remote_ui::kumo::node::Node;
use remote_ui::kumo_native::ui::Cx;
use remote_ui::Info;

pub const INFO: &[Info] = &[
    // On the Backups page.
    Info { key: "keep", name: "Keep automatic backups for", text: "Automatic backups older than this are deleted, except the newest one. Backups you make yourself, and the ones made before a restore, stay until you delete them. A backup holds passwords and keys, so keep any copy private." },
    // Advanced.
    Info { key: "port", name: "Port", text: "The number at the end of the dashboard's address on this computer and your home network. Change it when another program uses the same one. It's used after the server restarts, and a tunnel or proxy that points here needs the new number too." },
    Info { key: "lan", name: "This computer's address", text: "The address other devices on your home network use to open the dashboard. Automatic picks it for you. Choose one yourself when this computer is on more than one network. It's used after the server restarts." },
    Info { key: "database", name: "Activity database", text: "The history of sessions and events that the dashboard shows. It's a SQLite file, which apps such as DB Browser for SQLite open." },
];

pub fn find(key: &str) -> Option<&'static Info> {
    INFO.iter().find(|i| i.key == key)
}

/// Puts the info button beside the name in the row of the setting `key`, when it has one.
pub fn about(cx: &mut Cx<Msg>, key: &str, row: Node) -> Node {
    match find(key) {
        Some(info) => remote_ui::with_info(cx, row, info, Msg::Info(Some(info.key))),
        None => row,
    }
}
