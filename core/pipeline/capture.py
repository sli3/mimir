"""
capture.py — IQ capture and save pipeline for the Mimir RF Scanner

Legal: Receive-only. Radiocommunications Act 1992 (Cth).
       No transmission. Jurisdiction: AU/SA. Authority: ACMA.
"""

import logging
import threading
from datetime import datetime
from pathlib import Path

import numpy as np
import sigmf

from core.device.hackrf_rx import HackRFReceiver
from core.device.pluto_rx import PlutoReceiver
from core.device.profiles import DEVICE_PROFILES

logger = logging.getLogger(__name__)

_SAVE_NAME_LOCK = threading.Lock()

_LEGAL_DESCRIPTION = (
    "Mimir RF Scanner — passive receive only. "
    "Radiocommunications Act 1992 (Cth). ACMA jurisdiction. "
    "No transmission."
)

# The seven measurement keys from fingerprint_spectrum() written into
# SigMF metadata under the nested "mimir:fingerprint" global field.
# fingerprint_spectrum() returns 14 keys; the remaining seven are
# threshold/diagnostic internals (signal_threshold_db, snr_margin_db,
# peak_bin_power_db, burst_ratio_db, expected_noise_ratio_db,
# burst_excess_db, is_burst) that describe the detection pipeline rather
# than the captured spectrum, so they stay out of the recording.
_FINGERPRINT_METADATA_KEYS = (
    "peak_freq_hz",
    "peak_power_db",
    "noise_floor_db",
    "snr_db",
    "bandwidth_hz",
    "occupied_bins",
    "spectral_flatness",
)


def capture_iq(
    freq_hz: float,
    num_samples: int,
    sample_rate_hz: float,
    lna_gain_db: float,
    vga_gain_db: float,
) -> np.ndarray:
    """
    Capture IQ samples from the HackRF One at the specified frequency.

    IQ samples are complex numbers representing the radio signal at each
    instant in time. The real part (I) and imaginary part (Q) together
    encode both amplitude and phase information.

    Args:
        freq_hz: Centre frequency to tune to in Hz.
                 Example: 98_000_000 for 98 MHz FM broadcast.
        num_samples: Number of IQ samples to capture.
                     At 2 MHz sample rate, 1_000_000 samples = 0.5 seconds.
        sample_rate_hz: Samples per second. HackRF supports up to 20 MHz.
        lna_gain_db: LNA (low-noise amplifier) gain, 0-40 dB.
        vga_gain_db: VGA (variable gain amplifier) gain, 0-62 dB.

    Returns:
        numpy.ndarray of shape (num_samples,) and dtype complex64.

    Raises:
        RuntimeError: If no HackRF is found or capture fails.
    """
    sdr = HackRFReceiver(
        center_freq_hz=freq_hz,
        sample_rate_hz=sample_rate_hz,
        lna_gain_db=lna_gain_db,
        vga_gain_db=vga_gain_db,
    )

    try:
        with sdr:
            logger.info(
                "Capturing %d samples at %.3f MHz",
                num_samples,
                freq_hz / 1e6,
            )
            samples = sdr.read_samples(num_samples)
            logger.info("Captured %d IQ samples", len(samples))
            return samples
    except RuntimeError as err:
        logger.error("IQ capture failed: %s", err)
        raise


def capture_iq_pluto(
    freq_hz: float,
    num_samples: int,
    sample_rate_hz: float,
    gain_db: float,
    bandwidth_hz: float | None = None,
) -> np.ndarray:
    """
    Capture IQ samples from the ADALM-PLUTO at the specified frequency.

    The Pluto uses a SINGLE combined gain stage (0-74.5 dB), NOT the
    split LNA/VGA pair the HackRF uses, so this function takes one
    gain_db argument where capture_iq takes two. There is deliberately
    no automatic translation between the two gain models here. As
    documented in core/device/profiles.py: "There is no correct
    automatic translation from a split pair to a single combined
    figure." The two HackRF stages sit at different points in the
    receive chain and contribute differently to noise and linearity,
    so any mechanical mapping would be a fiction. Callers must pass a
    native Pluto gain directly, calibrated for the Pluto itself.

    PlutoReceiver already enforces the receive-only constraint
    internally: it guards every transmit-capable entry point so any
    such call raises before touching hardware. This function therefore
    only ever drives the RX path (open, read_samples, close).

    Args:
        freq_hz: Centre frequency to tune to in Hz.
                 Example: 1_090_000_000 for 1090 MHz ADS-B.
        num_samples: Number of IQ samples to capture.
                     At 2 MHz sample rate, 256_000 samples = 0.128 seconds.
        sample_rate_hz: Samples per second. Mimir uses 2 MHz, well
                        inside the Pluto's USB 2.0 throughput cap.
        gain_db: Combined receive gain, 0-74.5 dB.
        bandwidth_hz: RF filter bandwidth in Hz. If None, PlutoReceiver
                      defaults it to sample_rate_hz.

    Returns:
        numpy.ndarray of shape (num_samples,) and dtype complex64.

    Raises:
        ValueError: If gain_db is outside 0-74.5 dB. Raised by
                    PlutoReceiver and propagated unchanged.
        RuntimeError: If no Pluto is found or capture fails.
    """
    sdr = PlutoReceiver(
        center_freq_hz=freq_hz,
        sample_rate_hz=sample_rate_hz,
        gain_db=gain_db,
        bandwidth_hz=bandwidth_hz,
    )

    try:
        with sdr:
            logger.info(
                "Capturing %d samples at %.3f MHz",
                num_samples,
                freq_hz / 1e6,
            )
            samples = sdr.read_samples(num_samples)
            logger.info("Captured %d IQ samples", len(samples))
            return samples
    except RuntimeError as err:
        logger.error("IQ capture failed: %s", err)
        raise


def _unique_base_path(output_dir: Path, freq_hz: float) -> Path:
    """Choose a free SigMF base through _999; caller must hold _SAVE_NAME_LOCK."""
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    base_name = f"capture_{int(freq_hz)}hz_{timestamp}"
    for number in range(1, 1000):
        suffix = "" if number == 1 else f"_{number}"
        candidate = output_dir / f"{base_name}{suffix}"
        if not (
            candidate.with_suffix(".sigmf-meta").exists()
            or candidate.with_suffix(".sigmf-data").exists()
        ):
            return candidate
    raise FileExistsError(f"All SigMF names through {base_name}_999 are taken")


def _build_sigmf_metadata(
    samples: np.ndarray, sample_rate_hz: float, device: str
) -> sigmf.SigMFFile:
    """Build shared SigMF globals in order, failing fast on unknown devices."""
    meta = sigmf.fromarray(samples)
    meta.sample_rate = sample_rate_hz
    # DEVICE_PROFILES is the single source of truth for the human-readable
    # hardware name; an unknown device key fails fast here with a KeyError.
    meta.hw = DEVICE_PROFILES[device]["display_name"]
    # Legal provenance travels with every capture as a free-text global field.
    meta.description = _LEGAL_DESCRIPTION
    # Declare the mimir: extension namespace (SigMF spec requires custom
    # namespaces to be declared; an undeclared one is a DeprecationWarning
    # today and a ValidationError in future versions). The plain
    # name/version/optional keys match the sigmf 1.11.x schema.
    meta.set_global_field(
        sigmf.EXTENSIONS_KEY,
        [{"name": "mimir", "version": "1.0.0", "optional": True}],
    )
    # mimir: vendor-namespace custom field for programmatic device identity.
    meta.set_global_field("mimir:device_profile", device)
    return meta


def _write_sigmf_metadata(
    meta: sigmf.SigMFFile,
    capture_meta: dict,
    output_dir: Path,
    freq_hz: float,
) -> Path:
    """Merge the capture record and save under the shared naming/write lock."""
    # fromarray() pre-creates a bare capture at start_index=0; this call
    # merges our metadata into it rather than appending.
    meta.add_capture(start_index=0, metadata=capture_meta)

    # Keep name selection and writing together so request threads cannot
    # choose the same base. SigMF retains its default overwrite=False.
    with _SAVE_NAME_LOCK:
        base_path = _unique_base_path(output_dir, freq_hz)
        meta.tofile(base_path)
    return Path(str(base_path) + ".sigmf-meta")


def save_capture(
    samples: np.ndarray,
    freq_hz: float,
    sample_rate_hz: float,
    device: str = "hackrf",
    output_dir: Path = Path("data/captures"),
    bandwidth_hz: float | None = None,
    fingerprint: dict | None = None,
    *,
    receiver_settings: dict | None = None,
) -> Path:
    """
    Save IQ samples as a SigMF recording (.sigmf-data + .sigmf-meta pair).

    SigMF (Signal Metadata Format) makes captures self-describing: the
    sample rate, centre frequency, hardware and datatype travel with the
    raw samples, so the recording is readable by any SigMF-compatible
    tool (GNU Radio, inspectrum, iqengine) without external knowledge of
    how it was captured. Shared helpers build the common metadata and
    coordinate naming and writing with save_recording().

    The device identity is stored in the JSON metadata only, never in
    the filename. The filename stays controlled (numeric frequency plus
    timestamp, with an optional numeric suffix) so no caller-controlled
    string can influence the path.

    This function is device-agnostic and RECEIVE-ONLY: it writes files
    and nothing else. It performs no software DSP - bandwidth_hz is
    recorded as metadata only (the operator's declared RF filter width);
    any actual narrowing happened in the device's analogue filter at
    capture time.

    Args:
        samples: numpy array of complex64 IQ samples to save.
        freq_hz: Centre frequency in Hz. Recorded in the filename and in
                 the SigMF capture record (core:frequency).
        sample_rate_hz: Samples per second. Required — recorded as the
                        SigMF core:sample_rate global field; without it
                        the capture cannot be interpreted.
        device: Device profile name - a DEVICE_PROFILES driver key
                ("hackrf" / "plutosdr"). Stored in the SigMF metadata
                under the custom global field "mimir:device_profile"
                (the mimir: vendor-namespace prefix is the
                SigMF-spec-compliant way to carry non-core fields), and
                its DEVICE_PROFILES display_name is recorded in core:hw.
                Defaults to "hackrf".
        output_dir: Directory to save the files in. Created if it does
                    not exist. Defaults to Path("data/captures").
        bandwidth_hz: RF filter bandwidth the caller declared, in Hz,
                      recorded as given whether or not the capture device
                      applied it (HackRF has no settable RF filter).
                      Recorded as core:bandwidth in the
                      capture record at sample index 0. If None the key
                      is omitted entirely. Metadata only - no samples
                      are filtered, cropped, or resampled here.
        fingerprint: Spectral fingerprint dict as returned by
                     fingerprint_spectrum(). When provided, the seven
                     measurement keys in _FINGERPRINT_METADATA_KEYS are
                     written as a single nested global field,
                     "mimir:fingerprint". When None (default) the field
                     is omitted entirely. Metadata only - the samples
                     on disk are never touched by the measurement.
        receiver_settings: Configured receiver gain (not measured), cycle
                     signal_threshold_db and declared antenna. Missing values
                     are stored as None; None omits the whole global field.

    Returns:
        Path to the .sigmf-meta file. This is the canonical handle for
        the recording; the sibling .sigmf-data file with the same base
        name holds the raw complex64 samples.

    Raises:
        KeyError: If device is not a DEVICE_PROFILES driver key. This is
                  deliberate fail-fast behaviour: the KeyError contains
                  the invalid device key.
        FileExistsError: If the plain name and every suffix up to _999
                         are taken by metadata or data files.

    Files written:
        {output_dir}/capture_{int(freq_hz)}hz_{YYYYMMDD_HHMMSS}[_N].sigmf-data
        {output_dir}/capture_{int(freq_hz)}hz_{YYYYMMDD_HHMMSS}[_N].sigmf-meta
        The optional _N suffix (_2 through _999) is used only when the
        plain name is taken.

    Metadata recorded:
        core:datatype    — "cf32_le" (from the complex64 array)
        core:sample_rate — sample_rate_hz
        core:hw          — DEVICE_PROFILES display_name (e.g. "HackRF One",
                           "ADALM-PLUTO")
        core:description — passive-receive legal provenance note
        core:frequency   — freq_hz (capture record at sample index 0)
        core:bandwidth   — bandwidth_hz (same capture record; only when
                           bandwidth_hz is not None)
        mimir:device_profile — device profile name (custom global field)
        mimir:receiver_settings - configured gain, signal_threshold_db and
                                  antenna (only when settings are provided)
        mimir:fingerprint  - nested dict of the seven spectral
                             measurement keys (only when fingerprint
                             is not None)
    """
    output_dir.mkdir(parents=True, exist_ok=True)

    meta = _build_sigmf_metadata(samples, sample_rate_hz, device)
    # Keep configured receiver provenance before fingerprints in both paths.
    if receiver_settings is not None:
        threshold = receiver_settings.get("signal_threshold_db")
        meta.set_global_field("mimir:receiver_settings", {
            "gain": receiver_settings.get("gain"),
            "signal_threshold_db": (
                float(threshold) if threshold is not None else None
            ),
            "antenna": receiver_settings.get("antenna"),
        })
    # mimir:fingerprint carries the spectral measurement taken from these
    # samples at capture time. Kept as one nested field (never flattened
    # to the top level) so the seven measurement keys travel as a unit.
    # The samples themselves are untouched - this is a measurement
    # recorded alongside the data, not signal processing applied to it.
    if fingerprint is not None:
        meta.set_global_field(
            "mimir:fingerprint",
            {k: fingerprint[k] for k in _FINGERPRINT_METADATA_KEYS},
        )
    # bandwidth_hz is metadata only (core:bandwidth), with no software DSP;
    # on Pluto the analogue RF filter does the actual narrowing, and
    # HackRF has no settable bandwidth at all.
    capture_meta = {sigmf.FREQUENCY_KEY: freq_hz}
    if bandwidth_hz is not None:
        capture_meta["core:bandwidth"] = bandwidth_hz
    meta_path = _write_sigmf_metadata(meta, capture_meta, output_dir, freq_hz)
    logger.info("Saved SigMF capture to %s", meta_path)
    return meta_path


def save_recording(
    samples: np.ndarray,
    freq_hz: float,
    sample_rate_hz: float,
    device: str,
    fingerprint_sequence: list[dict],
    output_dir: Path = Path("data/captures"),
    *,
    receiver_settings: dict | None = None,
) -> Path:
    """
    Save an operator-controlled "Record" capture (Phase 68) as a SigMF
    recording (.sigmf-data + .sigmf-meta pair).

    Unlike save_capture() (a single scan cycle's samples with one
    spectral fingerprint), this saves a longer, operator-bounded
    recording: the concatenated samples of every scan cycle captured
    between the operator's start and stop actions, with ONE fingerprint
    entry PER CYCLE so any slice of the recording can be located and
    replayed later.

    The per-cycle entries are written as a JSON list under the
    "mimir:fingerprint_sequence" global field. Each entry carries the
    seven _FINGERPRINT_METADATA_KEYS measurement fields plus:

        sample_start   — int, cumulative sample offset of this cycle
                         into the concatenated buffer. Ground truth for
                         replay slicing: cycle N's samples occupy
                         [sample_start, sample_start + sample_count).
        sample_count   — int, number of samples this cycle contributed.
        timestamp_sec  — float, sample_start / sample_rate_hz. A
                         display convenience derived from sample_start;
                         sample_start remains the authoritative value.

    MUTUAL EXCLUSION CONTRACT: this function writes
    "mimir:fingerprint_sequence" and NEVER the singular
    "mimir:fingerprint" field; save_capture() does the reverse. A
    recorded file therefore always has exactly one of the two, by
    construction, with no either/or ambiguity for downstream readers.

    Defensive re-filtering: each caller-supplied entry is re-filtered
    through the SAME _FINGERPRINT_METADATA_KEYS allowlist used by
    save_capture(). Internal-only keys (signal_threshold_db,
    snr_margin_db, is_burst, etc.) are stripped even if the caller
    passes them, so this function has the same safety property as
    save_capture() regardless of what the caller hands over. The first
    recorded cycle's signal_threshold_db is stored separately in receiver
    settings, since a recording can span a focus change.

    Both save functions share helpers for the common SigMF metadata and
    capture-record merge, with name selection and writing under one lock.

    This function is device-agnostic and RECEIVE-ONLY: it writes files
    and nothing else. No hardware access, no DSP.

    Args:
        samples: numpy array of complex64 IQ samples - the concatenation
                 of every scan cycle captured during the recording.
        freq_hz: Centre frequency in Hz. The frequency at record START;
                 if the operator changed the focus frequency mid-
                 recording the recording continues but the file records
                 the start frequency (see ScanRunner's frequency-change
                 guard). Recorded in the filename and in the SigMF
                 capture record (core:frequency).
        sample_rate_hz: Samples per second. Recorded as the SigMF
                        core:sample_rate global field and used by the
                        scan loop to derive each entry's timestamp_sec.
        device: Device profile name - a DEVICE_PROFILES driver key
                ("hackrf" / "plutosdr"). Stored under
                "mimir:device_profile" and its DEVICE_PROFILES
                display_name is recorded in core:hw.
        fingerprint_sequence: Per-cycle fingerprint dicts, one per scan
                cycle, in capture order. Each must already carry
                sample_start / sample_count / timestamp_sec; the seven
                measurement keys are re-filtered through
                _FINGERPRINT_METADATA_KEYS here regardless of what else
                the caller included.
        output_dir: Directory to save the files in. Created if it does
                    not exist. Defaults to Path("data/captures").
        receiver_settings: Configured receiver gain (not measured), the first
                    recorded cycle's signal_threshold_db and declared antenna.
                    Missing values are stored as None; None omits the field.

    Returns:
        Path to the .sigmf-meta file. This is the canonical handle for
        the recording; the sibling .sigmf-data file with the same base
        name holds the raw complex64 samples.

    Raises:
        KeyError: If device is not a DEVICE_PROFILES driver key (same
                  fail-fast behaviour as save_capture()).
        FileExistsError: If the plain name and every suffix up to _999
                         are taken by metadata or data files.

    Files written:
        {output_dir}/capture_{int(freq_hz)}hz_{YYYYMMDD_HHMMSS}[_N].sigmf-data
        {output_dir}/capture_{int(freq_hz)}hz_{YYYYMMDD_HHMMSS}[_N].sigmf-meta
        The optional _N suffix (_2 through _999) is used only when the
        plain name is taken.

    Metadata recorded:
        core:datatype    — "cf32_le" (from the complex64 array)
        core:sample_rate — sample_rate_hz
        core:hw          — DEVICE_PROFILES display_name (e.g. "HackRF One",
                           "ADALM-PLUTO")
        core:description — passive-receive legal provenance note
        core:frequency   — freq_hz (capture record at sample index 0)
        mimir:device_profile — device profile name (custom global field)
        mimir:receiver_settings - configured gain, first recorded cycle's
                                  signal_threshold_db and antenna, if provided
        mimir:fingerprint_sequence — JSON list of per-cycle entries,
                           each the seven measurement keys plus
                           sample_start / sample_count / timestamp_sec
    """
    output_dir.mkdir(parents=True, exist_ok=True)

    meta = _build_sigmf_metadata(samples, sample_rate_hz, device)
    # Keep configured receiver provenance before fingerprints in both paths.
    if receiver_settings is not None:
        threshold = receiver_settings.get("signal_threshold_db")
        meta.set_global_field("mimir:receiver_settings", {
            "gain": receiver_settings.get("gain"),
            "signal_threshold_db": (
                float(threshold) if threshold is not None else None
            ),
            "antenna": receiver_settings.get("antenna"),
        })
    # Per-cycle fingerprint sequence. Each entry is re-filtered through
    # the same _FINGERPRINT_METADATA_KEYS allowlist save_capture() uses,
    # then extended with the three replay-slicing fields. Internal-only
    # keys are stripped here even if the caller passed them. The singular
    # "mimir:fingerprint" field is deliberately NEVER set by this
    # function - the two fields are mutually exclusive by construction.
    meta.set_global_field(
        "mimir:fingerprint_sequence",
        [
            {
                **{k: entry[k] for k in _FINGERPRINT_METADATA_KEYS},
                "sample_start": int(entry["sample_start"]),
                "sample_count": int(entry["sample_count"]),
                "timestamp_sec": float(entry["timestamp_sec"]),
            }
            for entry in fingerprint_sequence
        ],
    )
    capture_meta = {sigmf.FREQUENCY_KEY: freq_hz}
    meta_path = _write_sigmf_metadata(meta, capture_meta, output_dir, freq_hz)
    logger.info("Saved SigMF recording to %s", meta_path)
    return meta_path
