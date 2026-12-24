//! The verified updater (crates/update), unchanged and built on its own. `reqwest` here is ../fake-reqwest, so `verify`
//! and `Installer::download` run their real code against fixture bytes and never reach the network. The crate's unit
//! tests run here too.

#[path = "../../../../../crates/update/src/lib.rs"]
#[allow(dead_code)]
mod shared;
pub use shared::*;

#[cfg(test)]
mod fixtures;
