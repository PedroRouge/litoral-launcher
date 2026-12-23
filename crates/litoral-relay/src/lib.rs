//! Litoral relay: lets friends reach a Minecraft server running on someone's PC without port forwarding.
//!
//! The server never leaves the host's PC. The host's launcher keeps one control connection open to the relay;
//! the relay listens on a public port and, for each visitor, asks the host to open a second connection back, then
//! pipes the two together (the same idea as `bore`). Opening a tunnel needs a short-lived ticket signed by the
//! Litoral account server, so the relay is not an open proxy.

pub mod client;
pub mod proto;
#[cfg(feature = "server")]
pub mod server;
