use crate::{
    Application, Error, Resources,
    process::{Owned, secret},
    workers::Workers,
};
use momo_sdk::{Delivery, Document, Frame, PREFIX_LEN};
use serde::Serialize;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader},
    sync::{mpsc, oneshot, watch},
    time::{Instant, sleep_until, timeout},
};

const STARTUP: Duration = Duration::from_secs(55);
const SHUTDOWN: Duration = Duration::from_secs(9);

#[derive(Clone, Debug, PartialEq)]
pub enum Status {
    Starting,
    Ready { pid: u32, instance: String },
    Failed(String),
    Stopped,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub transport: &'static str,
    pub instance_id: String,
    pub document: String,
}

/// Opaque receipt issued by the local service. The window can only return
/// control on an existing visit. It cannot mint or extend one.
#[derive(Clone, PartialEq, serde::Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesktopVisit {
    lease_id: String,
    revision: u64,
}

type Client = Box<dyn Fn(Frame) -> bool + Send>;
enum Command {
    Connect {
        send: Client,
        answer: oneshot::Sender<Connection>,
    },
    Submit {
        document: String,
        frame: Frame,
    },
    Disconnect,
}

#[derive(Clone)]
pub struct Runtime {
    commands: mpsc::Sender<Command>,
    status: watch::Receiver<Status>,
    language: watch::Receiver<String>,
    stop: watch::Sender<bool>,
    visits: watch::Receiver<Option<DesktopVisit>>,
    handoff: watch::Sender<Option<DesktopVisit>>,
}

impl Runtime {
    /// Spawn in the caller's Tokio runtime. Startup and connection are separate:
    /// the WebView can paint while the frozen backend imports its dependencies.
    pub fn launch(paths: Resources) -> Self {
        let (status, rx) = watch::channel(Status::Starting);
        let (language, lang) = watch::channel(String::new());
        let (commands, input) = mpsc::channel(128);
        let (stop, cancel) = watch::channel(false);
        let (desktop, visits) = watch::channel(None);
        let (handoff, requests) = watch::channel(None);
        tokio::spawn(async move {
            let result = run(paths, input, &status, language, cancel, desktop, requests).await;
            status.send_replace(match result {
                Ok(()) => Status::Stopped,
                Err(e) => Status::Failed(e.to_string()),
            });
        });
        Self {
            commands,
            status: rx,
            language: lang,
            stop,
            visits,
            handoff,
        }
    }

    pub fn status(&self) -> watch::Receiver<Status> {
        self.status.clone()
    }
    pub fn language(&self) -> watch::Receiver<String> {
        self.language.clone()
    }

    pub fn desktop_visits(&self) -> watch::Receiver<Option<DesktopVisit>> {
        self.visits.clone()
    }

    /// Use a separate signal so a busy WebView upload queue cannot delay stop.
    pub fn hand_back(&self, visit: DesktopVisit) {
        if self.visits.borrow().as_ref() == Some(&visit) {
            self.handoff.send_replace(Some(visit));
        }
    }

    pub async fn ready(&self) -> Result<u32, Error> {
        let mut status = self.status.clone();
        let current = status
            .wait_for(|s| !matches!(s, Status::Starting))
            .await
            .map_err(|_| Error::Stopped)?;
        match &*current {
            Status::Ready { pid, .. } => Ok(*pid),
            _ => Err(Error::Stopped),
        }
    }

    pub async fn connect(
        &self,
        send: impl Fn(Frame) -> bool + Send + 'static,
    ) -> Result<Connection, Error> {
        self.ready().await?;
        let (answer, result) = oneshot::channel();
        self.commands
            .send(Command::Connect {
                send: Box::new(send),
                answer,
            })
            .await
            .map_err(|_| Error::Stopped)?;
        result.await.map_err(|_| Error::Stopped)
    }

    pub async fn submit(&self, document: String, frame: Frame) -> Result<(), Error> {
        self.commands
            .send(Command::Submit { document, frame })
            .await
            .map_err(|_| Error::Stopped)
    }

    pub async fn disconnect(&self) {
        let _ = self.commands.send(Command::Disconnect).await;
    }

    pub async fn shutdown(&self) -> Result<(), Error> {
        self.stop.send_replace(true);
        let mut status = self.status.clone();
        let state = status
            .wait_for(|s| matches!(s, Status::Stopped | Status::Failed(_)))
            .await
            .map_err(|_| Error::Stopped)?;
        if matches!(*state, Status::Stopped) {
            Ok(())
        } else {
            Err(Error::Stopped)
        }
    }
}

pub async fn read_frame(reader: &mut (impl AsyncRead + Unpin)) -> Result<Frame, Error> {
    let mut prefix = [0; PREFIX_LEN];
    reader.read_exact(&mut prefix).await?;
    let (header_len, body_len) = Frame::sizes(prefix)?;
    let mut bytes = vec![0; header_len];
    reader.read_exact(&mut bytes).await?;
    let header: Value = serde_json::from_slice(&bytes)?;
    if !header.is_object() {
        return Err(Error::Contract);
    }
    let mut body = vec![0; body_len];
    reader.read_exact(&mut body).await?;
    Ok(Frame { header, body })
}

struct Host {
    paths: Resources,
    app: Application,
    workers: Workers,
    client: Option<(String, Client)>,
    document: Document,
    phone: Option<Value>,
    settings: Option<Value>,
    language: watch::Sender<String>,
    desktop: watch::Sender<Option<DesktopVisit>>,
    outgoing: mpsc::Sender<Vec<u8>>,
}

impl Host {
    fn send(&self, frame: Frame) -> Result<(), Error> {
        self.outgoing
            .try_send(frame.encode()?)
            .map_err(|_| Error::Stopped)
    }

    fn disconnect(&mut self) -> Result<(), Error> {
        self.client = None;
        self.hand_back()?;
        for frame in self.document.disconnect() {
            self.send(frame)?;
        }
        Ok(())
    }

    fn hand_back(&mut self) -> Result<(), Error> {
        let Some(visit) = self.desktop.send_replace(None) else {
            return Ok(());
        };
        self.send(Frame::new(json!({
            "type":"desktop.handoff", "leaseId":visit.lease_id, "revision":visit.revision,
        })))?;
        self.deliver(Frame::new(json!({
            "type":"event", "topic":"desktop.handoff", "payload":visit,
        })))
    }

    fn deliver(&mut self, frame: Frame) -> Result<(), Error> {
        if let Some((_, send)) = &self.client
            && !send(frame)
        {
            self.disconnect()?;
        }
        Ok(())
    }

    fn handle(&mut self, command: Command, instance: &str) -> Result<(), Error> {
        match command {
            Command::Connect { send, answer } => {
                self.disconnect()?;
                let document = secret()?;
                let info = Connection {
                    transport: "tauri-channel",
                    instance_id: instance.to_owned(),
                    document: document.clone(),
                };
                if answer.send(info).is_err() {
                    return Ok(());
                }
                self.client = Some((document, send));
                for header in [self.phone.clone(), self.settings.clone()]
                    .into_iter()
                    .flatten()
                {
                    self.deliver(Frame::new(header))?;
                }
            }
            Command::Disconnect => self.disconnect()?,
            Command::Submit { document, frame } => {
                if !self.client.as_ref().is_some_and(|(id, _)| *id == document) {
                    return Ok(());
                }
                for delivery in self.document.submit(frame, &mut self.app) {
                    match delivery {
                        Delivery::Service(frame) => self.send(frame)?,
                        Delivery::Client(frame) => self.deliver(frame)?,
                    }
                }
            }
        }
        Ok(())
    }

    fn publish(&mut self, topic: &str, payload: &Value) -> Result<(), Error> {
        let Some(revision) = payload["revision"].as_u64() else {
            return Ok(());
        };
        let event = json!({"type":"event","topic":topic,"payload":payload});
        match topic {
            "desktop.watch" => {
                // This event is private to the core. Do not replay a previous
                // document's state or forward any of its credentials.
                let Some(lease) = payload["leaseId"].as_str().filter(|id| !id.is_empty()) else {
                    return Ok(());
                };
                let visit = DesktopVisit {
                    lease_id: lease.to_owned(),
                    revision,
                };
                if payload["active"] == true && revision > 0 {
                    self.desktop.send_replace(Some(visit));
                    if self.client.is_none() {
                        self.hand_back()?;
                    }
                } else if self.desktop.borrow().as_ref() == Some(&visit) {
                    self.desktop.send_replace(None);
                }
                return Ok(());
            }
            "settings.changed" => self.settings = Some(event.clone()),
            "phone.changed" => {
                if let Some(last) = &self.phone
                    && last["payload"]["streamId"] == payload["streamId"]
                    && last["payload"]["revision"]
                        .as_u64()
                        .is_some_and(|v| v >= revision)
                {
                    return Ok(());
                }
                self.phone = Some(event.clone());
            }
            // Unconsumed game hints are scoped to one live renderer.
            "minecraft.decision" if revision > 0 && payload["generation"].is_u64() => {}
            _ => return Ok(()),
        }
        self.deliver(Frame::new(event))
    }

    fn callback(&mut self, header: &Value) -> Result<(), Error> {
        let method = header["method"].as_str().ok_or(Error::Contract)?;
        let id = header["id"].as_u64().ok_or(Error::Contract)?;
        let (result, changed) = self.app.dispatch(method, &header["payload"]);
        let reply = match result {
            Ok(result) => json!({"type":"result","id":id,"ok":true,"result":result}),
            Err(_) => json!({"type":"result","id":id,"ok":false}),
        };
        self.send(Frame::new(reply))?;
        if let Some(language) = self.app.settings.locale.clone()
            && *self.language.borrow() != language
        {
            self.language.send_replace(language);
        }
        if let Some(revision) = changed {
            self.publish("settings.changed", &json!({"revision":revision}))?;
        }
        Ok(())
    }

    fn receive(&mut self, frame: Frame) -> Result<(), Error> {
        let header = &frame.header;
        match header["type"].as_str() {
            Some("call") => self.callback(header),
            Some("event") => self.publish(
                header["topic"].as_str().unwrap_or_default(),
                &header["payload"],
            ),
            Some("worker") => {
                if let Some(frame) = self.workers.handle(&self.paths, header) {
                    self.send(frame)?;
                }
                Ok(())
            }
            Some("response" | "upload" | "closed" | "speech" | "failed") => {
                if let Some(reply) = self.document.reply(frame) {
                    self.deliver(reply)?;
                }
                Ok(())
            }
            _ => Err(Error::Contract),
        }
    }
}

async fn run(
    paths: Resources,
    mut input: mpsc::Receiver<Command>,
    status: &watch::Sender<Status>,
    language: watch::Sender<String>,
    mut stop: watch::Receiver<bool>,
    desktop: watch::Sender<Option<DesktopVisit>>,
    mut handoff: watch::Receiver<Option<DesktopVisit>>,
) -> Result<(), Error> {
    let nonce = secret()?;
    let instance = secret()?;
    let mut process = Owned::launch(paths.domain(&nonce)?)?;
    let pid = process.child.id().ok_or(Error::Stopped)?;
    let mut stdin = process.child.stdin.take().unwrap();
    let mut stdout = BufReader::new(process.child.stdout.take().unwrap());
    let (outgoing, mut queue) = mpsc::channel::<Vec<u8>>(256);
    let (sender, mut incoming) = mpsc::channel(32);
    // Reading the length prefix is not cancel safe. Give the stream a permanent
    // reader rather than racing partially consumed bytes in the select loop.
    let reader = tokio::spawn(async move {
        while let Ok(frame) = read_frame(&mut stdout).await {
            if sender.send(frame).await.is_err() {
                break;
            }
        }
    });
    let mut writer = tokio::spawn(async move {
        while let Some(bytes) = queue.recv().await {
            if stdin.write_all(&bytes).await.is_err() {
                break;
            }
        }
    });
    let mut host = Host {
        app: Application::new(paths.data.clone()),
        paths,
        workers: Workers::new(),
        client: None,
        document: Document::default(),
        phone: None,
        settings: None,
        language,
        desktop,
        outgoing,
    };
    let mut ready = false;
    let deadline = Instant::now() + STARTUP;
    let result = async {
        loop {
            tokio::select! {
                _=stop.changed()=>break,
                changed=handoff.changed()=>{
                    if changed.is_err() { break; }
                    if *handoff.borrow_and_update() == *host.desktop.borrow() {
                        host.hand_back()?;
                    }
                },
                _=sleep_until(deadline), if !ready=>return Err(Error::Timeout),
                _=&mut writer=>return Err(Error::Stopped),
                command=input.recv()=>match command {
                    Some(command)=>host.handle(command,&instance)?,
                    None=>break,
                },
                reply=host.workers.next()=>host.send(reply)?,
                next=incoming.recv()=>{
                    let frame=next.ok_or(Error::Stopped)?;
                    if frame.header["type"]=="ready" {
                        if ready || frame.header["nonce"]!=nonce || frame.header["pid"]!=pid {
                            return Err(Error::Contract);
                        }
                        host.publish("phone.changed",&frame.header["phone"])?;
                        ready=true;
                        status.send_replace(Status::Ready{pid,instance:instance.clone()});
                    } else {
                        host.receive(frame)?;
                    }
                }
            }
        }
        Ok::<_, Error>(())
    }
    .await;
    input.close();
    if let Some((_, send)) = host.client.take() {
        send(Frame::new(json!({"type":"disconnected"})));
    }
    let _ = host.disconnect();
    let _ = host.send(Frame::new(json!({"type":"stop"})));
    let deadline = Instant::now() + SHUTDOWN;
    // Keep the private callback pipe alive while the backend drains SQLite and
    // retires MCP sessions. Never accept a new renderer while closing.
    let drained = timeout(SHUTDOWN, async {
        loop {
            tokio::select! {
                frame=incoming.recv()=>match frame {
                    Some(frame)=>{if host.receive(frame).is_err(){break;}},
                    None=>break,
                },
                reply=host.workers.next()=>{if host.send(reply).is_err(){break;}},
            }
        }
    })
    .await;
    reader.abort();
    writer.abort();
    let (graceful, _) = tokio::join!(
        process.retire(deadline.saturating_duration_since(Instant::now())),
        host.workers.shutdown()
    );
    result?;
    if drained.is_err() || !graceful {
        return Err(Error::Stopped);
    }
    Ok(())
}
