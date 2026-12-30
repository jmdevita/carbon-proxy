import asyncio
import logging
from datetime import datetime
from zoneinfo import ZoneInfo

import httpx

from config import settings
import db
from energy.carbon import equivalents

logger = logging.getLogger("carbon-proxy.trmnl")

TRMNL_URL = "https://trmnl.com/api/custom_plugins"

# Which comparison to show; moves on with each push
_fact_cycle = 0


def _format_tokens(n: int) -> str:
    if n >= 1_000_000_000:
        return f"{n / 1_000_000_000:.1f}B"
    if n >= 1_000_000:
        return f"{n / 1_000_000:.1f}M"
    if n >= 1_000:
        return f"{n / 1_000:.1f}K"
    return str(n)


# One comparison per push for the full-screen layout:
# (equivalents key, label when carbon negative, label otherwise)
_FACTS = [
    ("coffee_cups", "Coffees offset", "Coffees, same CO2"),
    ("km_driven", "Km not driven", "Km driven, same CO2"),
    ("smartphone_charges", "Phone charges offset", "Phone charges"),
    ("streaming_hours", "Streaming hrs offset", "Streaming hours"),
    ("kettle_boils", "Kettle boils offset", "Kettle boils"),
]


def _format_count(n: float) -> str:
    """102136 -> "102K"; one decimal only where it carries information."""
    for size, suffix in ((1_000_000_000, "B"), (1_000_000, "M"), (1_000, "K")):
        # 0.9995 so that e.g. 999,950 rolls over to 1.0M, not 1000K
        if n >= size * 0.9995:
            scaled = n / size
            return f"{scaled:.0f}{suffix}" if scaled >= 99.95 else f"{scaled:.1f}{suffix}"
    return f"{n:.0f}"


def _format_mass(grams: float) -> tuple[str, str]:
    """Grams -> (value, unit), short enough for a headline number."""
    if grams >= 999_500:
        return f"{grams / 1_000_000:.1f}", "t"
    if grams >= 999.5:
        kg = grams / 1000
        return (f"{kg:.0f}" if kg >= 99.95 else f"{kg:.1f}"), "kg"
    return (f"{grams:.0f}" if grams >= 9.95 or grams == 0 else f"{grams:.1f}"), "g"


def _mass(grams: float) -> str:
    return " ".join(_format_mass(grams))


def _screen_vars(summary: dict, balance: dict, pulse: dict) -> dict:
    """Ready-to-print values for the balance + daily pulse templates.

    Formatting lives here because Liquid has no good way to pick units.
    """
    emitted = balance.get("total_co2_grams", 0)
    offset = balance.get("total_offset_grams", 0)
    debt = balance.get("balance_grams", 0)
    if debt < 0:
        status, caption = "Carbon negative", "ahead"
    else:
        status = "Carbon deficit" if debt > 0 else "Net zero"
        caption = "to offset"
    value, unit = _format_mass(abs(debt))
    larger = max(emitted, offset) or 1

    days = pulse["days"]
    peak = max(co2 for _, co2 in days) or 1
    today, today_unit = _format_mass(days[-1][1])
    usual = pulse["usual_by_now"]

    key, green_label, label = _FACTS[_fact_cycle % len(_FACTS)]
    eq = equivalents(abs(debt) if debt < 0 else emitted)
    return {
        "status": status,
        "status_filled": debt <= 0,
        "balance_value": value,
        "balance_caption": f"{unit} {caption}",
        "offset_mass": _mass(offset),
        "emitted_mass": _mass(emitted),
        "offset_bar": round(offset / larger * 100),
        "emitted_bar": round(emitted / larger * 100),
        "today": f"{today} {today_unit}",
        "usual": _mass(usual) if usual is not None else "",
        # d = weekday letter, h = bar height as a percentage of the peak day.
        # A day with any usage keeps a visible sliver.
        "days": [
            {"d": "MTWTFSS"[d.weekday()], "h": max(round(co2 / peak * 100), 2 if co2 else 0)}
            for d, co2 in days
        ],
        "energy": f"{summary.get('total_energy_kwh', 0):.1f} kWh",
        "total_tokens": _format_tokens(summary.get("total_tokens", 0)),
        "requests": _format_count(summary.get("total_requests", 0)),
        "fact_value": _format_count(eq[key]),
        "fact_label": green_label if debt < 0 else label,
        "updated": datetime.now(ZoneInfo(settings.report_timezone)).strftime("%b %-d, %H:%M"),
    }


def _build_payload(summary: dict, balance: dict, pulse: dict) -> dict:
    global _fact_cycle
    screen = _screen_vars(summary, balance, pulse)
    _fact_cycle += 1
    return {"merge_variables": screen}


async def _post_to_trmnl(payload: dict):
    url = f"{TRMNL_URL}/{settings.trmnl_plugin_uuid}"
    async with httpx.AsyncClient() as client:
        resp = await client.post(
            url,
            json=payload,
            headers={"Content-Type": "application/json"},
            timeout=15,
        )
        resp.raise_for_status()
    logger.info("TRMNL push successful (%d bytes)", len(str(payload)))


async def push_loop():
    logger.info("TRMNL push loop started (every %ds)", settings.trmnl_push_interval)
    while True:
        try:
            summary = await asyncio.to_thread(db.get_summary)
            balance = await asyncio.to_thread(db.get_balance)
            pulse = await asyncio.to_thread(db.get_co2_pulse)
            payload = _build_payload(summary, balance, pulse)
            await _post_to_trmnl(payload)
        except asyncio.CancelledError:
            logger.info("TRMNL push loop cancelled")
            raise
        except Exception as e:
            logger.warning("TRMNL push failed: %s", e)
        await asyncio.sleep(settings.trmnl_push_interval)
