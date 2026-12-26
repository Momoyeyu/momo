//! Transport-neutral, public momo operations. Private service calls never appear in this API.
#![doc = include_str!("../README.md")]

mod address;
mod document;
mod frame;

pub use address::{Address, OPERATIONS};
pub use document::{Delivery, Document, MAX_PENDING, Snapshot};
pub use frame::{CHUNK_SIZE, Frame, FrameError, MAX_HEADER, PREFIX_LEN};

/// Hosts may supply a committed snapshot for local reads. All mutations go to
/// the authoritative domain service through the private transport.
pub trait ReadModel {
    fn read(&mut self, command: &str) -> Result<Option<Snapshot>, FrameError>;
}

/// A host with no local snapshots. Useful for protocol tests and simple adapters.
impl ReadModel for () {
    fn read(&mut self, _command: &str) -> Result<Option<Snapshot>, FrameError> {
        Ok(None)
    }
}
