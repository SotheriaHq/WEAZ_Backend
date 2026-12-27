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
import sys
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener
from uuid import UUID

SIT_ORIGIN = "https://api.weaz.me"
MAX_JSON_BYTES = 2 * 1024 * 1024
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
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def count(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def read_fixture(file):
    try:
        if file == "-":
            fixture = json.load(sys.stdin)
        else:
            with open(file, encoding="utf-8") as handle:
                fixture = json.load(handle)
    except (ValueError, OSError):
        raise SmokeError("Unable to read fixture JSON") from None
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
            require(isinstance(entry["title"], str) and len(entry["title"].strip()) >= 8, label + ": exact synthetic title required")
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


def get_json(opener, path):
    # Path segments come only from fixed resources and validated UUIDs.
    request = Request(SIT_ORIGIN + path, method="GET", headers={
        "Accept": "application/json",
        "Cache-Control": "no-cache",
    })
    try:
        response = opener.open(request, timeout=15)
    except HTTPError as error:
        response = error
    except (OSError, ValueError):
        raise SmokeError("Network request failed") from None
    with response:
        status = response.getcode()
        require(response.geturl() == SIT_ORIGIN + path, "Unexpected redirect")
        require("application/json" in response.headers.get("Content-Type", "").lower(), "Unexpected response content type")
        raw = response.read(MAX_JSON_BYTES + 1)
        require(len(raw) <= MAX_JSON_BYTES, "Response exceeded safety limit")
        try:
            return status, json.loads(raw)
        except (ValueError, UnicodeDecodeError):
            raise SmokeError("Invalid JSON response") from None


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


def verify_private(label, entry, status, payload):
    require(status == 404, label + ": expected HTTP 404")
    require(isinstance(payload, dict), label + ": expected generic error envelope")
    require(payload.get("statusCode") == 404 and isinstance(payload.get("message"), str), label + ": generic 404 required")
    require(set(payload).issubset({"statusCode", "path", "message", "code", "timestamp", "reference"}), label + ": unexpected fields in denial")
    require(all(isinstance(value, (str, int)) for value in payload.values()), label + ": non-generic denial field")
    # The path may include the supplied ID. It must not disclose content metadata.
    encoded = json.dumps(payload, ensure_ascii=False).casefold()
    require(entry["title"].strip().casefold() not in encoded, label + ": private title disclosed")


def main():
    parser = argparse.ArgumentParser(description="Opt-in read-only synthetic public SIT API smoke test")
    parser.add_argument("--fixture-file", required=True, help="Local synthetic fixture JSON or - for stdin")
    parser.add_argument("--confirm-synthetic-sit", action="store_true", required=True)
    args = parser.parse_args()
    try:
        fixtures = read_fixture(args.fixture_file)
        opener = build_opener(RejectRedirects())
        status, _ = get_json(opener, "/ready")
        require(status == 200, "SIT readiness failed")
        print("readiness: PASS", flush=True)
        for label, resource, public in ENDPOINTS:
            if label not in fixtures:
                print(label + ": SKIPPED (no synthetic fixture)", flush=True)
                continue
            entry = fixtures[label]
            status, payload = get_json(opener, "/" + resource + "/" + entry["id"])
            if public:
                verify_public(label, resource, entry, status, payload)
            else:
                verify_private(label, entry, status, payload)
            print(label + ": PASS", flush=True)
        print("Public API smoke completed; no authenticated requests or mutations.", flush=True)
        return 0
    except SmokeError as error:
        print("FAIL: " + str(error), file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
