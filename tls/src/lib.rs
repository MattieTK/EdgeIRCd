//! TLS server engine for EdgeIRCd, compiled to WebAssembly.
//!
//! Workers can't terminate TLS on inbound TCP sockets themselves, so an IRC
//! session that starts with a TLS ClientHello wraps its socket in a
//! `TlsServer`. This is a sans-IO wrapper around a rustls `ServerConnection`:
//! JavaScript feeds in ciphertext from the socket and plaintext from the IRC
//! session, and collects what comes out of the other side.

use std::cell::RefCell;
use std::io::{ErrorKind, Read, Write};
use std::sync::Arc;
use std::time::Duration;

use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, UnixTime};
use rustls::server::NoServerSessionStorage;
use rustls::time_provider::TimeProvider;
use rustls::{ServerConfig, ServerConnection};
use wasm_bindgen::prelude::*;

/// `SystemTime::now()` panics on wasm32-unknown-unknown, so use `Date.now()`.
#[derive(Debug)]
struct JsTime;

impl TimeProvider for JsTime {
    fn current_time(&self) -> Option<UnixTime> {
        Some(UnixTime::since_unix_epoch(Duration::from_millis(js_sys::Date::now() as u64)))
    }
}

thread_local! {
    /// The parsed config for the current certificate, shared by every connection in this isolate.
    static CONFIG: RefCell<Option<(Vec<u8>, Arc<ServerConfig>)>> = const { RefCell::new(None) };
}

fn config_for(cert_pem: &[u8], key_pem: &[u8]) -> Result<Arc<ServerConfig>, String> {
    if let Some(cfg) = CONFIG.with(|c| c.borrow().as_ref().filter(|(pem, _)| pem == cert_pem).map(|(_, cfg)| cfg.clone())) {
        return Ok(cfg);
    }
    let certs: Vec<CertificateDer<'static>> =
        CertificateDer::pem_slice_iter(cert_pem).collect::<Result<_, _>>().map_err(|e| format!("bad certificate PEM: {e:?}"))?;
    if certs.is_empty() {
        return Err("no certificates in chain".into());
    }
    let key = PrivateKeyDer::from_pem_slice(key_pem).map_err(|e| format!("bad private key PEM: {e:?}"))?;
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut config = ServerConfig::builder_with_details(provider, Arc::new(JsTime))
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .map_err(|e| format!("certificate/key: {e}"))?;
    // IRC clients rarely resume, and sessions live in different isolates anyway.
    config.session_storage = Arc::new(NoServerSessionStorage {});
    config.send_tls13_tickets = 0;
    let config = Arc::new(config);
    CONFIG.with(|c| *c.borrow_mut() = Some((cert_pem.to_vec(), config.clone())));
    Ok(config)
}

/// Status flags returned by `feed`.
const FLAG_PEER_CLOSED: u32 = 1;
const FLAG_HANDSHAKE_DONE: u32 = 2;

#[wasm_bindgen]
pub struct TlsServer {
    conn: ServerConnection,
    /// Decrypted bytes waiting for the IRC session.
    plain: Vec<u8>,
    /// Encrypted bytes waiting for the socket.
    tls: Vec<u8>,
    peer_closed: bool,
}

#[wasm_bindgen]
impl TlsServer {
    /// Start a server-side TLS connection with a PEM certificate chain and PEM private key.
    #[wasm_bindgen(constructor)]
    pub fn new(cert_pem: &[u8], key_pem: &[u8]) -> Result<TlsServer, JsError> {
        let config = config_for(cert_pem, key_pem).map_err(|e| JsError::new(&e))?;
        let mut conn = ServerConnection::new(config).map_err(|e| JsError::new(&e.to_string()))?;
        conn.set_buffer_limit(None); // the IRC session enforces its own SendQ limit
        Ok(TlsServer { conn, plain: Vec::new(), tls: Vec::new(), peer_closed: false })
    }

    /// Feed ciphertext from the socket. Returns status flags (1 = peer closed,
    /// 2 = handshake done). On a fatal error, an alert for the peer may still
    /// be waiting in `take_tls`.
    pub fn feed(&mut self, mut data: &[u8]) -> Result<u32, JsError> {
        while !data.is_empty() {
            match self.conn.read_tls(&mut data) {
                Ok(0) => break,
                Ok(_) => {}
                Err(e) => return Err(JsError::new(&format!("read: {e}"))),
            }
            if let Err(e) = self.conn.process_new_packets() {
                self.drain_tls(); // send the alert
                return Err(JsError::new(&e.to_string()));
            }
            self.drain_plain();
        }
        self.drain_tls();
        let mut flags = 0;
        if self.peer_closed {
            flags |= FLAG_PEER_CLOSED;
        }
        if !self.conn.is_handshaking() {
            flags |= FLAG_HANDSHAKE_DONE;
        }
        Ok(flags)
    }

    /// Encrypt plaintext from the IRC session.
    pub fn write(&mut self, data: &[u8]) -> Result<(), JsError> {
        self.conn.writer().write_all(data).map_err(|e| JsError::new(&format!("write: {e}")))?;
        self.drain_tls();
        Ok(())
    }

    /// Queue a close_notify alert.
    pub fn close(&mut self) {
        self.conn.send_close_notify();
        self.drain_tls();
    }

    pub fn take_plain(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.plain)
    }

    pub fn take_tls(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.tls)
    }

    /// The negotiated protocol and cipher suite, e.g. "TLSv1_3 TLS13_AES_128_GCM_SHA256".
    pub fn cipher(&self) -> String {
        let version = self.conn.protocol_version().map(|v| format!("{v:?}")).unwrap_or_default();
        let suite = self.conn.negotiated_cipher_suite().map(|cs| format!("{:?}", cs.suite())).unwrap_or_default();
        format!("{version} {suite}").trim().to_string()
    }

    /// The SNI hostname the client asked for, if any.
    pub fn server_name(&self) -> Option<String> {
        self.conn.server_name().map(str::to_string)
    }

    fn drain_tls(&mut self) {
        while self.conn.wants_write() {
            match self.conn.write_tls(&mut self.tls) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
        }
    }

    fn drain_plain(&mut self) {
        let mut chunk = [0u8; 4096];
        loop {
            match self.conn.reader().read(&mut chunk) {
                Ok(0) => {
                    self.peer_closed = true;
                    break;
                }
                Ok(n) => self.plain.extend_from_slice(&chunk[..n]),
                Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                Err(_) => {
                    // EOF without close_notify: treat as closed.
                    self.peer_closed = true;
                    break;
                }
            }
        }
    }
}
