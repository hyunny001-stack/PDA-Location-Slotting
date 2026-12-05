# PDA server-to-server integration

Base URL: `https://dio-pda-slotting.vercel.app` (use the isolated Preview URL and its own credentials for acceptance). All these routes require `Authorization: Bearer <PDA_INTEGRATION_TOKEN>` and return JSON with `Cache-Control: no-store`. POST uses `Content-Type: application/json`. Never send this token from a browser. No Supabase `apikey` or `Prefer` header is needed.

| Caller / current Supabase REST call | New endpoint | Success |
| --- | --- | --- |
| `prototype-server` `/api/pda`: `POST /rest/v1/item_mappings?on_conflict=item_code,from_location`, `Prefer: resolution=merge-duplicates,return=minimal` | `POST /api/integration/upsert` | `200`, array of written mappings |
| `DIO-Cycle-Count` `createSlottingMapping`: `GET /rest/v1/item_mappings?select=…&item_code=eq.…&from_location=eq.…` | `GET /api/integration/mappings?item_code=…&from_location=…` | `200`, `[]` or `[mapping]` |
| `DIO-Cycle-Count` `createSlottingMapping`: `POST /rest/v1/item_mappings`, `Prefer: return=representation` | `POST /api/integration/mappings` | `201`, `[mapping]`; `409` on existing key |
| `DIO-Cycle-Count` `getSlottingMappingProgress`: `GET /rest/v1/placement_logs?select=scanned_to&mapping_id=eq.…&result=eq.pass` | `GET /api/integration/progress?mapping_id=…` | `200`, `[ { "scanned_to": "TO-A" } ]` or `[]` |

Query values use normal URL encoding (`URLSearchParams`); remove `eq.` prefixes. The lookup uses exact case-sensitive `(item_code, from_location)` equality. PASS progress returns one object per saved PASS record; the caller can keep its existing case-insensitive aggregation.

## Write payloads and replies

Merge accepts the existing `groupPdaRows()` array directly:

```json
[
  {
    "item_code": "TEST-PART",
    "from_location": "FROM-A",
    "to_locations": ["TO-A", "TO-B"],
    "to_quantities": [2, 3],
    "to_display": "TO-A, TO-B",
    "status": "active",
    "claimed_by": null,
    "claimed_at": null,
    "updated_at": "2026-10-27T01:00:00.000Z"
  }
]
```

Create accepts one object (same mapping fields; claim fields need not be supplied). The required fields are `item_code`, `from_location`, `to_locations`, and `to_quantities`. Item/FROM/TO strings must be nonblank and up to 120 characters; TO has no `~` or outer whitespace and cannot appear twice ignoring case. Quantities are aligned positive 32-bit integers. One request supports up to 5,000 mappings and 5,000 total TOs. If omitted, `to_display` is joined with `, ` and `updated_at` uses server time. `status`, if present, must be `active`; claims, if present, must be null. `id` and `created_at` are generated on creation. Merge updates destinations, quantities, display and `updated_at`, reactivates the mapping and clears its claim, preserving the original ID, creation timestamp and placement history. The statement is atomic; duplicate keys in the input are invalid.

The success body for either write or the mapping lookup is an array of this shape:

```json
[
  {
    "id": "46bed26a-4398-41c3-a7b6-aee6f56ac542",
    "item_code": "TEST-PART",
    "from_location": "FROM-A",
    "to_locations": ["TO-A", "TO-B"],
    "to_quantities": [2, 3],
    "to_display": "TO-A, TO-B",
    "status": "active",
    "created_at": "2026-10-27T01:00:00.000Z",
    "updated_at": "2026-10-27T01:00:00.000Z"
  }
]
```

Legacy lookup rows can contain null `to_quantities`, `status` or timestamps. Newly written rows have non-null values. Do not depend on batch response order. The prototype can continue using its own job/location counts. For Cycle Count a create `409` or unacknowledged create should trigger an exact lookup and reuse the ID only if the row matches the expected active mapping. No progress response implies no matching PASS rows, not necessarily that the mapping exists.

Errors have shape `{ "error": "CODE" }`: `400 INVALID_JSON` / `INVALID_INPUT`, `401 UNAUTHORIZED` (absent, wrong or disabled credential), `404 NOT_FOUND`, `405 METHOD_NOT_ALLOWED` (with `Allow`), `409 CONFLICT` (create collision), `413 PAYLOAD_TOO_LARGE`, `415 JSON_REQUIRED`, `503 SERVICE_UNAVAILABLE`. Vercel can also reject a request before the function runs (for example, a platform size limit or Preview protection). These changes do not update either consuming repo; coordinate both changes before switching writers.
