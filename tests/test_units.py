"""Unit tests for logic that needs no running server."""
import asyncio
import json
from pathlib import Path
import re
import struct
import time
from datetime import datetime

import httpx
import pytest

from api import offsets, trmnl
from config import settings
from core.proxy import _extract_tokens, _merge_stream_usage
from energy import carbon
from energy.power import PowerMonitor, PowerSample, _lookup_cpu_tdp


# --- token extraction -------------------------------------------------------

def test_extract_tokens_openai_subtracts_cached():
    data = {"usage": {"prompt_tokens": 100, "completion_tokens": 7,
                      "prompt_tokens_details": {"cached_tokens": 60}}}
    assert _extract_tokens(data) == (40, 7, 60)


def test_extract_tokens_tolerates_null_usage():
    assert _extract_tokens({"usage": None}) == (0, 0, 0)


def _stream_totals(events):
    totals = {"tokens_in": 0, "tokens_out": 0, "cached_tokens": 0}
    for event in events:
        _merge_stream_usage(totals, "data: " + (event if isinstance(event, str) else json.dumps(event)))
    return totals["tokens_in"], totals["tokens_out"]


def test_stream_usage_openai_final_chunk():
    assert _stream_totals([
        {"choices": [{"delta": {"content": "x"}}], "usage": None},
        {"choices": [], "usage": {"prompt_tokens": 11, "completion_tokens": 7}},
        "[DONE]",
    ]) == (11, 7)


def test_stream_usage_anthropic_split_across_events():
    # Input tokens arrive first, output tokens later, and the last event has neither.
    assert _stream_totals([
        {"type": "message_start", "message": {"usage": {"input_tokens": 21, "output_tokens": 1}}},
        {"type": "message_delta", "usage": {"output_tokens": 9}},
        {"type": "message_stop"},
    ]) == (21, 9)


def test_stream_usage_responses_api_nested():
    assert _stream_totals([
        {"type": "response.completed", "response": {"usage": {"input_tokens": 31, "output_tokens": 13}}},
    ]) == (31, 13)


def test_stream_usage_llamacpp_native_and_garbage():
    assert _stream_totals([
        '{"usage": not json',
        {"content": "", "tokens_predicted": 5, "tokens_evaluated": 9},
    ]) == (9, 5)


# --- power ------------------------------------------------------------------

def _fake_card(tmp_path, revision):
    hwmon = tmp_path / "device" / "hwmon" / "hwmon5"
    hwmon.mkdir(parents=True)
    power = hwmon / "power1_average"
    power.write_text("90000000")
    if revision is not None:
        (tmp_path / "device" / "gpu_metrics").write_bytes(struct.pack("<HBB", 264, revision, 0) + b"\0" * 260)
    return str(power)


@pytest.mark.parametrize("revision,integrated", [(1, False), (2, True), (3, True), (None, False)])
def test_integrated_gpu_detected_from_metrics_revision(tmp_path, revision, integrated):
    assert PowerMonitor._hwmon_gpu_is_integrated(_fake_card(tmp_path, revision)) is integrated


def test_cpu_tdp_table_is_loaded():
    tdp, _ = _lookup_cpu_tdp("Intel(R) Core(TM) i7-8700K CPU @ 3.70GHz")
    assert tdp == 95.0


# --- carbon intensity -------------------------------------------------------

def test_electricitymap_failure_backs_off_and_keeps_last_value(monkeypatch):
    calls = []

    def fetch():
        calls.append(1)
        raise RuntimeError("api down")

    monkeypatch.setattr(settings, "electricitymap_api_key", "k")
    monkeypatch.setattr(settings, "electricitymap_zone", "Z")
    monkeypatch.setattr(carbon, "_fetch_electricitymap_intensity", fetch)
    monkeypatch.setattr(carbon, "_cached_intensity", 123.0)
    monkeypatch.setattr(carbon, "_cache_time", time.monotonic() - carbon._CACHE_TTL - 1)
    monkeypatch.setattr(carbon, "_retry_not_before", 0)

    assert carbon.get_carbon_intensity() == 123.0  # stale reading, not the static default
    assert carbon.get_carbon_intensity() == 123.0
    assert len(calls) == 1  # second call is inside the backoff window


# --- database ---------------------------------------------------------------

def _insert(db, timestamp, source="a", co2=1.0, model=""):
    conn = db._get_conn()
    conn.execute(
        "INSERT INTO requests (timestamp, source, model, tokens_in, tokens_out, energy_joules, co2_grams, local_date) "
        "VALUES (?, ?, ?, 10, 5, 3600.0, ?, ?)",
        (timestamp, source, model, co2, db._local_date(timestamp)),
    )
    conn.commit()


def test_daily_breakdown_buckets_by_report_timezone(fresh_db):
    # 03:30 UTC on the 2nd is still the evening of the 1st in New York.
    _insert(fresh_db, "2026-06-02T03:30:00+00:00")
    _insert(fresh_db, "2026-06-02T15:00:00+00:00")
    _insert(fresh_db, "2026-06-02T16:00:00+00:00", source="b")
    rows = {(r["date"], r["source"]): r for r in fresh_db.get_daily_breakdown()}
    assert set(rows) == {("2026-06-01", "a"), ("2026-06-02", "a"), ("2026-06-02", "b")}
    assert rows[("2026-06-02", "a")]["requests"] == 1
    assert rows[("2026-06-02", "a")]["total_tokens"] == 15
    assert rows[("2026-06-02", "a")]["energy_kwh"] == pytest.approx(0.001)


def test_local_date_backfilled_for_existing_rows(fresh_db):
    conn = fresh_db._get_conn()
    conn.execute("INSERT INTO requests (timestamp, source) VALUES ('2026-06-02T03:30:00+00:00', 'old')")
    conn.commit()
    fresh_db.init_db()
    assert conn.execute("SELECT local_date FROM requests").fetchone()[0] == "2026-06-01"


def test_log_request_stamps_active_key_only(fresh_db):
    fresh_db.api_key_create("h1", "live-key")
    revoked = fresh_db.api_key_create("h2", "dead-key")
    fresh_db.api_key_revoke(revoked)
    fresh_db.log_request("live-key", "m", 1, 1, 10)
    fresh_db.log_request("dead-key", "m", 1, 1, 10)
    used = {k["label"]: k["last_used_at"] for k in fresh_db.api_key_list(include_revoked=True)}
    assert used["live-key"] is not None
    assert used["dead-key"] is None


def test_rename_carries_history_unless_label_is_shared(fresh_db):
    solo = fresh_db.api_key_create("h1", "solo")
    twin = fresh_db.api_key_create("h2", "twin")
    fresh_db.api_key_create("h3", "twin")
    fresh_db.log_request("solo", "m", 1, 1, 10)
    fresh_db.log_request("twin", "m", 1, 1, 10)
    fresh_db.api_key_update_label(solo, "renamed", None)
    fresh_db.api_key_update_label(twin, "other", None)
    assert fresh_db.get_sources() == ["renamed", "twin"]


# --- CNaught orders ---------------------------------------------------------

class FakeCNaught:
    """Stands in for the CNaught API; records every order it accepts."""

    def __init__(self):
        self.orders = []
        self.post_behaviour = "ok"
        self.posts = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            return httpx.Response(200, json={"data": self.orders})
        body = json.loads(request.content)
        key = request.headers["Idempotency-Key"]
        self.posts.append((key, body))
        if self.post_behaviour == "bad_request":
            return httpx.Response(400, json={"title": "bad"})
        existing = next((o for o in self.orders if o["metadata"] == body["metadata"]), None)
        if existing is None:
            existing = {"id": f"order{len(self.orders) + 1}", "amount_kg": body["amount_kg"],
                        "metadata": body["metadata"], "price_usd_cents": 30 * body["amount_kg"],
                        "certificate_public_url": "https://example.test/cert"}
            self.orders.append(existing)
        if self.post_behaviour == "timeout_after_placing":
            raise httpx.ReadTimeout("timed out", request=request)
        return httpx.Response(201, json=existing)


@pytest.fixture
def cnaught(fresh_db, monkeypatch):
    fake = FakeCNaught()
    real_client = httpx.AsyncClient
    monkeypatch.setattr(settings, "cnaught_api_key", "test")
    monkeypatch.setattr(
        offsets.httpx, "AsyncClient",
        lambda **kw: real_client(transport=httpx.MockTransport(fake.handler), **kw),
    )
    return fake


def test_cnaught_purchase_records_order(cnaught):
    result = asyncio.run(offsets.purchase_cnaught(1500))
    assert (result.co2_grams_offset, result.cost_cents, result.order_id) == (2000, 60, "order1")
    assert asyncio.run(offsets._load_pending_order()) is None


def test_cnaught_timeout_after_placing_is_not_bought_twice(cnaught):
    cnaught.post_behaviour = "timeout_after_placing"
    with pytest.raises(httpx.ReadTimeout):
        asyncio.run(offsets.purchase_cnaught(3000))
    assert len(cnaught.orders) == 1

    # The next attempt, even for a different amount, finds the placed order.
    cnaught.post_behaviour = "ok"
    result = asyncio.run(offsets.purchase_cnaught(5000))
    assert result.order_id == "order1"
    assert result.co2_grams_offset == 3000
    assert len(cnaught.orders) == 1
    assert len(cnaught.posts) == 1
    assert asyncio.run(offsets._load_pending_order()) is None


def test_cnaught_definite_rejection_clears_the_attempt(cnaught):
    cnaught.post_behaviour = "bad_request"
    with pytest.raises(httpx.HTTPStatusError):
        asyncio.run(offsets.purchase_cnaught(1000))
    assert asyncio.run(offsets._load_pending_order()) is None

    cnaught.post_behaviour = "ok"
    asyncio.run(offsets.purchase_cnaught(1000))
    assert cnaught.posts[0][0] != cnaught.posts[1][0]  # a rejected key is never reused


# --- API key regeneration ---------------------------------------------------

@pytest.fixture
def keys_client(fresh_db, monkeypatch):
    """The api_keys router on a bare app, with an in-memory fake KV."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api import api_keys
    from integrations import cloudflare_kv

    kv: dict[str, str] = {}
    fail: set[str] = set()

    async def put(key, value, metadata=None):
        if "put" in fail:
            raise RuntimeError("kv put down")
        kv[key] = value

    async def delete(key):
        if "delete" in fail:
            raise RuntimeError("kv delete down")
        kv.pop(key, None)

    monkeypatch.setattr(api_keys, "kv_is_configured", lambda: True)
    monkeypatch.setattr(cloudflare_kv, "put", put)
    monkeypatch.setattr(cloudflare_kv, "delete", delete)

    app = FastAPI()
    app.include_router(api_keys.router)
    client = TestClient(app, headers={"Authorization": "Bearer test-admin-key"})
    created = client.post("/carbon/api_keys", json={"label": "runner", "notes": "n"}).json()
    return client, fresh_db, kv, fail, created


def test_regenerate_swaps_token_and_keeps_row(keys_client):
    from api.api_keys import _hash_token

    client, db, kv, _, created = keys_client
    old_hash = _hash_token(created["token"])

    resp = client.post(f"/carbon/api_keys/{created['id']}/regenerate")
    assert resp.status_code == 200
    body = resp.json()
    new_hash = _hash_token(body["token"])
    assert body["token"].startswith("ckp_") and body["token"] != created["token"]
    assert (body["id"], body["label"], body["notes"]) == (created["id"], "runner", "n")
    assert "kv_warning" not in body
    assert kv == {new_hash: "runner"}
    assert db.api_key_lookup_active(old_hash) is None
    assert db.api_key_lookup_active(new_hash)["id"] == created["id"]


def test_regenerate_rejects_revoked_and_missing(keys_client):
    client, _, kv, _, created = keys_client
    client.delete(f"/carbon/api_keys/{created['id']}")
    assert client.post(f"/carbon/api_keys/{created['id']}/regenerate").status_code == 409
    assert client.post("/carbon/api_keys/999/regenerate").status_code == 404
    assert kv == {}


def test_regenerate_kv_put_failure_keeps_old_token(keys_client):
    from api.api_keys import _hash_token

    client, db, kv, fail, created = keys_client
    old_hash = _hash_token(created["token"])
    fail.add("put")
    assert client.post(f"/carbon/api_keys/{created['id']}/regenerate").status_code == 502
    assert kv == {old_hash: "runner"}
    assert db.api_key_lookup_active(old_hash)["id"] == created["id"]


def test_regenerate_old_hash_delete_failure_is_a_warning(keys_client):
    from api.api_keys import _hash_token

    client, db, kv, fail, created = keys_client
    old_hash = _hash_token(created["token"])
    fail.add("delete")
    body = client.post(f"/carbon/api_keys/{created['id']}/regenerate").json()
    assert "kv_warning" in body
    # The origin rejects the old token already; KV keeps it until the reconciler runs.
    assert db.api_key_lookup_active(old_hash) is None
    assert set(kv) == {old_hash, _hash_token(body["token"])}


def test_key_reads_need_admin_in_process(keys_client):
    from fastapi.testclient import TestClient

    client, _, _, _, created = keys_client
    anon = TestClient(client.app)
    assert anon.get("/carbon/api_keys").status_code == 401
    assert anon.get(f"/carbon/api_keys/{created['id']}/stats").status_code == 401
    assert client.get("/carbon/api_keys").json()[0]["label"] == "runner"


# --- TRMNL screen ---


def _at(text):
    return datetime.fromisoformat(text)


def test_co2_pulse_compares_with_the_same_time_of_day(fresh_db):
    # Local (New York, UTC-4) noon on the 10th.
    now = _at("2026-06-10T16:00:00+00:00")
    _insert(fresh_db, "2026-06-08T14:00:00+00:00", co2=10.0)  # 10:00, counts
    _insert(fresh_db, "2026-06-08T20:00:00+00:00", co2=90.0)  # 16:00, too late
    _insert(fresh_db, "2026-06-10T02:00:00+00:00", co2=7.0)   # 22:00 on the 9th
    _insert(fresh_db, "2026-06-10T15:00:00+00:00", co2=5.0)   # today
    pulse = fresh_db.get_co2_pulse(days=4, now=now)
    assert [(d.isoformat(), co2) for d, co2 in pulse["days"]] == [
        ("2026-06-07", 0.0), ("2026-06-08", 100.0), ("2026-06-09", 7.0), ("2026-06-10", 5.0),
    ]
    # The 7th predates all data, so it is not averaged in: (10 + 0) / 2
    assert pulse["usual_by_now"] == pytest.approx(5.0)


def test_co2_pulse_same_wall_clock_across_dst(fresh_db):
    # Clocks went back on 2026-11-01: local noon is 16:00 UTC before, 17:00 after.
    _insert(fresh_db, "2026-10-31T16:30:00+00:00", co2=3.0)  # 12:30 local
    pulse = fresh_db.get_co2_pulse(days=3, now=_at("2026-11-02T17:00:00+00:00"))
    assert pulse["usual_by_now"] == 0.0


def test_co2_pulse_empty_database(fresh_db):
    pulse = fresh_db.get_co2_pulse()
    assert len(pulse["days"]) == 14
    assert pulse["usual_by_now"] is None


@pytest.mark.parametrize("grams,text", [
    (0, "0 g"), (4.26, "4.3 g"), (57.2, "57 g"), (999.7, "1.0 kg"),
    (10838.7, "10.8 kg"), (99_960, "100 kg"), (1_260_000, "1.3 t"),
])
def test_mass_format(grams, text):
    assert trmnl._mass(grams) == text


@pytest.mark.parametrize("n,text", [
    (0, "0"), (152.7, "153"), (1500, "1.5K"), (102_136, "102K"), (999_950, "1.0M"),
])
def test_count_format(n, text):
    assert trmnl._format_count(n) == text


def _balance(emitted, offset):
    return {"total_co2_grams": emitted, "total_offset_grams": offset, "balance_grams": emitted - offset}


@pytest.mark.parametrize("emitted,offset,status,filled,value,caption,bars", [
    (13161.3, 24000.0, "Carbon negative", True, "10.8", "kg ahead", (100, 55)),
    (13161.3, 10000.0, "Carbon deficit", False, "3.2", "kg to offset", (76, 100)),
    (500.0, 500.0, "Net zero", True, "0", "g to offset", (100, 100)),
    (0, 0, "Net zero", True, "0", "g to offset", (0, 0)),
])
def test_screen_vars_by_carbon_state(fresh_db, emitted, offset, status, filled, value, caption, bars):
    v = trmnl._screen_vars({}, _balance(emitted, offset), fresh_db.get_co2_pulse())
    assert (v["status"], v["status_filled"]) == (status, filled)
    assert (v["balance_value"], v["balance_caption"]) == (value, caption)
    assert (v["offset_bar"], v["emitted_bar"]) == bars
    assert v["usual"] == ""


def test_payload_covers_the_templates_and_stays_small(fresh_db):
    for day in range(1, 15):
        _insert(fresh_db, f"2026-06-{day:02d}T15:00:00+00:00", co2=day * 5.0)
    payload = trmnl._build_payload(
        fresh_db.get_summary(), fresh_db.get_balance(),
        fresh_db.get_co2_pulse(now=_at("2026-06-14T16:00:00+00:00")),
    )
    v = payload["merge_variables"]
    assert v["days"][-1] == {"d": "S", "h": 100}
    assert v["today"] == "70 g"
    templates = list((Path(trmnl.__file__).parent.parent / "static/trmnl").glob("*.html"))
    assert len(templates) == 4
    used = {n for t in templates for n in re.findall(r"{{ (\w+) }}", t.read_text())}
    assert used <= v.keys()
    # TRMNL documents a 5 KB limit; stay under the older 2 KB figure as well
    assert len(json.dumps(payload)) < 2000


# --- dashboard data ---


def test_model_breakdown_filters_and_orders_by_co2(fresh_db):
    _insert(fresh_db, "2026-06-10T15:00:00+00:00", co2=1.0, source="a", model="small")
    _insert(fresh_db, "2026-06-10T15:00:00+00:00", co2=9.0, source="b", model="big")
    _insert(fresh_db, "2026-06-01T15:00:00+00:00", co2=50.0, source="a", model="small")
    rows = fresh_db.get_model_breakdown(since="2026-06-05")
    assert [(r["model"], r["requests"], r["co2_grams"]) for r in rows] == [("big", 1, 9.0), ("small", 1, 1.0)]
    assert [r["model"] for r in fresh_db.get_model_breakdown(source="a")] == ["small"]


def test_balance_history_is_cumulative_without_gaps(fresh_db):
    _insert(fresh_db, "2026-06-10T15:00:00+00:00", co2=3.0)
    _insert(fresh_db, "2026-06-13T02:00:00+00:00", co2=4.0)  # evening of the 12th, local
    fresh_db._get_conn().execute(
        "INSERT INTO offsets (timestamp, provider, co2_grams_offset) VALUES (?, 'x', 10)",
        ("2026-06-11T15:00:00+00:00",),
    )
    rows = fresh_db.get_balance_history(today=_at("2026-06-13").date())
    assert [(r["date"][-2:], r["emitted_grams"], r["offset_grams"]) for r in rows] == [
        ("10", 3.0, 0.0), ("11", 3.0, 10.0), ("12", 7.0, 10.0), ("13", 7.0, 10.0),
    ]


def test_balance_history_empty(fresh_db):
    assert fresh_db.get_balance_history() == []


def test_co2_pulse_for_one_source(fresh_db):
    now = _at("2026-06-10T16:00:00+00:00")
    _insert(fresh_db, "2026-06-08T14:00:00+00:00", co2=10.0, source="old")
    _insert(fresh_db, "2026-06-09T14:00:00+00:00", co2=4.0, source="new")
    _insert(fresh_db, "2026-06-10T14:00:00+00:00", co2=6.0, source="new")
    pulse = fresh_db.get_co2_pulse(now=now, source="new")
    assert pulse["days"][-1][1] == 6.0
    assert pulse["usual_by_now"] == 4.0


def test_keyless_sources_exclude_active_revoked_and_static_keys(fresh_db):
    for source in ("active", "old", "static", "python-httpx", "k" * 64):
        _insert(fresh_db, "2026-06-10T15:00:00+00:00", source=source)
    fresh_db.api_key_create("h1", "active")
    fresh_db.api_key_revoke(fresh_db.api_key_create("h2", "old"))
    fresh_db.api_key_create("h3", "k" * 70)  # logged under its first 64 characters
    assert fresh_db.get_keyless_sources({"static"}) == ["python-httpx"]


def test_dashboard_endpoints(fresh_db):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from api.reporting import router

    app = FastAPI()
    app.include_router(router)
    client = TestClient(app)
    assert client.get("/carbon/models").json() == []
    assert client.get("/carbon/history").json() == []
    assert client.get("/carbon/today").json()["usual_by_now"] is None
    assert client.get("/carbon/sources/keyless").json() == []
    fresh_db.log_request("a", "m", 10, 5, 2000, co2_grams=1.5, cached_tokens=30)
    assert client.get("/carbon/today", params={"source": "a"}).json()["co2_grams"] == 1.5
    assert client.get("/carbon/history").json()[-1]["emitted_grams"] == 1.5
    summary = client.get("/carbon/summary").json()
    assert (summary["total_cached_tokens"], summary["avg_duration_ms"]) == (30, 2000)


def test_live_power_is_the_average_of_recent_samples():
    monitor = PowerMonitor()
    assert monitor.get_current_power()["total_watts"] == 0
    size = monitor._recent.maxlen
    for watts in [500.0] * 3 + [20.0, 40.0] * size:  # the first ones drop out
        monitor._recent.append(PowerSample(timestamp=0.0, cpu_watts=watts, gpu_watts=10.0))
    live = monitor.get_current_power()
    assert (live["cpu_watts"], live["gpu_watts"], live["total_watts"]) == (30.0, 10.0, 40.0)


def test_only_dashboard_paths_are_compressed():
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from main import DashboardGZip

    app = FastAPI()

    @app.get("/{path:path}")
    async def big(path: str):
        return {"data": "x" * 5000}

    app.add_middleware(DashboardGZip)
    client = TestClient(app)
    encoding = lambda path: client.get(path).headers.get("content-encoding")
    assert encoding("/carbon/daily") == "gzip"
    assert encoding("/static/dashboard.js") == "gzip"
    assert encoding("/v1/chat/completions") is None
