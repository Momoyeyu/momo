use super::*;
use rusqlite::Connection;
use serde_json::json;
use tempfile::tempdir;

fn snapshot(app: &mut Application) -> Value {
    serde_json::from_slice(&app.read("settings.read").unwrap().unwrap().bytes).unwrap()
}

#[test]
fn legacy_import_projection_and_conflict_are_durable() {
    let root = tempdir().unwrap();
    let mut app = Application::new(root.path().to_owned());
    let defaults = json!({"defaults":{"settings":{"llm":{"thinking":false},"general":{"lang":"ja","musicVolume":15}}}});
    assert_eq!(
        app.call("settings.open", &defaults).unwrap(),
        json!({"needsLegacy":true})
    );
    app.call("settings.open",&json!({"legacy":{
        "custom":{"keep":true},"avatarId":"old","avatars":[1],"settings":{"llm":{"thinking":"false","key":"test-fixture"},"asr":{"enabled":true}}
    }})).unwrap();
    let view = snapshot(&mut app);
    assert_eq!(view["settings"]["llm"]["thinking"], false);
    assert_eq!(view["settings"]["general"]["lang"], "ja");
    assert!(view["settings"].get("asr").is_none());
    assert!(view.get("avatars").is_none());
    assert_eq!(view["avatarId"], "momo-k1");
    let edit = json!({"baseRevision":0,"patch":{"general":{"musicVolume":77,"asrCorrection":true},"avatarId":"momo-k2"}});
    let committed = app.call("settings.patch", &edit).unwrap();
    assert_eq!(committed["revision"], 1);
    assert_eq!(committed["state"]["settings"]["llm"]["key"], "test-fixture");
    assert_eq!(committed["state"]["custom"]["keep"], true);
    assert_eq!(app.call("settings.patch", &edit).unwrap()["conflict"], true);
    for bad in [
        json!({"avatarId":"unknown"}),
        json!({"llm":"plaintext"}),
        json!({"general":{"asrCorrection":1}}),
        json!({"general":{"musicVolume":101}}),
        json!({"general":{"lang":"xx"}}),
    ] {
        assert!(
            app.call("settings.patch", &json!({"baseRevision":1,"patch":bad}))
                .is_err()
        );
    }
    assert_eq!(
        app.call(
            "settings.commit",
            &json!({"baseRevision":1,"state":committed["state"]})
        )
        .unwrap(),
        committed
    );
    drop(app);
    let mut reopened = Application::new(root.path().to_owned());
    assert_eq!(
        reopened.call("settings.open", &defaults).unwrap(),
        committed
    );
    let db = Connection::open(root.path().join("settings.sqlite")).unwrap();
    db.execute("UPDATE settings SET revision=2, document='{}'", [])
        .unwrap();
    let result = reopened
        .call(
            "settings.patch",
            &json!({"baseRevision":1,"patch":{"general":{"lang":"en"}}}),
        )
        .unwrap();
    assert_eq!(result, json!({"conflict":true,"revision":2,"state":{}}));
}

#[test]
fn restore_has_one_publication_point_and_never_reuses_an_old_revision() {
    let root = tempdir().unwrap();
    let mut app = Application::new(root.path().to_owned());
    app.call("settings.open", &json!({"legacy":{"owner":"before"}}))
        .unwrap();
    app.call("settings.beginRestore", &json!({})).unwrap();
    app.call("settings.close", &json!({})).unwrap();
    assert_eq!(app.read("memory.list").unwrap().unwrap().status, 409);
    std::fs::rename(
        root.path().join("settings.sqlite"),
        root.path().join("old.sqlite"),
    )
    .unwrap();
    let replacement = app
        .call("settings.open", &json!({"legacy":{"owner":"after"}}))
        .unwrap();
    assert_eq!(replacement["revision"], 1);
    assert!(
        app.call("settings.finishRestore", &json!({"revision":0}))
            .is_err()
    );
    assert_eq!(snapshot(&mut app)["owner"], "before");
    app.call("settings.finishRestore", &json!({"revision":1}))
        .unwrap();
    assert_eq!(snapshot(&mut app)["owner"], "after");
    assert_eq!(
        app.call("settings.restoreStatus", &json!({})).unwrap(),
        json!({"restoring":false,"revision":1})
    );
}

#[test]
fn memory_reads_only_committed_owner_rows_and_yields_large_responses_to_worker() {
    let root = tempdir().unwrap();
    let db = Connection::open(root.path().join("momo.db")).unwrap();
    db.execute_batch("PRAGMA journal_mode=WAL;
        CREATE TABLE visible_memories (ordinal INTEGER PRIMARY KEY,id TEXT,content TEXT,created_at TEXT,pinned INTEGER,audience TEXT);
        INSERT INTO visible_memories VALUES (10,'b','second','now',1,'owner'),(2,'a','first','then',0,'owner'),(3,'x','private','never',1,'other');").unwrap();
    let mut app = Application::new(root.path().to_owned());
    let read = |app: &mut Application| {
        app.read("memory.list")
            .unwrap()
            .map(|s| serde_json::from_slice::<Value>(&s.bytes).unwrap())
    };
    let initial = read(&mut app).unwrap();
    assert_eq!(initial.as_array().unwrap().len(), 2);
    assert_eq!(
        initial[0],
        json!({"id":"a","content":"first","pinned":false,"createdAt":"then"})
    );
    db.execute_batch("BEGIN IMMEDIATE; DELETE FROM visible_memories WHERE ordinal=2;")
        .unwrap();
    assert_eq!(read(&mut app).unwrap(), initial);
    db.execute_batch("COMMIT").unwrap();
    assert_eq!(read(&mut app).unwrap().as_array().unwrap().len(), 1);
    db.execute_batch(
        "WITH RECURSIVE n(i) AS (VALUES(20) UNION ALL SELECT i+1 FROM n WHERE i<2090)
        INSERT INTO visible_memories SELECT i,'m'||i,'a','now',0,'owner' FROM n",
    )
    .unwrap();
    assert!(read(&mut app).is_none());
    db.execute_batch("DELETE FROM visible_memories WHERE ordinal>=20")
        .unwrap();
    assert_eq!(read(&mut app).unwrap().as_array().unwrap().len(), 1);
}
