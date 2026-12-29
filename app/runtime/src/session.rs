use crate::Error;
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Default)]
pub(crate) struct Session {
    identity: String,
    sequence: u64,
    tickets: BTreeMap<u64, String>,
    lease: String,
    opening: Option<String>,
}

fn identifier(value: &Value) -> Result<&str, Error> {
    value
        .as_str()
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 256)
        .ok_or(Error::Contract)
}

impl Session {
    fn snapshot(&self) -> Value {
        json!({"head":self.tickets.keys().next(),"size":self.tickets.len()})
    }

    pub fn handle(&mut self, method: &str, args: &Value) -> Result<Value, Error> {
        let session = identifier(&args["session"])?;
        if method == "session.open" {
            if self.identity != session {
                self.identity = session.to_owned();
                self.tickets.clear();
                self.lease.clear();
                self.opening = None;
            }
            return Ok(self.snapshot());
        }
        if session != self.identity {
            return Err(Error::Contract);
        }
        match method {
            "session.enqueue" => {
                let run = identifier(&args["run"])?;
                // The core maps trusted providers to `im`; the FIFO never takes provider IDs.
                if !matches!(
                    args["source"].as_str(),
                    Some("meeting" | "qq" | "im" | "virtual")
                ) {
                    return Err(Error::Contract);
                }
                if self.tickets.len() >= 32 {
                    return Ok(json!({"rejected":"full"}));
                }
                if self.tickets.values().any(|r| r == run) {
                    return Ok(json!({"rejected":"duplicate"}));
                }
                self.sequence += 1;
                self.tickets.insert(self.sequence, run.to_owned());
                let mut snapshot = self.snapshot();
                snapshot["ticket"] = self.sequence.into();
                Ok(snapshot)
            }
            "session.release" => {
                let ticket = args["ticket"].as_u64().ok_or(Error::Contract)?;
                if self.tickets.get(&ticket).map(String::as_str) != Some(identifier(&args["run"])?)
                {
                    return Err(Error::Contract);
                }
                self.tickets.remove(&ticket);
                Ok(self.snapshot())
            }
            "session.activate" => {
                let lease = identifier(&args["lease"])?;
                let restore = args["restore"].as_bool().ok_or(Error::Contract)?;
                let clock = args["clock"]
                    .as_str()
                    .filter(|s| s.encode_utf16().count() <= 1024)
                    .ok_or(Error::Contract)?;
                if !restore {
                    self.opening = Some(clock.to_owned());
                }
                self.lease = lease.to_owned();
                Ok(json!({}))
            }
            "session.clock" => {
                if identifier(&args["lease"])? != self.lease {
                    return Err(Error::Contract);
                }
                let consume = args["consume"].as_bool().ok_or(Error::Contract)?;
                let reply = json!({"clock":self.opening});
                if consume {
                    self.opening = None;
                }
                Ok(reply)
            }
            _ => Err(Error::Contract),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn session_change_cannot_revive_old_tickets_or_opening_clocks() {
        let mut queue = Session::default();
        for (index, name) in ["first", "second"].into_iter().enumerate() {
            queue
                .handle("session.open", &json!({"session":name}))
                .unwrap();
            let item = json!({"session":name,"source":"meeting","run":"launch"});
            let ticket = queue.handle("session.enqueue", &item).unwrap();
            assert_eq!(ticket["ticket"], index + 1);
            assert_eq!(
                queue.handle("session.enqueue", &item).unwrap()["rejected"],
                "duplicate"
            );
        }
        assert!(
            queue
                .handle(
                    "session.release",
                    &json!({"session":"second","run":"launch","ticket":1})
                )
                .is_err()
        );
        let mut args =
            json!({"session":"second","lease":"a","clock":"noon","restore":false,"consume":true});
        queue.handle("session.activate", &args).unwrap();
        assert_eq!(
            queue.handle("session.clock", &args).unwrap()["clock"],
            "noon"
        );
        args["restore"] = true.into();
        args["lease"] = "b".into();
        queue.handle("session.activate", &args).unwrap();
        assert!(queue.handle("session.clock", &args).unwrap()["clock"].is_null());
        assert!(
            queue
                .handle(
                    "session.clock",
                    &json!({"session":"second","lease":"a","consume":false})
                )
                .is_err()
        );
    }

    #[test]
    fn queue_accepts_im_category_but_not_provider_names() {
        let mut queue = Session::default();
        queue
            .handle("session.open", &json!({"session":"s"}))
            .unwrap();
        for source in [
            json!("feishu"),
            json!("momo-qq"),
            json!("im:tenant"),
            json!("IM"),
            json!(""),
            json!(null),
        ] {
            assert!(matches!(
                queue.handle(
                    "session.enqueue",
                    &json!({"session":"s","source":source,"run":"r"})
                ),
                Err(Error::Contract)
            ));
        }
        let turn = json!({"session":"s","source":"im","run":"r"});
        assert_eq!(
            queue.handle("session.enqueue", &turn).unwrap(),
            json!({"head":1,"ticket":1,"size":1})
        );
        assert_eq!(
            queue.handle("session.enqueue", &turn).unwrap(),
            json!({"rejected":"duplicate"})
        );
    }

    #[test]
    fn all_sources_share_one_bounded_line() {
        let mut queue = Session::default();
        queue
            .handle("session.open", &json!({"session":"s"}))
            .unwrap();
        let sources = ["meeting", "qq", "im", "virtual"];
        for index in 0..32 {
            let source = sources[index % sources.len()];
            assert_eq!(
                queue
                    .handle(
                        "session.enqueue",
                        &json!({"session":"s","source":source,"run":index.to_string()})
                    )
                    .unwrap()["head"],
                1
            );
        }
        assert_eq!(
            queue
                .handle(
                    "session.enqueue",
                    &json!({"session":"s","source":"qq","run":"extra"})
                )
                .unwrap()["rejected"],
            "full"
        );
        assert_eq!(
            queue
                .handle(
                    "session.release",
                    &json!({"session":"s","run":"0","ticket":1})
                )
                .unwrap(),
            json!({"size":31,"head":2})
        );
    }
}
