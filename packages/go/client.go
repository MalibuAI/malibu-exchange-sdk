package malibuexchange

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	// DefaultBaseURL is the production Malibu Exchange API root.
	DefaultBaseURL = "https://exchange.malibu.tech"
	// DefaultAnthropicVersion is the default anthropic-version header sent to
	// POST /v1/messages.
	DefaultAnthropicVersion = "2023-06-01"
)

// APIError is a non-2xx HTTP response from the exchange API.
type APIError struct {
	StatusCode int
	APICode    string
	Message    string
	Body       string
}

func (e *APIError) Error() string {
	return fmt.Sprintf("API error %d: %s", e.StatusCode, e.Message)
}

func apiErrorFromResponse(status int, body []byte) *APIError {
	message := strings.TrimSpace(string(body))
	if message == "" {
		message = fmt.Sprintf("HTTP %d", status)
	}
	apiCode := ""
	var parsed struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal(body, &parsed) == nil {
		if parsed.Error.Code != "" {
			apiCode = parsed.Error.Code
		}
		if parsed.Error.Message != "" {
			message = parsed.Error.Message
		}
	}
	return &APIError{StatusCode: status, APICode: apiCode, Message: message, Body: string(body)}
}

// RequestOptions are the optional X-CE-* headers sent with inference calls.
type RequestOptions struct {
	// PinOffer sets X-CE-Pin-Offer to pin the request to one offer id.
	PinOffer string
	// FreeOnly sets X-CE-Free-Only; nil omits the header, a pointer sends "true" or "false".
	FreeOnly *bool
	// Tag sets X-CE-Tag (max 64 chars).
	Tag string
	// IdempotencyKey sets Idempotency-Key.
	IdempotencyKey string
	// AnthropicVersion overrides anthropic-version on POST /v1/messages.
	AnthropicVersion string
	// AnthropicBeta sets anthropic-beta on POST /v1/messages.
	AnthropicBeta string
}

// MarketSummary is one entry of GET /v1/exchange/markets (OpenAPI MarketSummary).
type MarketSummary struct {
	ModelID                  string  `json:"model_id"`
	BestPriceMicroUSDPerMTok *uint64 `json:"best_price_micro_usd_per_mtok,omitempty"`
	OfferCount               uint64  `json:"offer_count"`
	AffiliationGroupCount    *uint64 `json:"affiliation_group_count,omitempty"`
	HasFree                  bool    `json:"has_free"`
}

// ToolFunctionCall is a tool call's function name and JSON arguments.
type ToolFunctionCall struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// ToolCall is one tool call in a chat completion message or delta.
type ToolCall struct {
	ID       string           `json:"id"`
	Type     string           `json:"type"`
	Function ToolFunctionCall `json:"function"`
}

// ChatMessage is one OpenAI-compatible chat message.
type ChatMessage struct {
	Role    string         `json:"role"`
	Content any            `json:"content"`
	Extra   map[string]any `json:"-"`
}

func mergeExtra(base []byte, extra map[string]any) ([]byte, error) {
	if len(extra) == 0 {
		return base, nil
	}
	var merged map[string]any
	if err := json.Unmarshal(base, &merged); err != nil {
		return nil, err
	}
	for key, value := range extra {
		if _, exists := merged[key]; !exists {
			merged[key] = value
		}
	}
	return json.Marshal(merged)
}

// MarshalJSON merges Extra fields (name, tool_calls, ...) into the message.
func (m ChatMessage) MarshalJSON() ([]byte, error) {
	type alias struct {
		Role    string `json:"role"`
		Content any    `json:"content"`
	}
	base, err := json.Marshal(alias{Role: m.Role, Content: m.Content})
	if err != nil {
		return nil, err
	}
	return mergeExtra(base, m.Extra)
}

// ChatCompletionRequest is the request body for POST /v1/chat/completions.
type ChatCompletionRequest struct {
	Model               string         `json:"model"`
	Messages            []ChatMessage  `json:"messages"`
	Stream              bool           `json:"stream,omitempty"`
	MaxTokens           int64          `json:"max_tokens,omitempty"`
	MaxCompletionTokens int64          `json:"max_completion_tokens,omitempty"`
	Exchange            map[string]any `json:"exchange,omitempty"`
	// Extra holds additional documented request fields (tools, tool_choice,
	// temperature, response_format, ...).
	Extra map[string]any `json:"-"`
}

// MarshalJSON merges Extra fields into the request object.
func (r ChatCompletionRequest) MarshalJSON() ([]byte, error) {
	type alias struct {
		Model               string         `json:"model"`
		Messages            []ChatMessage  `json:"messages"`
		Stream              bool           `json:"stream,omitempty"`
		MaxTokens           int64          `json:"max_tokens,omitempty"`
		MaxCompletionTokens int64          `json:"max_completion_tokens,omitempty"`
		Exchange            map[string]any `json:"exchange,omitempty"`
	}
	base, err := json.Marshal(alias{
		Model:               r.Model,
		Messages:            r.Messages,
		Stream:              r.Stream,
		MaxTokens:           r.MaxTokens,
		MaxCompletionTokens: r.MaxCompletionTokens,
		Exchange:            r.Exchange,
	})
	if err != nil {
		return nil, err
	}
	return mergeExtra(base, r.Extra)
}

// ChatResponseMessage is the message of a chat completion choice.
type ChatResponseMessage struct {
	Role             string     `json:"role"`
	Content          any        `json:"content,omitempty"`
	ReasoningContent *string    `json:"reasoning_content,omitempty"`
	ToolCalls        []ToolCall `json:"tool_calls,omitempty"`
}

// ChatChoice is one non-streaming chat completion choice.
type ChatChoice struct {
	Index        int                 `json:"index"`
	Message      ChatResponseMessage `json:"message"`
	FinishReason *string             `json:"finish_reason"`
}

// ChatCompletionResponse is the non-streaming chat/completions response.
type ChatCompletionResponse struct {
	ID      string         `json:"id"`
	Object  string         `json:"object"`
	Created int64          `json:"created"`
	Model   string         `json:"model"`
	Choices []ChatChoice   `json:"choices"`
	Usage   map[string]any `json:"usage,omitempty"`
}

// AnthropicMessage is one Anthropic-style message.
type AnthropicMessage struct {
	Role    string         `json:"role"`
	Content any            `json:"content"`
	Extra   map[string]any `json:"-"`
}

// MarshalJSON merges Extra fields into the message.
func (m AnthropicMessage) MarshalJSON() ([]byte, error) {
	type alias struct {
		Role    string `json:"role"`
		Content any    `json:"content"`
	}
	base, err := json.Marshal(alias{Role: m.Role, Content: m.Content})
	if err != nil {
		return nil, err
	}
	return mergeExtra(base, m.Extra)
}

// MessagesRequest is the request body for POST /v1/messages (Anthropic-compatible).
type MessagesRequest struct {
	Model         string             `json:"model"`
	MaxTokens     int64              `json:"max_tokens"`
	Messages      []AnthropicMessage `json:"messages"`
	Stream        bool               `json:"stream,omitempty"`
	System        any                `json:"system,omitempty"`
	Tools         []any              `json:"tools,omitempty"`
	ToolChoice    any                `json:"tool_choice,omitempty"`
	Thinking      any                `json:"thinking,omitempty"`
	CacheControl  any                `json:"cache_control,omitempty"`
	Temperature   *float64           `json:"temperature,omitempty"`
	TopP          *float64           `json:"top_p,omitempty"`
	TopK          *int64             `json:"top_k,omitempty"`
	StopSequences []string           `json:"stop_sequences,omitempty"`
	Exchange      map[string]any     `json:"exchange,omitempty"`
	// Extra holds additional documented request fields.
	Extra map[string]any `json:"-"`
}

// MarshalJSON merges Extra fields into the request object.
func (r MessagesRequest) MarshalJSON() ([]byte, error) {
	type alias struct {
		Model         string             `json:"model"`
		MaxTokens     int64              `json:"max_tokens"`
		Messages      []AnthropicMessage `json:"messages"`
		Stream        bool               `json:"stream,omitempty"`
		System        any                `json:"system,omitempty"`
		Tools         []any              `json:"tools,omitempty"`
		ToolChoice    any                `json:"tool_choice,omitempty"`
		Thinking      any                `json:"thinking,omitempty"`
		CacheControl  any                `json:"cache_control,omitempty"`
		Temperature   *float64           `json:"temperature,omitempty"`
		TopP          *float64           `json:"top_p,omitempty"`
		TopK          *int64             `json:"top_k,omitempty"`
		StopSequences []string           `json:"stop_sequences,omitempty"`
		Exchange      map[string]any     `json:"exchange,omitempty"`
	}
	base, err := json.Marshal(alias{
		Model:         r.Model,
		MaxTokens:     r.MaxTokens,
		Messages:      r.Messages,
		Stream:        r.Stream,
		System:        r.System,
		Tools:         r.Tools,
		ToolChoice:    r.ToolChoice,
		Thinking:      r.Thinking,
		CacheControl:  r.CacheControl,
		Temperature:   r.Temperature,
		TopP:          r.TopP,
		TopK:          r.TopK,
		StopSequences: r.StopSequences,
		Exchange:      r.Exchange,
	})
	if err != nil {
		return nil, err
	}
	return mergeExtra(base, r.Extra)
}

// AnthropicUsage is the usage block of a Messages response.
type AnthropicUsage struct {
	InputTokens              *uint64 `json:"input_tokens,omitempty"`
	OutputTokens             *uint64 `json:"output_tokens,omitempty"`
	CacheReadInputTokens     *uint64 `json:"cache_read_input_tokens,omitempty"`
	CacheCreationInputTokens *uint64 `json:"cache_creation_input_tokens,omitempty"`
}

// AnthropicMessagesResponse is the non-streaming POST /v1/messages response.
type AnthropicMessagesResponse struct {
	ID           string           `json:"id"`
	Type         string           `json:"type"`
	Role         string           `json:"role"`
	Model        string           `json:"model,omitempty"`
	Content      []map[string]any `json:"content"`
	StopReason   *string          `json:"stop_reason"`
	StopSequence *string          `json:"stop_sequence"`
	Usage        AnthropicUsage   `json:"usage"`
}

// Client is a minimal stdlib-only HTTP client for the Malibu Exchange API.
type Client struct {
	// BaseURL is the API root (defaults to DefaultBaseURL).
	BaseURL string
	// APIKey is sent as Authorization: Bearer when non-empty.
	APIKey string
	// HTTPClient overrides the HTTP client (defaults to a 120s-timeout client).
	HTTPClient *http.Client
	// AnthropicVersion overrides the default anthropic-version header.
	AnthropicVersion string
}

// NewClient creates a client with the production base URL.
func NewClient(apiKey string) *Client {
	return &Client{
		BaseURL:          DefaultBaseURL,
		APIKey:           apiKey,
		HTTPClient:       &http.Client{Timeout: 120 * time.Second},
		AnthropicVersion: DefaultAnthropicVersion,
	}
}

func (c *Client) baseURL() string {
	base := strings.TrimRight(c.BaseURL, "/")
	if base == "" {
		base = DefaultBaseURL
	}
	return base
}

func (c *Client) doJSON(ctx context.Context, method, path string, body []byte, opts *RequestOptions, anthropic bool, out any) error {
	if ctx == nil {
		ctx = context.Background()
	}
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.baseURL()+path, reader)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	if method == http.MethodPost {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.APIKey)
	}
	if opts != nil {
		if opts.PinOffer != "" {
			req.Header.Set("X-CE-Pin-Offer", opts.PinOffer)
		}
		if opts.FreeOnly != nil {
			req.Header.Set("X-CE-Free-Only", strconv.FormatBool(*opts.FreeOnly))
		}
		if opts.Tag != "" {
			req.Header.Set("X-CE-Tag", opts.Tag)
		}
		if opts.IdempotencyKey != "" {
			req.Header.Set("Idempotency-Key", opts.IdempotencyKey)
		}
	}
	if anthropic {
		version := c.AnthropicVersion
		if version == "" {
			version = DefaultAnthropicVersion
		}
		if opts != nil && opts.AnthropicVersion != "" {
			version = opts.AnthropicVersion
		}
		req.Header.Set("anthropic-version", version)
		if opts != nil && opts.AnthropicBeta != "" {
			req.Header.Set("anthropic-beta", opts.AnthropicBeta)
		}
	}
	httpClient := c.HTTPClient
	if httpClient == nil {
		httpClient = http.DefaultClient
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		return apiErrorFromResponse(resp.StatusCode, data)
	}
	if out != nil {
		if err := json.Unmarshal(data, out); err != nil {
			return fmt.Errorf("decode %s response: %w", path, err)
		}
	}
	return nil
}

// WellKnownKeys calls GET /v1/exchange/.well-known/keys.json.
func (c *Client) WellKnownKeys(ctx context.Context) ([]PublicKeyEntry, error) {
	var doc struct {
		Keys json.RawMessage `json:"keys"`
	}
	if err := c.doJSON(ctx, http.MethodGet, "/v1/exchange/.well-known/keys.json", nil, nil, false, &doc); err != nil {
		return nil, err
	}
	if len(doc.Keys) == 0 {
		return nil, newError(CodeJSON, `well-known keys response is missing "keys"`)
	}
	var entries []PublicKeyEntry
	if err := json.Unmarshal(doc.Keys, &entries); err != nil {
		return nil, newError(CodeJSON, "invalid well-known keys response: "+err.Error())
	}
	ring, err := NewKeyRing(entries)
	if err != nil {
		return nil, err
	}
	return ring.Entries(), nil
}

// KeyRing fetches the live key ring and returns it as a KeyRing.
func (c *Client) KeyRing(ctx context.Context) (*KeyRing, error) {
	entries, err := c.WellKnownKeys(ctx)
	if err != nil {
		return nil, err
	}
	return NewKeyRing(entries)
}

// Markets calls GET /v1/exchange/markets.
func (c *Client) Markets(ctx context.Context) ([]MarketSummary, error) {
	var markets []MarketSummary
	if err := c.doJSON(ctx, http.MethodGet, "/v1/exchange/markets", nil, nil, false, &markets); err != nil {
		return nil, err
	}
	return markets, nil
}

// ChatCompletion calls POST /v1/chat/completions (non-streaming).
func (c *Client) ChatCompletion(ctx context.Context, request ChatCompletionRequest, opts *RequestOptions) (*ChatCompletionResponse, error) {
	body, err := json.Marshal(request)
	if err != nil {
		return nil, fmt.Errorf("encode chat completion request: %w", err)
	}
	var out ChatCompletionResponse
	if err := c.doJSON(ctx, http.MethodPost, "/v1/chat/completions", body, opts, false, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// Messages calls POST /v1/messages (Anthropic-compatible, non-streaming).
func (c *Client) Messages(ctx context.Context, request MessagesRequest, opts *RequestOptions) (*AnthropicMessagesResponse, error) {
	body, err := json.Marshal(request)
	if err != nil {
		return nil, fmt.Errorf("encode messages request: %w", err)
	}
	var out AnthropicMessagesResponse
	if err := c.doJSON(ctx, http.MethodPost, "/v1/messages", body, opts, true, &out); err != nil {
		return nil, err
	}
	return &out, nil
}
