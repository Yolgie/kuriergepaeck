//! Versioned JSON framing and state. No transport or platform dependencies.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub const VERSION: u32 = 1;
pub const MAX_BYTES: usize = 4096;
const MAX_MESSAGES: u32 = 64;

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Ping,
    Pong,
    SearchRequest,
    SearchResponse,
    CredentialRequest,
    CredentialResponse,
    Terminate,
    Terminated,
    Error,
}

impl Kind {
    fn response(self) -> Option<Self> {
        match self {
            Self::Ping => Some(Self::Pong),
            Self::SearchRequest => Some(Self::SearchResponse),
            Self::CredentialRequest => Some(Self::CredentialResponse),
            Self::Terminate => Some(Self::Terminated),
            _ => None,
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Message<T = Kind> {
    pub version: u32,
    #[serde(rename = "type")]
    pub kind: T,
    pub id: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<u32>,
    #[serde(deserialize_with = "Value::deserialize")]
    pub payload: Value,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Fault {
    Malformed,
    UnsupportedVersion,
    UnknownType,
    TooLarge,
    InvalidState,
    LimitReached,
}

impl Message {
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, Fault> {
        if bytes.len() > MAX_BYTES {
            return Err(Fault::TooLarge);
        }
        let wire: Message<String> = serde_json::from_slice(bytes).map_err(|_| Fault::Malformed)?;
        if wire.version != VERSION {
            return Err(Fault::UnsupportedVersion);
        }
        let kind =
            serde_json::from_value(Value::String(wire.kind)).map_err(|_| Fault::UnknownType)?;
        Ok(Self {
            version: wire.version,
            kind,
            id: wire.id,
            reply_to: wire.reply_to,
            payload: wire.payload,
        })
    }
}

#[derive(Default)]
pub struct Exchange {
    sent: u32,
    received: u32,
    pending: Option<(u32, Kind)>,
    ending: Option<u32>,
    ended: bool,
}

pub enum Incoming {
    Ignored,
    Request(Message),
    Response(Message),
}

impl Exchange {
    pub fn request(&mut self, kind: Kind, payload: Value) -> Result<Vec<u8>, Fault> {
        let expected = kind.response().ok_or(Fault::InvalidState)?;
        if self.ending.is_some() || (self.pending.is_some() && kind != Kind::Terminate) {
            return Err(Fault::InvalidState);
        }
        let bytes = self.encode(kind, None, payload)?;
        if kind == Kind::Terminate {
            self.ending = Some(self.sent);
        } else {
            self.pending = Some((self.sent, expected));
        }
        Ok(bytes)
    }

    pub fn receive(&mut self, bytes: &[u8]) -> Result<Incoming, Fault> {
        let message = Message::from_bytes(bytes)?;
        if self.ended || message.id == 0 || message.id > self.received + 1 {
            return Err(Fault::InvalidState);
        }
        if message.id <= self.received {
            return Ok(Incoming::Ignored);
        }
        if message.id > MAX_MESSAGES {
            return Err(Fault::LimitReached);
        }
        if message.kind.response().is_some() {
            if message.reply_to.is_some()
                || (self.ending.is_some() && message.kind != Kind::Terminate)
            {
                return Err(Fault::InvalidState);
            }
            self.received = message.id;
            return Ok(Incoming::Request(message));
        }

        if message.kind == Kind::Terminated {
            if self.ending.is_none()
                || message.reply_to != self.ending
                || !message.payload.is_null()
            {
                return Err(Fault::InvalidState);
            }
            self.received = message.id;
            self.ended = true;
            return Ok(Incoming::Response(message));
        }
        let (id, expected) = self.pending.ok_or(Fault::InvalidState)?;
        if message.reply_to != Some(id) || (message.kind != expected && message.kind != Kind::Error)
        {
            return Err(Fault::InvalidState);
        }
        self.received = message.id;
        self.pending = None;
        if self.ending.is_some() {
            return Ok(Incoming::Ignored);
        }
        Ok(Incoming::Response(message))
    }

    pub fn respond(&mut self, request: &Message) -> Result<Vec<u8>, Fault> {
        let expected = request.kind.response().ok_or(Fault::InvalidState)?;
        let (kind, payload) = match request.kind {
            Kind::Ping => (expected, request.payload.clone()),
            Kind::SearchRequest => match request.payload.get("query").and_then(Value::as_str) {
                Some(query) => (expected, search(query)),
                None => (Kind::Error, json!({"code": "invalid_payload"})),
            },
            Kind::CredentialRequest => {
                match request.payload.get("entry_id").and_then(Value::as_str) {
                    Some("demo") => (
                        expected,
                        json!({"username": "demo-user", "password": "synthetic-only-齟齬-4S!"}),
                    ),
                    Some(_) => (Kind::Error, json!({"code": "unknown_entry"})),
                    None => (Kind::Error, json!({"code": "invalid_payload"})),
                }
            }
            Kind::Terminate if request.payload.is_null() => (expected, Value::Null),
            _ => return Err(Fault::InvalidState),
        };
        let bytes = self.encode(kind, Some(request.id), payload)?;
        self.ended = kind == Kind::Terminated;
        Ok(bytes)
    }

    fn encode(
        &mut self,
        kind: Kind,
        reply_to: Option<u32>,
        payload: Value,
    ) -> Result<Vec<u8>, Fault> {
        if self.ended {
            return Err(Fault::InvalidState);
        }
        if self.sent == MAX_MESSAGES {
            return Err(Fault::LimitReached);
        }
        let message = Message {
            version: VERSION,
            kind,
            id: self.sent + 1,
            reply_to,
            payload,
        };
        let bytes = serde_json::to_vec(&message).map_err(|_| Fault::Malformed)?;
        if bytes.len() > MAX_BYTES {
            return Err(Fault::TooLarge);
        }
        self.sent = message.id;
        Ok(bytes)
    }
}

fn search(query: &str) -> Value {
    let entries = if "Kuriergepäck – Zürich 🔐".contains(query) {
        json!([{"id": "demo", "title": "Kuriergepäck – Zürich 🔐"}])
    } else {
        json!([])
    };
    json!({ "entries": entries })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypted_transport_can_deliver_same_envelope_twice() {
        let mut local = Exchange::default();
        let mut peer = Exchange::default();
        let request = local
            .request(Kind::Ping, json!({"hello": ["世界", 7]}))
            .unwrap();
        let Ok(Incoming::Request(message)) = peer.receive(&request) else {
            panic!("expected request");
        };
        let response = peer.respond(&message).unwrap();
        assert!(matches!(peer.receive(&request), Ok(Incoming::Ignored)));
        assert!(
            matches!(local.receive(&response), Ok(Incoming::Response(message))
            if message.reply_to == Some(1) && message.payload == json!({"hello": ["世界", 7]}))
        );
    }

    #[test]
    fn unexpected_response_and_missing_payload_are_rejected() {
        let mut local = Exchange::default();
        local.request(Kind::Ping, Value::Null).unwrap();
        assert!(matches!(
            local.receive(br#"{"version":1,"id":1,"type":"pong","payload":null,"reply_to":2}"#),
            Err(Fault::InvalidState)
        ));
        assert!(matches!(
            local.receive(br#"{"version":1,"id":1,"type":"pong","reply_to":1}"#),
            Err(Fault::Malformed)
        ));
    }

    #[test]
    fn termination_discards_an_in_flight_response() {
        let mut local = Exchange::default();
        let mut peer = Exchange::default();
        let ping = local.request(Kind::Ping, Value::Null).unwrap();
        let end = local.request(Kind::Terminate, Value::Null).unwrap();
        let Ok(Incoming::Request(ping)) = peer.receive(&ping) else {
            panic!("expected ping");
        };
        let response = peer.respond(&ping).unwrap();
        let Ok(Incoming::Request(end)) = peer.receive(&end) else {
            panic!("expected termination request");
        };
        let ack = peer.respond(&end).unwrap();
        assert!(matches!(local.receive(&response), Ok(Incoming::Ignored)));
        assert!(
            matches!(local.receive(&ack), Ok(Incoming::Response(message))
            if message.kind == Kind::Terminated)
        );
        assert!(matches!(
            local.request(Kind::Ping, Value::Null),
            Err(Fault::InvalidState)
        ));
    }
}
