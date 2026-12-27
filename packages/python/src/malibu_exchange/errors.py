"""Errors raised by the SDK and the offline verifier."""

from __future__ import annotations



class MalibuError(Exception):
    """Base error with a machine-readable ``code`` attribute."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class ApiError(MalibuError):
    """Non-2xx HTTP response from the exchange API."""

    def __init__(
        self,
        status: int,
        message: str,
        *,
        api_code: str | None = None,
        body: str = "",
    ) -> None:
        super().__init__("api", f"API error {status}: {message}")
        self.status = status
        self.api_code = api_code
        self.body = body


__all__ = ["ApiError", "MalibuError"]
