//! Player data follows the OS account, independently of the executable and its version.
use crate::Error;
use rusqlite::{Connection, MAIN_DB, OpenFlags};
use std::{
    fs,
    path::{Path, PathBuf},
};

/// Electron 0.3 and the current desktop share one profile. The first Tauri
/// release used a different identifier and had no "data" subdirectory.
/// Never merge stores, repopulate an emptied profile or migrate development data.
pub fn prepare_player_data(config: &Path, app_data: &Path) -> Result<PathBuf, Error> {
    let profile = config.join("momo");
    let data = profile.join("data");
    if profile.try_exists()? {
        return Ok(data);
    }
    let legacy = app_data.join("dev.momo.app/v2");
    let db = legacy.join("momo.db");
    let settings = legacy.join("momo.yaml");
    if !legacy.try_exists()?
        || legacy.is_symlink()
        || app_data.join("dev.momo.app").is_symlink()
        || !db.try_exists()?
        || !db.symlink_metadata()?.is_file()
    {
        return Ok(data);
    }
    let source = Connection::open_with_flags(&db, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    source.pragma_update(None, "trusted_schema", false)?;
    let has_history: bool = source.query_row(
        "SELECT EXISTS(SELECT 1 FROM messages) OR EXISTS(SELECT 1 FROM memories)",
        [],
        |r| r.get(0),
    )?;
    let has_settings = settings.try_exists()? && settings.symlink_metadata()?.is_file();
    if !has_history && !has_settings {
        return Ok(data);
    }

    // Stage beside the destination. Include committed WAL pages, never open a
    // writable legacy connection, and publish all files together or none.
    fs::create_dir_all(config)?;
    let stage = tempfile::Builder::new()
        .prefix(".momo-import-")
        .tempdir_in(config)?;
    let target = stage.path().join("data");
    fs::create_dir(&target)?;
    let snapshot = target.join("momo.db");
    source.backup(MAIN_DB, &snapshot, None::<fn(_)>)?;
    let check = Connection::open(&snapshot)?;
    check.pragma_update(None, "trusted_schema", false)?;
    let result: String = check.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
    if result != "ok" {
        return Err(Error::Contract);
    }
    drop(check);
    if has_settings {
        fs::copy(settings, target.join("momo.yaml"))?;
    }
    let audio = legacy.join("tts");
    if audio.try_exists()? && audio.symlink_metadata()?.is_dir() {
        for file in fs::read_dir(audio)? {
            let file = file?;
            let ext = file
                .path()
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if file.file_type()?.is_file()
                && matches!(ext.as_str(), "wav" | "mp3" | "m4a" | "flac" | "ogg" | "aac")
            {
                fs::create_dir_all(target.join("tts"))?;
                fs::copy(file.path(), target.join("tts").join(file.file_name()))?;
            }
        }
    }
    if !profile.try_exists()? {
        fs::rename(stage.path(), profile)?;
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upgrades_wal_data_once_without_copying_caches_or_altering_the_old_game() {
        let root = tempfile::tempdir().unwrap();
        let config = root.path().join("设置");
        let old = root.path().join("dev.momo.app/v2");
        fs::create_dir_all(old.join("tts")).unwrap();
        fs::write(old.join("momo.yaml"), "settings: {}").unwrap();
        fs::write(old.join("tts/声音.WAV"), b"audio").unwrap();
        fs::write(old.join("tts/ignore.exe"), b"ignored").unwrap();
        fs::write(old.join("cache.dat"), b"cache").unwrap();
        let db = Connection::open(old.join("momo.db")).unwrap();
        db.execute_batch(
            "PRAGMA journal_mode=WAL;
            CREATE TABLE messages(text TEXT);
            CREATE TABLE memories(content TEXT);
            INSERT INTO messages VALUES ('hello');
            INSERT INTO memories VALUES ('pinned');",
        )
        .unwrap();
        let data = prepare_player_data(&config, root.path()).unwrap();
        assert_eq!(data, config.join("momo/data"));
        assert_eq!(fs::read(data.join("tts/声音.WAV")).unwrap(), b"audio");
        assert!(!data.join("tts/ignore.exe").exists());
        assert!(!data.join("cache.dat").exists());
        let current = Connection::open(data.join("momo.db")).unwrap();
        let message = |c: &Connection| {
            c.query_row("SELECT text FROM messages", [], |row| {
                row.get::<_, String>(0)
            })
            .unwrap()
        };
        assert_eq!(message(&current), "hello");
        current
            .execute("UPDATE messages SET text='new'", [])
            .unwrap();
        fs::write(data.join("momo.yaml"), "new").unwrap();
        assert_eq!(prepare_player_data(&config, root.path()).unwrap(), data);
        assert_eq!(message(&current), "new");
        assert_eq!(message(&db), "hello");
        assert_eq!(fs::read(old.join("momo.yaml")).unwrap(), b"settings: {}");
        assert_eq!(fs::read(data.join("momo.yaml")).unwrap(), b"new");
    }

    #[test]
    fn no_profile_or_empty_v2_does_not_manufacture_a_save() {
        let home = tempfile::tempdir().unwrap();
        let expected = home.path().join("momo/data");
        assert_eq!(
            prepare_player_data(home.path(), home.path()).unwrap(),
            expected
        );
        let old = home.path().join("dev.momo.app/v2");
        fs::create_dir_all(&old).unwrap();
        let db = Connection::open(old.join("momo.db")).unwrap();
        db.execute_batch("CREATE TABLE messages(text TEXT); CREATE TABLE memories(content TEXT);")
            .unwrap();
        assert_eq!(
            prepare_player_data(home.path(), home.path()).unwrap(),
            expected
        );
        assert!(!expected.exists());
    }

    #[test]
    fn existing_profile_always_wins_and_unreadable_legacy_is_never_overwritten() {
        let home = tempfile::tempdir().unwrap();
        let old = home.path().join("dev.momo.app/v2");
        fs::create_dir_all(&old).unwrap();
        fs::write(old.join("momo.db"), b"unreadable").unwrap();
        assert!(prepare_player_data(home.path(), home.path()).is_err());
        assert!(!home.path().join("momo").exists());
        fs::create_dir_all(home.path().join("momo")).unwrap();
        assert_eq!(
            prepare_player_data(home.path(), home.path()).unwrap(),
            home.path().join("momo/data")
        );
        assert_eq!(fs::read(old.join("momo.db")).unwrap(), b"unreadable");
    }
}
