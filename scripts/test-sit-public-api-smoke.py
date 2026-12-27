#!/usr/bin/env python3
"""Offline safety and contract regression tests; never call live SIT."""
import contextlib
import io
import json
import runpy
import sys
import unittest
from http.client import IncompleteRead
from pathlib import Path
from unittest.mock import patch

smoke = runpy.run_path(str(Path(__file__).with_name("sit-public-api-smoke.py")))
error = smoke["SmokeError"]
path = "/products/11111111-1111-4111-8111-111111111111"
entry = {"id": path.rsplit("/", 1)[-1], "title": "Synthetic test product"}
request_id = "22222222-2222-4222-8222-222222222222"
generic = {
    "statusCode": 404, "message": "Product not available", "path": path,
    "timestamp": "2026-01-01T00:00:00.000Z", "reference": request_id,
}


class Reply(io.BytesIO):
    def __init__(self, raw, status=200, url=None, content_type="application/json"):
        super().__init__(raw)
        self.status = status
        self.url = url or smoke["SIT_ORIGIN"] + path
        self.headers = {"Content-Type": content_type}

    def getcode(self):
        return self.status

    def geturl(self):
        return self.url


class MockOpener:
    def __init__(self, reply):
        self.reply = reply
        self.requests = []

    def open(self, request, timeout):
        self.requests.append((request, timeout))
        return self.reply


class SmokeSafetyTests(unittest.TestCase):
    def test_get_only_no_credentials_or_body(self):
        opener = MockOpener(Reply(b'{"ok":true}'))
        self.assertEqual(smoke["get_json"](opener, path, request_id), (200, {"ok": True}))
        request, timeout = opener.requests[0]
        self.assertEqual(request.full_url, smoke["SIT_ORIGIN"] + path)
        self.assertEqual(request.get_method(), "GET")
        self.assertIsNone(request.data)
        self.assertEqual({key.lower() for key, _ in request.header_items()}, {"accept", "cache-control", "x-request-id"}
        )
        self.assertEqual(request.get_header("X-request-id"), request_id)
        self.assertEqual(timeout, 15)

    def test_redirect_handler_rejects_and_unexpected_final_url_fails(self):
        self.assertIsNone(smoke["RejectRedirects"]().redirect_request(None, None, 302, "", {}, "https://example.invalid"))
        for reply in (Reply(b"{}", status=302), Reply(b"{}", url="https://example.invalid")):
            with self.subTest(reply=reply):
                with self.assertRaises(error):
                    smoke["get_json"](MockOpener(reply), path)

    def test_malformed_response_rejected(self):
        for raw in (b"{", b'{"status":NaN}', b'{"status":1,"status":2}', b'\xff'):
            with self.subTest(raw=raw), self.assertRaises(error):
                smoke["get_json"](MockOpener(Reply(raw)), path)

    def test_unsafe_response_type_or_size_rejected(self):
        for reply in (Reply(b"{}", content_type="text/html"), Reply(b"x" * (smoke["MAX_JSON_BYTES"] + 1))):
            with self.subTest(reply=reply), self.assertRaises(error):
                smoke["get_json"](MockOpener(reply), path)

    def test_read_failure_is_sanitized(self):
        class BrokenReply(Reply):
            def read(self, *_):
                raise IncompleteRead(b"test-only@example.invalid")
        with self.assertRaisesRegex(error, "^Network response failed$"):
            smoke["get_json"](MockOpener(BrokenReply(b"{}")), path)

    def test_generic_private_denial_exactly_allowed(self):
        smoke["verify_private"]("privateProduct", "products", entry, 404, generic, request_id)

    def test_non_title_private_metadata_rejected_in_every_string_slot(self):
        for key in ("message", "path", "timestamp", "reference"):
            for leaked in ("test-only@example.invalid", "synthetic internal price 127", "Synthetic test product"):
                with self.subTest(key=key, leaked=leaked), self.assertRaises(error):
                    smoke["verify_private"]("privateProduct", "products", entry, 404, {**generic, key: leaked}, request_id)
        with self.assertRaises(error):
            smoke["verify_private"]("privateProduct", "products", entry, 404, {**generic, "ownerEmail": "test-only@example.invalid"}, request_id)

    def test_wrong_path_route_generic_and_timestamp_rejected(self):
        for payload in ({**generic, "path": "/products/other"}, {**generic, "message": "Collection not found"}, {**generic, "timestamp": "2026-99-99T00:00:00.000Z"}, {**generic, "reference": "33333333-3333-4333-8333-333333333333"}):
            with self.subTest(payload=payload), self.assertRaises(error):
                smoke["verify_private"]("privateProduct", "products", entry, 404, payload, request_id)

    def test_ready_accepts_normal_success_wrapper(self):
        smoke["verify_ready"](200, {"statusCode": 200, "message": "Success", "data": {"status": "ready"}})

    def test_ready_rejects_raw_wrong_nested_or_extra_internal_detail(self):
        valid = {"statusCode": 200, "message": "Success", "data": {"status": "ready"}}
        for status, payload in (
            (503, valid), (200, {}), (200, []),
            (200, {"status": "ready"}),  # A bypassed/failed transform is not the contract.
            (200, {**valid, "statusCode": 503}),
            (200, {**valid, "message": "Internal status detail"}),
            (200, {**valid, "data": {"status": "degraded"}}),
            (200, {**valid, "data": {"status": "ready", "checks": {"internal": True}}}),
            (200, {**valid, "internal": True}),
        ):
            with self.subTest(status=status, payload=payload), self.assertRaises(error):
                smoke["verify_ready"](status, payload)

    def test_fixture_body_bounded_and_rejects_duplicate_keys(self):
        for raw in (b"x" * (smoke["MAX_FIXTURE_BYTES"] + 1), b'{"privateProduct":1,"privateProduct":2}', b"not-json"):
            with self.subTest(raw=raw[:32]):
                stream = io.TextIOWrapper(io.BytesIO(raw), encoding="utf-8")
                with patch.object(sys, "stdin", stream), self.assertRaises(error):
                    smoke["read_fixture"]("-")

    def test_cli_opt_in_required(self):
        with patch.object(sys, "argv", ["smoke", "--fixture-file", "-"]), contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as exit:
            smoke["main"]()
        self.assertEqual(exit.exception.code, 2)


if __name__ == "__main__":
    unittest.main()
