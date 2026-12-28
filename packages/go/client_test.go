package malibuexchange

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
)

type recordedRequest struct {
	method string
	uri    string
	header http.Header
	body   []byte
}

func TestClient(t *testing.T) {
	key := newTestKey(t, "ex-k1", "receipt")
	var mu sync.Mutex
	var requests []recordedRequest

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		requests = append(requests, recordedRequest{r.Method, r.URL.RequestURI(), r.Header.Clone(), body})
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/exchange/.well-known/keys.json":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"keys": []PublicKeyEntry{{
					Kid:       "ex-k1",
					Purpose:   "receipt",
					PubkeyB64: EncodeUnpadded(key.pub),
				}},
			})
		case "/v1/exchange/markets":
			fmt.Fprint(w, `[{"model_id":"m1","offer_count":2,"has_free":true,"best_price_micro_usd_per_mtok":0}]`)
		case "/v1/chat/completions":
			var req map[string]any
			_ = json.Unmarshal(body, &req)
			if req["model"] == "err" {
				w.WriteHeader(http.StatusBadRequest)
				fmt.Fprint(w, `{"error":{"code":"bad_model","message":"model not found"}}`)
				return
			}
			fmt.Fprint(w, `{"id":"c1","object":"chat.completion","created":1,"model":"m1","choices":[{"index":0,"message":{"role":"assistant","content":"hi"},"finish_reason":"stop"}]}`)
		case "/v1/messages":
			fmt.Fprint(w, `{"id":"msg_1","type":"message","role":"assistant","model":"m1","content":[{"type":"text","text":"hello"}],"stop_reason":"end_turn","stop_sequence":null,"usage":{"input_tokens":3,"output_tokens":2}}`)
		default:
			w.WriteHeader(http.StatusNotFound)
			fmt.Fprint(w, `{"error":{"message":"not found"}}`)
		}
	})
	server := httptest.NewServer(handler)
	defer server.Close()

	ctx := context.Background()
	client := NewClient("test-key")
	client.BaseURL = server.URL + "/"

	// WellKnownKeys and KeyRing.
	keys, err := client.WellKnownKeys(ctx)
	if err != nil {
		t.Fatalf("WellKnownKeys: %v", err)
	}
	if len(keys) != 1 || keys[0].Kid != "ex-k1" {
		t.Fatalf("unexpected keys: %+v", keys)
	}
	ring, err := client.KeyRing(ctx)
	if err != nil {
		t.Fatalf("KeyRing: %v", err)
	}
	if ring.Entries()[0].Kid != "ex-k1" {
		t.Fatalf("unexpected ring kid")
	}

	// Markets.
	markets, err := client.Markets(ctx)
	if err != nil {
		t.Fatalf("Markets: %v", err)
	}
	if len(markets) != 1 || markets[0].ModelID != "m1" || markets[0].OfferCount != 2 || !markets[0].HasFree {
		t.Fatalf("unexpected markets: %+v", markets)
	}
	if markets[0].BestPriceMicroUSDPerMTok == nil || *markets[0].BestPriceMicroUSDPerMTok != 0 || markets[0].AffiliationGroupCount != nil {
		t.Fatalf("unexpected market price fields: %+v", markets[0])
	}

	// Chat completion with pin/free-only headers and Extra fields.
	chat, err := client.ChatCompletion(ctx, ChatCompletionRequest{
		Model:     "m1",
		Messages:  []ChatMessage{{Role: "user", Content: "ping"}},
		MaxTokens: 16,
		Extra:     map[string]any{"temperature": 0.2},
	}, &RequestOptions{
		PinOffer:       "offer-1",
		FreeOnly:       boolPtr(true),
		Tag:            "tag-1",
		IdempotencyKey: "idem-1",
	})
	if err != nil {
		t.Fatalf("ChatCompletion: %v", err)
	}
	if chat.ID != "c1" || len(chat.Choices) != 1 || chat.Choices[0].Message.Content != "hi" {
		t.Fatalf("unexpected chat response: %+v", chat)
	}
	last := lastRequest(t, &mu, &requests)
	if last.method != http.MethodPost || last.uri != "/v1/chat/completions" {
		t.Fatalf("chat request = %s %s", last.method, last.uri)
	}
	assertHeader(t, last.header, "Authorization", "Bearer test-key")
	assertHeader(t, last.header, "Content-Type", "application/json")
	assertHeader(t, last.header, "X-CE-Pin-Offer", "offer-1")
	assertHeader(t, last.header, "X-CE-Free-Only", "true")
	assertHeader(t, last.header, "X-CE-Tag", "tag-1")
	assertHeader(t, last.header, "Idempotency-Key", "idem-1")
	if got := last.header.Get("anthropic-version"); got != "" {
		t.Fatalf("chat request must not send anthropic-version, got %q", got)
	}
	var chatBody map[string]any
	if err := json.Unmarshal(last.body, &chatBody); err != nil {
		t.Fatalf("decode chat request body: %v", err)
	}
	if chatBody["model"] != "m1" || chatBody["max_tokens"] != float64(16) || chatBody["temperature"] != 0.2 {
		t.Fatalf("unexpected chat request body: %s", last.body)
	}

	// Messages with X-CE-Free-Only: false, pin offer and default anthropic-version.
	msg, err := client.Messages(ctx, MessagesRequest{
		Model:     "m1",
		MaxTokens: 64,
		Messages:  []AnthropicMessage{{Role: "user", Content: "hi"}},
		System:    "be brief",
	}, &RequestOptions{
		PinOffer:      "offer-2",
		FreeOnly:      boolPtr(false),
		AnthropicBeta: "beta-1",
	})
	if err != nil {
		t.Fatalf("Messages: %v", err)
	}
	if msg.ID != "msg_1" || msg.Type != "message" || msg.Role != "assistant" || msg.Usage.InputTokens == nil || *msg.Usage.InputTokens != 3 || msg.Usage.OutputTokens == nil || *msg.Usage.OutputTokens != 2 {
		t.Fatalf("unexpected messages response: %+v", msg)
	}
	if len(msg.Content) != 1 || msg.Content[0]["text"] != "hello" {
		t.Fatalf("unexpected messages content: %+v", msg.Content)
	}
	last = lastRequest(t, &mu, &requests)
	if last.method != http.MethodPost || last.uri != "/v1/messages" {
		t.Fatalf("messages request = %s %s", last.method, last.uri)
	}
	assertHeader(t, last.header, "Authorization", "Bearer test-key")
	assertHeader(t, last.header, "X-CE-Pin-Offer", "offer-2")
	assertHeader(t, last.header, "X-CE-Free-Only", "false")
	assertHeader(t, last.header, "anthropic-version", DefaultAnthropicVersion)
	assertHeader(t, last.header, "anthropic-beta", "beta-1")
	var msgBody map[string]any
	if err := json.Unmarshal(last.body, &msgBody); err != nil {
		t.Fatalf("decode messages body: %v", err)
	}
	if msgBody["model"] != "m1" || msgBody["max_tokens"] != float64(64) || msgBody["system"] != "be brief" {
		t.Fatalf("unexpected messages body: %s", last.body)
	}

	// Custom anthropic-version.
	if _, err := client.Messages(ctx, MessagesRequest{
		Model:     "m1",
		MaxTokens: 8,
		Messages:  []AnthropicMessage{{Role: "user", Content: "hi"}},
	}, &RequestOptions{AnthropicVersion: "2024-01-01"}); err != nil {
		t.Fatalf("Messages custom version: %v", err)
	}
	last = lastRequest(t, &mu, &requests)
	assertHeader(t, last.header, "anthropic-version", "2024-01-01")

	// API error decoding (and nil options send no X-CE-* headers).
	_, err = client.ChatCompletion(ctx, ChatCompletionRequest{
		Model:    "err",
		Messages: []ChatMessage{{Role: "user", Content: "x"}},
	}, nil)
	var apiErr *APIError
	if !errors.As(err, &apiErr) {
		t.Fatalf("expected *APIError, got %v", err)
	}
	if apiErr.StatusCode != 400 || apiErr.APICode != "bad_model" || apiErr.Message != "model not found" {
		t.Fatalf("unexpected APIError: %+v", apiErr)
	}
	if apiErr.Body == "" {
		t.Fatalf("expected raw error body")
	}
	last = lastRequest(t, &mu, &requests)
	if got := last.header.Get("X-CE-Free-Only"); got != "" {
		t.Fatalf("nil options must not send X-CE-Free-Only, got %q", got)
	}
	if got := last.header.Get("X-CE-Pin-Offer"); got != "" {
		t.Fatalf("nil options must not send X-CE-Pin-Offer, got %q", got)
	}

	// Anonymous client sends no Authorization header.
	anonymous := NewClient("")
	anonymous.BaseURL = server.URL
	if _, err := anonymous.Markets(ctx); err != nil {
		t.Fatalf("anonymous Markets: %v", err)
	}
	last = lastRequest(t, &mu, &requests)
	if got := last.header.Get("Authorization"); got != "" {
		t.Fatalf("anonymous request sent Authorization %q", got)
	}

	if got := NewClient("k").BaseURL; got != DefaultBaseURL {
		t.Fatalf("default base URL = %q", got)
	}
}

func lastRequest(t *testing.T, mu *sync.Mutex, requests *[]recordedRequest) recordedRequest {
	t.Helper()
	mu.Lock()
	defer mu.Unlock()
	if len(*requests) == 0 {
		t.Fatalf("no HTTP requests recorded")
	}
	return (*requests)[len(*requests)-1]
}

func assertHeader(t *testing.T, header http.Header, name, want string) {
	t.Helper()
	if got := header.Get(name); got != want {
		t.Fatalf("header %s = %q, want %q", name, got, want)
	}
}
