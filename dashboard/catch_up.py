"""Bounded in-memory copies of dashboard events for connecting browsers."""

import logging
import math
import threading
from collections import deque
from numbers import Real
from typing import Any

logger = logging.getLogger(__name__)


class CatchUpBuffer:
    """Keep event payloads oldest first under one lock, preserving fields.

    ``delta_r_deg_per_sec`` is stored as emitted: it is the BEARING rate
    in degrees per second, not the frontend's ``deltaRNmPerSec`` RANGE rate.
    """

    def __init__(self) -> None:
        """Create bounded queues and an ICAO map ordered by latest update."""
        self._lock = threading.Lock()
        self._scan_results: deque[dict[str, Any]] = deque(maxlen=200)
        self._acars_messages: deque[dict[str, Any]] = deque(maxlen=50)
        self._ais_messages: deque[dict[str, Any]] = deque(maxlen=50)
        self._adsb_raw: deque[dict[str, Any]] = deque(maxlen=50)
        self._adsb_aircraft: dict[str, dict[str, Any]] = {}

    def _record(
        self, queue: deque[dict[str, Any]], payload: dict[str, Any],
    ) -> None:
        """Copy a payload into its queue, logging malformed inputs safely."""
        try:
            if not isinstance(payload, dict):
                raise TypeError("event payload must be a dict")
            copied = dict(payload)
            with self._lock:
                queue.append(copied)
        except (TypeError, ValueError, KeyError, AttributeError) as exc:
            logger.warning("Could not record catch-up event: %s", exc)

    def record_scan_result(self, payload: dict[str, Any]) -> None:
        """Copy an emitted scan result without interrupting scanning."""
        self._record(self._scan_results, payload)

    def record_acars(self, payload: dict[str, Any]) -> None:
        """Store a copy of an emitted ACARS message without raising."""
        self._record(self._acars_messages, payload)

    def record_ais(self, payload: dict[str, Any]) -> None:
        """Store a copy of an emitted AIS message without raising."""
        self._record(self._ais_messages, payload)

    def record_adsb(self, payload: dict[str, Any]) -> None:
        """Merge aircraft fields and retain raw frames without raising.

        Null or missing fields retain prior values. Each update creates a
        new dict. ``delta_r_deg_per_sec`` stays the emitted BEARING rate in
        degrees per second, not the frontend's ``deltaRNmPerSec`` RANGE rate.
        Only a finite bearing/range pair advances ``position_timestamp``.
        """
        try:
            if not isinstance(payload, dict):
                raise TypeError("ADS-B payload must be a dict")
            copied = dict(payload)
            icao = copied["icao"]
            if not isinstance(icao, str) or not icao:
                raise ValueError("ADS-B ICAO must be a non-empty string")
            has_position = all(
                isinstance(copied.get(key), Real)
                and not isinstance(copied[key], bool)
                and math.isfinite(copied[key])
                for key in ("bearing_deg", "range_nm")
            )
            with self._lock:
                merged = dict(self._adsb_aircraft.get(icao, {}))
                for key, value in copied.items():
                    # Snapshot-only position time is derived below.
                    if key == "position_timestamp":
                        continue
                    if value is not None or key not in merged:
                        merged[key] = value
                if has_position:
                    merged["position_timestamp"] = copied.get("timestamp")
                # Reinsert so dict order tracks updates, even with null time.
                self._adsb_aircraft.pop(icao, None)
                self._adsb_aircraft[icao] = merged
                if len(self._adsb_aircraft) > 50:
                    del self._adsb_aircraft[next(iter(self._adsb_aircraft))]
                raw_hex = copied.get("raw_hex")
                if isinstance(raw_hex, str) and raw_hex:
                    self._adsb_raw.append({
                        "icao": icao,
                        "raw_hex": raw_hex,
                        "timestamp": copied.get("timestamp"),
                    })
        except (
            TypeError, ValueError, KeyError, AttributeError, OverflowError,
        ) as exc:
            logger.warning("Could not record catch-up ADS-B event: %s", exc)

    def snapshot(self) -> dict[str, list[dict[str, Any]]]:
        """Return fresh lists of copied records, oldest update first.

        ``delta_r_deg_per_sec`` remains the emitted BEARING rate in degrees
        per second, not the frontend's ``deltaRNmPerSec`` RANGE rate.
        """
        with self._lock:
            return {
                "scan_results": [dict(item) for item in self._scan_results],
                "acars_messages": [
                    dict(item) for item in self._acars_messages
                ],
                "ais_messages": [dict(item) for item in self._ais_messages],
                "adsb_aircraft": [
                    dict(item) for item in self._adsb_aircraft.values()
                ],
                "adsb_raw": [dict(item) for item in self._adsb_raw],
            }
