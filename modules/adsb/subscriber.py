"""AdsbSubscriber — IQ bus subscriber with decode thread lifecycle.

Receives raw IQ chunks from ScanRunner, demodulates and decodes them
in a background daemon thread, and broadcasts decoded aircraft messages.
Cumulative chunk, candidate frame and decoder counts are logged periodically,
with bold cyan emphasis on a colour-enabled stderr terminal.

Legal: passive receive only.  Radiocommunications Act 1992 (Cth).
Jurisdiction: AU / SA.  Authority: ACMA.
"""

import logging
import os
import queue
import sys
import threading
import time
from collections.abc import Callable

import numpy as np

from modules.adsb.constants import (
    AU_ADSB_FREQUENCY_HZ,
    FREQ_TOLERANCE_HZ,
    STATS_LOG_INTERVAL_SEC,
)
from modules.adsb.demodulator import AdsbDemodulator
from modules.adsb.decoder import FLUSH_INTERVAL_SEC, AdsbDecoder
from modules.adsb.bearing_tracker import BearingTracker

logger = logging.getLogger(__name__)


def _stats_colour_enabled() -> bool:
    """Check stderr and NO_COLOR at log time before adding ANSI emphasis."""
    return sys.stderr.isatty() and not os.environ.get("NO_COLOR")


class AdsbSubscriber:
    """Decode shared IQ chunks, broadcast reports and log cumulative counts."""

    def __init__(self, broadcast_fn: Callable, scan_result_fn: Callable | None = None) -> None:
        """Initialise callbacks, decoder state, frame timing and counts.

        Args:
            broadcast_fn: Called with an ``AdsbMessage`` when a frame
                          is successfully decoded.
            scan_result_fn: Optional callback for emitting scan_result events
                           with confirmed decoder output (confidence=1.0).
        """
        self._broadcast_fn = broadcast_fn
        self._scan_result_fn = scan_result_fn
        self._queue: queue.Queue = queue.Queue(maxsize=64)
        self._thread: threading.Thread | None = None
        self._running = False
        self._demodulator = AdsbDemodulator()
        self._decoder = AdsbDecoder()
        self._bearing_tracker = BearingTracker()
        self._last_harvest_ts: float = time.monotonic()
        self._last_stats_ts: float = time.monotonic()
        self._last_frame_ts: float | None = None
        self._iq_chunks: int = 0
        self._candidate_frames: int = 0

    def receive(
        self,
        iq_chunk: np.ndarray,
        freq_hz: float,
        sample_rate_hz: float,
    ) -> None:
        """Accept an IQ chunk if frequency is near the AU ADS-B frequency.

        Drops the chunk silently if the internal queue is full.
        The queued ``received_at`` estimates when the chunk's last sample
        arrived: ``receive()`` is called just after the SDR read, with a small
        offset added by any earlier subscribers.

        Args:
            iq_chunk: Complex64 IQ samples.
            freq_hz: Centre frequency of the chunk (Hz).
            sample_rate_hz: Sample rate of the chunk (Hz).
        """
        received_at = time.time()
        if abs(freq_hz - AU_ADSB_FREQUENCY_HZ) <= FREQ_TOLERANCE_HZ:
            try:
                self._queue.put_nowait(
                    (iq_chunk, freq_hz, sample_rate_hz, received_at)
                )
            except queue.Full:
                logger.debug("ADS-B queue full — dropping chunk")

    def start(self) -> None:
        """Start the daemon decode thread."""
        self._running = True
        self._thread = threading.Thread(target=self._decode_loop, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        """Signal shutdown, join the decode thread, then harvest positions.

        Calls ``flush()`` on the decoder to harvest any bootstrap-held
        ADS-B CPR positions that have accumulated but not yet been
        emitted, and broadcasts each harvested message via
        ``broadcast_fn`` and ``scan_result_fn`` after the join, even if the
        thread was never started. The join waits up to 2.0 seconds; if it
        times out, the final harvest can still overlap a running decode
        thread.
        """
        self._running = False
        if self._thread is not None:
            self._thread.join(timeout=2.0)
        self._harvest_and_broadcast()

    def _harvest_and_broadcast(self) -> None:
        """Flush the decoder and broadcast each harvested message.

        Shared by ``stop()`` (final harvest at shutdown) and by the
        periodic harvest inside ``_decode_loop()`` (live harvest of
        positions that pyModeS retro-fills into its bootstrap dicts).
        Both paths must produce the identical payload shape: bearing
        tracker update first, then attach bearing/range fields, then
        broadcast and scan_result callbacks.
        Shutdown harvest follows the decode thread join. If the join times
        out, this helper can still overlap the running decode thread; no
        lock is taken.
        """
        harvested = self._decoder.flush()
        for msg in harvested:
            report = self._bearing_tracker.update(msg)
            msg.bearing_deg = report.bearing_deg if report else None
            msg.delta_r_deg_per_sec = report.delta_r_deg_per_sec if report else None
            msg.range_nm = report.range_nm if report else None
            if self._broadcast_fn is not None:
                self._broadcast_fn(msg)
            if self._scan_result_fn is not None:
                self._scan_result_fn(msg)

    def _decode_loop(self) -> None:
        """Background loop: fetch IQ chunks, demodulate, decode, broadcast.

        For each successfully decoded ADS-B frame, calls ``broadcast_fn``
        to emit the ``adsb_aircraft`` event and ``scan_result_fn`` (if
        provided) to emit a ground-truth ``scan_result`` event that
        bypasses the LLM pipeline (confidence = 1.0).
        Counts dequeued IQ chunks and demodulated candidate frames, and logs
        those totals with decoder statistics on a monotonic 60 s cadence.
        Stats use bold cyan only on a stderr TTY with NO_COLOR unset or empty;
        the terminal and environment are checked for each stats log.
        Frames carry estimated capture times from chunk receipt and sample
        offset, kept non-decreasing across chunks. Demo sample rates can differ
        from producer pacing, otherwise causing chunk times to overlap.
        """
        while self._running:
            now = time.monotonic()
            if now - self._last_harvest_ts >= FLUSH_INTERVAL_SEC:
                try:
                    self._harvest_and_broadcast()
                except Exception:
                    logger.debug("ADS-B periodic harvest failed", exc_info=True)
                # Reset outside the try so a continuously failing harvest
                # retries on the FLUSH_INTERVAL_SEC cadence, not every iteration.
                self._last_harvest_ts = now
            if now - self._last_stats_ts >= STATS_LOG_INTERVAL_SEC:
                stats_message = (
                    "ADS-B stats: iq_chunks=%d candidate_frames=%d decoder=%s"
                )
                if _stats_colour_enabled():
                    stats_message = "\033[1;96m" + stats_message + "\033[0m"
                logger.info(
                    stats_message,
                    self._iq_chunks,
                    self._candidate_frames,
                    self._decoder.stats(),
                )
                self._last_stats_ts = now
            try:
                (
                    iq_chunk, freq_hz, sample_rate_hz, received_at,
                ) = self._queue.get(timeout=0.1)
            except queue.Empty:
                continue

            try:
                self._iq_chunks += 1
                frames = self._demodulator.demodulate_frames(iq_chunk)
                self._candidate_frames += len(frames)
                for raw_hex, start in frames:
                    frame_ts = (
                        received_at - (len(iq_chunk) - start) / sample_rate_hz
                    )
                    # Overlapping chunk estimates must not rewind frame time.
                    if (
                        self._last_frame_ts is not None
                        and frame_ts <= self._last_frame_ts
                    ):
                        frame_ts = self._last_frame_ts + 1e-6
                    self._last_frame_ts = frame_ts
                    msg = self._decoder.decode(raw_hex, timestamp=frame_ts)
                    if msg is not None:
                        logger.info(
                            "ADS-B decoded: ICAO %s callsign %s alt %s",
                            msg.icao,
                            msg.callsign,
                            msg.altitude_ft,
                        )
                        report = self._bearing_tracker.update(msg)
                        msg.bearing_deg = report.bearing_deg if report else None
                        msg.delta_r_deg_per_sec = report.delta_r_deg_per_sec if report else None
                        msg.range_nm = report.range_nm if report else None
                        if self._broadcast_fn is not None:
                            self._broadcast_fn(msg)
                        if self._scan_result_fn is not None:
                            self._scan_result_fn(msg)
            except Exception:
                logger.debug("ADS-B decode failed", exc_info=True)
