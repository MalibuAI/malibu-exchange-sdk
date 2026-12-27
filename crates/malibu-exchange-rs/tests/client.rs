//! HTTP client tests against a local mock server (feature `client`).

#![cfg(feature = "client")]

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use malibu_exchange_rs::client::{Client, RequestOptions, DEFAULT_ANTHROPIC_VERSION};
use malibu_exchange_rs::{
    AnthropicMessage, ChatCompletionChunk, ChatCompletionRequest, ChatMessage, Error,
    ExchangeOptions, MessagesRequest, SseEvent,
};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[derive(Debug, Clone)]
struct Captured {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: String,
}

impl Captured {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap()
    }
}

#[derive(Clone)]
struct MockReply {
    status: u16,
    content_type: String,
    headers: Vec<(String, String)>,
    chunks: Vec<Vec<u8>>,
}

fn json_reply(status: u16, body: Value) -> MockReply {
    MockReply {
        status,
        content_type: "application/json".to_owned(),
        headers: Vec::new(),
        chunks: vec![serde_json::to_vec(&body).unwrap()],
    }
}

fn text_reply(status: u16, body: &str) -> MockReply {
    MockReply {
        status,
        content_type: "text/plain".to_owned(),
        headers: Vec::new(),
        chunks: vec![body.as_bytes().to_vec()],
    }
}

fn sse_reply(chunks: &[&str], headers: Vec<(&str, &str)>) -> MockReply {
    MockReply {
        status: 200,
        content_type: "text/event-stream".to_owned(),
        headers: headers
            .into_iter()
            .map(|(k, v)| (k.to_owned(), v.to_owned()))
            .collect(),
        chunks: chunks.iter().map(|c| c.as_bytes().to_vec()).collect(),
    }
}

struct MockServer {
    base_url: String,
    captured: Arc<Mutex<Vec<Captured>>>,
    handle: tokio::task::JoinHandle<()>,
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

async fn start_mock(replies: Vec<MockReply>) -> MockServer {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let captured = Arc::new(Mutex::new(Vec::new()));
    let queue = Arc::new(Mutex::new(VecDeque::from(replies)));
    let captured_clone = captured.clone();
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let captured = captured_clone.clone();
            let queue = queue.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut temp = [0u8; 4096];
                let header_end = loop {
                    let n = stream.read(&mut temp).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&temp[..n]);
                    if let Some(pos) = find_subsequence(&buf, b"\r\n\r\n") {
                        break pos + 4;
                    }
                };
                let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
                let mut lines = head.split("\r\n");
                let request_line = lines.next().unwrap_or("");
                let mut parts = request_line.split_whitespace();
                let method = parts.next().unwrap_or("").to_owned();
                let path = parts.next().unwrap_or("").to_owned();
                let mut headers = Vec::new();
                let mut content_length = 0usize;
                for line in lines {
                    if line.is_empty() {
                        continue;
                    }
                    if let Some((key, value)) = line.split_once(':') {
                        let key = key.trim().to_owned();
                        let value = value.trim().to_owned();
                        if key.eq_ignore_ascii_case("content-length") {
                            content_length = value.parse().unwrap_or(0);
                        }
                        headers.push((key, value));
                    }
                }
                let mut body = buf[header_end..].to_vec();
                while body.len() < content_length {
                    let n = stream.read(&mut temp).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    body.extend_from_slice(&temp[..n]);
                }
                captured.lock().unwrap().push(Captured {
                    method,
                    path,
                    headers,
                    body: String::from_utf8_lossy(&body).to_string(),
                });

                let reply = queue.lock().unwrap().pop_front().unwrap_or(MockReply {
                    status: 500,
                    content_type: "application/json".to_owned(),
                    headers: Vec::new(),
                    chunks: vec![br#"{"error":{"message":"no queued reply"}}"#.to_vec()],
                });
                let payload_len: usize = reply.chunks.iter().map(Vec::len).sum();
                let reason = match reply.status {
                    200 => "OK",
                    400 => "Bad Request",
                    401 => "Unauthorized",
                    402 => "Payment Required",
                    429 => "Too Many Requests",
                    500 => "Internal Server Error",
                    503 => "Service Unavailable",
                    _ => "Status",
                };
                let mut head = format!(
                    "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    reply.status, reason, reply.content_type, payload_len
                );
                for (key, value) in &reply.headers {
                    head.push_str(&format!("{key}: {value}\r\n"));
                }
                head.push_str("\r\n");
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.flush().await;
                for chunk in &reply.chunks {
                    let _ = stream.write_all(chunk).await;
                    let _ = stream.flush().await;
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                let _ = stream.shutdown().await;
            });
        }
    });
    MockServer {
        base_url: format!("http://{addr}"),
        captured,
        handle,
    }
}

fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn captured(server: &MockServer) -> Vec<Captured> {
    server.captured.lock().unwrap().clone()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn public_endpoints_and_markets() {
    let server = start_mock(vec![
        json_reply(
            200,
            json!({"keys": [{
                "kid": "ex-rcpt-1",
                "purpose": "receipt",
                "pubkey_b64": "EfLXyQJvYLODv0KlrYUdOlXMBXRq92ppziKyrMbOhIk",
                "not_before_ms": 0,
                "not_after_ms": null,
                "revoked_at_ms": null,
                "compromised_at_ms": null,
                "status": "active"
            }]}),
        ),
        json_reply(
            200,
            json!({"keys": [{
                "kid": "ex-bid-1",
                "purpose": "bid",
                "pubkey_b64": "var8ow9VSpVNGo0xuO-OMwmzPAhIFOjgcn7cah_8VhM",
                "not_before_ms": 0,
                "not_after_ms": null,
                "revoked_at_ms": null,
                "compromised_at_ms": null,
                "status": "active"
            }]}),
        ),
        json_reply(
            200,
            json!([{
                "model_id": "deepseek-v4.1-flash-1214",
                "best_price_micro_usd_per_mtok": 0,
                "offer_count": 2,
                "affiliation_group_count": 1,
                "has_free": true
            }]),
        ),
    ])
    .await;

    let client = Client::anonymous_with_base_url(&server.base_url);
    let keys = client.public_keys().await.unwrap();
    assert_eq!(keys.len(), 1);
    assert_eq!(keys[0].kid, "ex-rcpt-1");
    assert_eq!(keys[0].purpose, "receipt");

    let well_known = client.well_known_keys().await.unwrap();
    assert_eq!(well_known[0].kid, "ex-bid-1");

    let markets = client.markets().await.unwrap();
    assert_eq!(markets.len(), 1);
    assert_eq!(markets[0].model_id, "deepseek-v4.1-flash-1214");
    assert_eq!(markets[0].best_price_micro_usd_per_mtok, Some(0));
    assert!(markets[0].has_free);

    let requests = captured(&server);
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[0].method, "GET");
    assert_eq!(requests[0].path, "/v1/exchange/public-keys");
    assert!(requests[0].header("authorization").is_none());
    assert_eq!(requests[1].path, "/v1/exchange/.well-known/keys.json");
    assert_eq!(requests[2].path, "/v1/exchange/markets");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn public_keys_falls_back_to_well_known_on_404() {
    let server = start_mock(vec![
        json_reply(
            404,
            json!({"error": {"code": "not_found", "message": "endpoint not found"}}),
        ),
        json_reply(
            200,
            json!({"keys": [{
                "kid": "ex-rcpt-1",
                "purpose": "receipt",
                "pubkey_b64": "EfLXyQJvYLODv0KlrYUdOlXMBXRq92ppziKyrMbOhIk",
                "not_before_ms": 0,
                "not_after_ms": null,
                "revoked_at_ms": null,
                "compromised_at_ms": null,
                "status": "active"
            }]}),
        ),
    ])
    .await;

    let client = Client::anonymous_with_base_url(&server.base_url);
    let keys = client.public_keys().await.unwrap();
    assert_eq!(keys.len(), 1);
    let requests = captured(&server);
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].path, "/v1/exchange/public-keys");
    assert_eq!(requests[1].path, "/v1/exchange/.well-known/keys.json");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn chat_completion_headers_body_and_meta() {
    let server = start_mock(vec![
        MockReply {
            status: 200,
            content_type: "application/json".to_owned(),
            headers: vec![
                ("X-CE-Job-Id".to_owned(), "job-123".to_owned()),
                ("X-CE-Ignored-Fields".to_owned(), "foo, bar".to_owned()),
            ],
            chunks: vec![serde_json::to_vec(&json!({
                "id": "chatcmpl-1",
                "object": "chat.completion",
                "created": 1,
                "model": "deepseek-v4.1-flash-1214",
                "choices": [{
                    "index": 0,
                    "message": {"role": "assistant", "content": "hola"},
                    "finish_reason": "stop"
                }],
                "usage": {"prompt_tokens": 3, "completion_tokens": 1}
            }))
            .unwrap()],
        },
        json_reply(
            200,
            json!({
                "id": "chatcmpl-2",
                "object": "chat.completion",
                "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}]
            }),
        ),
    ])
    .await;

    // Client-wide default: free_only = true; per-call options override/merge.
    let client = Client::with_base_url("test-key", &server.base_url)
        .with_default_options(RequestOptions::default().free_only(true));
    let request =
        ChatCompletionRequest::new("deepseek-v4.1-flash-1214", vec![ChatMessage::user("hi")])
            .max_tokens(16)
            .exchange(ExchangeOptions::default().conversation_id("conv-1"));

    let opts = RequestOptions::default()
        .pin_offer("offer-123")
        .tag("mytag")
        .idempotency_key("idem-1")
        .explain(true);
    let (meta, response) = client
        .chat_completion_with_meta(&request, Some(&opts))
        .await
        .unwrap();
    assert_eq!(meta.job_id.as_deref(), Some("job-123"));
    assert_eq!(meta.ignored_fields, vec!["foo", "bar"]);
    assert_eq!(
        response.choices[0].message.text(),
        Some("hola"),
        "assistant content"
    );

    let requests = captured(&server);
    let first = &requests[0];
    assert_eq!(first.method, "POST");
    assert_eq!(first.path, "/v1/chat/completions");
    assert_eq!(first.header("authorization"), Some("Bearer test-key"));
    assert_eq!(first.header("x-ce-pin-offer"), Some("offer-123"));
    assert_eq!(first.header("x-ce-free-only"), Some("true"));
    assert_eq!(first.header("x-ce-tag"), Some("mytag"));
    assert_eq!(first.header("idempotency-key"), Some("idem-1"));
    assert_eq!(first.header("x-ce-explain"), Some("true"));
    assert!(first
        .header("content-type")
        .is_some_and(|v| v.starts_with("application/json")));
    assert_eq!(first.header("accept"), Some("application/json"));
    let body = first.json();
    assert_eq!(body["model"], "deepseek-v4.1-flash-1214");
    assert_eq!(body["messages"][0]["role"], "user");
    assert_eq!(body["messages"][0]["content"], "hi");
    assert_eq!(body["max_tokens"], 16);
    assert_eq!(body["exchange"]["session"]["conversation_id"], "conv-1");
    assert!(body.get("stream").is_none());
    assert!(body.get("temperature").is_none());

    // Per-call override of a client default: free_only(false) must send "false".
    let response = client
        .chat_completion_with_meta(
            &request,
            Some(&RequestOptions::default().free_only(false).explain(false)),
        )
        .await
        .unwrap()
        .1;
    assert_eq!(response.choices[0].message.text(), Some("ok"));
    let second = &captured(&server)[1];
    assert_eq!(second.header("x-ce-free-only"), Some("false"));
    assert!(second.header("x-ce-explain").is_none());
    assert!(second.header("x-ce-pin-offer").is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn chat_completion_stream_parses_sse_chunks() {
    let server = start_mock(vec![sse_reply(
        &[
            "data: {\"id\":\"c1\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ho\"}}]}\n\n",
            "data: {\"id\":\"c1\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"la\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DO",
            "NE]\n\n",
        ],
        vec![("X-CE-Job-Id", "job-stream-1")],
    )])
    .await;

    let client = Client::with_base_url("test-key", &server.base_url);
    let request = ChatCompletionRequest::new("model-x", vec![ChatMessage::user("hi")]);
    let mut stream = client.chat_completion_stream(&request).await.unwrap();
    assert_eq!(stream.meta().job_id.as_deref(), Some("job-stream-1"));

    let mut events: Vec<SseEvent> = Vec::new();
    while let Some(event) = stream.next_event().await.unwrap() {
        events.push(event);
    }
    assert_eq!(events.len(), 3);
    assert!(!events[0].is_done());
    assert!(!events[1].is_done());
    assert!(events[2].is_done());

    let chunk0: ChatCompletionChunk = events[0].json().unwrap();
    let chunk1: ChatCompletionChunk = events[1].json().unwrap();
    assert_eq!(chunk0.choices[0].delta["content"], "ho");
    assert_eq!(chunk1.choices[0].delta["content"], "la");
    assert_eq!(chunk1.choices[0].finish_reason.as_deref(), Some("stop"));

    let requests = captured(&server);
    let first = &requests[0];
    assert_eq!(first.path, "/v1/chat/completions");
    assert_eq!(first.header("accept"), Some("text/event-stream"));
    assert!(first.header("x-ce-free-only").is_none());
    assert_eq!(first.json()["stream"], true);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn anthropic_messages_and_streaming() {
    let server = start_mock(vec![
        MockReply {
            status: 200,
            content_type: "application/json".to_owned(),
            headers: vec![("X-CE-Job-Id".to_owned(), "job-msg-1".to_owned())],
            chunks: vec![serde_json::to_vec(&json!({
                "id": "msg_1",
                "type": "message",
                "role": "assistant",
                "model": "deepseek-v4.1-flash-1214",
                "content": [
                    {"type": "thinking", "thinking": "..."},
                    {"type": "text", "text": "Hola mundo"}
                ],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 5, "output_tokens": 2}
            }))
            .unwrap()],
        },
        sse_reply(
            &[
                "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_2\"}}\n\n",
                "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Ho\"}}\n\n",
                "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
            ],
            vec![("X-CE-Job-Id", "job-msg-2")],
        ),
    ])
    .await;

    let client = Client::with_base_url("test-key", &server.base_url);
    let request = MessagesRequest::new(
        "deepseek-v4.1-flash-1214",
        64,
        vec![AnthropicMessage::user("hola")],
    )
    .system("You are terse.")
    .exchange(ExchangeOptions::default().free_only(true));

    let (meta, response) = client
        .messages_with_meta(&request, Some(&RequestOptions::default().free_only(true)))
        .await
        .unwrap();
    assert_eq!(meta.job_id.as_deref(), Some("job-msg-1"));
    assert_eq!(response.text(), "Hola mundo");
    assert_eq!(response.stop_reason.as_deref(), Some("end_turn"));

    let first = &captured(&server)[0];
    assert_eq!(first.method, "POST");
    assert_eq!(first.path, "/v1/messages");
    assert_eq!(first.header("authorization"), Some("Bearer test-key"));
    assert_eq!(
        first.header("anthropic-version"),
        Some(DEFAULT_ANTHROPIC_VERSION)
    );
    assert_eq!(first.header("x-ce-free-only"), Some("true"));
    let body = first.json();
    assert_eq!(body["model"], "deepseek-v4.1-flash-1214");
    assert_eq!(body["max_tokens"], 64);
    assert_eq!(body["messages"][0]["role"], "user");
    assert_eq!(body["messages"][0]["content"], "hola");
    assert_eq!(body["system"], "You are terse.");
    assert_eq!(body["exchange"]["session"]["free_only"], true);
    assert!(body.get("stream").is_none());

    // Streaming with per-call options: custom anthropic-version and free_only=false.
    let opts = RequestOptions::default()
        .anthropic_version("2024-01-01")
        .anthropic_beta("tools-2025-01-01")
        .free_only(false);
    let mut stream = client
        .messages_stream_with(&request, Some(&opts))
        .await
        .unwrap();
    assert_eq!(stream.meta().job_id.as_deref(), Some("job-msg-2"));
    let mut events = Vec::new();
    while let Some(event) = stream.next_event().await.unwrap() {
        events.push(event);
    }
    assert_eq!(events.len(), 3);
    assert_eq!(events[0].event.as_deref(), Some("message_start"));
    assert_eq!(events[1].event.as_deref(), Some("content_block_delta"));
    assert_eq!(events[1].data_json().unwrap()["delta"]["text"], "Ho");
    assert_eq!(events[2].event.as_deref(), Some("message_stop"));

    let second = &captured(&server)[1];
    assert_eq!(second.path, "/v1/messages");
    assert_eq!(second.header("accept"), Some("text/event-stream"));
    assert_eq!(second.header("anthropic-version"), Some("2024-01-01"));
    assert_eq!(second.header("anthropic-beta"), Some("tools-2025-01-01"));
    assert_eq!(second.header("x-ce-free-only"), Some("false"));
    assert_eq!(second.json()["stream"], true);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn api_errors_are_mapped() {
    let server = start_mock(vec![
        json_reply(
            401,
            json!({"error": {"code": "invalid_key", "message": "bad key"}}),
        ),
        text_reply(429, "slow down"),
        json_reply(
            503,
            json!({"error": {"code": "no_offer", "message": "no eligible offer"}}),
        ),
    ])
    .await;

    let client = Client::with_base_url("test-key", &server.base_url);
    let request = ChatCompletionRequest::new("model-x", vec![ChatMessage::user("hi")]);

    let error = client.chat_completion(&request).await.unwrap_err();
    match error {
        Error::Api {
            status,
            code,
            message,
            body,
        } => {
            assert_eq!(status, 401);
            assert_eq!(code.as_deref(), Some("invalid_key"));
            assert_eq!(message, "bad key");
            assert!(body.contains("invalid_key"));
        }
        other => panic!("unexpected error: {other:?}"),
    }

    let error = client.chat_completion(&request).await.unwrap_err();
    match error {
        Error::Api {
            status,
            code,
            message,
            ..
        } => {
            assert_eq!(status, 429);
            assert_eq!(code, None);
            assert_eq!(message, "slow down");
        }
        other => panic!("unexpected error: {other:?}"),
    }

    let error = client
        .chat_completion_stream(&request)
        .await
        .err()
        .expect("503 should fail");
    match error {
        Error::Api { status, code, .. } => {
            assert_eq!(status, 503);
            assert_eq!(code.as_deref(), Some("no_offer"));
        }
        other => panic!("unexpected error: {other:?}"),
    }
}

/// Hits the real production endpoints; run explicitly with
/// `cargo test --all-features --test client live_public_endpoints -- --ignored`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "network test against https://exchange.malibu.tech"]
async fn live_public_endpoints() {
    let client = Client::anonymous();
    let keys = client.public_keys().await.unwrap();
    assert!(!keys.is_empty(), "expected live verification keys");
    assert!(keys.iter().all(|key| !key.kid.is_empty()));
    let markets = client.markets().await.unwrap();
    assert!(!markets.is_empty(), "expected live markets");
    assert!(markets.iter().any(|market| market.has_free));
}
