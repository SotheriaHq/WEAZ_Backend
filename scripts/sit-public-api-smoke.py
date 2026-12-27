#!/usr/bin/env python3
"""Opt-in, unauthenticated public SIT API smoke test (stdlib, GET only).

Provide synthetic fixture UUIDs and expected public values at execution time.
Never pass credentials or use this script against production. This script
performs normal public reads; normal site view telemetry may still be recorded.
Example:
  python3 scripts/sit-public-api-smoke.py --confirm-synthetic-sit \
    --fixture-file /path/to/private-synthetic-fixtures.json

Fixture format (replace placeholders locally; do not commit the file):
{
  "publicProduct": {"id": "<uuid>", "price": 100, "mediaCount": 4, "variantCount": 1},
  "publicDesign": {"id": "<uuid>", "minPrice": 100, "maxPrice": 200, "mediaCount": 4},
  "publicCollection": {"id": "<uuid>", "minPrice": 100, "maxPrice": 200, "productCount": 2},
  "privateProduct": {"id": "<uuid>", "title": "<synthetic title>"},
  "privateCollection": {"id": "<uuid>", "title": "<synthetic title>"},
  "privateDesign": {"id": "<uuid>", "title": "<optional synthetic title>"}
}
The private design fixture is optional. All other entries are required.
"""
import argparse
import json
import math
import re
import sys
from datetime import datetime
from http.client import HTTPException
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener
from uuid import UUID, uuid4

SIT_ORIGIN = "https://api.weaz.me"
MAX_JSON_BYTES = 2 * 1024 * 1024
MAX_FIXTURE_BYTES = 32 * 1024
DENIAL_MESSAGES = {
    'products': {'Product not found', 'Product not available', 'Store is closed'},
    'designs': {'Collection not found'},
    'store-collections': {'Collection not found'},
}
ENDPOINTS = (
    ("publicProduct", "products", True),
    ("publicDesign", "designs", True),
    ("publicCollection", "store-collections", True),
    ("privateProduct", "products", False),
    ("privateCollection", "store-collections", False),
    ("privateDesign", "designs", False),
)


class SmokeError(Exception):
    pass


class RejectRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def require(condition, message):
    if not condition:
        raise SmokeError(message)


def canonical_uuid(value):
    require(isinstance(value, str), "UUID must be text")
    try:
        parsed = UUID(value)
    except (ValueError, AttributeError):
        raise SmokeError("Invalid fixture UUID") from None
    require(str(parsed) == value.lower(), "Use canonical fixture UUID")
    return str(parsed)


def number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and (not isinstance(value, float) or math.isfinite(value))


def count(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def parse_json(raw, message):
    def strict_object(pairs):
        item = {}
        for key, value in pairs:
            if key in item:
                raise ValueError("Duplicate key")
            item[key] = value
        return item

    def reject_constant(_):
        raise ValueError("Non-finite value")

    try:
        return json.loads(raw.decode("utf-8"), object_pairs_hook=strict_object, parse_constant=reject_constant)
    except (ValueError, UnicodeError, RecursionError):
        raise SmokeError(message) from None


def read_fixture(file):
    try:
        if file == "-":
            raw = sys.stdin.buffer.read(MAX_FIXTURE_BYTES + 1)
        else:
            with open(file, "rb") as handle:
                raw = handle.read(MAX_FIXTURE_BYTES + 1)
    except OSError:
        raise SmokeError("Unable to read fixture JSON") from None
    require(len(raw) <= MAX_FIXTURE_BYTES, "Fixture exceeded safety limit")
    fixture = parse_json(raw, "Invalid fixture JSON")
    require(isinstance(fixture, dict), "Fixture must be an object")
    known = {x[0] for x in ENDPOINTS}
    require(set(fixture).issubset(known), "Unexpected fixture key")
    seen = set()
    for label, resource, public in ENDPOINTS:
        if label == "privateDesign" and label not in fixture:
            continue
        entry = fixture.get(label)
        require(isinstance(entry, dict), "Missing fixture: " + label)
        fixture_id = canonical_uuid(entry.get("id"))
        require(fixture_id not in seen, "Fixture IDs must be distinct")
        seen.add(fixture_id)
        entry["id"] = fixture_id
        if not public:
            require(set(entry) == {"id", "title"}, label + ": unexpected/missing fields")
            require(isinstance(entry["title"], str) and 8 <= len(entry["title"].strip()) <= 300, label + ": exact synthetic title required")
            continue
        required = {
            "products": {"price", "mediaCount", "variantCount"},
            "designs": {"minPrice", "maxPrice", "mediaCount"},
            "store-collections": {"minPrice", "maxPrice", "productCount"},
        }[resource]
        require(set(entry) == required | {"id"}, label + ": unexpected/missing fields")
        for field in required:
            value = entry[field]
            require((count(value) and value > 0) if field.endswith("Count") else (number(value) and value > 0), label + ": invalid " + field)
    return fixture


def get_json(opener, path, request_id=None):
    # Path segments come only from fixed resources and validated UUIDs.
    request = Request(SIT_ORIGIN + path, method="GET", headers={
        "Accept": "application/json",
        "Cache-Control": "no-cache",
        "X-Request-Id": request_id or str(uuid4()),
    })
    try:
        response = opener.open(request, timeout=15)
    except HTTPError as error:
        response = error
    except (OSError, HTTPException, ValueError):
        raise SmokeError("Network request failed") from None
    try:
        with response:
            status = response.getcode()
            require(not 300 <= status < 400 and response.geturl() == SIT_ORIGIN + path, "Unexpected redirect")
            require(response.headers.get("Content-Type", "").split(";", 1)[0].strip().lower() == "application/json", "Unexpected response content type")
            raw = response.read(MAX_JSON_BYTES + 1)
            require(len(raw) <= MAX_JSON_BYTES, "Response exceeded safety limit")
            return status, parse_json(raw, "Invalid JSON response")
    except (OSError, HTTPException, ValueError):
        raise SmokeError("Network response failed") from None


def verify_public(label, resource, entry, status, payload):
    require(status == 200, label + ": expected HTTP 200")
    require(isinstance(payload, dict), label + ": object expected")
    data = payload.get("data", payload)
    require(isinstance(data, dict), label + ": public payload expected")
    require(data.get("id") == entry["id"], label + ": wrong ID")
    if resource == "products":
        require(data.get("publicationStatus") == "PUBLISHED" and data.get("isActive") is True, label + ": not active/published")
        require(isinstance(data.get("name"), str) and bool(data["name"].strip()), label + ": missing name")
        require(data.get("price") == entry["price"], label + ": price mismatch")
        require(isinstance(data.get("images"), list) and len(data["images"]) == entry["mediaCount"], label + ": image count mismatch")
        require(isinstance(data.get("variants"), list) and len(data["variants"]) == entry["variantCount"], label + ": variant count mismatch")
    else:
        require(data.get("status") == "PUBLISHED" and data.get("visibility") == "PUBLIC", label + ": not public/published")
        require(isinstance(data.get("title"), str) and bool(data["title"].strip()), label + ": missing title")
        require(data.get("minPrice") == entry["minPrice"] and data.get("maxPrice") == entry["maxPrice"], label + ": price range mismatch")
        if resource == "designs":
            require(isinstance(data.get("media"), list) and len(data["media"]) == entry["mediaCount"], label + ": media count mismatch")
        else:
            require(isinstance(data.get("products"), list) and len(data["products"]) == entry["productCount"], label + ": product count mismatch")


def verify_private(label, resource, entry, status, payload, request_id):
    require(status == 404, label + ": expected HTTP 404")
    require(isinstance(payload, dict), label + ": expected generic error envelope")
    require(type(payload.get("statusCode")) is int and payload["statusCode"] == 404, label + ": generic 404 required")
    message = payload.get("message")
    require(isinstance(message, str) and message in DENIAL_MESSAGES[resource], label + ": unexpected denial message")
    require(set(payload).issubset({"statusCode", "path", "message", "timestamp", "reference"}), label + ": unexpected fields in denial")
    if "path" in payload:
        require(payload["path"] == "/" + resource + "/" + entry["id"], label + ": unexpected denial path")
    if "timestamp" in payload:
        stamp = payload["timestamp"]
        require(isinstance(stamp, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", stamp) is not None, label + ": unexpected denial timestamp")
        try:
            datetime.fromisoformat(stamp.replace("Z", "+00:00"))
        except ValueError:
            raise SmokeError(label + ": invalid denial timestamp") from None
    if "reference" in payload:
        # Request logger accepts a supplied UUID and the exception filter echoes it.
        # An arbitrary reference string must never be treated as safe metadata.
        require(payload["reference"] == request_id, label + ": unexpected denial reference")
    # A title must not appear even accidentally in allowed fields.
    encoded = json.dumps(payload, ensure_ascii=False).casefold()
    require(entry["title"].strip().casefold() not in encoded, label + ": private title disclosed")


def verify_ready(status, payload):
    # /ready uses the normal successful JSON TransformInterceptor contract.
    # Reject extra fields (including accidental internal readiness detail).
    require(
        status == 200
        and isinstance(payload, dict)
        and set(payload) == {"statusCode", "message", "data"}
        and type(payload["statusCode"]) is int
        and payload["statusCode"] == 200
        and payload["message"] == "Success"
        and payload["data"] == {"status": "ready"},
        "SIT readiness failed",
    )


def main():
    parser = argparse.ArgumentParser(description="Opt-in read-only synthetic public SIT API smoke test")
    parser.add_argument("--fixture-file", required=True, help="Local synthetic fixture JSON or - for stdin")
    parser.add_argument("--confirm-synthetic-sit", action="store_true", required=True)
    args = parser.parse_args()
    try:
        fixtures = read_fixture(args.fixture_file)
        opener = build_opener(RejectRedirects())
        status, payload = get_json(opener, "/ready")
        verify_ready(status, payload)
        print("readiness: PASS", flush=True)
        for label, resource, public in ENDPOINTS:
            if label not in fixtures:
                print(label + ": SKIPPED (no synthetic fixture)", flush=True)
                continue
            entry = fixtures[label]
            request_id = str(uuid4())
            status, payload = get_json(opener, "/" + resource + "/" + entry["id"], request_id)
            if public:
                verify_public(label, resource, entry, status, payload)
            else:
                verify_private(label, resource, entry, status, payload, request_id)
            print(label + ": PASS", flush=True)
        print("Public API smoke completed; no authenticated requests or mutations.", flush=True)
        return 0
    except SmokeError as error:
        print("FAIL: " + str(error), file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
