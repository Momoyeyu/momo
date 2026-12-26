use crate::FrameError;
use serde::{Deserialize, Serialize};

include!(concat!(env!("OUT_DIR"), "/catalog.rs"));

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Address {
    pub command: String,
    pub args: Vec<String>,
    pub query: String,
}

impl Address {
    pub fn new(command: impl Into<String>, args: Vec<String>) -> Self {
        Self {
            command: command.into(),
            args,
            query: String::new(),
        }
    }

    /// Resolve only published names. A caller never supplies the verb or a raw path.
    pub fn resolve(&self) -> Result<(&'static str, String), FrameError> {
        let index = OPERATIONS
            .binary_search_by_key(&self.command.as_str(), |entry| entry.0)
            .map_err(|_| FrameError::Invalid)?;
        let (_, method, template) = OPERATIONS[index];
        if self.query.encode_utf16().count() > 8192
            || self.query.chars().any(|c| c == '#' || c <= '\u{1f}')
        {
            return Err(FrameError::Invalid);
        }
        let mut args = self.args.iter();
        let mut path = String::with_capacity(template.len());
        for component in template.split('/').skip(1) {
            path.push('/');
            if !component.starts_with(':') && component != "*path" {
                path.push_str(component);
                continue;
            }
            let arg = args.next().ok_or(FrameError::Invalid)?;
            if arg.encode_utf16().count() > 4096
                || arg
                    .chars()
                    .any(|c| c <= '\u{1f}' || matches!(c, '\\' | '?' | '#'))
                || (component != "*path" && arg.contains('/'))
                || arg.split('/').any(|part| matches!(part, "" | "." | ".."))
            {
                return Err(FrameError::Invalid);
            }
            path.push_str(arg);
        }
        if args.next().is_some() {
            return Err(FrameError::Invalid);
        }
        Ok((method, path))
    }
}
