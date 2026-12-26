use crate::{Error, projection};
use momo_sdk::Snapshot;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::path::Path;

const MAX_REVISION: u64 = (1 << 53) - 1;

fn revision(value: &Value) -> Result<u64, Error> {
    value
        .as_u64()
        .filter(|&v| v <= MAX_REVISION)
        .ok_or(Error::Contract)
}

struct Record {
    revision: u64,
    state: Value,
}

impl Record {
    fn read(db: &Connection) -> Result<Option<Self>, Error> {
        let row = db
            .query_row(
                "SELECT revision, document FROM settings WHERE singleton=1",
                [],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?;
        let Some((revision, doc)) = row else {
            return Ok(None);
        };
        let revision = u64::try_from(revision).map_err(|_| Error::Contract)?;
        if revision > MAX_REVISION {
            return Err(Error::Contract);
        }
        let state: Value = serde_json::from_str(&doc)?;
        let state = if state.is_null() {
            state
        } else {
            projection::normalize(state)?
        };
        Ok(Some(Self { revision, state }))
    }

    fn receipt(&self) -> Value {
        json!({"revision":self.revision,"state":self.state})
    }
}

#[derive(Default)]
pub(crate) struct Settings {
    db: Option<Connection>,
    defaults: Value,
    current: Option<Record>,
    last_revision: Option<u64>,
    pub restoring: bool,
    pub published: Option<Snapshot>,
    pub locale: Option<String>,
}

impl Settings {
    pub fn handle(&mut self, root: &Path, method: &str, payload: &Value) -> Result<Value, Error> {
        if !payload.is_object() {
            return Err(Error::Contract);
        }
        match method {
            "settings.open" => {
                if let Some(defaults) = payload.get("defaults") {
                    if !defaults.is_object() {
                        return Err(Error::Contract);
                    }
                    self.defaults = defaults.clone();
                }
                self.open(root, payload.get("legacy"))
            }
            "settings.patch" | "settings.commit" => {
                let base = revision(&payload["baseRevision"])?;
                let current = self.current.as_ref().ok_or(Error::Contract)?;
                if base != current.revision {
                    return self.conflict();
                }
                let state = if method == "settings.patch" {
                    projection::patch(&current.state, &payload["patch"])?
                } else {
                    payload["state"].clone()
                };
                projection::validate(&state)?;
                if state == current.state {
                    return Ok(current.receipt());
                }
                if base == MAX_REVISION {
                    return Err(Error::Contract);
                }
                let db = self.db.as_ref().ok_or(Error::Contract)?;
                let updated = db.execute(
                    "UPDATE settings SET revision=?1,document=?2 WHERE singleton=1 AND revision=?3",
                    params![
                        (base + 1) as i64,
                        serde_json::to_string(&state)?,
                        base as i64
                    ],
                )?;
                if updated == 0 {
                    let actual = Record::read(db)?.ok_or(Error::Contract)?;
                    self.accept(actual)?;
                    return self.conflict();
                }
                self.accept(Record {
                    revision: base + 1,
                    state,
                })
            }
            "settings.beginRestore" if !self.restoring => {
                self.restoring = true;
                Ok(json!({}))
            }
            "settings.restoreStatus" => {
                Ok(json!({"restoring":self.restoring,"revision":self.published_revision()}))
            }
            "settings.finishRestore" => {
                let expected = revision(&payload["revision"])?;
                if self.current.as_ref().map(|r| r.revision) != Some(expected) {
                    return Err(Error::Contract);
                }
                if self.published_revision() != Some(expected) {
                    self.publish()?;
                }
                self.restoring = false;
                Ok(json!({}))
            }
            "settings.close" => {
                self.db = None;
                self.current = None;
                if !self.restoring {
                    self.published = None;
                    self.locale = None;
                }
                Ok(json!({}))
            }
            _ => Err(Error::Contract),
        }
    }

    pub fn published_revision(&self) -> Option<u64> {
        self.published.as_ref().and_then(|p| p.revision)
    }

    fn conflict(&self) -> Result<Value, Error> {
        let mut result = self.current.as_ref().ok_or(Error::Contract)?.receipt();
        result["conflict"] = true.into();
        Ok(result)
    }

    fn open(&mut self, root: &Path, legacy: Option<&Value>) -> Result<Value, Error> {
        if let Some(record) = &self.current {
            return Ok(record.receipt());
        }
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.recursive(true).create(root)?;
        let path = root.join("settings.sqlite");
        let mut db = Connection::open(&path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
        }
        db.execute_batch(
            "PRAGMA busy_timeout=3000;
            PRAGMA secure_delete=ON;
            CREATE TABLE IF NOT EXISTS settings (
                singleton INTEGER PRIMARY KEY CHECK(singleton=1),
                revision INTEGER NOT NULL,
                document TEXT NOT NULL CHECK(json_valid(document))
            );",
        )?;
        // Claim the row before deciding whether a legacy import is still needed.
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let next = self.last_revision.map_or(0, |r| r + 1);
        if next > MAX_REVISION {
            return Err(Error::Contract);
        }
        let row = if let Some(mut existing) = Record::read(&tx)? {
            if existing.revision < next {
                tx.execute(
                    "UPDATE settings SET revision=?1 WHERE singleton=1",
                    [next as i64],
                )?;
                existing.revision = next;
            }
            existing
        } else {
            let Some(legacy) = legacy else {
                return Ok(json!({"needsLegacy":true}));
            };
            let state = if legacy.is_null() {
                Value::Null
            } else {
                projection::normalize(legacy.clone())?
            };
            tx.execute(
                "INSERT INTO settings(singleton,revision,document) VALUES(1,?1,?2)",
                params![next as i64, serde_json::to_string(&state)?],
            )?;
            Record {
                revision: next,
                state,
            }
        };
        tx.commit()?;
        self.db = Some(db);
        self.accept(row)
    }

    fn accept(&mut self, row: Record) -> Result<Value, Error> {
        let receipt = row.receipt();
        self.last_revision = Some(row.revision);
        self.current = Some(row);
        if !self.restoring {
            self.publish()?;
        }
        Ok(receipt)
    }

    fn publish(&mut self) -> Result<(), Error> {
        let record = self.current.as_ref().ok_or(Error::Contract)?;
        let projected = projection::project(&record.state, &self.defaults);
        self.locale = projected["settings"]["general"]["lang"]
            .as_str()
            .filter(|s| matches!(*s, "en" | "zh" | "ja"))
            .map(str::to_owned);
        self.published = Some(Snapshot {
            status: 200,
            revision: Some(record.revision),
            bytes: serde_json::to_vec(&projected)?.into(),
        });
        Ok(())
    }
}
