"""ADS-B decoder — Mode S extended squitter validation and field extraction.

Uses pyModeS v3 PipeDecoder for global CPR pairs, then an aircraft's own recent
fix for local airborne CPR decoding. No transmit or encode symbols are
imported.

Legal: passive receive only.  Radiocommunications Act 1992 (Cth).
Jurisdiction: AU / SA.  Authority: ACMA.

TX-Safety Note:
    pyModeS is a decode-only library.  It parses Mode S / ADS-B hex strings
    and returns decoded fields.  It does not provide any transmit or encode
    functionality, and it does not interact with radio hardware.
"""

import logging
import math
import time
from datetime import datetime, timezone

from pyModeS import Decoded, PipeDecoder
from pyModeS.position import airborne_position_with_ref

from modules.adsb.constants import LOCAL_MAX_SPEED_KT, LOCAL_REF_MAX_AGE_SEC
from modules.adsb.message import AdsbMessage

logger = logging.getLogger(__name__)

FLUSH_INTERVAL_SEC: float = 5.0

# TD-54-6 fix. pyModeS 3.3.0 sets crc_valid = True unconditionally for
# DF4/DF5 (message.py: `self.crc_valid = self.df in (0, 4, 5, 11, 16, 20,
# 21)`) - it is not an independent integrity check for these formats, only
# a "this is a syntactically ICAO-shaped 24-bit value" statement. Upgrading
# pyModeS does not fix this either: 3.5+ makes crc_valid None instead of
# True for DF4/5 without an icao_hint, which our `not crc_valid` check
# treats identically to False, silently rejecting every DF4/5 frame instead.
# Either way, DF4/5 need their own independent verification, which is what
# _trusted_icaos below provides.
TRUSTED_ICAO_TTL_SEC: float = 300.0


def _haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Return the great-circle distance between degree coordinates in km."""
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    dphi = phi2 - phi1
    dlambda = math.radians(lon2 - lon1)
    a = (
        math.sin(dphi / 2.0) ** 2
        + math.cos(phi1) * math.cos(phi2) * math.sin(dlambda / 2.0) ** 2
    )
    return 6371.0 * 2.0 * math.asin(math.sqrt(min(1.0, max(0.0, a))))


class AdsbDecoder:
    """Validate and decode ADS-B hex strings into ``AdsbMessage`` objects.

    This decoder uses pyModeS ``PipeDecoder`` to accumulate per-ICAO state
    and resolve CPR (Compact Position Reporting) even/odd frame pairs globally.
    No fixed reference position is required: an initial global pair seeds the
    aircraft's own reference for later single airborne frames. Local fixes need
    a reference at most 30 s old and must pass a speed-plus-2-km distance gate.
    Newer global fixes take precedence even when they disagree with that track.

    Parameters:
        pair_window (10.0 s): maximum time between even and odd frames in a
            pair.  Frames outside this window are discarded.
        eviction_ttl (300.0 s): per-ICAO state is dropped after this many
            seconds of silence, preventing unbounded memory growth.

    Bootstrap / flush mechanism:
        PipeDecoder holds the first few position pairs in a bootstrap buffer to
        avoid false positives from noise.  By default an aircraft needs ~5
        position pairs (~10 frames, ~5 s at typical 2 Hz) before positions are
        released.  ``flush()`` is called automatically every
        ``FLUSH_INTERVAL_SEC`` seconds during ``decode()`` to release
        bootstrap-held positions for aircraft that have generated one or more
        candidate pairs. Positions can therefore appear at the next flush
        after the first pair.
        The wrapper harvests resolved dictionaries with their original frame
        timestamps (estimated capture times from the subscriber) and skips
        positions older than an already released fix.

    DF4/DF5 trust gate (TD-54-6):
        DF4 (altitude reply) and DF5 (identity reply) do not carry the ICAO
        in plaintext - it is recovered from the CRC-24 remainder of the
        whole frame, which pyModeS reports as unconditionally "valid" for
        these formats (there is no independent check possible without prior
        knowledge of a real ICAO). Left unguarded, this means noise or
        corrupted frames that happen to land on df=4 or df=5 are accepted
        as genuine surveillance replies with a plausible-looking but
        meaningless ICAO.

        To close this gap, a DF4/DF5-derived ICAO is only trusted if the
        same ICAO has been seen in a genuine CRC-valid DF17/18 extended
        squitter (which *does* have a real, independent 24-bit checksum)
        within the last ``TRUSTED_ICAO_TTL_SEC`` seconds. This mirrors the
        pattern pyModeS's own PipeDecoder uses internally for DF20/21
        (``icao_verified``), extended to cover DF4/5 too, since neither
        this pyModeS version's ``crc_valid`` nor its ``icao_verified``
        field covers DF4/5 at all.

    Limitations:
        - Surface position messages (typecodes 5-8) are not decoded because
          ``surface_ref`` is not passed to PipeDecoder.  Only airborne
          position messages (typecodes 9-18) are resolved.
    """

    def __init__(self) -> None:
        """Initialise decoding, caches, counters and frame-time pruning."""
        self._pipe: PipeDecoder = PipeDecoder(
            pair_window=10.0,
            eviction_ttl=300.0,
        )
        self._last_flush_ts: float = time.monotonic()
        self._last_position_prune_ts: float | None = None
        self._pending_bootstrap: list[tuple[Decoded, str, float]] = []
        self._last_fix: dict[str, tuple[float, float, float]] = {}
        self._last_released_ts: dict[str, float] = {}
        self._stats: dict[str, int] = dict.fromkeys(
            (
                "frames_in", "accepted", "position_frames", "positions_global",
                "positions_local", "local_rejected", "global_local_disagree",
                "harvest_released", "harvest_skipped_stale",
            ),
            0,
        )
        # icao -> epoch timestamp of the most recent genuine CRC-valid
        # DF17/18 frame seen for that ICAO. Gates DF4/DF5 trust (TD-54-6).
        self._trusted_icaos: dict[str, float] = {}

    def decode(self, raw_hex: str, timestamp: float | None = None) -> AdsbMessage | None:
        """Decode a frame, preferring global positions over aircraft-local CPR.

        Position caches and the trusted-ICAO cache are pruned every
        ``FLUSH_INTERVAL_SEC`` seconds of frame time, independently of
        internal or external bootstrap flushes.

        Args:
            raw_hex: 28-character hex string (14 bytes) from the demodulator.
            timestamp: Unix epoch frame time, also used for pair matching,
                cache freshness and message timestamps. The subscriber passes
                an estimated capture time. Defaults to ``time.time()``, which
                is a decode time.

        Returns:
            ``AdsbMessage`` on success, or ``None`` if the frame is not a
            valid ADS-B extended squitter, or (for DF4/DF5) if its ICAO has
            not been recently confirmed via genuine DF17/18 traffic.
        """
        self._stats["frames_in"] += 1
        if not raw_hex or len(raw_hex) != 28:
            return None

        now = time.monotonic()
        should_flush = now - self._last_flush_ts >= FLUSH_INTERVAL_SEC

        ts = timestamp if timestamp is not None else time.time()

        if (
            self._last_position_prune_ts is None
            or ts - self._last_position_prune_ts >= FLUSH_INTERVAL_SEC
        ):
            self._prune_position_state(ts)
            self._prune_trusted_icaos(ts)
            self._last_position_prune_ts = ts

        if should_flush:
            self._pipe.flush()
            self._last_flush_ts = now

        try:
            result = self._pipe.decode(raw_hex, timestamp=ts)
        except Exception:
            logger.debug("ADS-B PipeDecoder failed for %s", raw_hex, exc_info=True)
            return None

        if not isinstance(result, dict):
            return None

        if not result.get("crc_valid", False):
            return None

        df = result.get("df")
        if df not in (4, 5, 17, 18):
            return None

        icao = str(result.get("icao", ""))
        if not icao:
            return None

        # Typecode is a DF17/18-only concept - it subdivides ADS-B extended
        # squitters into position / callsign / velocity / etc. DF4 (altitude
        # reply) and DF5 (identity reply) are Mode S surveillance replies with
        # no typecode field at all, so this validation must not apply to them
        # or every DF4/DF5 frame would be dropped here (typecode is None).
        if df in (17, 18):
            typecode = result.get("typecode")
            if typecode is None or not (1 <= typecode <= 22):
                return None
            # Genuine extended squitter, genuinely CRC-checked - this ICAO
            # is now trusted for DF4/DF5 gating (TD-54-6).
            self._trusted_icaos[icao] = ts
        else:  # df in (4, 5)
            trusted_at = self._trusted_icaos.get(icao)
            if trusted_at is None or (ts - trusted_at) > TRUSTED_ICAO_TTL_SEC:
                return None

        msg = self._build_message(result, raw_hex, ts)
        if msg is None:
            return None
        self._stats["accepted"] += 1
        airborne = df in (17, 18) and 9 <= result["typecode"] <= 18
        if airborne:
            self._stats["position_frames"] += 1
        if msg.latitude is not None and msg.longitude is not None:
            self._record_global_fix(msg, ts)
            self._stats["positions_global"] += 1
        elif airborne and msg.latitude is None:
            position = self._decode_local(result, icao, ts)
            if position is not None:
                msg.latitude, msg.longitude = position
                self._last_fix[icao] = (*position, ts)
                self._stats["positions_local"] += 1
        if msg.latitude is not None and msg.longitude is not None:
            self._last_released_ts[icao] = max(
                ts, self._last_released_ts.get(icao, ts)
            )
        if msg.latitude is None and result.get("cpr_lat") is not None:
            self._pending_bootstrap.append((result, raw_hex, ts))
        return msg

    def _decode_local(
        self, result: Decoded, icao: str, ts: float,
    ) -> tuple[float, float] | None:
        """Resolve raw airborne CPR against a recent fix and check motion."""
        fix = self._last_fix.get(icao)
        if fix is None:
            return None
        lat_ref, lon_ref, fix_ts = fix
        dt = ts - fix_ts
        if not 0.0 <= dt <= LOCAL_REF_MAX_AGE_SEC:
            return None
        cpr_format = result.get("cpr_format")
        cpr_lat = result.get("cpr_lat")
        cpr_lon = result.get("cpr_lon")
        if cpr_format is None or cpr_lat is None or cpr_lon is None:
            return None
        try:
            # pyModeS v3 requires raw 17-bit integers, never fractions.
            if (
                type(cpr_format) is not int or cpr_format not in (0, 1)
                or type(cpr_lat) is not int or not 0 <= cpr_lat < 131072
                or type(cpr_lon) is not int or not 0 <= cpr_lon < 131072
            ):
                self._stats["local_rejected"] += 1
                return None
            position = airborne_position_with_ref(
                cpr_format, cpr_lat, cpr_lon, lat_ref, lon_ref,
            )
            if position is not None:
                lat, lon = position
                if (
                    math.isfinite(lat) and math.isfinite(lon)
                    and -90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0
                    and _haversine_km(lat_ref, lon_ref, lat, lon)
                    <= LOCAL_MAX_SPEED_KT * 1.852 * max(dt, 0.0) / 3600.0 + 2.0
                ):
                    return lat, lon
        except (TypeError, ValueError, OverflowError):
            logger.debug("ADS-B local CPR failed for %s", icao, exc_info=True)
        self._stats["local_rejected"] += 1
        return None

    def _record_global_fix(self, msg: AdsbMessage, ts: float) -> None:
        """Replace an older reference globally and log disagreements."""
        if msg.latitude is None or msg.longitude is None:
            return
        fix = self._last_fix.get(msg.icao)
        if fix is not None:
            lat, lon, fix_ts = fix
            if ts <= fix_ts:
                return
            distance = _haversine_km(lat, lon, msg.latitude, msg.longitude)
            limit = (
                LOCAL_MAX_SPEED_KT * 1.852 * abs(ts - fix_ts) / 3600.0 + 2.0
            )
            if distance > limit:
                self._stats["global_local_disagree"] += 1
                logger.debug(
                    "ADS-B global/local disagreement for %s: %.3f km",
                    msg.icao, distance,
                )
        self._last_fix[msg.icao] = (msg.latitude, msg.longitude, ts)

    def _prune_position_state(self, now_ts: float) -> None:
        """Evict fixes and releases older than 300 s on a frame-time cadence.

        decode() schedules this independently of bootstrap flushes, using
        frame decode timestamps for both the cadence and entry ages.
        """
        for icao, (_, _, ts) in list(self._last_fix.items()):
            if now_ts - ts > 300.0:
                del self._last_fix[icao]
        for icao, ts in list(self._last_released_ts.items()):
            if now_ts - ts > 300.0:
                del self._last_released_ts[icao]

    def stats(self) -> dict[str, int]:
        """Return cumulative counts as a copy, without a lock.

        frames_in counts every decode call; accepted counts valid returned
        messages; position_frames counts accepted airborne typecodes 9-18.
        Global/local position counts count released positions, including global
        harvests. local_rejected counts invalid or implausible local attempts.
        Disagreements count newer global fixes beyond the motion gate.
        The existing TD-48-1 stop() race is accepted, so snapshots are not
        synchronised.
        """
        return self._stats.copy()

    def _prune_trusted_icaos(self, now_ts: float) -> None:
        """Drop trusted-ICAO entries older than ``TRUSTED_ICAO_TTL_SEC``.

        decode() schedules this every ``FLUSH_INTERVAL_SEC`` seconds of
        frame time, independently of internal or external bootstrap flushes,
        so the cache can't grow unbounded over a long-running session.

        Args:
            now_ts: Current epoch timestamp to measure staleness against.
        """
        stale = [
            icao
            for icao, trusted_at in self._trusted_icaos.items()
            if now_ts - trusted_at > TRUSTED_ICAO_TTL_SEC
        ]
        for icao in stale:
            del self._trusted_icaos[icao]

    def _build_message(
        self, result: Decoded, raw_hex: str, ts: float,
    ) -> AdsbMessage | None:
        """Construct a message stamped with its frame's UTC decode time.

        Args:
            result: The result dict from ``PipeDecoder.decode()``.
            raw_hex: The original 28-character hex string.
            ts: Unix epoch frame decode time, retained across harvest.

        Returns:
            ``AdsbMessage`` on success, or ``None`` if the result dict has
            no valid ICAO address.
        """
        icao = str(result.get("icao", ""))
        if not icao:
            return None

        callsign = result.get("callsign")
        if callsign:
            callsign = callsign.strip()
            if callsign == "":
                callsign = None

        altitude_ft = result.get("altitude")
        if altitude_ft is not None:
            altitude_ft = int(altitude_ft)

        groundspeed = result.get("groundspeed")
        if groundspeed is not None:
            groundspeed = float(groundspeed)

        track = result.get("track")
        if track is None:
            track = result.get("heading")
        if track is not None:
            track = float(track)

        vertical_rate = result.get("vertical_rate")
        if vertical_rate is not None:
            vertical_rate = int(vertical_rate)

        squawk = result.get("squawk")
        if squawk is not None:
            squawk = str(squawk).strip() or None

        return AdsbMessage(
            icao=icao,
            callsign=callsign,
            altitude_ft=altitude_ft,
            latitude=result.get("latitude"),
            longitude=result.get("longitude"),
            groundspeed=groundspeed,
            track=track,
            vertical_rate=vertical_rate,
            raw_hex=raw_hex,
            squawk=squawk,
            timestamp=datetime.fromtimestamp(ts, timezone.utc),
        )

    def flush(self) -> list[AdsbMessage]:
        """Harvest global bootstrap positions newer than the last released fix.

        Calls the underlying ``PipeDecoder.flush()``, which retro-fills
        latitude/longitude on the ``Decoded`` result dicts that were held
        in the bootstrap buffer.  This method then collects those newly-
        resolved positions using their original frame timestamps (estimated
        capture times from the subscriber). Newer global fixes replace local
        references; older fixes cannot rewind them.
        Harvests at or before the newest released position are skipped.

        Subsequent single frames can use a recent harvested global fix as
        their aircraft-local reference; fresh global pairs take precedence.

        Returns:
            A list of ``AdsbMessage`` objects whose positions were resolved
            by the flush. Returns an empty list if no newer positions resolved.
        """
        self._pipe.flush()
        self._last_flush_ts = time.monotonic()

        harvested: list[AdsbMessage] = []
        for result, raw_hex, ts in self._pending_bootstrap:
            lat = result.get("latitude")
            lon = result.get("longitude")
            if lat is not None and lon is not None:
                msg = self._build_message(result, raw_hex, ts)
                if msg is not None:
                    self._record_global_fix(msg, ts)
                    released_ts = self._last_released_ts.get(
                        msg.icao, float("-inf"),
                    )
                    if ts <= released_ts:
                        self._stats["harvest_skipped_stale"] += 1
                        continue
                    self._last_released_ts[msg.icao] = ts
                    self._stats["positions_global"] += 1
                    self._stats["harvest_released"] += 1
                    harvested.append(msg)
        self._pending_bootstrap.clear()
        return harvested
