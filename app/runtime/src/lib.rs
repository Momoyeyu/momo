//! Desktop application runtime, independent of the windowing system.

mod memory;
mod process;
mod profile;
mod projection;
mod runtime;
mod session;
mod settings;
mod workers;

pub use process::Resources;
pub use profile::prepare_player_data;
pub use runtime::{Connection, DesktopVisit, Runtime, Status, read_frame};

use momo_sdk::{FrameError, ReadModel, Snapshot};
use serde_json::Value;
use std::path::PathBuf;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum Error {
    #[error("Bundled runtime resources are incomplete")]
    MissingResources,
    #[error("Invalid desktop contract")]
    Contract,
    #[error("Application database unavailable")]
    Database(#[from] rusqlite::Error),
    #[error("Could not access application resources")]
    Io(#[from] std::io::Error),
    #[error("Malformed service response")]
    Json(#[from] serde_json::Error),
    #[error("Invalid binary frame")]
    Frame(#[from] FrameError),
    #[error("The desktop service stopped")]
    Stopped,
    #[error("The desktop service did not start in time")]
    Timeout,
}

/// Private domain endpoint used by the desktop worker and its contract harness.
/// This is never installed as a WebView command.
pub struct Application {
    directory: PathBuf,
    settings: settings::Settings,
    memory: memory::Memory,
    session: session::Session,
    last_published: Option<u64>,
}

impl Application {
    pub fn new(directory: PathBuf) -> Self {
        Self {
            directory,
            settings: Default::default(),
            memory: Default::default(),
            session: Default::default(),
            last_published: None,
        }
    }

    pub fn dispatch(&mut self, method: &str, args: &Value) -> (Result<Value, Error>, Option<u64>) {
        let result = self.call(method, args);
        let change = self.settings.published_revision().filter(|&revision| {
            self.last_published
                .replace(revision)
                .is_some_and(|prev| prev != revision)
        });
        (result, change)
    }

    fn call(&mut self, method: &str, args: &Value) -> Result<Value, Error> {
        if method.starts_with("session.") {
            return self.session.handle(method, args);
        }
        let result = self.settings.handle(&self.directory, method, args)?;
        if method == "settings.beginRestore" {
            // Release all read handles before the worker swaps the directory.
            self.memory = memory::Memory::default();
        }
        Ok(result)
    }
}

impl ReadModel for Application {
    fn read(&mut self, command: &str) -> Result<Option<Snapshot>, FrameError> {
        match command {
            "settings.read" => Ok(self.settings.published.clone()),
            "memory.list" if self.settings.restoring => Ok(Some(Snapshot {
                status: 409,
                revision: None,
                bytes: br#"{"detail":"Profile restore in progress"}"#[..].into(),
            })),
            "memory.list" => match self.memory.read(&self.directory) {
                Ok(snapshot) => Ok(snapshot),
                Err(Error::Database(e))
                    if matches!(
                        e.sqlite_error_code(),
                        Some(
                            rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked
                        )
                    ) =>
                {
                    Ok(None)
                }
                Err(_) => Err(FrameError::Invalid),
            },
            _ => Ok(None),
        }
    }
}

#[cfg(test)]
mod tests;
