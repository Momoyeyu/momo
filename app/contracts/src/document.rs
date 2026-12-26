use crate::{Address, CHUNK_SIZE, Frame, FrameError, ReadModel};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc};

pub const MAX_PENDING: usize = 128;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Debug, Clone)]
pub struct Snapshot {
    pub status: u16,
    pub revision: Option<u64>,
    pub bytes: Arc<[u8]>,
}

#[derive(Debug, PartialEq)]
pub enum Delivery {
    Service(Frame),
    Client(Frame),
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum ClientFrame {
    Request {
        command: String,
        args: Vec<String>,
        query: String,
        #[serde(default)]
        upload: bool,
        #[serde(rename = "contentType")]
        content_type: Option<String>,
        #[serde(rename = "ifMatch")]
        if_match: Option<String>,
    },
    Mic,
    Body {
        end: bool,
    },
    Pcm,
    Pull,
    Cancel,
    Finalize,
}

enum State {
    Mic,
    Stream,
    Upload { credit: bool },
    Local { snapshot: Snapshot, offset: usize },
}

struct Exchange {
    worker: u64,
    state: State,
}

/// A document can reuse its public IDs after navigation. The service only sees
/// monotonically allocated private IDs, even across document replacements.
#[derive(Default)]
pub struct Document {
    next: u64,
    requests: HashMap<u64, Exchange>,
    replies: HashMap<u64, u64>,
}

fn valid_header(s: &str) -> bool {
    s.len() <= 512 && s.bytes().all(|c| (32..=126).contains(&c))
}

impl Document {
    pub fn pending(&self) -> usize {
        self.requests.len()
    }

    pub fn disconnect(&mut self) -> Vec<Frame> {
        self.requests.clear();
        self.replies
            .drain()
            .map(|(id, _)| Frame::new(json!({"type":"cancel", "id":id})))
            .collect()
    }

    fn forget(&mut self, id: u64) -> Option<Frame> {
        let exchange = self.requests.remove(&id)?;
        self.replies.remove(&exchange.worker)?;
        Some(Frame::new(json!({"type":"cancel", "id":exchange.worker})))
    }

    /// Invalid input terminates only the affected exchange. Unknown late
    /// cancellation and stale replies are harmless.
    pub fn submit(&mut self, mut frame: Frame, local: &mut impl ReadModel) -> Vec<Delivery> {
        let Some(id) = frame
            .header
            .get("id")
            .and_then(Value::as_u64)
            .filter(|n| (1..=MAX_SAFE_INTEGER).contains(n))
        else {
            return vec![];
        };
        frame.header.as_object_mut().unwrap().remove("id");
        match self.route(id, frame, local) {
            Ok(delivery) => delivery.into_iter().collect(),
            Err(_) => {
                let mut out = Vec::with_capacity(2);
                if let Some(cancel) = self.forget(id) {
                    out.push(Delivery::Service(cancel));
                }
                out.push(Delivery::Client(Frame::new(
                    json!({"type":"failed", "id":id}),
                )));
                out
            }
        }
    }

    fn route(
        &mut self,
        id: u64,
        frame: Frame,
        local: &mut impl ReadModel,
    ) -> Result<Option<Delivery>, FrameError> {
        let request: ClientFrame = serde_json::from_value(frame.header)?;
        let data = frame.body;
        if data.len() > CHUNK_SIZE
            || (!data.is_empty()
                && !matches!(
                    request,
                    ClientFrame::Request { .. } | ClientFrame::Body { .. } | ClientFrame::Pcm
                ))
        {
            return Err(FrameError::Invalid);
        }
        if matches!(request, ClientFrame::Request { .. } | ClientFrame::Mic) {
            if self.requests.len() >= MAX_PENDING
                || self.requests.contains_key(&id)
                || self.next == MAX_SAFE_INTEGER
            {
                return Err(FrameError::Invalid);
            }
            self.next += 1;
            let worker = self.next;
            let (header, state) = match request {
                ClientFrame::Mic => (json!({"type":"mic","id":worker}), State::Mic),
                ClientFrame::Request {
                    command,
                    args,
                    query,
                    upload,
                    content_type,
                    if_match,
                } => {
                    let address = Address {
                        command,
                        args,
                        query,
                    };
                    let (method, path) = address.resolve()?;
                    if !content_type.as_deref().is_none_or(valid_header)
                        || !if_match.as_deref().is_none_or(valid_header)
                        || (upload && !data.is_empty())
                        || (method == "GET" && (upload || !data.is_empty()))
                    {
                        return Err(FrameError::Invalid);
                    }
                    if method == "GET"
                        && let Some(snapshot) = local.read(&address.command)?
                    {
                        self.requests.insert(
                            id,
                            Exchange {
                                worker,
                                state: State::Local {
                                    snapshot,
                                    offset: 0,
                                },
                            },
                        );
                        return self.next_chunk(id).map(Some);
                    }
                    let mut header = json!({"type":"request","id":worker,"method":method,"path":path,
                        "command":address.command,"query":address.query,"upload":upload});
                    if let Some(value) = content_type {
                        header["content-type"] = value.into();
                    }
                    if let Some(value) = if_match {
                        header["if-match"] = value.into();
                    }
                    let state = if upload {
                        State::Upload { credit: false }
                    } else {
                        State::Stream
                    };
                    (header, state)
                }
                _ => unreachable!(),
            };
            self.requests.insert(id, Exchange { worker, state });
            self.replies.insert(worker, id);
            return Ok(Some(Delivery::Service(Frame { header, body: data })));
        }
        let Some(active) = self.requests.get_mut(&id) else {
            return Ok(None);
        };
        let worker = active.worker;
        let header = match (request, &mut active.state) {
            (ClientFrame::Cancel, _) => return Ok(self.forget(id).map(Delivery::Service)),
            (ClientFrame::Pull, State::Local { .. }) => return self.next_chunk(id).map(Some),
            (ClientFrame::Pull, State::Stream | State::Upload { .. }) => {
                json!({"type":"pull","id":worker})
            }
            (ClientFrame::Pcm, State::Mic) => json!({"type":"pcm","id":worker}),
            (ClientFrame::Finalize, State::Mic) => json!({"type":"finalize","id":worker}),
            (ClientFrame::Body { end }, State::Upload { credit: true }) => {
                active.state = if end {
                    State::Stream
                } else {
                    State::Upload { credit: false }
                };
                json!({"type":"body","id":worker,"end":end})
            }
            _ => return Err(FrameError::Invalid),
        };
        Ok(Some(Delivery::Service(Frame { header, body: data })))
    }

    fn next_chunk(&mut self, id: u64) -> Result<Delivery, FrameError> {
        let Some(Exchange {
            state: State::Local { snapshot, offset },
            ..
        }) = self.requests.get_mut(&id)
        else {
            return Err(FrameError::Invalid);
        };
        let start = *offset;
        *offset = (start + CHUNK_SIZE).min(snapshot.bytes.len());
        let end = *offset == snapshot.bytes.len();
        let mut header = json!({"type":"response","id":id,"end":end});
        if start == 0 {
            header["status"] = snapshot.status.into();
            header["headers"] =
                json!({"content-type":"application/json","cache-control":"no-store"});
            if let Some(rev) = snapshot.revision {
                header["headers"]["x-momo-settings-revision"] = rev.to_string().into();
            }
        }
        let body = snapshot.bytes[start..*offset].to_vec();
        if end {
            self.requests.remove(&id);
        }
        Ok(Delivery::Client(Frame { header, body }))
    }

    pub fn reply(&mut self, mut frame: Frame) -> Option<Frame> {
        let worker = frame.header.get("id")?.as_u64()?;
        let id = *self.replies.get(&worker)?;
        let active = self.requests.get_mut(&id)?;
        let finished = match frame.header.get("type")?.as_str()? {
            "upload" => {
                if let State::Upload { credit } = &mut active.state {
                    *credit = true;
                } else {
                    return None;
                }
                false
            }
            "closed" | "failed" => true,
            "response" => frame.header["end"] == true,
            "speech" => false,
            _ => return None,
        };
        if finished {
            self.requests.remove(&id);
            self.replies.remove(&worker);
        }
        frame.header["id"] = id.into();
        Some(frame)
    }
}
