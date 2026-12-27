//! Wire types for the public API and the inference endpoints.
//!
//! These types are plain serde models and are available without the `client`
//! feature so callers can use them with any HTTP stack.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::keys::PublicKeyEntry;

/// `GET /v1/exchange/.well-known/keys.json` / `/v1/exchange/public-keys` body.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PublicKeysResponse {
    /// Public verification keys.
    pub keys: Vec<PublicKeyEntry>,
}

/// One entry of `GET /v1/exchange/markets` (OpenAPI `MarketSummary`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MarketSummary {
    /// Model id.
    pub model_id: String,
    /// Best input price in micro-USD per million tokens, when priced.
    #[serde(default)]
    pub best_price_micro_usd_per_mtok: Option<u64>,
    /// Number of live offers.
    pub offer_count: u64,
    /// Number of distinct affiliation groups.
    #[serde(default)]
    pub affiliation_group_count: Option<u64>,
    /// Whether a free offer is available.
    pub has_free: bool,
}

/// Per-session options inside `exchange.session` (OpenAPI `ExchangeRequestOptions`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct SessionOptions {
    /// Conversation id for cache affinity.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    /// Only $0 promo offers may serve the request.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub free_only: Option<bool>,
    /// Ask the exchange to include a receipt in the stream.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_receipt_in_stream: Option<bool>,
}

/// Top-level `exchange` request object.
///
/// The documented `session` field is typed; any other documented options
/// (`candidates`, `rank`, `limits`, `privacy`, `cache`) pass through `extra`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct ExchangeOptions {
    /// Session options.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<SessionOptions>,
    /// Other `exchange` options passed through verbatim.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl ExchangeOptions {
    /// Request free-only serving via `exchange.session.free_only`.
    pub fn free_only(mut self, free_only: bool) -> Self {
        self.session
            .get_or_insert_with(SessionOptions::default)
            .free_only = Some(free_only);
        self
    }

    /// Set `exchange.session.conversation_id`.
    pub fn conversation_id(mut self, id: impl Into<String>) -> Self {
        self.session
            .get_or_insert_with(SessionOptions::default)
            .conversation_id = Some(id.into());
        self
    }
}

/// One chat message (OpenAI-compatible shape with extra fields preserved).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ChatMessage {
    /// `system`, `user`, `assistant`, `tool`...
    pub role: String,
    /// Message content: a string or an array of content parts.
    pub content: Value,
    /// Extra message fields (name, tool_calls, tool_call_id, cache_control...).
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl ChatMessage {
    /// Build a message from a role and any string-like content.
    pub fn new(role: impl Into<String>, content: impl Into<Value>) -> Self {
        Self {
            role: role.into(),
            content: content.into(),
            extra: Map::new(),
        }
    }

    /// `user` message.
    pub fn user(content: impl Into<Value>) -> Self {
        Self::new("user", content)
    }

    /// `system` message.
    pub fn system(content: impl Into<Value>) -> Self {
        Self::new("system", content)
    }

    /// `assistant` message.
    pub fn assistant(content: impl Into<Value>) -> Self {
        Self::new("assistant", content)
    }
}

/// Request body for `POST /v1/chat/completions`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct ChatCompletionRequest {
    /// Model id.
    pub model: String,
    /// Conversation messages.
    pub messages: Vec<ChatMessage>,
    /// Request an SSE stream.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream: Option<bool>,
    /// Output token cap.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u64>,
    /// OpenAI-style output token cap.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_completion_tokens: Option<u64>,
    /// Exchange-specific options.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exchange: Option<ExchangeOptions>,
    /// Other OpenAI-compatible fields (tools, temperature, response_format...).
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl ChatCompletionRequest {
    /// Create a request for `model` and `messages`.
    pub fn new(model: impl Into<String>, messages: Vec<ChatMessage>) -> Self {
        Self {
            model: model.into(),
            messages,
            ..Self::default()
        }
    }

    /// Set `stream`.
    pub fn stream(mut self, stream: bool) -> Self {
        self.stream = Some(stream);
        self
    }

    /// Set `max_tokens`.
    pub fn max_tokens(mut self, max_tokens: u64) -> Self {
        self.max_tokens = Some(max_tokens);
        self
    }

    /// Set `max_completion_tokens`.
    pub fn max_completion_tokens(mut self, max_tokens: u64) -> Self {
        self.max_completion_tokens = Some(max_tokens);
        self
    }

    /// Set `exchange`.
    pub fn exchange(mut self, exchange: ExchangeOptions) -> Self {
        self.exchange = Some(exchange);
        self
    }

    /// Add an arbitrary top-level field.
    pub fn extra(mut self, key: impl Into<String>, value: impl Into<Value>) -> Self {
        self.extra.insert(key.into(), value.into());
        self
    }
}

/// Non-streaming `chat/completions` response.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ChatCompletionResponse {
    /// Response id.
    #[serde(default)]
    pub id: String,
    /// Object type (normally `chat.completion`).
    #[serde(default)]
    pub object: String,
    /// Creation timestamp.
    #[serde(default)]
    pub created: u64,
    /// Model id.
    #[serde(default)]
    pub model: String,
    /// Choices.
    #[serde(default)]
    pub choices: Vec<ChatChoice>,
    /// Usage counters, when present.
    #[serde(default)]
    pub usage: Option<Value>,
    /// Extra response fields.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// One choice of a `chat/completions` response.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ChatChoice {
    /// Choice index.
    #[serde(default)]
    pub index: u64,
    /// Assistant message.
    pub message: ChatResponseMessage,
    /// Finish reason.
    #[serde(default)]
    pub finish_reason: Option<String>,
    /// Extra fields.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// Assistant message inside a non-streaming chat response.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ChatResponseMessage {
    /// Role.
    #[serde(default)]
    pub role: String,
    /// Text content (null when the model only emitted tool calls).
    #[serde(default)]
    pub content: Option<Value>,
    /// Reasoning/thinking text when the provider exposes it.
    #[serde(default)]
    pub reasoning_content: Option<String>,
    /// Tool calls.
    #[serde(default)]
    pub tool_calls: Option<Value>,
    /// Extra fields.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl ChatResponseMessage {
    /// Text content when it is a JSON string.
    pub fn text(&self) -> Option<&str> {
        self.content.as_ref().and_then(Value::as_str)
    }
}

/// One streaming `chat.completion.chunk` SSE payload.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ChatCompletionChunk {
    /// Response id.
    #[serde(default)]
    pub id: String,
    /// Object type (normally `chat.completion.chunk`).
    #[serde(default)]
    pub object: String,
    /// Creation timestamp.
    #[serde(default)]
    pub created: u64,
    /// Model id.
    #[serde(default)]
    pub model: String,
    /// Choices.
    #[serde(default)]
    pub choices: Vec<ChatChunkChoice>,
    /// Usage counters, when present.
    #[serde(default)]
    pub usage: Option<Value>,
    /// Extra fields.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// One choice of a streaming chat chunk.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ChatChunkChoice {
    /// Choice index.
    #[serde(default)]
    pub index: u64,
    /// Incremental delta object.
    #[serde(default)]
    pub delta: Value,
    /// Finish reason when the stream ends.
    #[serde(default)]
    pub finish_reason: Option<String>,
    /// Extra fields.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// One Anthropic-style message.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AnthropicMessage {
    /// `user` or `assistant`.
    pub role: String,
    /// Content: a string or an array of content blocks.
    pub content: Value,
    /// Extra message fields.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl AnthropicMessage {
    /// Create a message.
    pub fn new(role: impl Into<String>, content: impl Into<Value>) -> Self {
        Self {
            role: role.into(),
            content: content.into(),
            extra: Map::new(),
        }
    }

    /// `user` message.
    pub fn user(content: impl Into<Value>) -> Self {
        Self::new("user", content)
    }

    /// `assistant` message.
    pub fn assistant(content: impl Into<Value>) -> Self {
        Self::new("assistant", content)
    }
}

/// Request body for `POST /v1/messages` (Anthropic-compatible Messages API).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MessagesRequest {
    /// Model id.
    pub model: String,
    /// Required output token cap.
    pub max_tokens: u64,
    /// Conversation messages.
    pub messages: Vec<AnthropicMessage>,
    /// Request an SSE stream.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream: Option<bool>,
    /// System prompt (string or content blocks).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system: Option<Value>,
    /// Tool definitions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tools: Option<Value>,
    /// Tool choice.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_choice: Option<Value>,
    /// Thinking configuration.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<Value>,
    /// Temperature.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    /// Top-p.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_p: Option<f64>,
    /// Top-k.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_k: Option<u64>,
    /// Stop sequences.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_sequences: Option<Vec<String>>,
    /// Exchange-specific options.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exchange: Option<ExchangeOptions>,
    /// Other Anthropic-compatible fields (cache_control, metadata, output_config...).
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl MessagesRequest {
    /// Create a request for `model`, `max_tokens` and `messages`.
    pub fn new(model: impl Into<String>, max_tokens: u64, messages: Vec<AnthropicMessage>) -> Self {
        Self {
            model: model.into(),
            max_tokens,
            messages,
            stream: None,
            system: None,
            tools: None,
            tool_choice: None,
            thinking: None,
            temperature: None,
            top_p: None,
            top_k: None,
            stop_sequences: None,
            exchange: None,
            extra: Map::new(),
        }
    }

    /// Set `stream`.
    pub fn stream(mut self, stream: bool) -> Self {
        self.stream = Some(stream);
        self
    }

    /// Set `system`.
    pub fn system(mut self, system: impl Into<Value>) -> Self {
        self.system = Some(system.into());
        self
    }

    /// Set `exchange`.
    pub fn exchange(mut self, exchange: ExchangeOptions) -> Self {
        self.exchange = Some(exchange);
        self
    }

    /// Add an arbitrary top-level field.
    pub fn extra(mut self, key: impl Into<String>, value: impl Into<Value>) -> Self {
        self.extra.insert(key.into(), value.into());
        self
    }
}

/// Non-streaming `POST /v1/messages` response (OpenAPI `AnthropicMessagesResponse`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AnthropicMessagesResponse {
    /// Message id.
    pub id: String,
    /// Object type (normally `message`).
    #[serde(rename = "type")]
    pub message_type: String,
    /// Role (normally `assistant`).
    pub role: String,
    /// Model id, when present.
    #[serde(default)]
    pub model: Option<String>,
    /// Content blocks.
    #[serde(default)]
    pub content: Vec<Value>,
    /// Stop reason.
    #[serde(default)]
    pub stop_reason: Option<String>,
    /// Stop sequence.
    #[serde(default)]
    pub stop_sequence: Option<String>,
    /// Usage object.
    #[serde(default)]
    pub usage: Value,
    /// Extra fields.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl AnthropicMessagesResponse {
    /// Concatenate all `{"type":"text","text":"..."}` blocks.
    pub fn text(&self) -> String {
        let mut out = String::new();
        for block in &self.content {
            if block.get("type").and_then(Value::as_str) == Some("text") {
                if let Some(text) = block.get("text").and_then(Value::as_str) {
                    out.push_str(text);
                }
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn chat_request_serializes_optional_fields_and_extra() {
        let req =
            ChatCompletionRequest::new("deepseek-v4.1-flash-1214", vec![ChatMessage::user("hi")])
                .max_tokens(32)
                .exchange(ExchangeOptions::default().free_only(true))
                .extra("temperature", 0.5);
        let value = serde_json::to_value(&req).unwrap();
        assert_eq!(value["model"], "deepseek-v4.1-flash-1214");
        assert_eq!(value["messages"][0]["role"], "user");
        assert_eq!(value["messages"][0]["content"], "hi");
        assert_eq!(value["max_tokens"], 32);
        assert_eq!(value["exchange"]["session"]["free_only"], true);
        assert!(value.get("stream").is_none());
        assert_eq!(value["temperature"], 0.5);
    }

    #[test]
    fn anthropic_text_joins_text_blocks() {
        let response: AnthropicMessagesResponse = serde_json::from_value(json!({
            "id": "msg_1",
            "type": "message",
            "role": "assistant",
            "content": [
                {"type": "thinking", "thinking": "hmm"},
                {"type": "text", "text": "Hello "},
                {"type": "text", "text": "world"}
            ],
            "usage": {"input_tokens": 3, "output_tokens": 2}
        }))
        .unwrap();
        assert_eq!(response.text(), "Hello world");
        assert_eq!(response.stop_reason, None);
    }
}
