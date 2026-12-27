//! Optional async HTTP client for Malibu Exchange (`client` feature).

use std::collections::VecDeque;

use reqwest::header::{HeaderMap, ACCEPT, AUTHORIZATION};
use reqwest::{Method, RequestBuilder, Response};
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;

use crate::api::{
    AnthropicMessagesResponse, ChatCompletionRequest, ChatCompletionResponse, MarketSummary,
    MessagesRequest, PublicKeysResponse,
};
use crate::keys::PublicKeyEntry;
use crate::sse::{SseDecoder, SseEvent};
use crate::Error;

/// Production base URL of Malibu Exchange.
pub const DEFAULT_BASE_URL: &str = "https://exchange.malibu.tech";
/// Default `anthropic-version` header sent to `POST /v1/messages`.
pub const DEFAULT_ANTHROPIC_VERSION: &str = "2023-06-01";

/// Per-request headers and options.
///
/// Every field is optional; unset fields fall back to the client defaults and
/// are omitted from the request entirely.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RequestOptions {
    /// `X-CE-Pin-Offer`: pin the request to one offer id.
    pub pin_offer: Option<String>,
    /// `X-CE-Free-Only`: only $0 promo offers may serve the request.
    pub free_only: Option<bool>,
    /// `X-CE-Tag`: request tag (max 64 chars).
    pub tag: Option<String>,
    /// `Idempotency-Key`: idempotency key.
    pub idempotency_key: Option<String>,
    /// `X-PAYMENT`: stateless x402 payment payload.
    pub payment: Option<String>,
    /// `X-CE-Explain: true` when set to `Some(true)`.
    pub explain: Option<bool>,
    /// `anthropic-version` header (defaults to `2023-06-01` on `/v1/messages`).
    pub anthropic_version: Option<String>,
    /// `anthropic-beta` header.
    pub anthropic_beta: Option<String>,
}

impl RequestOptions {
    /// Set `X-CE-Pin-Offer`.
    pub fn pin_offer(mut self, offer_id: impl Into<String>) -> Self {
        self.pin_offer = Some(offer_id.into());
        self
    }

    /// Set `X-CE-Free-Only` (`true` or `false`).
    pub fn free_only(mut self, free_only: bool) -> Self {
        self.free_only = Some(free_only);
        self
    }

    /// Set `X-CE-Tag`.
    pub fn tag(mut self, tag: impl Into<String>) -> Self {
        self.tag = Some(tag.into());
        self
    }

    /// Set `Idempotency-Key`.
    pub fn idempotency_key(mut self, key: impl Into<String>) -> Self {
        self.idempotency_key = Some(key.into());
        self
    }

    /// Set `X-PAYMENT`.
    pub fn payment(mut self, payment: impl Into<String>) -> Self {
        self.payment = Some(payment.into());
        self
    }

    /// Enable or disable `X-CE-Explain` (only `true` is a valid header value).
    pub fn explain(mut self, explain: bool) -> Self {
        self.explain = Some(explain);
        self
    }

    /// Set `anthropic-version`.
    pub fn anthropic_version(mut self, version: impl Into<String>) -> Self {
        self.anthropic_version = Some(version.into());
        self
    }

    /// Set `anthropic-beta`.
    pub fn anthropic_beta(mut self, beta: impl Into<String>) -> Self {
        self.anthropic_beta = Some(beta.into());
        self
    }

    fn merged(&self, call: &RequestOptions) -> RequestOptions {
        RequestOptions {
            pin_offer: call.pin_offer.clone().or_else(|| self.pin_offer.clone()),
            free_only: call.free_only.or(self.free_only),
            tag: call.tag.clone().or_else(|| self.tag.clone()),
            idempotency_key: call
                .idempotency_key
                .clone()
                .or_else(|| self.idempotency_key.clone()),
            payment: call.payment.clone().or_else(|| self.payment.clone()),
            explain: call.explain.or(self.explain),
            anthropic_version: call
                .anthropic_version
                .clone()
                .or_else(|| self.anthropic_version.clone()),
            anthropic_beta: call
                .anthropic_beta
                .clone()
                .or_else(|| self.anthropic_beta.clone()),
        }
    }
}

/// Response headers exposed by the exchange on inference calls.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResponseMeta {
    /// `X-CE-Job-Id`.
    pub job_id: Option<String>,
    /// `X-CE-Buyer-Limit-Nanos`.
    pub buyer_limit_nanos: Option<String>,
    /// `X-CE-Effective-Max-Tokens`.
    pub effective_max_tokens: Option<String>,
    /// `X-CE-Remaining-Balance-Nanos`.
    pub remaining_balance_nanos: Option<String>,
    /// `X-CE-Ignored-Fields`, split on commas.
    pub ignored_fields: Vec<String>,
}

impl ResponseMeta {
    /// Extract the `X-CE-*` metadata headers from a response.
    pub fn from_headers(headers: &HeaderMap) -> Self {
        fn header(headers: &HeaderMap, name: &str) -> Option<String> {
            headers
                .get(name)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned)
        }
        let ignored_fields = header(headers, "x-ce-ignored-fields")
            .map(|value| {
                value
                    .split(',')
                    .map(|part| part.trim().to_owned())
                    .filter(|part| !part.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        Self {
            job_id: header(headers, "x-ce-job-id"),
            buyer_limit_nanos: header(headers, "x-ce-buyer-limit-nanos"),
            effective_max_tokens: header(headers, "x-ce-effective-max-tokens"),
            remaining_balance_nanos: header(headers, "x-ce-remaining-balance-nanos"),
            ignored_fields,
        }
    }
}

/// Async client for Malibu Exchange.
#[derive(Debug, Clone)]
pub struct Client {
    http: HttpClient,
    base_url: String,
    api_key: Option<String>,
    defaults: RequestOptions,
}

type HttpClient = reqwest::Client;

impl Client {
    fn build(
        api_key: Option<String>,
        base_url: String,
        http: HttpClient,
        defaults: RequestOptions,
    ) -> Self {
        Self {
            http,
            base_url,
            api_key,
            defaults,
        }
    }

    /// Client for the production API authenticating with `Authorization: Bearer`.
    pub fn new(api_key: impl Into<String>) -> Self {
        Self::build(
            Some(api_key.into()),
            DEFAULT_BASE_URL.to_owned(),
            HttpClient::new(),
            RequestOptions::default(),
        )
    }

    /// Unauthenticated client (enough for `/v1/exchange/markets` and key endpoints).
    pub fn anonymous() -> Self {
        Self::build(
            None,
            DEFAULT_BASE_URL.to_owned(),
            HttpClient::new(),
            RequestOptions::default(),
        )
    }

    /// Client for `base_url` authenticating with `Authorization: Bearer`.
    pub fn with_base_url(api_key: impl Into<String>, base_url: impl Into<String>) -> Self {
        Self::build(
            Some(api_key.into()),
            base_url.into(),
            HttpClient::new(),
            RequestOptions::default(),
        )
    }

    /// Unauthenticated client for `base_url`.
    pub fn anonymous_with_base_url(base_url: impl Into<String>) -> Self {
        Self::build(
            None,
            base_url.into(),
            HttpClient::new(),
            RequestOptions::default(),
        )
    }

    /// Replace the underlying `reqwest::Client` (proxies, timeouts, TLS roots...).
    pub fn with_http_client(mut self, http: HttpClient) -> Self {
        self.http = http;
        self
    }

    /// Set default request options applied to every call.
    pub fn with_default_options(mut self, defaults: RequestOptions) -> Self {
        self.defaults = defaults;
        self
    }

    /// Base URL this client talks to.
    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.base_url.trim_end_matches('/'), path)
    }

    fn request(
        &self,
        method: Method,
        path: &str,
        opts: Option<&RequestOptions>,
        anthropic: bool,
    ) -> RequestBuilder {
        let options = match opts {
            Some(call) => self.defaults.merged(call),
            None => self.defaults.clone(),
        };
        let mut builder = self.http.request(method, self.url(path));
        if let Some(key) = &self.api_key {
            builder = builder.header(AUTHORIZATION, format!("Bearer {key}"));
        }
        if let Some(pin) = &options.pin_offer {
            builder = builder.header("X-CE-Pin-Offer", pin.as_str());
        }
        if let Some(free_only) = options.free_only {
            builder = builder.header("X-CE-Free-Only", if free_only { "true" } else { "false" });
        }
        if let Some(tag) = &options.tag {
            builder = builder.header("X-CE-Tag", tag.as_str());
        }
        if let Some(key) = &options.idempotency_key {
            builder = builder.header("Idempotency-Key", key.as_str());
        }
        if let Some(payment) = &options.payment {
            builder = builder.header("X-PAYMENT", payment.as_str());
        }
        if options.explain == Some(true) {
            builder = builder.header("X-CE-Explain", "true");
        }
        if anthropic {
            let version = options
                .anthropic_version
                .as_deref()
                .unwrap_or(DEFAULT_ANTHROPIC_VERSION);
            builder = builder.header("anthropic-version", version);
            if let Some(beta) = &options.anthropic_beta {
                builder = builder.header("anthropic-beta", beta.as_str());
            }
        }
        builder
    }

    async fn get_json(&self, path: &str) -> Result<Response, Error> {
        let resp = self
            .request(Method::GET, path, None, false)
            .header(ACCEPT, "application/json")
            .send()
            .await
            .map_err(http_error)?;
        ensure_success(resp).await
    }

    async fn post_json<B: Serialize + ?Sized>(
        &self,
        path: &str,
        body: &B,
        opts: Option<&RequestOptions>,
        anthropic: bool,
    ) -> Result<Response, Error> {
        let resp = self
            .request(Method::POST, path, opts, anthropic)
            .header(ACCEPT, "application/json")
            .json(body)
            .send()
            .await
            .map_err(http_error)?;
        ensure_success(resp).await
    }

    async fn post_stream<B: Serialize + ?Sized>(
        &self,
        path: &str,
        body: &B,
        opts: Option<&RequestOptions>,
        anthropic: bool,
    ) -> Result<Response, Error> {
        let resp = self
            .request(Method::POST, path, opts, anthropic)
            .header(ACCEPT, "text/event-stream")
            .json(body)
            .send()
            .await
            .map_err(http_error)?;
        ensure_success(resp).await
    }

    /// `GET /v1/exchange/public-keys`: live public verification keys.
    ///
    /// If that path answers 404 (production currently serves the key ring only
    /// at the spec-documented `/.well-known/keys.json`), falls back to
    /// [`Client::well_known_keys`].
    pub async fn public_keys(&self) -> Result<Vec<PublicKeyEntry>, Error> {
        let resp = self
            .request(Method::GET, "/v1/exchange/public-keys", None, false)
            .header(ACCEPT, "application/json")
            .send()
            .await
            .map_err(http_error)?;
        if resp.status().as_u16() == 404 {
            return self.well_known_keys().await;
        }
        let resp = ensure_success(resp).await?;
        let body: PublicKeysResponse = decode_json(resp).await?;
        Ok(body.keys)
    }

    /// `GET /v1/exchange/.well-known/keys.json`: active and historical keys
    /// (the endpoint documented in `spec/openapi.yaml`).
    pub async fn well_known_keys(&self) -> Result<Vec<PublicKeyEntry>, Error> {
        let resp = self.get_json("/v1/exchange/.well-known/keys.json").await?;
        let body: PublicKeysResponse = decode_json(resp).await?;
        Ok(body.keys)
    }

    /// `GET /v1/exchange/markets`: public model summaries.
    pub async fn markets(&self) -> Result<Vec<MarketSummary>, Error> {
        let resp = self.get_json("/v1/exchange/markets").await?;
        decode_json(resp).await
    }

    /// `POST /v1/chat/completions` (non-streaming).
    pub async fn chat_completion(
        &self,
        request: &ChatCompletionRequest,
    ) -> Result<ChatCompletionResponse, Error> {
        Ok(self.chat_completion_with_meta(request, None).await?.1)
    }

    /// `POST /v1/chat/completions` (non-streaming), also returning `X-CE-*` metadata.
    pub async fn chat_completion_with_meta(
        &self,
        request: &ChatCompletionRequest,
        opts: Option<&RequestOptions>,
    ) -> Result<(ResponseMeta, ChatCompletionResponse), Error> {
        let resp = self
            .post_json("/v1/chat/completions", request, opts, false)
            .await?;
        let meta = ResponseMeta::from_headers(resp.headers());
        let body: ChatCompletionResponse = decode_json(resp).await?;
        Ok((meta, body))
    }

    /// `POST /v1/chat/completions` with `stream: true`, returning an SSE stream.
    pub async fn chat_completion_stream(
        &self,
        request: &ChatCompletionRequest,
    ) -> Result<SseStream, Error> {
        self.chat_completion_stream_with(request, None).await
    }

    /// Streaming chat completions with per-call request options.
    pub async fn chat_completion_stream_with(
        &self,
        request: &ChatCompletionRequest,
        opts: Option<&RequestOptions>,
    ) -> Result<SseStream, Error> {
        let mut streaming = request.clone();
        streaming.stream = Some(true);
        let resp = self
            .post_stream("/v1/chat/completions", &streaming, opts, false)
            .await?;
        Ok(SseStream::new(resp))
    }

    /// `POST /v1/messages` (Anthropic-compatible, non-streaming).
    pub async fn messages(
        &self,
        request: &MessagesRequest,
    ) -> Result<AnthropicMessagesResponse, Error> {
        Ok(self.messages_with_meta(request, None).await?.1)
    }

    /// `POST /v1/messages` (non-streaming), also returning `X-CE-*` metadata.
    pub async fn messages_with_meta(
        &self,
        request: &MessagesRequest,
        opts: Option<&RequestOptions>,
    ) -> Result<(ResponseMeta, AnthropicMessagesResponse), Error> {
        let resp = self.post_json("/v1/messages", request, opts, true).await?;
        let meta = ResponseMeta::from_headers(resp.headers());
        let body: AnthropicMessagesResponse = decode_json(resp).await?;
        Ok((meta, body))
    }

    /// `POST /v1/messages` with `stream: true`, returning an SSE stream.
    pub async fn messages_stream(&self, request: &MessagesRequest) -> Result<SseStream, Error> {
        self.messages_stream_with(request, None).await
    }

    /// Streaming Anthropic-style messages with per-call request options.
    pub async fn messages_stream_with(
        &self,
        request: &MessagesRequest,
        opts: Option<&RequestOptions>,
    ) -> Result<SseStream, Error> {
        let mut streaming = request.clone();
        streaming.stream = Some(true);
        let resp = self
            .post_stream("/v1/messages", &streaming, opts, true)
            .await?;
        Ok(SseStream::new(resp))
    }
}

fn http_error(error: reqwest::Error) -> Error {
    Error::Http(error.to_string())
}

async fn ensure_success(resp: Response) -> Result<Response, Error> {
    if resp.status().is_success() {
        Ok(resp)
    } else {
        Err(api_error(resp).await)
    }
}

async fn api_error(resp: Response) -> Error {
    let status = resp.status().as_u16();
    let body = resp.text().await.unwrap_or_default();
    let parsed: Option<Value> = serde_json::from_str(&body).ok();
    let error_obj = parsed.as_ref().and_then(|value| value.get("error"));
    let code = error_obj
        .and_then(|error| error.get("code"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let message = error_obj
        .and_then(|error| error.get("message"))
        .and_then(Value::as_str)
        .filter(|message| !message.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            if body.is_empty() {
                format!("HTTP {status}")
            } else {
                body.clone()
            }
        });
    Error::Api {
        status,
        code,
        message,
        body,
    }
}

async fn decode_json<T: DeserializeOwned>(resp: Response) -> Result<T, Error> {
    resp.json::<T>()
        .await
        .map_err(|e| Error::Http(format!("failed to decode response: {e}")))
}

/// Streaming SSE response returned by the `*_stream` methods.
///
/// Call [`SseStream::next_event`] until it returns `None`.
pub struct SseStream {
    response: Response,
    decoder: SseDecoder,
    pending: VecDeque<SseEvent>,
    meta: ResponseMeta,
    finished: bool,
}

impl SseStream {
    fn new(response: Response) -> Self {
        let meta = ResponseMeta::from_headers(response.headers());
        Self {
            response,
            decoder: SseDecoder::new(),
            pending: VecDeque::new(),
            meta,
            finished: false,
        }
    }

    /// Response metadata headers (`X-CE-Job-Id`, ...).
    pub fn meta(&self) -> &ResponseMeta {
        &self.meta
    }

    /// Raw response headers.
    pub fn headers(&self) -> &HeaderMap {
        self.response.headers()
    }

    /// Next SSE event, or `None` when the stream has ended.
    pub async fn next_event(&mut self) -> Result<Option<SseEvent>, Error> {
        loop {
            if let Some(event) = self.pending.pop_front() {
                return Ok(Some(event));
            }
            if self.finished {
                return Ok(None);
            }
            match self
                .response
                .chunk()
                .await
                .map_err(|e| Error::Http(format!("stream read failed: {e}")))?
            {
                Some(bytes) => {
                    let events = self.decoder.push(&bytes);
                    self.pending.extend(events);
                }
                None => {
                    self.finished = true;
                    let events = self.decoder.finish();
                    self.pending.extend(events);
                }
            }
        }
    }
}
