//! JSON-lines fixture for Python's cross-language settings and archive tests.
use momo_runtime::Application;
use momo_sdk::ReadModel;
use serde_json::{Value, json};
use std::io::{self, BufRead, Write};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut app = Application::new(
        std::env::args_os()
            .nth(1)
            .ok_or("missing isolated data directory")?
            .into(),
    );
    let mut output = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let request: Value = serde_json::from_str(&line?)?;
        let (response, change) = app.dispatch(
            request["method"].as_str().ok_or("missing method")?,
            &request["payload"],
        );
        let events: Vec<_> = change
            .into_iter()
            .map(|revision| json!({"revision":revision}))
            .collect();
        let projection = if let Some(snapshot) = app.read("settings.read")? {
            let state: Value = serde_json::from_slice(&snapshot.bytes)?;
            json!({"revision":snapshot.revision,"state":state})
        } else {
            Value::Null
        };
        let reply = json!({"id":request["id"],"ok":response.is_ok(),"result":response.ok(),"events":events,"projection":projection});
        writeln!(output, "{reply}")?;
    }
    Ok(())
}
