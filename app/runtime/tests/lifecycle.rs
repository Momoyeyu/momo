//! Real subprocess boundaries with disposable data. No provider, MCP server
//! or native model is needed for these fault paths.
#![cfg(unix)]

use momo_runtime::{Resources, Runtime, Status};
use momo_sdk::Frame;
use serde_json::json;
use std::{fs, os::unix::fs::PermissionsExt, time::Duration};
use tempfile::TempDir;
use tokio::{sync::mpsc, time::timeout};

const BACKEND: &str = r#"#!/usr/bin/env python3
import json, os, struct, sys
def send(header,body=b''):
    msg=json.dumps(header).encode()
    sys.stdout.buffer.write(struct.pack('>II', len(msg),len(body))+msg+body)
    sys.stdout.buffer.flush()
def read():
    prefix=sys.stdin.buffer.read(8)
    if not prefix: sys.exit(0)
    size,body=struct.unpack('>II',prefix)
    data=json.loads(sys.stdin.buffer.read(size))
    sys.stdin.buffer.read(body)
    return data
mode=os.path.basename(sys.argv[2])
if mode=='fail':
    print('fixture-secret-will-not-leak',file=sys.stderr)
    sys.exit(1)
if mode=='early':
    assert read()['type']=='stop'
    sys.exit(0)
send(dict(type='ready', pid=os.getpid(), nonce='forged' if mode=='invalid' else os.environ['MOMO_DESKTOP_NONCE'],phone=dict(streamId='a',revision=9,kind='reset')))
visits,stops=0,0
while True:
    frame=read()
    if frame['type']=='stop':break
    if frame['type']=='desktop.handoff':
        assert frame==dict(type='desktop.handoff',leaseId='meeting',revision=visits)
        stops+=1
        continue
    if frame['type']=='cancel':
        send(dict(type='response', id=frame['id'],status=200,end=True),b'stale')
    elif frame['type']=='request' and frame['command']=='runtime.health':
        if mode=='handoff':
            visits+=1
            send(dict(type='event',topic='desktop.watch',payload=dict(leaseId='meeting',revision=visits,active=True)))
            send(dict(type='response',id=frame['id'],status=200,end=True),str(stops).encode())
            continue
        send(dict(type='response',id=frame['id'],status=200,end=True),b'live')
    elif frame['type']=='request' and frame['command']=='runtime.resources':
        sys.exit(1)
"#;

fn fixture(mode: &str) -> (TempDir, Resources) {
    let root = tempfile::tempdir().unwrap();
    let paths = Resources {
        root: root.path().to_path_buf(),
        data: root.path().join(mode),
    };
    for required in [
        "node/bin/node",
        "node/LICENSE",
        "harness/cli.mjs",
        "plugin-host/src/index.mjs",
        "plugin-host/src/core/mcp/sdk.mjs",
        "plugin-host/licenses/mcp.txt",
        "helpers/momo-native-control",
        "models/resource-manifest.json",
    ] {
        let path = root.path().join(required);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "").unwrap();
    }
    fs::create_dir_all(paths.backend().parent().unwrap()).unwrap();
    fs::write(paths.backend(), BACKEND).unwrap();
    fs::set_permissions(paths.backend(), fs::Permissions::from_mode(0o700)).unwrap();
    let resources = Resources::new(&paths.root, &paths.data).unwrap();
    (root, resources)
}

fn request(command: &str) -> Frame {
    Frame::new(json!({"type":"request","id":1,"command":command,"args":[],"query":""}))
}

#[tokio::test]
async fn handoff_reaches_the_service_without_renderer_input_and_will_not_cross_a_visit() {
    let (_root, paths) = fixture("handoff");
    let runtime = Runtime::launch(paths);
    let (tx, mut rx) = mpsc::unbounded_channel();
    let client = runtime
        .connect(move |frame| tx.send(frame).is_ok())
        .await
        .unwrap();
    let visits = runtime.desktop_visits();
    assert!(visits.borrow().is_none());
    assert_eq!(rx.recv().await.unwrap().header["topic"], "phone.changed");
    let request_visit = || runtime.submit(client.document.clone(), request("runtime.health"));
    request_visit().await.unwrap();
    assert_eq!(rx.recv().await.unwrap().body, b"0");
    let first = visits.borrow().clone().unwrap();
    runtime.hand_back(first.clone());
    let event = timeout(Duration::from_secs(2), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        event.header,
        json!({"type":"event","topic":"desktop.handoff","payload":{"leaseId":"meeting","revision":1}})
    );
    assert!(visits.borrow().is_none());
    request_visit().await.unwrap();
    assert_eq!(rx.recv().await.unwrap().body, b"1");
    assert!(visits.borrow().is_some());
    runtime.hand_back(first);
    request_visit().await.unwrap();
    assert_eq!(rx.recv().await.unwrap().body, b"1");
    // Reload before any JavaScript teardown can run. The old scope must be
    // retired on the service side and must not replay to the new renderer.
    runtime.disconnect().await;
    let (tx, mut fresh) = mpsc::unbounded_channel();
    let next = runtime
        .connect(move |frame| tx.send(frame).is_ok())
        .await
        .unwrap();
    assert!(visits.borrow().is_none());
    assert_eq!(fresh.recv().await.unwrap().header["topic"], "phone.changed");
    runtime
        .submit(next.document, request("runtime.health"))
        .await
        .unwrap();
    assert_eq!(fresh.recv().await.unwrap().body, b"2");
    runtime.shutdown().await.unwrap();
}

#[tokio::test]
async fn navigation_revokes_old_documents_and_discards_late_responses() {
    let (_root, paths) = fixture("normal");
    let runtime = Runtime::launch(paths);
    let (tx, mut rx) = mpsc::unbounded_channel();
    let old = runtime
        .connect(move |frame| tx.send(frame).is_ok())
        .await
        .unwrap();
    assert_eq!(rx.recv().await.unwrap().header["topic"], "phone.changed");
    runtime
        .submit(old.document.clone(), request("conversation.live"))
        .await
        .unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let new = runtime
        .connect(move |frame| tx.send(frame).is_ok())
        .await
        .unwrap();
    assert_eq!(old.instance_id, new.instance_id);
    assert_ne!(old.document, new.document);
    assert_eq!(rx.recv().await.unwrap().header["payload"]["revision"], 9);
    // The forged command would terminate the backend if it reached the pipe.
    runtime
        .submit(old.document, request("runtime.resources"))
        .await
        .unwrap();
    runtime
        .submit(new.document, request("runtime.health"))
        .await
        .unwrap();
    let response = timeout(Duration::from_secs(3), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(response.body, b"live");
    assert_eq!(response.header["id"], 1);
    let (a, b) = tokio::join!(runtime.shutdown(), runtime.shutdown());
    a.unwrap();
    b.unwrap();
    assert_eq!(*runtime.status().borrow(), Status::Stopped);
}

#[tokio::test]
async fn shutdown_before_ready_does_not_relaunch_or_hand_out_a_channel() {
    let (_root, paths) = fixture("early");
    let runtime = Runtime::launch(paths);
    timeout(Duration::from_secs(4), runtime.shutdown())
        .await
        .unwrap()
        .unwrap();
    assert!(runtime.connect(|_| true).await.is_err());
}

#[tokio::test]
async fn early_death_and_wrong_nonce_fail_without_exposing_child_errors() {
    for mode in ["fail", "invalid"] {
        let (_root, paths) = fixture(mode);
        let runtime = Runtime::launch(paths);
        assert!(
            timeout(Duration::from_secs(4), runtime.ready())
                .await
                .unwrap()
                .is_err()
        );
        let state = runtime.status().borrow().clone();
        assert!(matches!(state, Status::Failed(_)));
        assert!(!format!("{state:?}").contains("fixture-secret"));
    }
}

#[tokio::test]
async fn unexpected_eof_closes_the_live_renderer() {
    let (_root, paths) = fixture("normal");
    let runtime = Runtime::launch(paths);
    let (tx, mut rx) = mpsc::unbounded_channel();
    let window = runtime
        .connect(move |frame| tx.send(frame).is_ok())
        .await
        .unwrap();
    rx.recv().await.unwrap();
    runtime
        .submit(window.document, request("runtime.resources"))
        .await
        .unwrap();
    let end = timeout(Duration::from_secs(4), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(end.header["type"], "disconnected");
    assert!(runtime.shutdown().await.is_err());
}

#[test]
fn resources_require_an_installed_plugin_sdk_and_cannot_escape_the_bundle() {
    let (root, paths) = fixture("normal");
    let sdk = root.path().join("plugin-host/src/core/mcp/sdk.mjs");
    fs::remove_file(&sdk).unwrap();
    assert!(Resources::new(root.path(), &paths.data).is_err());
    let external = tempfile::NamedTempFile::new().unwrap();
    std::os::unix::fs::symlink(external.path(), sdk).unwrap();
    assert!(Resources::new(root.path(), &paths.data).is_err());
}
