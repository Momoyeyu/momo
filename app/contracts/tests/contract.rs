use momo_sdk::{
    Address, CHUNK_SIZE, Delivery, Document, Frame, FrameError, MAX_PENDING, OPERATIONS, ReadModel,
    Snapshot,
};
use serde_json::json;
use std::sync::Arc;

fn request(id: u64, operation: &str) -> Frame {
    Frame::new(json!({"type":"request","id":id,"command":operation,"args":[],"query":""}))
}

fn service(deliveries: Vec<Delivery>) -> Frame {
    assert_eq!(deliveries.len(), 1);
    let Delivery::Service(frame) = deliveries.into_iter().next().unwrap() else {
        panic!("expected service request")
    };
    frame
}

#[test]
fn every_operation_resolves_with_the_expected_arity() {
    for &(command, method, path) in OPERATIONS {
        let args = path
            .split('/')
            .filter(|p| p.starts_with([':', '*']))
            .map(|_| "中文".to_owned())
            .collect();
        let mut address = Address::new(command, args);
        let (verb, resolved) = address.resolve().unwrap();
        assert_eq!(verb, method);
        let expected = path
            .split('/')
            .map(|p| {
                if p.starts_with([':', '*']) {
                    "中文"
                } else {
                    p
                }
            })
            .collect::<Vec<_>>()
            .join("/");
        assert_eq!(resolved, expected);
        address.args.push("extra".into());
        assert!(address.resolve().is_err());
    }
    assert!(Address::new("settings.commit", vec![]).resolve().is_err());
    for file in [
        "../../private",
        "//a",
        "a\\b",
        "x#frag",
        "a?b",
        "a/\n",
        "a/.",
        "a/../b",
    ] {
        assert!(
            Address::new("mods.asset", vec!["music".into(), file.into()])
                .resolve()
                .is_err()
        );
    }
    assert_eq!(
        Address::new("mods.asset", vec!["music".into(), "a/b".into()])
            .resolve()
            .unwrap()
            .1,
        "/api/mods/music/assets/a/b"
    );
}

#[test]
fn desktop_paths_are_already_decoded_and_query_text_stays_separate() {
    let mut document = Document::default();
    let mut frame = request(41, "mods.asset");
    frame.header["args"] = json!(["music", "新年/100%25 完成.flac"]);
    frame.header["query"] = json!("track=%2Ffoo&language=zh");
    let resolved = service(document.submit(frame, &mut ()));
    assert_eq!(
        resolved.header["path"],
        "/api/mods/music/assets/新年/100%25 完成.flac"
    );
    assert_eq!(resolved.header["query"], "track=%2Ffoo&language=zh");
}

#[test]
fn frame_sizes_and_binary_contents_are_exact() {
    let frame = Frame {
        header: json!({"type":"pcm","id":7}),
        body: (0..=255).collect(),
    };
    let mut bytes = frame.encode().unwrap();
    assert_eq!(Frame::decode(&bytes).unwrap(), frame);
    for i in 0..bytes.len() {
        assert!(Frame::decode(&bytes[..i]).is_err());
    }
    bytes.push(0);
    assert!(Frame::decode(&bytes).is_err());
    assert!(Frame::sizes([255; 8]).is_err());
    assert!(Frame::sizes([0; 8]).is_err());
}

#[test]
fn navigation_with_reused_ids_cannot_receive_an_old_result() {
    let mut doc = Document::default();
    let first = service(doc.submit(request(3, "runtime.health"), &mut ()));
    let old = &first.header["id"];
    assert_eq!(
        doc.disconnect(),
        vec![Frame::new(json!({"type":"cancel","id":old}))]
    );
    let second = service(doc.submit(request(3, "runtime.health"), &mut ()));
    let new = &second.header["id"];
    assert_ne!(old, new);
    assert!(
        doc.reply(Frame::new(json!({"type":"response","id":old,"end":true})))
            .is_none()
    );
    let response = doc
        .reply(Frame::new(json!({"type":"response","id":new,"end":true})))
        .unwrap();
    assert_eq!(response.header["id"], 3);
    assert_eq!(doc.pending(), 0);
}

#[test]
fn forged_headers_private_calls_and_excess_capacity_stay_local() {
    let mut doc = Document::default();
    let mut bad = request(1, "settings.apply");
    bad.header["contentType"] = "foo\r\nAuthorization: test".into();
    let mut forged = request(2, "runtime.health");
    forged.header["path"] = "/api/other".into();
    for frame in [
        bad,
        forged,
        request(3, "session.open"),
        Frame::new(json!({"type":"worker","id":4})),
        Frame::new(json!({"type":"stop","id":5})),
    ] {
        assert!(
            matches!(&doc.submit(frame,&mut ())[..],[Delivery::Client(f)] if f.header["type"]=="failed")
        );
    }
    for id in 1..=MAX_PENDING as u64 {
        service(doc.submit(request(id, "runtime.health"), &mut ()));
    }
    assert!(matches!(
        &doc.submit(request(200, "runtime.health"), &mut ())[..],
        [Delivery::Client(_)]
    ));
    assert_eq!(doc.disconnect().len(), MAX_PENDING);
}

#[test]
fn one_credit_per_upload_and_cancel_on_invalid_transition() {
    let mut doc = Document::default();
    let mut start = request(7, "archive.import");
    start.header["upload"] = true.into();
    let service_id = service(doc.submit(start, &mut ())).header["id"].clone();
    let chunk = Frame {
        header: json!({"type":"body","id":7,"end":false}),
        body: vec![1; CHUNK_SIZE],
    };
    let reply = doc
        .reply(Frame::new(json!({"type":"upload","id":service_id})))
        .unwrap();
    assert_eq!(reply.header["id"], 7);
    assert_eq!(
        service(doc.submit(chunk.clone(), &mut ())).body.len(),
        CHUNK_SIZE
    );
    assert!(
        matches!(&doc.submit(chunk,&mut ())[..],[Delivery::Service(cancel), Delivery::Client(error)]
        if cancel.header["type"]=="cancel" && error.header["type"]=="failed")
    );
    assert_eq!(doc.pending(), 0);
}

struct Mock;
impl ReadModel for Mock {
    fn read(&mut self, name: &str) -> Result<Option<Snapshot>, FrameError> {
        assert_eq!(name, "settings.read");
        Ok(Some(Snapshot {
            status: 200,
            revision: Some(42),
            bytes: Arc::from(vec![42; CHUNK_SIZE + 1]),
        }))
    }
}

#[test]
fn an_independent_host_can_stream_a_committed_snapshot_without_a_worker() {
    let mut doc = Document::default();
    let first = doc.submit(request(8, "settings.read"), &mut Mock);
    let [Delivery::Client(frame)] = &first[..] else {
        panic!("missing first chunk")
    };
    assert_eq!(frame.body.len(), CHUNK_SIZE);
    assert_eq!(frame.header["headers"]["x-momo-settings-revision"], "42");
    let result = doc.submit(Frame::new(json!({"type":"pull","id":8})), &mut Mock);
    let [Delivery::Client(frame)] = &result[..] else {
        panic!("missing final chunk")
    };
    assert_eq!(frame.body, [42]);
    assert_eq!(frame.header["end"], true);
    assert_eq!(doc.pending(), 0);
}
