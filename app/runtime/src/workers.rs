//! A channel owns exactly one fixed Node entrypoint. Workers can reply only
//! within that channel, never select another destination or call the core.
use crate::{Error, Resources, process::Owned};
use momo_sdk::Frame;
use serde_json::{Value, json};
use std::{collections::HashMap, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    sync::mpsc,
    task::JoinSet,
};

struct Channel {
    generation: u64,
    plugin: bool,
    probe: bool,
    send: mpsc::Sender<Vec<u8>>,
}

enum Output {
    Message(Value),
    Closed { retired: bool },
}

struct Packet {
    channel: String,
    generation: u64,
    output: Output,
}

pub(crate) struct Workers {
    channels: HashMap<String, Channel>,
    sequence: u64,
    incoming: mpsc::Receiver<Packet>,
    sender: mpsc::Sender<Packet>,
    tasks: JoinSet<()>,
}

fn allows_probe(packet: &Value) -> bool {
    let Some(params) = packet["params"].as_object() else {
        return false;
    };
    match packet["method"].as_str() {
        Some("hello") => !params.contains_key("qqRuntime"),
        Some("plugins.configure") => {
            params
                .get("plugins")
                .and_then(Value::as_array)
                .is_some_and(|plugins| {
                    plugins.len() == 1 && plugins[0]["id"] == "probe" && plugins[0]["type"] == "mcp"
                })
        }
        Some("heartbeat" | "plugins.listTools" | "shutdown") => true,
        _ => false,
    }
}

fn valid_reply(packet: &Value, plugin: bool) -> bool {
    if !packet.is_object() {
        return false;
    }
    if !plugin {
        return true;
    }
    packet["v"] == 1
        && (packet["event"].is_string() || (packet["id"].is_string() && packet["ok"].is_boolean()))
}

fn reply(worker: &str, channel: &str, output: Output) -> Frame {
    let mut header = json!({"type":"worker","worker":worker,"channel":channel});
    match output {
        Output::Message(value) => {
            header["op"] = "packet".into();
            header["packet"] = value;
        }
        Output::Closed { retired } => {
            header["op"] = "closed".into();
            header["retired"] = retired.into();
        }
    }
    Frame::new(header)
}

impl Workers {
    pub fn new() -> Self {
        let (sender, incoming) = mpsc::channel(64);
        Self {
            channels: HashMap::new(),
            sequence: 0,
            incoming,
            sender,
            tasks: JoinSet::new(),
        }
    }

    pub fn handle(&mut self, resources: &Resources, frame: &Value) -> Option<Frame> {
        let channel = frame["channel"].as_str()?;
        if channel.len() != 32
            || !channel
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return None;
        }
        let worker = frame["worker"].as_str()?;
        let plugin = match worker {
            "plugin" => true,
            "pi" => false,
            _ => return None,
        };
        let closed = || reply(worker, channel, Output::Closed { retired: false });
        if frame["op"] == "open" {
            if self.channels.contains_key(channel) {
                return None;
            }
            let probe = plugin && frame["purpose"] == "probe";
            if (frame.get("purpose").is_some() && !probe) || self.channels.len() >= 64 {
                return Some(closed());
            }
            let Ok(child) = Owned::launch(resources.node_command(plugin)) else {
                return Some(closed());
            };
            let (send, rx) = mpsc::channel(128);
            self.sequence += 1;
            let generation = self.sequence;
            self.channels.insert(
                channel.to_owned(),
                Channel {
                    generation,
                    plugin,
                    probe,
                    send,
                },
            );
            while self.tasks.try_join_next().is_some() {}
            let sender = self.sender.clone();
            let channel = channel.to_owned();
            self.tasks.spawn(async move {
                let retired = run_node(child, rx, &sender, &channel, generation, plugin).await;
                let _ = sender
                    .send(Packet {
                        channel,
                        generation,
                        output: Output::Closed { retired },
                    })
                    .await;
            });
            return None;
        }
        let active = self.channels.get(channel)?;
        if active.plugin != plugin {
            return None;
        }
        match frame["op"].as_str()? {
            "close" => {
                self.channels.remove(channel);
            }
            "send" if frame["packet"].is_object() => {
                let packet = &frame["packet"];
                if active.probe && !allows_probe(packet) {
                    return Some(reply(
                        worker,
                        channel,
                        Output::Message(
                            json!({"v":1,"id":packet["id"],"ok":false,"error":{"code":"FORBIDDEN"}}),
                        ),
                    ));
                }
                let mut line = serde_json::to_vec(packet).ok()?;
                let limit = if plugin { 20 } else { 48 } * 1024 * 1024;
                if line.len() <= limit {
                    line.push(b'\n');
                    if active.send.try_send(line).is_ok() {
                        return None;
                    }
                }
                self.channels.remove(channel);
                return Some(closed());
            }
            _ => {}
        }
        None
    }

    pub async fn next(&mut self) -> Frame {
        loop {
            let packet = self.incoming.recv().await.expect("sender owned by Workers");
            let Some(active) = self.channels.get(&packet.channel) else {
                continue;
            };
            if active.generation != packet.generation {
                continue;
            }
            let worker = if active.plugin { "plugin" } else { "pi" };
            match &packet.output {
                Output::Message(value) if active.probe && value.get("event").is_some() => continue,
                Output::Message(_) => {}
                Output::Closed { .. } => {
                    self.channels.remove(&packet.channel);
                }
            }
            return reply(worker, &packet.channel, packet.output);
        }
    }

    pub async fn shutdown(&mut self) {
        self.channels.clear();
        self.incoming.close();
        while self.tasks.join_next().await.is_some() {}
    }
}

async fn run_node(
    mut process: Owned,
    mut outgoing: mpsc::Receiver<Vec<u8>>,
    sender: &mpsc::Sender<Packet>,
    id: &str,
    generation: u64,
    plugin: bool,
) -> bool {
    let mut input = process.child.stdin.take().unwrap();
    let mut output = BufReader::new(process.child.stdout.take().unwrap());
    let read = async {
        let limit = if plugin { 20 } else { 48 } * 1024 * 1024;
        let mut buf = Vec::new();
        loop {
            buf.clear();
            let n = (&mut output)
                .take(limit + 2)
                .read_until(b'\n', &mut buf)
                .await?;
            if n == 0 || buf.last() != Some(&b'\n') || n as u64 > limit + 1 {
                break;
            }
            let value = serde_json::from_slice(&buf)?;
            if !valid_reply(&value, plugin) {
                break;
            }
            sender
                .send(Packet {
                    channel: id.to_owned(),
                    generation,
                    output: Output::Message(value),
                })
                .await
                .map_err(|_| Error::Stopped)?;
        }
        Ok::<(), Error>(())
    };
    let write = async {
        while let Some(bytes) = outgoing.recv().await {
            if input.write_all(&bytes).await.is_err() {
                break;
            }
        }
    };
    tokio::select! {
        _ = read => {},
        _ = write => {},
        _ = sender.closed() => {},
    }
    drop(input);
    drop(output);
    process.retire(Duration::from_millis(6500)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn channel(
        workers: &mut Workers,
        name: &str,
        generation: u64,
        plugin: bool,
        probe: bool,
    ) -> mpsc::Receiver<Vec<u8>> {
        let (send, recv) = mpsc::channel(1);
        workers.channels.insert(
            name.into(),
            Channel {
                generation,
                plugin,
                probe,
                send,
            },
        );
        recv
    }

    #[tokio::test]
    async fn reused_ids_and_probe_events_cannot_deliver_to_another_session() {
        let mut workers = Workers::new();
        let pi = "a".repeat(32);
        let probe = "b".repeat(32);
        let _pi_rx = channel(&mut workers, &pi, 2, false, false);
        let _probe_rx = channel(&mut workers, &probe, 3, true, true);
        let done = json!({"type":"completed","text":"current"});
        for (name, generation, output) in [
            (
                &pi,
                1,
                Output::Message(json!({"type":"completed","text":"stale"})),
            ),
            (&pi, 1, Output::Closed { retired: true }),
            (
                &probe,
                3,
                Output::Message(json!({"v":1,"event":"inbox","data":{}})),
            ),
            (&pi, 2, Output::Message(done.clone())),
            (&probe, 3, Output::Closed { retired: true }),
        ] {
            workers
                .sender
                .try_send(Packet {
                    channel: name.clone(),
                    generation,
                    output,
                })
                .unwrap();
        }
        let next = tokio::time::timeout(Duration::from_secs(1), async {
            (workers.next().await, workers.next().await)
        })
        .await
        .unwrap();
        assert_eq!(next.0, reply("pi", &pi, Output::Message(done)));
        assert_eq!(
            next.1.header,
            json!({"type":"worker","worker":"plugin","channel":probe,"op":"closed","retired":true})
        );
        assert!(workers.channels.contains_key(&pi));
        assert!(!workers.channels.contains_key(&probe));
    }

    #[test]
    fn probe_permissions_cannot_be_promoted_and_queue_failure_is_local() {
        let mut workers = Workers::new();
        let pi = "a".repeat(32);
        let probe = "b".repeat(32);
        let mut pi_rx = channel(&mut workers, &pi, 2, false, false);
        let mut probe_rx = channel(&mut workers, &probe, 3, true, true);
        let paths = Resources {
            root: Default::default(),
            data: Default::default(),
        };
        let mut message = json!({"type":"worker","channel":probe,"worker":"plugin","op":"open"});
        assert!(workers.handle(&paths, &message).is_none());
        message["op"] = "send".into();
        message["packet"] = json!({"method":"plugins.callTool","id":"one","params":{}});
        let denied = workers.handle(&paths, &message).unwrap();
        assert_eq!(denied.header["packet"]["error"]["code"], "FORBIDDEN");
        assert!(probe_rx.try_recv().is_err());
        message["channel"] = pi.clone().into();
        assert!(workers.handle(&paths, &message).is_none());
        assert!(pi_rx.try_recv().is_err());
        message["channel"] = probe.clone().into();
        message["packet"]["method"] = "heartbeat".into();
        assert!(workers.handle(&paths, &message).is_none());
        let rejected = workers.handle(&paths, &message).unwrap();
        assert_eq!(rejected.header["op"], "closed");
        assert_eq!(rejected.header["retired"], false);
        assert!(!workers.channels.contains_key(&probe));
        assert!(workers.channels.contains_key(&pi));
    }

    #[test]
    fn probing_never_grants_tool_execution_or_native_login() {
        let mut frame = json!({"method":"hello","params":{}});
        assert!(allows_probe(&frame));
        frame["params"]["qqRuntime"] = json!({});
        assert!(!allows_probe(&frame));
        assert!(allows_probe(
            &json!({"method":"plugins.configure","params":{"plugins":[{"type":"mcp","id":"probe"}]}})
        ));
        assert!(!allows_probe(
            &json!({"method":"plugins.configure","params":{"plugins":[{"type":"mcp","id":"session"}]}})
        ));
        assert!(!allows_probe(
            &json!({"method":"plugins.callTool","params":{}})
        ));
        assert!(!valid_reply(
            &json!({"type":"call","method":"settings.commit"}),
            true
        ));
    }
}
