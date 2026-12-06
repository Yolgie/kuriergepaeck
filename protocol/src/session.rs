//! Shared Magic Wormhole session driver. Bindings supply commands and display events.

use crate::application::{Exchange, Fault, Incoming, Kind, Message, VERSION};
use async_channel::Receiver;
use futures::{FutureExt, pin_mut, select_biased};
use magic_wormhole::{
    AppConfig, AppID, Code, MailboxConnection, Password, Wormhole, WormholeError,
};
use rand::rngs::OsRng;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::Duration;
use url::{Host, Url};

const APP_ID: &str = "io.github.yolgie.kuriergepaeck/poc-v1";
const PAIRING_PREFIX: &str = "kuriergepaeck:v1:";
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Start {
    pub mailbox: String,
    pub pairing: Pairing,
    #[cfg(all(feature = "e2e", not(target_family = "wasm")))]
    pub app_id: Option<String>,
    #[cfg(all(feature = "e2e", not(target_family = "wasm")))]
    pub timeout_ms: Option<u32>,
}

#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum Pairing {
    Manual,
    HighEntropy,
    Join { code: String },
}

#[derive(Deserialize)]
#[serde(tag = "command", rename_all = "snake_case")]
pub enum Command {
    Request {
        kind: Kind,
        payload: Value,
    },
    End,
    // Allows negative tests to act as an authenticated peer. Never built into the browser.
    #[cfg(all(feature = "e2e", not(target_family = "wasm")))]
    SendFixture {
        fixture: Fixture,
    },
}

#[cfg(all(feature = "e2e", not(target_family = "wasm")))]
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Fixture {
    Malformed,
    Version,
    Unknown,
    TooLarge,
    UnsolicitedResponse,
}

#[derive(Serialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum Event {
    Code { code: String, qr: Option<String> },
    Authenticated,
    Received { message: Message },
    Rejected { reason: Fault },
    Closed { reason: End },
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum End {
    Terminated,
    Cancelled,
    InvalidInput,
    CodeUnavailable,
    AuthenticationFailed,
    Timeout,
    ConnectionLost,
    IntegrityFailed,
    Protocol(Fault),
}

pub async fn run(start: Start, input: Receiver<Command>, emit: impl Fn(Event)) -> End {
    let mut wormhole = {
        let pairing = pair(&start, &emit).fuse();
        let command = input.recv().fuse();
        let deadline = sleep(start.timeout(60)).fuse();
        pin_mut!(pairing, command, deadline);
        select_biased! {
        _ = deadline => return End::Timeout,
        _ = command => return End::Cancelled,
        result = pairing => match result {
            Ok(wormhole) => wormhole,
            Err(reason) => return reason,
        },
        }
    };

    let idle = start.timeout(15);
    let lifetime = start.timeout(120);
    drop(start);
    emit(Event::Authenticated);
    // Absolute lifetime includes outstanding relay writes and application work.
    let deadline = sleep(lifetime).fuse();
    let reason = {
        let conversation = exchange(&mut wormhole, &input, idle, &emit).fuse();
        pin_mut!(conversation, deadline);
        select_biased! {
            _ = deadline => End::Timeout,
            reason = conversation => reason,
        }
    };
    // Only send a clean upstream close after completed application/relay operations.
    if matches!(reason, End::Terminated) {
        let close = wormhole.close().fuse();
        let deadline = sleep(CLOSE_TIMEOUT).fuse();
        pin_mut!(close, deadline);
        select_biased! { _ = deadline => (), _ = close => () }
    }
    reason
}

impl Start {
    fn timeout(&self, seconds: u32) -> Duration {
        #[cfg(all(feature = "e2e", not(target_family = "wasm")))]
        if let Some(milliseconds) = self.timeout_ms {
            return Duration::from_millis(u64::from(milliseconds.clamp(250, seconds * 1000)));
        }
        Duration::from_secs(u64::from(seconds))
    }
}

async fn pair(start: &Start, emit: &impl Fn(Event)) -> Result<Wormhole, End> {
    let url = mailbox_url(&start.mailbox)?;
    #[cfg(all(feature = "e2e", not(target_family = "wasm")))]
    let app_id = start.app_id.as_deref().unwrap_or(APP_ID);
    #[cfg(not(all(feature = "e2e", not(target_family = "wasm"))))]
    let app_id = APP_ID;
    let version = json!({"kuriergepaeck": VERSION});
    let config = AppConfig {
        id: AppID::new(app_id.to_owned()),
        rendezvous_url: url.to_string().into(),
        app_version: version.clone(),
    };

    let mailbox = match &start.pairing {
        Pairing::Manual => MailboxConnection::create(config, 4).await,
        Pairing::HighEntropy => {
            let mut secret = [0; 16];
            rand::RngCore::try_fill_bytes(&mut OsRng, &mut secret)
                .map_err(|_| End::InvalidInput)?;
            let password: Password = hex::encode(secret).parse().map_err(|_| End::InvalidInput)?;
            MailboxConnection::create_with_password(config, password).await
        }
        Pairing::Join { code } => {
            MailboxConnection::connect(config, parse_code(code)?, false).await
        }
    }
    .map_err(pair_error)?;

    if !matches!(start.pairing, Pairing::Join { .. }) {
        let code = mailbox.code().to_string();
        let qr = matches!(start.pairing, Pairing::HighEntropy)
            .then(|| format!("{PAIRING_PREFIX}{code}"));
        emit(Event::Code { code, qr });
    }
    let wormhole = Wormhole::connect(mailbox).await.map_err(pair_error)?;
    if wormhole.peer_version() != &version {
        return Err(End::AuthenticationFailed);
    }
    Ok(wormhole)
}

fn mailbox_url(input: &str) -> Result<Url, End> {
    let url = Url::parse(input).map_err(|_| End::InvalidInput)?;
    let loopback = match url.host() {
        Some(Host::Domain(domain)) => domain == "localhost",
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        None => return Err(End::InvalidInput),
    };
    if !(url.scheme() == "wss" || url.scheme() == "ws" && loopback)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(End::InvalidInput);
    }
    Ok(url)
}

fn parse_code(input: &str) -> Result<Code, End> {
    let input = input.trim();
    let (code, qr) = match input.strip_prefix(PAIRING_PREFIX) {
        Some(code) => (code, true),
        None => (input, false),
    };
    let (nameplate, secret) = code.split_once('-').ok_or(End::InvalidInput)?;
    if nameplate.is_empty()
        || nameplate.len() > 19
        || nameplate.starts_with('0')
        || !nameplate.bytes().all(|ch| ch.is_ascii_digit())
    {
        return Err(End::InvalidInput);
    }
    let high_entropy = secret.len() == 32
        && secret
            .bytes()
            .all(|ch| matches!(ch, b'0'..=b'9' | b'a'..=b'f'));
    let mut words = secret.split('-');
    let manual =
        !qr && (0..4).all(|_| {
            words.next().is_some_and(|word| {
                (4..=12).contains(&word.len()) && word.bytes().all(|ch| ch.is_ascii_lowercase())
            })
        }) && words.next().is_none();
    if !(high_entropy || manual) {
        return Err(End::InvalidInput);
    }
    code.parse().map_err(|_| End::InvalidInput)
}

fn pair_error(error: WormholeError) -> End {
    match error {
        WormholeError::UnclaimedNameplate(_) => End::CodeUnavailable,
        WormholeError::PakeFailed => End::AuthenticationFailed,
        _ => End::ConnectionLost,
    }
}

async fn exchange(
    wormhole: &mut Wormhole,
    input: &Receiver<Command>,
    idle: Duration,
    emit: &impl Fn(Event),
) -> End {
    enum Next {
        Command(Result<Command, async_channel::RecvError>),
        Peer(Result<Vec<u8>, WormholeError>),
    }
    let mut state = Exchange::default();
    let mut deadline = Box::pin(sleep(idle).fuse());
    loop {
        let next = {
            let command = input.recv().fuse();
            let peer = wormhole.receive().fuse();
            pin_mut!(command, peer);
            select_biased! {
                _ = deadline => return End::Timeout,
                bytes = peer => Next::Peer(bytes),
                event = command => Next::Command(event),
            }
        };
        let (bytes, ends) = match next {
            Next::Command(Ok(command)) => {
                let sent = match command {
                    Command::Request { kind, payload } if kind != Kind::Terminate => {
                        state.request(kind, payload)
                    }
                    Command::End => state.request(Kind::Terminate, Value::Null),
                    Command::Request { .. } => Err(Fault::InvalidState),
                    #[cfg(all(feature = "e2e", not(target_family = "wasm")))]
                    Command::SendFixture { fixture } => Ok(fixture.bytes()),
                };
                match sent {
                    Ok(bytes) => (bytes, false),
                    Err(reason) => {
                        emit(Event::Rejected { reason });
                        continue;
                    }
                }
            }
            Next::Command(Err(_)) => return End::Cancelled,
            Next::Peer(Err(WormholeError::Crypto)) => return End::IntegrityFailed,
            Next::Peer(Err(_)) => return End::ConnectionLost,
            Next::Peer(Ok(bytes)) => match state.receive(&bytes) {
                Ok(Incoming::Ignored) => continue,
                Ok(Incoming::Request(message)) => {
                    let ends = message.kind == Kind::Terminate;
                    match state.respond(&message) {
                        Ok(bytes) => {
                            emit(Event::Received { message });
                            (bytes, ends)
                        }
                        Err(fault) => return End::Protocol(fault),
                    }
                }
                Ok(Incoming::Response(message)) => {
                    let ended = message.kind == Kind::Terminated;
                    emit(Event::Received { message });
                    if ended {
                        return End::Terminated;
                    }
                    deadline = Box::pin(sleep(idle).fuse());
                    continue;
                }
                Err(fault) => return End::Protocol(fault),
            },
        };

        let send = wormhole.send(bytes).fuse();
        pin_mut!(send);
        select_biased! {
            _ = deadline => return End::Timeout,
            result = send => if result.is_err() { return End::ConnectionLost; },
        }
        if ends {
            return End::Terminated;
        }
        // Only valid incoming traffic and successful writes extend the idle timer.
        deadline = Box::pin(sleep(idle).fuse());
    }
}

#[cfg(all(feature = "e2e", not(target_family = "wasm")))]
impl Fixture {
    fn bytes(self) -> Vec<u8> {
        match self {
            Self::Malformed => b"{".to_vec(),
            Self::Version => br#"{"version":2,"type":"ping","id":1,"payload":null}"#.to_vec(),
            Self::Unknown => br#"{"version":1,"type":"unknown","id":1,"payload":null}"#.to_vec(),
            Self::TooLarge => vec![b'x'; crate::application::MAX_BYTES + 1],
            Self::UnsolicitedResponse => {
                br#"{"version":1,"type":"pong","id":1,"reply_to":1,"payload":null}"#.to_vec()
            }
        }
    }
}

#[cfg(not(target_family = "wasm"))]
async fn sleep(duration: Duration) {
    async_io::Timer::after(duration).await;
}

#[cfg(target_family = "wasm")]
async fn sleep(duration: Duration) {
    gloo_timers::future::TimeoutFuture::new(duration.as_millis() as u32).await;
}
