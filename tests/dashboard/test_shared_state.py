"""
tests/dashboard/test_shared_state.py
Mimir RF Scanner — Dashboard Shared State Tests

Tests for dashboard/shared_state.py constants.
"""

import sys
import os
import logging
from collections.abc import Iterator

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))

import dashboard.shared_state as shared_state
from dashboard.shared_state import (
    BAND_PROFILES,
    PLUTO_BAND_PROFILES,
    TRIGGER_ARMABLE_BANDS,
    band_key_for_freq,
    check_and_update_trigger_state,
    get_band_for_freq,
    get_last_trigger_value,
    is_trigger_armed,
    resolve_band_profile,
    set_last_trigger_value,
    set_trigger_armed,
)


class TestBandProfiles:
    """Tests for the BAND_PROFILES constant."""

    def test_fm_broadcast_lna_gain_is_calibrated(self):
        """fm_broadcast lna_gain_db must be 24 after calibration."""
        assert BAND_PROFILES["fm_broadcast"]["lna_gain_db"] == 24

    def test_fm_broadcast_vga_gain_is_calibrated(self):
        """fm_broadcast vga_gain_db must be 26 after calibration."""
        assert BAND_PROFILES["fm_broadcast"]["vga_gain_db"] == 26

    def test_aviation_gains_unchanged(self):
        """aviation gains must remain at their pre-calibration values."""
        assert BAND_PROFILES["aviation"]["lna_gain_db"] == 16
        assert BAND_PROFILES["aviation"]["vga_gain_db"] == 20

    def test_adsb_gains_unchanged(self):
        """adsb gains must remain at their pre-calibration values."""
        assert BAND_PROFILES["adsb"]["lna_gain_db"] == 24
        assert BAND_PROFILES["adsb"]["vga_gain_db"] == 24

    def test_all_entries_have_signal_threshold_db(self):
        """Every BAND_PROFILES entry must have a positive signal_threshold_db key."""
        for name, profile in BAND_PROFILES.items():
            assert "signal_threshold_db" in profile, f"{name} missing signal_threshold_db"
            assert isinstance(profile["signal_threshold_db"], (int, float)), f"{name} signal_threshold_db not numeric"
            assert profile["signal_threshold_db"] > 0, f"{name} signal_threshold_db not positive"


    def test_ais_in_band_profiles(self):
        """ais entry must exist in BAND_PROFILES with correct center frequency."""
        assert "ais" in BAND_PROFILES
        assert BAND_PROFILES["ais"]["center_freq_hz"] == 162_000_000
        assert BAND_PROFILES["ais"]["signal_threshold_db"] > 0

    def test_ais_centre_freq_matches_constants(self):
        """AIS centre freq in BAND_PROFILES must match AU_AIS_CENTRE_FREQ_HZ."""
        from modules.ais.constants import AU_AIS_CENTRE_FREQ_HZ
        assert BAND_PROFILES["ais"]["center_freq_hz"] == AU_AIS_CENTRE_FREQ_HZ

    def test_ais_gains_match_aviation_acars(self):
        """AIS gains (lna=16, vga=20) match aviation and ACARS VHF-low peers."""
        assert BAND_PROFILES["ais"]["lna_gain_db"] == 16
        assert BAND_PROFILES["ais"]["vga_gain_db"] == 20


class TestGetBandForFreq:
    """Tests for the get_band_for_freq helper."""

    def test_known_freq_returns_profile(self):
        """get_band_for_freq returns a dict for a known center_freq_hz."""
        result = get_band_for_freq(98_000_000)
        assert result is not None
        assert result["signal_threshold_db"] == BAND_PROFILES["fm_broadcast"]["signal_threshold_db"]

    def test_unknown_freq_returns_none(self):
        """get_band_for_freq returns None for a frequency not in BAND_PROFILES."""
        result = get_band_for_freq(100_000_000)
        assert result is None

    def test_none_input_returns_none(self):
        """get_band_for_freq returns None when passed None."""
        result = get_band_for_freq(None)
        assert result is None

    def test_returns_copy_not_reference(self):
        """get_band_for_freq returns a copy — mutations do not affect BAND_PROFILES."""
        result = get_band_for_freq(98_000_000)
        result["signal_threshold_db"] = 999.0
        assert BAND_PROFILES["fm_broadcast"]["signal_threshold_db"] != 999.0

    def test_ais_band_profile_lookup(self):
        """get_band_for_freq returns the AIS profile for 162.000 MHz."""
        result = get_band_for_freq(162_000_000)
        assert result is not None
        assert result["center_freq_hz"] == 162_000_000
        assert result["signal_threshold_db"] > 0

    def test_ais_ch1_freq_no_longer_matches(self):
        """get_band_for_freq(161_975_000) returns None after centre freq change to
        162.000 MHz. This documents the known frontend/backend gap: the frontend still
        sends 161.975 MHz (CH1) when the user clicks AIS, so the AIS band profile gains
        and threshold are not applied until the frontend is updated."""
        result = get_band_for_freq(161_975_000)
        assert result is None


class TestBandKeyForFreq:
    """Tests for the band_key_for_freq helper (Phase 37).

    band_key_for_freq returns the BAND_PROFILES KEY (not the profile dict),
    which is what band_supported_by_device() needs for the scan loop's
    unsupported-band guard.
    """

    def test_exact_match_known_bands(self):
        """Exact centre frequencies return their band keys."""
        assert band_key_for_freq(98_000_000) == "fm_broadcast"
        assert band_key_for_freq(1_090_000_000) == "adsb"
        assert band_key_for_freq(162_000_000) == "ais"

    def test_exact_match_98mhz_returns_fm_broadcast_not_noise_floor(self):
        """98 MHz must resolve to fm_broadcast, never noise_floor.

        Both profiles sit at 98 MHz; the first match in definition order
        wins, mirroring get_band_for_freq. The dashboard must never select
        the zero-gain noise_floor reference from a frequency change.
        """
        assert band_key_for_freq(98_000_000) == "fm_broadcast"
        assert band_key_for_freq(98_000_000) != "noise_floor"

    def test_off_centre_freq_returns_nearest_key(self):
        """100 MHz is nearer to FM (98 MHz) than aviation (127 MHz)."""
        assert band_key_for_freq(100_000_000) == "fm_broadcast"

    def test_nearest_excludes_noise_floor(self):
        """The nearest-match fallback must never return noise_floor.

        98.5 MHz is only 500 kHz from the noise_floor centre (98 MHz) but
        noise_floor is excluded from the candidate set, so the result is
        fm_broadcast.
        """
        assert band_key_for_freq(98_500_000) != "noise_floor"
        assert band_key_for_freq(98_500_000) == "fm_broadcast"

    def test_none_input_returns_none(self):
        """None in, None out — mirrors the other band helpers."""
        assert band_key_for_freq(None) is None

    def test_ais_off_centre_returns_ais(self):
        """161.5 MHz is nearer to AIS (162 MHz) than APRS (145.175 MHz)."""
        assert band_key_for_freq(161_500_000) == "ais"


class TestCaptureTriggerState:
    """Tests for the bandwidth-edge auto-capture trigger state.

    The armed flags and last bandwidth readings in Hz are shared across
    the whole test session, so every test snapshots and restores
    them via the autouse fixture below.
    """

    @pytest.fixture(autouse=True)
    def reset_trigger_state(self) -> Iterator[None]:
        """Isolate armed flags and bandwidth baselines around each test."""
        with shared_state.trigger_state_lock:
            saved_armed = dict(shared_state.trigger_armed)
            saved_values = dict(shared_state._trigger_last_value)
            shared_state.trigger_armed.update(
                {band: False for band in TRIGGER_ARMABLE_BANDS}
            )
            shared_state._trigger_last_value.update(
                {band: None for band in TRIGGER_ARMABLE_BANDS}
            )
        yield
        with shared_state.trigger_state_lock:
            shared_state.trigger_armed.clear()
            shared_state.trigger_armed.update(saved_armed)
            shared_state._trigger_last_value.clear()
            shared_state._trigger_last_value.update(saved_values)

    def test_armable_bands_are_the_four_provisional_bands(self) -> None:
        """Only the four bands with approved provisional minima may arm."""
        assert TRIGGER_ARMABLE_BANDS == frozenset(
            {"fm_broadcast", "aprs", "ism", "adsb"}
        )

    def test_default_state_is_disarmed_with_no_value(self) -> None:
        """Every armable band starts disarmed without a bandwidth baseline."""
        for band in TRIGGER_ARMABLE_BANDS:
            assert is_trigger_armed(band) is False
            assert get_last_trigger_value(band) is None

    def test_set_trigger_armed_rejects_non_armable_band(self) -> None:
        """A band outside TRIGGER_ARMABLE_BANDS raises ValueError, and the
        message must name the valid bands (mirroring capture.py's style)."""
        with pytest.raises(ValueError) as excinfo:
            set_trigger_armed("aviation", True)
        message = str(excinfo.value)
        assert "aviation" in message
        for valid in ("fm_broadcast", "aprs", "ism", "adsb"):
            assert valid in message

    def test_set_trigger_armed_rejects_noise_floor(self) -> None:
        """noise_floor is a baseline reference, not a signal band - it must
        be rejected even though it is a valid BAND_PROFILES key."""
        assert "noise_floor" in BAND_PROFILES
        with pytest.raises(ValueError):
            set_trigger_armed("noise_floor", True)

    def test_arm_bands_independently(self) -> None:
        """Arming one band must not arm any other."""
        set_trigger_armed("ism", True)
        assert is_trigger_armed("ism") is True
        for band in ("fm_broadcast", "aprs", "adsb"):
            assert is_trigger_armed(band) is False

    def test_disarm_after_arm(self) -> None:
        """Arming then disarming returns the band to not-armed."""
        set_trigger_armed("adsb", True)
        assert is_trigger_armed("adsb") is True
        set_trigger_armed("adsb", False)
        assert is_trigger_armed("adsb") is False

    def test_trigger_armed_snapshot_tracks_every_band(self) -> None:
        """Snapshots contain every armable band and reflect arm/disarm changes."""
        expected = {band: False for band in TRIGGER_ARMABLE_BANDS}
        assert shared_state.get_trigger_armed_snapshot() == expected
        for band in TRIGGER_ARMABLE_BANDS:
            set_trigger_armed(band, True)
            expected[band] = True
            assert shared_state.get_trigger_armed_snapshot() == expected
            set_trigger_armed(band, False)
            expected[band] = False
            assert shared_state.get_trigger_armed_snapshot() == expected

    def test_trigger_armed_snapshot_is_a_copy(self) -> None:
        """Mutating a browser snapshot cannot change the shared armed flags."""
        set_trigger_armed("adsb", True)
        snapshot = shared_state.get_trigger_armed_snapshot()
        snapshot["adsb"] = False
        snapshot["unknown"] = True
        assert shared_state.get_trigger_armed_snapshot() == {
            band: band == "adsb" for band in TRIGGER_ARMABLE_BANDS
        }

    def test_is_trigger_armed_unknown_band_returns_false(self) -> None:
        """An unknown band key reads as not-armed; the hot scan loop must
        never see an exception from this getter."""
        assert is_trigger_armed("not_a_band") is False

    def test_last_trigger_value_round_trip_per_band(self) -> None:
        """Setting a bandwidth baseline affects only the requested band."""
        set_last_trigger_value("ism", 12_500.0)
        assert get_last_trigger_value("ism") == 12_500.0
        assert get_last_trigger_value("adsb") is None
        assert get_last_trigger_value("fm_broadcast") is None

    def test_last_trigger_value_unknown_band_returns_none(self) -> None:
        """The getter is defensive: unknown keys read as None, no raise."""
        assert get_last_trigger_value("not_a_band") is None

    def test_set_last_trigger_value_accepts_none(self) -> None:
        """None is a valid stored value (fingerprint produced no bandwidth)."""
        set_last_trigger_value("aprs", 9_000.0)
        set_last_trigger_value("aprs", None)
        assert get_last_trigger_value("aprs") is None

    def test_set_trigger_armed_false_clears_last_value(self) -> None:
        """Disarming a band clears its stored last bandwidth reading.

        LIFE-01: without the clear, a re-armed band would compare its
        first new bandwidth reading against a stale pre-disarm value, letting
        the edge detector fire (or stay suppressed) off a baseline that
        no longer reflects the current spectrum.
        """
        set_trigger_armed("ism", True)
        set_last_trigger_value("ism", 15_000.0)
        assert get_last_trigger_value("ism") == 15_000.0
        set_trigger_armed("ism", False)
        assert get_last_trigger_value("ism") is None

    def test_set_trigger_armed_true_does_not_clear_last_value(self) -> None:
        """Arming a band must NOT clear its stored last bandwidth reading -
        only the disarm transition resets the edge baseline."""
        set_trigger_armed("adsb", True)
        # Disarm first so any leftover state from a prior session is
        # cleared by the disarm path under test above.
        set_trigger_armed("adsb", False)
        set_last_trigger_value("adsb", 8_000.0)
        set_trigger_armed("adsb", True)
        assert get_last_trigger_value("adsb") == 8_000.0

    def test_unarmed_check_and_update_does_not_write(self) -> None:
        """An unarmed band's last bandwidth entry is left untouched regardless
        of current_value (Phase 64b Path B: the write is gated on
        was_armed, preserving Phase 64's invariant that
        _trigger_last_value only reflects activity for armed bands)."""
        was_armed, prev_value = check_and_update_trigger_state("ism", 12_500.0)
        assert (was_armed, prev_value) == (False, None)
        assert get_last_trigger_value("ism") is None
        was_armed, prev_value = check_and_update_trigger_state("ism", None)
        assert (was_armed, prev_value) == (False, None)
        assert get_last_trigger_value("ism") is None

    def test_check_and_update_trigger_state_armed_band_returns_prev_and_writes(
        self,
    ) -> None:
        """An armed band returns the state observed at lock acquisition
        and records the new reading for the next cycle."""
        set_trigger_armed("aprs", True)
        was_armed, prev_value = check_and_update_trigger_state(
            "aprs", 18_000.0
        )
        # prev_value is None: just armed, no prior cycle has run.
        assert (was_armed, prev_value) == (True, None)
        assert get_last_trigger_value("aprs") == 18_000.0
        was_armed, prev_value = check_and_update_trigger_state(
            "aprs", 22_000.0
        )
        # prev_value is the 18_000.0 written by the previous call.
        assert (was_armed, prev_value) == (True, 18_000.0)
        assert get_last_trigger_value("aprs") == 22_000.0

    def test_check_and_update_trigger_state_disarm_clears_baseline_survives_next_cycle(
        self,
    ) -> None:
        """Direct TOCTOU-HELPER regression test: a disarm's clear must survive
        the scan loop's next cycle.

        With the atomic helper, a call for a disarmed band cannot
        resurrect the baseline the disarm just cleared - the was_armed
        gate means no write happens, and the read-and-check happen in
        the same critical section so no interleaved disarm can slip
        between them.
        """
        set_trigger_armed("adsb", True)
        check_and_update_trigger_state("adsb", 15_000.0)
        assert get_last_trigger_value("adsb") == 15_000.0
        # Disarm clears the reading per LIFE-01.
        set_trigger_armed("adsb", False)
        assert get_last_trigger_value("adsb") is None
        # Simulate the scan loop's next cycle after disarm: fingerprint
        # produced no bandwidth (None) and the band is disarmed.
        was_armed, prev_value = check_and_update_trigger_state("adsb", None)
        assert (was_armed, prev_value) == (False, None)
        # The disarm-clear survived: no baseline was resurrected.
        assert get_last_trigger_value("adsb") is None

    def test_check_and_update_trigger_state_armed_band_none_does_not_clobber(
        self,
    ) -> None:
        """Path B None-safety: a None reading on an armed band must not
        overwrite a real prior value."""
        set_trigger_armed("fm_broadcast", True)
        check_and_update_trigger_state("fm_broadcast", 12_000.0)
        assert get_last_trigger_value("fm_broadcast") == 12_000.0
        # Armed band, but the fingerprint produced no bandwidth this cycle.
        was_armed, prev_value = check_and_update_trigger_state(
            "fm_broadcast", None
        )
        assert (was_armed, prev_value) == (True, 12_000.0)
        assert get_last_trigger_value("fm_broadcast") == 12_000.0


class TestResolveBandProfile:
    """Tests for resolve_band_profile() (Phase 65, Finding A).

    The helper merges BAND_PROFILES with the PLUTO_BAND_PROFILES additive
    override so the live scan loop sees Pluto's calibrated per-band values
    on Pluto sessions, while HackRF sessions keep the BAND_PROFILES values
    byte-identically.
    """

    def test_resolve_band_profile_plutosdr_overlays_threshold_and_gain(self):
        """On Pluto, adsb resolves with the Pluto-calibrated 8.0 dB
        threshold and 30.0 combined gain, inheriting everything else from
        BAND_PROFILES."""
        resolved = resolve_band_profile("adsb", "plutosdr")
        # Overlaid from PLUTO_BAND_PROFILES — NOT the 3.0 dB HackRF value.
        assert resolved["signal_threshold_db"] == 10.0
        assert resolved["gain_db"] == 30.0
        # Inherited from the BAND_PROFILES base.
        assert resolved["crop_half_width_hz"] == 900_000
        assert resolved["center_freq_hz"] == 1_090_000_000
        # BAND_PROFILES["adsb"] has no burst_use_wide_window key, so the
        # resolved dict must not sprout one.
        assert "burst_use_wide_window" not in resolved
        # The split-gain keys survive so existing readers keep working.
        assert resolved["lna_gain_db"] == BAND_PROFILES["adsb"]["lna_gain_db"]
        assert resolved["vga_gain_db"] == BAND_PROFILES["adsb"]["vga_gain_db"]
        # supported/reason are not current_band fields and must not leak.
        assert "supported" not in resolved
        assert "reason" not in resolved
        # Phase 65 Fix B: fingerprint_trace_key lives on BAND_PROFILES
        # only; the Pluto overlay must inherit it via the base.copy() so
        # Pluto ADS-B can pick up psd_max_hold_db from a device-aware
        # resolved profile.
        assert resolved["fingerprint_trace_key"] == "psd_max_hold_db"

    def test_resolve_band_profile_hackrf_is_byte_identical_to_band_profiles(
        self,
    ):
        """On HackRF the resolved profile is the BAND_PROFILES entry
        unchanged (returned as a copy, not the canonical dict)."""
        resolved_adsb = resolve_band_profile("adsb", "hackrf")
        assert resolved_adsb == BAND_PROFILES["adsb"]
        assert resolved_adsb is not BAND_PROFILES["adsb"]
        # Regression guard on a second band.
        resolved_fm = resolve_band_profile("fm_broadcast", "hackrf")
        assert resolved_fm == BAND_PROFILES["fm_broadcast"]

    def test_resolve_band_profile_plutosdr_for_ism_overlays_threshold_and_gain(
        self,
    ):
        """Same merge behaviour for ism: Pluto's 3.0 dB threshold wins,
        BAND_PROFILES crop width is inherited."""
        resolved = resolve_band_profile("ism", "plutosdr")
        assert resolved["signal_threshold_db"] == (
            PLUTO_BAND_PROFILES["ism"]["signal_threshold_db"]
        )
        assert resolved["gain_db"] == PLUTO_BAND_PROFILES["ism"]["gain_db"]
        assert resolved["crop_half_width_hz"] == 250_000
        assert resolved["center_freq_hz"] == 915_000_000

    def test_resolve_band_profile_missing_pluto_keys_logs_warning_and_falls_back(
        self, monkeypatch, caplog
    ):
        """A Pluto-supported band missing an overlay key is a configuration
        error: the core.config.bands helper logs a warning and falls back to
        BAND_PROFILES rather than raising on the live hot path."""
        monkeypatch.delitem(PLUTO_BAND_PROFILES["ism"], "gain_db")
        with caplog.at_level(logging.WARNING, logger="core.config.bands"):
            resolved = resolve_band_profile("ism", "plutosdr")
        assert any(
            "gain_db" in record.message and "ism" in record.message
            for record in caplog.records
        )
        # gain_db has no BAND_PROFILES counterpart, so the fallback is
        # absence; signal_threshold_db still overlays (it was present).
        assert "gain_db" not in resolved
        assert resolved["signal_threshold_db"] == (
            PLUTO_BAND_PROFILES["ism"]["signal_threshold_db"]
        )
        # And the crop width still comes from the BAND_PROFILES base.
        assert resolved["crop_half_width_hz"] == (
            BAND_PROFILES["ism"]["crop_half_width_hz"]
        )

    def test_resolve_band_profile_plutosdr_unsupported_band_returns_base(self):
        """A band Pluto cannot receive resolves to the BAND_PROFILES base
        unchanged, with no warning — the overlay keys are legitimately
        absent on unsupported entries."""
        resolved = resolve_band_profile("acars", "plutosdr")
        assert resolved == BAND_PROFILES["acars"]
