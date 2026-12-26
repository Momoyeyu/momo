use serde_json::Value;
use std::io;
use thiserror::Error;

pub const CHUNK_SIZE: usize = 256 * 1024;
pub const MAX_HEADER: usize = 64 * 1024 * 1024;
pub const PREFIX_LEN: usize = 8;

#[derive(Debug, Error)]
pub enum FrameError {
    #[error("invalid frame size")]
    Size,
    #[error("invalid JSON header")]
    Json(#[from] serde_json::Error),
    #[error("invalid operation or exchange state")]
    Invalid,
    #[error("transport unavailable")]
    Io(#[from] io::Error),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Frame {
    pub header: Value,
    pub body: Vec<u8>,
}

impl Frame {
    pub fn new(header: Value) -> Self {
        Self {
            header,
            body: Vec::new(),
        }
    }

    pub fn sizes(prefix: [u8; PREFIX_LEN]) -> Result<(usize, usize), FrameError> {
        let header = u32::from_be_bytes(prefix[..4].try_into().unwrap()) as usize;
        let body = u32::from_be_bytes(prefix[4..].try_into().unwrap()) as usize;
        if !(1..=MAX_HEADER).contains(&header) || body > CHUNK_SIZE {
            return Err(FrameError::Size);
        }
        Ok((header, body))
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, FrameError> {
        let prefix = bytes.first_chunk().ok_or(FrameError::Size)?;
        let (header, body) = Self::sizes(*prefix)?;
        let offset = PREFIX_LEN + header;
        if bytes.len() != offset + body {
            return Err(FrameError::Size);
        }
        Ok(Self {
            header: serde_json::from_slice(&bytes[PREFIX_LEN..offset])?,
            body: bytes[offset..].to_vec(),
        })
    }

    pub fn encode(&self) -> Result<Vec<u8>, FrameError> {
        let mut bytes = vec![0; PREFIX_LEN];
        serde_json::to_writer(&mut bytes, &self.header)?;
        let header = bytes.len() - PREFIX_LEN;
        if header > MAX_HEADER || self.body.len() > CHUNK_SIZE {
            return Err(FrameError::Size);
        }
        bytes[..4].copy_from_slice(&(header as u32).to_be_bytes());
        bytes[4..8].copy_from_slice(&(self.body.len() as u32).to_be_bytes());
        bytes.extend_from_slice(&self.body);
        Ok(bytes)
    }
}
