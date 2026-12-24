//! A test double for the part of reqwest that packages/update uses. The harness crate depends on it
//! under the name `reqwest`, so the real verifier compiles unchanged and its `read` talks to this instead of the
//! network. Nothing here opens a socket.
//!
//! Each test thread has its own served bytes and request log (thread locals), so run the futures on a
//! current-thread runtime. Like the real client, a client built with `https_only(true)` refuses any URL that is
//! not https.
use std::{cell::RefCell, collections::HashMap, fmt, time::Duration};

/// How many bytes `Response::chunk` returns at a time, so the caller's size limit is checked across chunks.
pub const CHUNK: usize = 16 * 1024;

#[derive(Clone, Debug, Default)]
pub struct Recorded {
    pub url: String,
    pub https_only: bool,
    pub user_agent: Option<String>,
    pub timeout: Option<Duration>,
    pub headers: Vec<(String, String)>,
    pub bearer: Option<String>,
}

thread_local! {
    static SERVED: RefCell<HashMap<String, Vec<u8>>> = RefCell::new(HashMap::new());
    static LOG: RefCell<Vec<Recorded>> = const { RefCell::new(Vec::new()) };
}

/// Control for tests: what each URL serves, and which requests were made.
pub mod fake {
    use super::*;
    /// Serves exactly these URLs from now on (others answer 404) and clears the request log.
    pub fn serve(map: HashMap<String, Vec<u8>>) {
        SERVED.with(|s| *s.borrow_mut() = map);
        LOG.with(|l| l.borrow_mut().clear());
    }
    pub fn requests() -> Vec<Recorded> {
        LOG.with(|l| l.borrow().clone())
    }
}

#[derive(Debug)]
pub struct Error(pub String);
impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str(&self.0) }
}
impl std::error::Error for Error {}

#[derive(Clone, Default)]
pub struct ClientBuilder { https_only: bool, user_agent: Option<String>, timeout: Option<Duration> }

impl ClientBuilder {
    pub fn tls_backend_preconfigured(self, _tls: impl std::any::Any) -> Self { self }
    pub fn https_only(mut self, on: bool) -> Self { self.https_only = on; self }
    pub fn user_agent<V: Into<String>>(mut self, value: V) -> Self { self.user_agent = Some(value.into()); self }
    pub fn timeout(mut self, timeout: Duration) -> Self { self.timeout = Some(timeout); self }
    pub fn build(self) -> Result<Client, Error> { Ok(Client { config: self }) }
}

pub struct Client { config: ClientBuilder }

impl Client {
    pub fn builder() -> ClientBuilder { ClientBuilder::default() }
    pub fn get<U: AsRef<str>>(&self, url: U) -> RequestBuilder {
        let c = &self.config;
        RequestBuilder { req: Recorded { url: url.as_ref().to_owned(), https_only: c.https_only, user_agent: c.user_agent.clone(), timeout: c.timeout, ..Default::default() } }
    }
}

pub struct RequestBuilder { req: Recorded }

impl RequestBuilder {
    pub fn header<K: Into<String>, V: Into<String>>(mut self, key: K, value: V) -> Self {
        self.req.headers.push((key.into(), value.into()));
        self
    }
    pub fn bearer_auth<T: fmt::Display>(mut self, token: T) -> Self { self.req.bearer = Some(token.to_string()); self }
    pub async fn send(self) -> Result<Response, Error> {
        let req = self.req;
        LOG.with(|l| l.borrow_mut().push(req.clone()));
        if req.https_only && !req.url.starts_with("https://") { return Err(Error(format!("refused non-https URL {}", req.url))); }
        let body = SERVED.with(|s| s.borrow().get(&req.url).cloned());
        Ok(match body { Some(body) => Response { status: 200, body, pos: 0 }, None => Response { status: 404, body: Vec::new(), pos: 0 } })
    }
}

pub struct Response { status: u16, body: Vec<u8>, pos: usize }

impl Response {
    pub fn error_for_status(self) -> Result<Self, Error> {
        if self.status >= 400 { Err(Error(format!("HTTP {}", self.status))) } else { Ok(self) }
    }
    pub async fn chunk(&mut self) -> Result<Option<Vec<u8>>, Error> {
        if self.pos >= self.body.len() { return Ok(None); }
        let end = (self.pos + CHUNK).min(self.body.len());
        let out = self.body[self.pos..end].to_vec();
        self.pos = end;
        Ok(Some(out))
    }
}
