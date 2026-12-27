"""HTTP client for the Malibu Exchange API (stdlib :mod:`urllib`)."""

from __future__ import annotations

import codecs
import http.client
import json
import urllib.error
import urllib.request
from typing import Any, Iterator, Mapping, cast

from .errors import ApiError, MalibuError
from .keys import KeyRing, PublicKeyEntry
from .sse import SseDecoder, SseEvent
from .types import (
    AnthropicMessagesResponse,
    AnthropicStreamEvent,
    ChatCompletionChunk,
    ChatCompletionRequest,
    ChatCompletionResponse,
    MarketSummary,
    MessagesRequest,
    RequestOptions,
    ResponseMeta,
)

DEFAULT_BASE_URL = "https://exchange.malibu.tech"
DEFAULT_ANTHROPIC_VERSION = "2023-06-01"


def _merge_options(base: RequestOptions, call: RequestOptions | None) -> RequestOptions:
    if call is None:
        return RequestOptions(**base.__dict__)
    return RequestOptions(
        pin_offer=call.pin_offer if call.pin_offer is not None else base.pin_offer,
        free_only=call.free_only if call.free_only is not None else base.free_only,
        tag=call.tag if call.tag is not None else base.tag,
        idempotency_key=(
            call.idempotency_key if call.idempotency_key is not None else base.idempotency_key
        ),
        payment=call.payment if call.payment is not None else base.payment,
        explain=call.explain if call.explain is not None else base.explain,
        anthropic_version=(
            call.anthropic_version if call.anthropic_version is not None else base.anthropic_version
        ),
        anthropic_beta=(
            call.anthropic_beta if call.anthropic_beta is not None else base.anthropic_beta
        ),
    )


def _build_headers(
    api_key: str | None,
    options: RequestOptions,
    anthropic: bool,
    accept: str,
    has_body: bool,
) -> dict[str, str]:
    headers: dict[str, str] = {"Accept": accept}
    if has_body:
        headers["Content-Type"] = "application/json"
    if api_key is not None:
        headers["Authorization"] = f"Bearer {api_key}"
    if options.pin_offer is not None:
        headers["X-CE-Pin-Offer"] = options.pin_offer
    if options.free_only is not None:
        headers["X-CE-Free-Only"] = "true" if options.free_only else "false"
    if options.tag is not None:
        headers["X-CE-Tag"] = options.tag
    if options.idempotency_key is not None:
        headers["Idempotency-Key"] = options.idempotency_key
    if options.payment is not None:
        headers["X-PAYMENT"] = options.payment
    if options.explain is True:
        headers["X-CE-Explain"] = "true"
    if anthropic:
        headers["anthropic-version"] = options.anthropic_version or DEFAULT_ANTHROPIC_VERSION
        if options.anthropic_beta is not None:
            headers["anthropic-beta"] = options.anthropic_beta
    return headers


def _response_meta(headers: Any) -> ResponseMeta:
    def get(name: str) -> str | None:
        value = headers.get(name)
        return value if isinstance(value, str) else None

    ignored_raw = get("x-ce-ignored-fields")
    ignored = (
        [part.strip() for part in ignored_raw.split(",") if part.strip()]
        if ignored_raw is not None
        else []
    )
    return ResponseMeta(
        job_id=get("x-ce-job-id"),
        buyer_limit_nanos=get("x-ce-buyer-limit-nanos"),
        effective_max_tokens=get("x-ce-effective-max-tokens"),
        remaining_balance_nanos=get("x-ce-remaining-balance-nanos"),
        ignored_fields=ignored,
    )


def _api_error(status: int, raw_body: str) -> ApiError:
    api_code: str | None = None
    message = raw_body.strip() or f"HTTP {status}"
    try:
        parsed = json.loads(raw_body)
    except (json.JSONDecodeError, ValueError):
        parsed = None
    if isinstance(parsed, dict) and isinstance(parsed.get("error"), dict):
        error_obj = parsed["error"]
        code = error_obj.get("code")
        error_text = error_obj.get("message")
        if isinstance(code, str):
            api_code = code
        if isinstance(error_text, str) and error_text:
            message = error_text
    return ApiError(status, message, api_code=api_code, body=raw_body)


class SseStream:
    """Streaming SSE response returned by ``chat_completion_stream``/``messages_stream``."""

    def __init__(self, response: http.client.HTTPResponse, meta: ResponseMeta) -> None:
        self._response = response
        self.meta = meta
        self._closed = False

    def events(self) -> Iterator[SseEvent]:
        decoder = SseDecoder()
        utf8 = codecs.getincrementaldecoder("utf-8")()
        try:
            while True:
                try:
                    line = self._response.readline()
                except (OSError, http.client.HTTPException) as exc:
                    raise MalibuError("http", f"stream read failed: {exc}") from exc
                if not line:
                    break
                for event in decoder.push(utf8.decode(line, final=False)):
                    yield event
            for event in decoder.push(utf8.decode(b"", final=True)):
                yield event
            for event in decoder.finish():
                yield event
        finally:
            self.close()

    def chat_chunks(self) -> Iterator[ChatCompletionChunk]:
        raw_events = self.events()
        try:
            for event in raw_events:
                data = event.data.strip()
                if data == "[DONE]":
                    return
                if not data:
                    continue
                try:
                    parsed = json.loads(data)
                except json.JSONDecodeError as exc:
                    raise MalibuError("json", f"invalid SSE chunk JSON: {exc}") from exc
                if not isinstance(parsed, dict):
                    raise MalibuError("json", "SSE chat chunk must be a JSON object")
                yield cast(ChatCompletionChunk, parsed)
        finally:
            raw_events.close()

    def message_events(self) -> Iterator[AnthropicStreamEvent]:
        raw_events = self.events()
        try:
            for event in raw_events:
                data = event.data.strip()
                if data == "[DONE]":
                    return
                if not data:
                    continue
                parsed: Any = data
                try:
                    parsed = json.loads(data)
                except json.JSONDecodeError:
                    pass
                yield AnthropicStreamEvent(event=event.event, data=parsed)
        finally:
            raw_events.close()

    def close(self) -> None:
        if not self._closed:
            self._closed = True
            try:
                self._response.close()
            except Exception:  # pragma: no cover - defensive close
                pass

    def __enter__(self) -> "SseStream":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()


class Client:
    """Synchronous typed client for the Malibu Exchange HTTP API."""

    def __init__(
        self,
        api_key: str | None = None,
        *,
        base_url: str = DEFAULT_BASE_URL,
        default_options: RequestOptions | None = None,
        timeout: float = 60.0,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.default_options = default_options or RequestOptions()
        self.timeout = timeout

    @classmethod
    def anonymous(
        cls,
        *,
        base_url: str = DEFAULT_BASE_URL,
        default_options: RequestOptions | None = None,
        timeout: float = 60.0,
    ) -> "Client":
        """Unauthenticated client (enough for markets and key endpoints)."""
        return cls(base_url=base_url, default_options=default_options, timeout=timeout)

    def _open(
        self,
        method: str,
        path: str,
        body: Any = None,
        options: RequestOptions | None = None,
        *,
        anthropic: bool = False,
        accept: str = "application/json",
    ) -> tuple[http.client.HTTPResponse, ResponseMeta]:
        merged = _merge_options(self.default_options, options)
        headers = _build_headers(
            self.api_key, merged, anthropic, accept, has_body=body is not None
        )
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
        request = urllib.request.Request(
            self.base_url + path, data=data, headers=headers, method=method
        )
        try:
            response = urllib.request.urlopen(request, timeout=self.timeout)
        except urllib.error.HTTPError as exc:
            try:
                raw_body = exc.read().decode("utf-8", errors="replace")
            finally:
                exc.close()
            raise _api_error(exc.code, raw_body) from None
        except (urllib.error.URLError, OSError, http.client.HTTPException) as exc:
            raise MalibuError("http", f"request failed: {exc}") from exc
        return cast(http.client.HTTPResponse, response), _response_meta(response.headers)

    @staticmethod
    def _decode_json(response: http.client.HTTPResponse, what: str) -> Any:
        try:
            raw = response.read()
        except (OSError, http.client.HTTPException) as exc:
            raise MalibuError("http", f"failed to read {what} response: {exc}") from exc
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise MalibuError("http", f"failed to decode {what} response: {exc}") from exc
        try:
            return json.loads(text)
        except json.JSONDecodeError as exc:
            raise MalibuError("http", f"failed to decode {what} response JSON: {exc}") from exc

    @staticmethod
    def _decode_object(response: http.client.HTTPResponse, what: str) -> dict[str, Any]:
        body = Client._decode_json(response, what)
        if not isinstance(body, dict):
            raise MalibuError("http", f"{what} response must be a JSON object")
        return body

    @staticmethod
    def _decode_keys(body: Any) -> list[PublicKeyEntry]:
        if not isinstance(body, dict) or not isinstance(body.get("keys"), list):
            raise MalibuError("http", 'expected a {"keys": [...]} key document')
        return list(KeyRing(body["keys"]).entries)

    def public_keys(self) -> list[PublicKeyEntry]:
        """``GET /v1/exchange/public-keys`` with fallback to ``.well-known/keys.json`` on 404."""
        try:
            response, _ = self._open("GET", "/v1/exchange/public-keys")
        except ApiError as exc:
            if exc.status == 404:
                return self.well_known_keys()
            raise
        with response:
            body = self._decode_json(response, "public-keys")
        return self._decode_keys(body)

    def well_known_keys(self) -> list[PublicKeyEntry]:
        """``GET /v1/exchange/.well-known/keys.json``: active and historical keys."""
        response, _ = self._open("GET", "/v1/exchange/.well-known/keys.json")
        with response:
            body = self._decode_json(response, "well-known keys")
        return self._decode_keys(body)

    def key_ring(self) -> KeyRing:
        """Fetch the live key document and return a :class:`KeyRing`."""
        return KeyRing(self.public_keys())

    def markets(self) -> list[MarketSummary]:
        """``GET /v1/exchange/markets``: public model summaries."""
        response, _ = self._open("GET", "/v1/exchange/markets")
        with response:
            body = self._decode_json(response, "markets")
        if not isinstance(body, list):
            raise MalibuError("http", "markets response must be a JSON array")
        return cast(list[MarketSummary], body)

    def chat_completion(
        self, request: Mapping[str, Any], options: RequestOptions | None = None
    ) -> ChatCompletionResponse:
        """``POST /v1/chat/completions`` (non-streaming)."""
        return self.chat_completion_with_meta(request, options)[1]

    def chat_completion_with_meta(
        self, request: Mapping[str, Any], options: RequestOptions | None = None
    ) -> tuple[ResponseMeta, ChatCompletionResponse]:
        """``POST /v1/chat/completions`` (non-streaming), with ``X-CE-*`` metadata."""
        response, meta = self._open("POST", "/v1/chat/completions", request, options)
        with response:
            body = self._decode_object(response, "chat completion")
        return meta, cast(ChatCompletionResponse, body)

    def chat_completion_stream(
        self, request: Mapping[str, Any], options: RequestOptions | None = None
    ) -> tuple[ResponseMeta, SseStream]:
        """``POST /v1/chat/completions`` with ``stream: true``.

        Iterate ``stream.chat_chunks()`` for parsed chunks until ``[DONE]``/EOF.
        """
        streaming = dict(request)
        streaming["stream"] = True
        response, meta = self._open(
            "POST",
            "/v1/chat/completions",
            streaming,
            options,
            accept="text/event-stream",
        )
        return meta, SseStream(response, meta)

    def messages(
        self, request: Mapping[str, Any], options: RequestOptions | None = None
    ) -> AnthropicMessagesResponse:
        """``POST /v1/messages`` (Anthropic-compatible, non-streaming)."""
        return self.messages_with_meta(request, options)[1]

    def messages_with_meta(
        self, request: Mapping[str, Any], options: RequestOptions | None = None
    ) -> tuple[ResponseMeta, AnthropicMessagesResponse]:
        """``POST /v1/messages`` (non-streaming), with ``X-CE-*`` metadata."""
        response, meta = self._open(
            "POST", "/v1/messages", request, options, anthropic=True
        )
        with response:
            body = self._decode_object(response, "messages")
        return meta, cast(AnthropicMessagesResponse, body)

    def messages_stream(
        self, request: Mapping[str, Any], options: RequestOptions | None = None
    ) -> tuple[ResponseMeta, SseStream]:
        """``POST /v1/messages`` with ``stream: true``; iterate ``stream.message_events()``."""
        streaming = dict(request)
        streaming["stream"] = True
        response, meta = self._open(
            "POST",
            "/v1/messages",
            streaming,
            options,
            anthropic=True,
            accept="text/event-stream",
        )
        return meta, SseStream(response, meta)


__all__ = [
    "Client",
    "DEFAULT_ANTHROPIC_VERSION",
    "DEFAULT_BASE_URL",
    "SseStream",
]
