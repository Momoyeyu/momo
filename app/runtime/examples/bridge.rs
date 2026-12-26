//! Headless integration driver. Never staged in the desktop bundle.
use momo_runtime::{Resources, Runtime, read_frame};
use momo_sdk::Frame;
use serde_json::json;
use std::io::{self, Write};
use tokio::sync::mpsc;

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args_os().skip(1);
    let paths = Resources::new(
        args.next().ok_or("missing resources")?,
        args.next().ok_or("missing data directory")?,
    )?;
    let host = Runtime::launch(paths);
    let pid = host.ready().await?;
    let (output, mut replies) = mpsc::channel(128);
    let connection = host
        .connect(move |frame| output.try_send(frame).is_ok())
        .await?;
    let write = tokio::task::spawn_blocking(move || -> Result<(), momo_sdk::FrameError> {
        let mut writer = io::stdout().lock();
        let ready = Frame::new(json!({"type":"ready","pid":pid}));
        writer.write_all(&ready.encode()?)?;
        writer.flush()?;
        while let Some(reply) = replies.blocking_recv() {
            writer.write_all(&reply.encode()?)?;
            writer.flush()?;
        }
        Ok(())
    });
    let mut stdin = tokio::io::stdin();
    loop {
        match read_frame(&mut stdin).await {
            Ok(frame) => host.submit(connection.document.clone(), frame).await?,
            Err(momo_runtime::Error::Io(e)) if e.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(e.into()),
        }
    }
    host.shutdown().await?;
    write.await??;
    Ok(())
}
