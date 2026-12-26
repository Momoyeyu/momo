//! User-selected backup export. Never expose a writable path to the WebView.
//! Persist only complete transfers and keep the prior file on cancellation.
use momo_sdk::CHUNK_SIZE;
use std::{io::Write, path::PathBuf, sync::Mutex};
use tauri::{
    State, WebviewWindow,
    ipc::{InvokeBody, Request},
};
use tempfile::NamedTempFile;

const MAX_ARCHIVE: u64 = 512 * 1024 * 1024;
const NAME: &str = "momo-backup.zip";

struct Transfer {
    file: NamedTempFile,
    destination: PathBuf,
    remaining: u64,
}

#[derive(Default)]
struct Slot {
    id: u32,
    pending: Option<Transfer>,
}

impl Slot {
    fn reset(&mut self) -> u32 {
        self.pending = None;
        self.id = self.id.wrapping_add(1);
        self.id
    }

    fn begin(&mut self, id: u32, path: PathBuf, size: u64) -> Result<(), String> {
        if id != self.id
            || path
                .extension()
                .is_none_or(|ext| !ext.eq_ignore_ascii_case("zip"))
        {
            return Err("Invalid backup destination".into());
        }
        let parent = path.parent().ok_or("Missing destination directory")?;
        let file = NamedTempFile::new_in(parent).map_err(|_| "Cannot create backup")?;
        self.pending = Some(Transfer {
            file,
            destination: path,
            remaining: size,
        });
        Ok(())
    }

    fn push(&mut self, id: u32, chunk: &[u8]) -> Result<(), String> {
        if id != self.id {
            return Err("Expired export".into());
        }
        let Some(mut transfer) = self.pending.take() else {
            return Err("No active export".into());
        };
        // A zero-length packet aborts the transfer, including after a Blob read error.
        if chunk.is_empty() {
            return Ok(());
        }
        if chunk.len() > CHUNK_SIZE || chunk.len() as u64 > transfer.remaining {
            return Err("Unexpected backup data".into());
        }
        transfer
            .file
            .write_all(chunk)
            .map_err(|_| "Cannot write backup")?;
        transfer.remaining -= chunk.len() as u64;
        if transfer.remaining > 0 {
            self.pending = Some(transfer);
        } else {
            transfer
                .file
                .as_file()
                .sync_all()
                .map_err(|_| "Cannot flush backup")?;
            transfer
                .file
                .persist(transfer.destination)
                .map_err(|_| "Cannot save backup")?;
        }
        Ok(())
    }
}

#[derive(Default)]
pub struct Exports(Mutex<Slot>);

impl Exports {
    pub fn reset(&self) {
        self.0.lock().unwrap().reset();
    }
}

#[cfg(not(feature = "native-e2e"))]
fn choose(window: &WebviewWindow) -> Result<Option<PathBuf>, String> {
    use tauri_plugin_dialog::DialogExt;
    window
        .dialog()
        .file()
        .set_parent(window)
        .set_file_name(NAME)
        .add_filter("ZIP", &["zip"])
        .blocking_save_file()
        .map(|file| file.into_path().map_err(|_| "Invalid local file".into()))
        .transpose()
}

#[cfg(feature = "native-e2e")]
fn choose(_: &WebviewWindow) -> Result<Option<PathBuf>, String> {
    let profile = std::env::var_os("MOMO_DESKTOP_DATA_DIR").ok_or("Missing test profile")?;
    Ok(Some(PathBuf::from(profile).join(NAME)))
}

#[tauri::command]
pub async fn begin_export(
    window: WebviewWindow,
    exports: State<'_, Exports>,
    size: u64,
) -> Result<Option<u32>, String> {
    crate::main_frame(&window)?;
    if size == 0 || size > MAX_ARCHIVE {
        return Err("Invalid backup size".into());
    }
    let id = exports.0.lock().unwrap().reset();
    let Some(path) = choose(&window)? else {
        return Ok(None);
    };
    crate::main_frame(&window)?;
    exports.0.lock().unwrap().begin(id, path, size)?;
    Ok(Some(id))
}

#[tauri::command]
pub async fn export_chunk(
    window: WebviewWindow,
    exports: State<'_, Exports>,
    request: Request<'_>,
) -> Result<(), String> {
    crate::main_frame(&window)?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected binary backup chunk".into());
    };
    let (prefix, chunk) = bytes.split_first_chunk::<4>().ok_or("Invalid export")?;
    exports
        .0
        .lock()
        .unwrap()
        .push(u32::from_be_bytes(*prefix), chunk)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cancelled_stale_and_oversized_exports_preserve_previous_file() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(NAME);
        std::fs::write(&path, b"original").unwrap();
        let mut slot = Slot::default();
        for invalid in [&[][..], &b"too long"[..]] {
            let id = slot.reset();
            slot.begin(id, path.clone(), 6).unwrap();
            slot.push(id, b"foo").unwrap();
            let _ = slot.push(id, invalid);
            assert_eq!(std::fs::read(&path).unwrap(), b"original");
            assert_eq!(std::fs::read_dir(&directory).unwrap().count(), 1);
        }
        let old = slot.reset();
        slot.begin(old, path.clone(), 1).unwrap();
        let new = slot.reset();
        slot.begin(new, path.clone(), 6).unwrap();
        assert!(slot.push(old, b"x").is_err());
        slot.push(new, b"foo").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"original");
        slot.push(new, b"bar").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"foobar");
        assert!(slot.push(new, b"again").is_err());
    }
}
