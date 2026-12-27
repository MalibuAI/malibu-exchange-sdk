"""Client tests against a local mock HTTP server (no external credentials)."""

from __future__ import annotations

import json
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Optional

sys.path.insert(0, str(Path(__file__).resolve().parent))

from _support import load_vectors

from malibu_exchange import (
    ApiError,
    Client,
    MalibuError,
    RequestOptions,
    SseDecoder,
    verify_receipt_bundle,
)

SAMPLE_CHAT = {
    "id": "chatcmpl-1",
    "object": "chat.completion",
    "created": 1766202000,
    "model": "example-model-v1",
    "choices": [
        {"index": 0, "message": {"role": "assistant", "content": "OK"}, "finish_reason": "stop"}
    ],
    "usage": {"prompt_tokens": 5, "completion_tokens": 1, "total_tokens": 6},
}


class MockServer:
    """Threaded local HTTP server with a pluggable responder."""

    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        self.responder: Callable[[dict[str, Any], Any], None] = lambda record, handler: handler.send_json(
            404, {"error": {"message": "no responder"}}
        )
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def _handle(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b""
                body: Any = None
                if raw:
                    try:
                        body = json.loads(raw.decode("utf-8"))
                    except json.JSONDecodeError:
                        body = raw.decode("utf-8", errors="replace")
                headers = {key.lower(): value for key, value in self.headers.items()}
                record = {"method": self.command, "path": self.path, "headers": headers, "body": body}
                outer.requests.append(record)
                outer.responder(record, self)

            do_GET = _handle
            do_POST = _handle

            def send_json(
                self, status: int, payload: Any, headers: Optional[dict[str, str]] = None
            ) -> None:
                raw = json.dumps(payload).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                for key, value in (headers or {}).items():
                    self.send_header(key, value)
                self.end_headers()
                self.wfile.write(raw)
                self.wfile.flush()

            def send_text(self, status: int, text: str) -> None:
                raw = text.encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "text/plain")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
                self.wfile.flush()

            def send_sse(
                self,
                parts: list[bytes | str],
                headers: Optional[dict[str, str]] = None,
            ) -> None:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                for key, value in (headers or {}).items():
                    self.send_header(key, value)
                self.end_headers()
                for part in parts:
                    data = part if isinstance(part, bytes) else part.encode("utf-8")
                    self.wfile.write(data)
                    self.wfile.flush()

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self) -> str:
        host, port = self.httpd.server_address[:2]
        return f"http://{host}:{port}"

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)


class ClientTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.vectors = load_vectors()

    def setUp(self) -> None:
        self.server = MockServer()

    def tearDown(self) -> None:
        self.server.close()

    def test_public_keys_falls_back_to_well_known_and_builds_key_ring(self) -> None:
        exchange_kid = self.vectors["keys"]["exchange_kid"]

        def responder(record: dict[str, Any], handler: Any) -> None:
            if record["path"] == "/v1/exchange/public-keys":
                handler.send_json(404, {"error": {"code": "not_found", "message": "no such route"}})
                return
            if record["path"] == "/v1/exchange/.well-known/keys.json":
                handler.send_json(
                    200,
                    {
                        "keys": [
                            {
                                "kid": exchange_kid,
                                "purpose": "both",
                                "pubkey_b64": self.vectors["keys"]["exchange_pub_b64"],
                                "not_before_ms": 0,
                                "not_after_ms": None,
                                "revoked_at_ms": None,
                                "compromised_at_ms": None,
                                "status": "active",
                            }
                        ]
                    },
                )
                return
            handler.send_json(500, {"error": {"message": "unexpected path"}})

        self.server.responder = responder
        client = Client.anonymous(base_url=self.server.url)
        keys = client.public_keys()
        self.assertEqual(len(keys), 1)
        self.assertEqual(keys[0].kid, exchange_kid)
        self.assertEqual(
            [record["path"] for record in self.server.requests],
            ["/v1/exchange/public-keys", "/v1/exchange/.well-known/keys.json"],
        )
        ring = client.key_ring()
        sample = next(rc for rc in self.vectors["receipts"] if rc["name"] == "vector1_settled")
        verified = verify_receipt_bundle(ring, sample, 0)
        self.assertEqual(verified.core["offer_id"], "acme-gpu:example-model-v1-spot")

    def test_public_keys_uses_direct_endpoint_when_available(self) -> None:
        self.server.responder = lambda record, handler: handler.send_json(
            200,
            {
                "keys": [
                    {
                        "kid": "live-1",
                        "purpose": "receipt",
                        "pubkey_b64": self.vectors["keys"]["exchange_pub_b64"],
                        "status": "active",
                    }
                ]
            },
        )
        client = Client.anonymous(base_url=self.server.url)
        keys = client.public_keys()
        self.assertEqual(keys[0].kid, "live-1")
        self.assertEqual(len(self.server.requests), 1)

    def test_markets_returns_summaries(self) -> None:
        def responder(record: dict[str, Any], handler: Any) -> None:
            self.assertEqual(record["path"], "/v1/exchange/markets")
            handler.send_json(
                200,
                [
                    {
                        "model_id": "example-model-v1",
                        "best_price_micro_usd_per_mtok": 40000,
                        "offer_count": 2,
                        "has_free": True,
                    }
                ],
            )

        self.server.responder = responder
        client = Client.anonymous(base_url=self.server.url)
        markets = client.markets()
        self.assertEqual(len(markets), 1)
        self.assertEqual(markets[0]["model_id"], "example-model-v1")
        self.assertTrue(markets[0]["has_free"])

    def test_chat_completion_headers_body_and_metadata(self) -> None:
        def responder(record: dict[str, Any], handler: Any) -> None:
            self.assertEqual(record["method"], "POST")
            self.assertEqual(record["path"], "/v1/chat/completions")
            handler.send_json(
                200,
                SAMPLE_CHAT,
                {
                    "X-CE-Job-Id": "job-123",
                    "X-CE-Buyer-Limit-Nanos": "5000000000",
                    "X-CE-Effective-Max-Tokens": "16",
                    "X-CE-Remaining-Balance-Nanos": "4999997617",
                    "X-CE-Ignored-Fields": "temperature, foo",
                },
            )

        self.server.responder = responder
        client = Client(
            "test-key-123",
            base_url=self.server.url + "/",
            default_options=RequestOptions(free_only=True, tag="py-sdk"),
        )
        request = {
            "model": "example-model-v1",
            "messages": [{"role": "user", "content": "Hello"}],
            "max_tokens": 16,
            "exchange": {"session": {"free_only": True}},
        }
        options = RequestOptions(
            pin_offer="offer-abc", free_only=False, idempotency_key="idem-1", explain=True
        )
        meta, body = client.chat_completion_with_meta(request, options)

        self.assertEqual(body["choices"][0]["message"]["content"], "OK")
        self.assertEqual(body["usage"]["total_tokens"], 6)
        self.assertEqual(meta.job_id, "job-123")
        self.assertEqual(meta.buyer_limit_nanos, "5000000000")
        self.assertEqual(meta.effective_max_tokens, "16")
        self.assertEqual(meta.remaining_balance_nanos, "4999997617")
        self.assertEqual(meta.ignored_fields, ["temperature", "foo"])

        sent = self.server.requests[0]
        self.assertEqual(sent["headers"]["authorization"], "Bearer test-key-123")
        self.assertEqual(sent["headers"]["x-ce-pin-offer"], "offer-abc")
        self.assertEqual(sent["headers"]["x-ce-free-only"], "false")
        self.assertEqual(sent["headers"]["x-ce-tag"], "py-sdk")
        self.assertEqual(sent["headers"]["idempotency-key"], "idem-1")
        self.assertEqual(sent["headers"]["x-ce-explain"], "true")
        self.assertEqual(sent["headers"]["accept"], "application/json")
        self.assertEqual(sent["headers"]["content-type"], "application/json")
        self.assertEqual(sent["body"], request)

    def test_default_free_only_is_sent_as_true(self) -> None:
        self.server.responder = lambda record, handler: handler.send_json(200, SAMPLE_CHAT)
        client = Client("k", base_url=self.server.url, default_options=RequestOptions(free_only=True))
        body = client.chat_completion({"model": "m", "messages": [{"role": "user", "content": "hi"}]})
        self.assertEqual(body["id"], "chatcmpl-1")
        sent = self.server.requests[0]
        self.assertEqual(sent["headers"]["x-ce-free-only"], "true")
        self.assertNotIn("x-ce-pin-offer", sent["headers"])

    def test_messages_headers_and_response(self) -> None:
        def responder(record: dict[str, Any], handler: Any) -> None:
            self.assertEqual(record["method"], "POST")
            self.assertEqual(record["path"], "/v1/messages")
            handler.send_json(
                200,
                {
                    "id": "msg_1",
                    "type": "message",
                    "role": "assistant",
                    "model": "example-model-v1",
                    "content": [{"type": "text", "text": "OK"}],
                    "stop_reason": "end_turn",
                    "usage": {"input_tokens": 9, "output_tokens": 2},
                },
                {"X-CE-Job-Id": "job-msg-1"},
            )

        self.server.responder = responder
        client = Client("test-key-456", base_url=self.server.url)
        request = {
            "model": "example-model-v1",
            "max_tokens": 32,
            "messages": [{"role": "user", "content": "Say OK"}],
        }
        meta, body = client.messages_with_meta(
            request,
            RequestOptions(
                free_only=True,
                pin_offer="offer-xyz",
                anthropic_beta="prompt-caching-2024-07-31",
            ),
        )
        self.assertEqual(meta.job_id, "job-msg-1")
        self.assertEqual(body["type"], "message")
        self.assertEqual(body["content"][0]["text"], "OK")
        self.assertEqual(body["usage"]["output_tokens"], 2)

        sent = self.server.requests[0]
        self.assertEqual(sent["headers"]["authorization"], "Bearer test-key-456")
        self.assertEqual(sent["headers"]["anthropic-version"], "2023-06-01")
        self.assertEqual(sent["headers"]["anthropic-beta"], "prompt-caching-2024-07-31")
        self.assertEqual(sent["headers"]["x-ce-free-only"], "true")
        self.assertEqual(sent["headers"]["x-ce-pin-offer"], "offer-xyz")
        self.assertEqual(sent["body"], request)

    def test_chat_completion_stream_parses_split_sse_chunks(self) -> None:
        chunk1 = {
            "id": "chatcmpl-s",
            "object": "chat.completion.chunk",
            "created": 1,
            "model": "m",
            "choices": [{"index": 0, "delta": {"role": "assistant", "content": ""}, "finish_reason": None}],
        }
        chunk2 = {
            "id": "chatcmpl-s",
            "object": "chat.completion.chunk",
            "created": 1,
            "model": "m",
            "choices": [{"index": 0, "delta": {"content": "Hel"}, "finish_reason": None}],
        }
        chunk3 = {
            "id": "chatcmpl-s",
            "object": "chat.completion.chunk",
            "created": 1,
            "model": "m",
            "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6},
        }
        sse = (
            f"data: {json.dumps(chunk1)}\n\n"
            ": keep-alive\n\n"
            f"data: {json.dumps(chunk2)}\n\n"
            f"data: {json.dumps(chunk3)}\n\n"
            "data: [DONE]\n\n"
        ).encode("utf-8")
        parts = [sse[:17], sse[17:73], sse[73:]]

        def responder(record: dict[str, Any], handler: Any) -> None:
            self.assertTrue(record["body"]["stream"])
            self.assertEqual(record["headers"]["accept"], "text/event-stream")
            handler.send_sse(parts, {"X-CE-Job-Id": "job-stream"})

        self.server.responder = responder
        client = Client("k", base_url=self.server.url)
        meta, stream = client.chat_completion_stream(
            {
                "model": "m",
                "messages": [{"role": "user", "content": "hi"}],
                "max_tokens": 8,
            }
        )
        self.assertEqual(meta.job_id, "job-stream")
        with stream:
            received = list(stream.chat_chunks())
        self.assertEqual([chunk["id"] for chunk in received], ["chatcmpl-s"] * 3)
        self.assertEqual(received[1]["choices"][0]["delta"]["content"], "Hel")
        self.assertEqual(received[2]["choices"][0]["finish_reason"], "stop")
        self.assertEqual(received[2]["usage"]["completion_tokens"], 2)

    def test_messages_stream_yields_named_events(self) -> None:
        events = [
            ("message_start", {"type": "message_start", "message": {"id": "msg_s", "role": "assistant"}}),
            ("content_block_delta", {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "OK"}}),
            ("message_stop", {"type": "message_stop"}),
        ]
        sse = "".join(f"event: {name}\ndata: {json.dumps(data)}\n\n" for name, data in events)

        def responder(record: dict[str, Any], handler: Any) -> None:
            self.assertTrue(record["body"]["stream"])
            self.assertEqual(record["headers"]["anthropic-version"], "2023-06-01")
            handler.send_sse([sse])

        self.server.responder = responder
        client = Client("k", base_url=self.server.url)
        _, stream = client.messages_stream(
            {"model": "m", "max_tokens": 16, "messages": [{"role": "user", "content": "hi"}]}
        )
        with stream:
            received = list(stream.message_events())
        self.assertEqual([event.event for event in received], ["message_start", "content_block_delta", "message_stop"])
        self.assertEqual(received[0].data["type"], "message_start")
        self.assertEqual(received[1].data["delta"]["text"], "OK")

    def test_api_errors_map_to_api_error(self) -> None:
        def responder(record: dict[str, Any], handler: Any) -> None:
            if record["path"] == "/v1/chat/completions":
                if record["headers"]["authorization"] == "Bearer bad-json":
                    handler.send_text(502, "upstream unavailable")
                    return
                handler.send_json(
                    429,
                    {"error": {"code": "free_tier_exhausted", "message": "daily free quota exhausted"}},
                )
                return
            handler.send_json(404, {"error": {"message": "not found"}})

        self.server.responder = responder
        client = Client("k", base_url=self.server.url)
        with self.assertRaises(ApiError) as ctx:
            client.chat_completion({"model": "m", "messages": [{"role": "user", "content": "hi"}]})
        error = ctx.exception
        self.assertIsInstance(error, MalibuError)
        self.assertEqual(error.code, "api")
        self.assertEqual(error.status, 429)
        self.assertEqual(error.api_code, "free_tier_exhausted")
        self.assertIn("daily free quota exhausted", str(error))
        self.assertIn("free_tier_exhausted", error.body)

        plain = Client("bad-json", base_url=self.server.url)
        with self.assertRaises(ApiError) as ctx2:
            plain.chat_completion({"model": "m", "messages": [{"role": "user", "content": "hi"}]})
        self.assertEqual(ctx2.exception.status, 502)
        self.assertIsNone(ctx2.exception.api_code)
        self.assertIn("upstream unavailable", str(ctx2.exception))

    def test_transport_failure_surfaces_http_error(self) -> None:
        client = Client("k", base_url="http://127.0.0.1:1", timeout=2)
        with self.assertRaises(MalibuError) as ctx:
            client.markets()
        self.assertEqual(ctx.exception.code, "http")
        self.assertIn("request failed", str(ctx.exception))

    def test_sse_decoder_edge_cases(self) -> None:
        decoder = SseDecoder()
        events = decoder.push(": ping\r\n\r\ndata: line1\r\ndata: line2\r\nid: 7\r\n\r\n")
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0].data, "line1\nline2")
        self.assertEqual(events[0].id, "7")
        self.assertIsNone(events[0].event)
        # An event name without data lines is not dispatched.
        self.assertEqual(decoder.push("event: ping\n\n"), [])
        # Event type applies to the next event; trailing CR waits for more input.
        self.assertEqual(decoder.push("event: delta\r"), [])
        self.assertEqual(decoder.push("\n"), [])
        flushed = decoder.push("data: tail\r\n\r\n")
        self.assertEqual(len(flushed), 1)
        self.assertEqual(flushed[0].data, "tail")
        self.assertEqual(flushed[0].event, "delta")
        self.assertEqual(flushed[0].id, "7")
        self.assertEqual(decoder.push("data: unterminated"), [])
        final = decoder.finish()
        self.assertEqual(len(final), 1)
        self.assertEqual(final[0].data, "unterminated")
        self.assertEqual(final[0].id, "7")


if __name__ == "__main__":
    unittest.main()
