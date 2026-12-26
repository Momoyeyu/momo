use crate::Error;
use momo_sdk::Snapshot;
use rusqlite::{Connection, OpenFlags};
use serde_json::json;
use std::path::Path;

const MAX_ROWS: usize = 2048;

#[derive(Default)]
pub(crate) struct Memory {
    reader: Option<Connection>,
    version: Option<i64>,
    cached: Option<Snapshot>,
}

impl Memory {
    pub fn read(&mut self, root: &Path) -> Result<Option<Snapshot>, Error> {
        let db = match self.reader.as_ref() {
            Some(db) => db,
            None => {
                let db = Connection::open_with_flags(
                    root.join("momo.db"),
                    OpenFlags::SQLITE_OPEN_READ_ONLY,
                )?;
                db.execute_batch(
                    "PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=20;",
                )?;
                self.reader.insert(db)
            }
        };
        let version = db.query_row("PRAGMA data_version", [], |row| row.get::<_, i64>(0))?;
        if self.version == Some(version) {
            return Ok(self.cached.clone());
        }
        // The owner view never accepts an audience from the renderer. Large
        // libraries stay on Python's streaming path instead of growing the cache.
        let mut query = db.prepare(
            "SELECT id,content,created_at,pinned FROM visible_memories
            WHERE audience='owner' ORDER BY ordinal LIMIT ?1",
        )?;
        let mut rows = query.query([(MAX_ROWS + 1) as i64])?;
        let mut records = Vec::new();
        while let Some(row) = rows.next()? {
            if records.len() == MAX_ROWS {
                self.version = Some(version);
                self.cached = None;
                return Ok(None);
            }
            records.push(json!({
                "id":row.get::<_,String>(0)?,
                "content":row.get::<_,String>(1)?,
                "createdAt":row.get::<_,String>(2)?,
                "pinned":row.get::<_,bool>(3)?,
            }));
        }
        self.cached = Some(Snapshot {
            status: 200,
            revision: None,
            bytes: serde_json::to_vec(&records)?.into(),
        });
        self.version = Some(version);
        Ok(self.cached.clone())
    }
}
