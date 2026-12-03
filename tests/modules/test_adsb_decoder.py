"""Tests for AdsbDecoder — pyModeS PipeDecoder integration and validation gates."""

from datetime import datetime, timezone
from unittest.mock import MagicMock, call, patch

import pytest
from pyModeS import Decoded, PipeDecoder

from modules.adsb.constants import LOCAL_MAX_SPEED_KT, LOCAL_REF_MAX_AGE_SEC
from modules.adsb.decoder import FLUSH_INTERVAL_SEC, AdsbDecoder, _haversine_km
from modules.adsb.message import AdsbMessage

# Known-good DF17 ADS-B messages from pyModeS documentation/test fixtures.
IDENT_MSG = "8D406B902015A678D4D220AA4BDA"
VELOCITY_MSG = "8D485020994409940838175B284F"
POS_EVEN_MSG = "8D40058B58C901375147EFD09357"
POS_ODD_MSG = "8D40058B58C904A87F402D3B8C59"

# DF4 / DF5 Mode S surveillance replies (Phase 54). Real short squitters are
# 56-bit (14 hex), but the demodulator always emits 112-bit (28 hex) frames,
# so the fixtures are zero-padded to 28 hex, matching the demodulator output
# shape and the decoder's length gate. Verified against pyModeS 3.3.0
# PipeDecoder: DF4 decodes altitude 2850 ft, DF5 decodes squawk "7500".
DF4_MSG = "2006023AF07500" + "00" * 7   # DF4 altitude reply, 2850 ft
DF5_MSG = "28000AA2000000" + "00" * 7   # DF5 identity reply, squawk 7500

# The ICAO each fixture's address-parity resolves to. Verified empirically
# against real 3.3.0 PipeDecoder output — these are NOT arbitrary; they must
# match exactly for the TD-54-6 trust gate tests below to seed the correct
# entry. DF4_MSG and DF5_MSG resolve to two DIFFERENT ICAOs from each other
# and from IDENT_MSG's 406B90.
DF4_ICAO = "6BC876"
DF5_ICAO = "F03A37"


def _seed_trust(decoder: AdsbDecoder, icao: str, ts: float = 1.0) -> None:
    """Seed the decoder's DF4/DF5 trust cache via a synthetic DF17 result.

    Swaps in a MagicMock pipe for exactly one call — the same pattern this
    file already uses elsewhere for driving specific gate states directly
    — then restores a real PipeDecoder so the frame under test afterwards
    still goes through the genuine production decode path.
    """
    decoder._pipe = MagicMock()
    decoder._pipe.decode.return_value = {
        "df": 17, "crc_valid": True, "icao": icao, "typecode": 4,
    }
    decoder.decode("00" * 14, timestamp=ts)
    decoder._pipe = PipeDecoder(pair_window=10.0, eviction_ttl=300.0)


class TestAdsbDecoder:
    def test_decode_identification_message(self):
        """IDENT_MSG decodes to the expected ICAO address and callsign."""
        decoder = AdsbDecoder()
        msg = decoder.decode(IDENT_MSG)
        assert isinstance(msg, AdsbMessage)
        assert msg.icao == "406B90"
        assert msg.callsign == "EZY85MH"

    def test_decode_velocity_message(self):
        """VELOCITY_MSG decodes to the expected groundspeed."""
        decoder = AdsbDecoder()
        msg = decoder.decode(VELOCITY_MSG)
        assert isinstance(msg, AdsbMessage)
        assert msg.groundspeed == 159

    def test_single_position_frame_yields_no_position(self):
        """A single CPR frame gives no position before a pair is formed."""
        decoder = AdsbDecoder()
        msg = decoder.decode(POS_EVEN_MSG, timestamp=1000.0)
        if msg is not None:
            assert msg.latitude is None
            assert msg.longitude is None

    def test_position_after_pair_and_flush(self):
        """Even+odd pair followed by flush() yields a valid global position."""
        decoder = AdsbDecoder()
        t = 1000.0
        decoder.decode(POS_EVEN_MSG, timestamp=t)
        decoder.decode(POS_ODD_MSG, timestamp=t + 0.5)
        decoder.flush()
        msg_even = decoder.decode(POS_EVEN_MSG, timestamp=t + 2.0)
        msg_odd = decoder.decode(POS_ODD_MSG, timestamp=t + 2.5)
        positioned = next(
            (m for m in (msg_even, msg_odd) if m is not None and m.latitude is not None),
            None,
        )
        assert positioned is not None, (
            "Expected a position after pair+flush, but neither frame resolved one"
        )
        assert -90.0 <= positioned.latitude <= 90.0
        assert -180.0 <= positioned.longitude <= 180.0

    def test_non_position_fields_unaffected_by_accumulator(self):
        """Callsign, altitude, and groundspeed decode without needing a pair."""
        decoder = AdsbDecoder()
        ident_msg = decoder.decode(IDENT_MSG, timestamp=2000.0)
        assert isinstance(ident_msg, AdsbMessage)
        assert ident_msg.callsign == "EZY85MH"
        vel_msg = decoder.decode(VELOCITY_MSG, timestamp=2001.0)
        assert isinstance(vel_msg, AdsbMessage)
        assert vel_msg.groundspeed == 159

    def test_invalid_crc_returns_none(self):
        """Corrupting the last byte of a valid message causes rejection."""
        decoder = AdsbDecoder()
        corrupted = IDENT_MSG[:-2] + "00"
        assert decoder.decode(corrupted) is None

    def test_non_adsb_downlink_format_returns_none(self):
        """A DF11 all-call reply is rejected."""
        decoder = AdsbDecoder()
        df11 = "5D406B90E11A9F" + "00" * 7
        assert decoder.decode(df11) is None

    def test_empty_hex_returns_none(self):
        """Empty string is rejected without exception."""
        decoder = AdsbDecoder()
        assert decoder.decode("") is None

    def test_callsign_whitespace_stripped(self):
        """Trailing spaces in pyModeS callsign output are stripped."""
        decoder = AdsbDecoder()
        msg = decoder.decode(IDENT_MSG)
        assert msg is not None
        assert msg.callsign == "EZY85MH"
        assert not msg.callsign.endswith(" ")


class TestAdsbDecoderDf4Df5:
    """DF4/DF5 Mode S surveillance replies admitted by the Phase 54 df filter.

    All DF4/DF5 decodes here seed trust first (TD-54-6 gate) — a real DF4/DF5
    frame is only accepted once its ICAO has been confirmed via genuine
    DF17/18 traffic within the trust TTL.
    """

    def test_df4_frame_accepted(self):
        """A trusted DF4 altitude reply is accepted, not dropped."""
        decoder = AdsbDecoder()
        _seed_trust(decoder, DF4_ICAO)
        msg = decoder.decode(DF4_MSG, timestamp=2.0)
        assert isinstance(msg, AdsbMessage)
        assert msg.altitude_ft == 2850

    def test_df5_frame_accepted_and_squawk_populated(self):
        """A trusted DF5 identity reply is accepted and its squawk is populated."""
        decoder = AdsbDecoder()
        _seed_trust(decoder, DF5_ICAO)
        msg = decoder.decode(DF5_MSG, timestamp=2.0)
        assert isinstance(msg, AdsbMessage)
        assert msg.squawk == "7500"

    def test_df5_squawk_is_four_char_string(self):
        """The squawk value is exactly a 4-character string."""
        decoder = AdsbDecoder()
        _seed_trust(decoder, DF5_ICAO)
        msg = decoder.decode(DF5_MSG, timestamp=2.0)
        assert isinstance(msg.squawk, str)
        assert len(msg.squawk) == 4

    def test_df17_invalid_typecode_still_rejected(self):
        """Regression: typecode validation must still apply to DF17/18."""
        decoder = AdsbDecoder()
        decoder._pipe = MagicMock()
        decoder._pipe.decode.return_value = {
            "df": 17, "crc_valid": True, "icao": "406B90", "typecode": 25,
        }
        assert decoder.decode(IDENT_MSG) is None

    def test_df17_valid_typecode_still_decodes(self):
        """Regression: a valid DF17 still decodes exactly as before."""
        decoder = AdsbDecoder()
        msg = decoder.decode(IDENT_MSG)
        assert isinstance(msg, AdsbMessage)
        assert msg.icao == "406B90"
        assert msg.callsign == "EZY85MH"

    def test_df11_still_rejected(self):
        """A downlink format outside (4, 5, 17, 18) is still rejected."""
        decoder = AdsbDecoder()
        df11 = "5D406B90E11A9F" + "00" * 7
        assert decoder.decode(df11) is None

    def test_df4_crc_fail_rejected(self):
        """A frame failing CRC is rejected regardless of downlink format."""
        decoder = AdsbDecoder()
        decoder._pipe = MagicMock()
        decoder._pipe.decode.return_value = {
            "df": 4, "crc_valid": False, "icao": DF4_ICAO, "altitude": 2850,
        }
        assert decoder.decode(DF4_MSG) is None

    def test_df4_df5_fields_unset(self):
        """Fields DF4/DF5 do not carry are None on the decoded message."""
        decoder = AdsbDecoder()
        _seed_trust(decoder, DF4_ICAO, ts=1.0)
        _seed_trust(decoder, DF5_ICAO, ts=1.0)
        for raw in (DF4_MSG, DF5_MSG):
            msg = decoder.decode(raw, timestamp=2.0)
            assert isinstance(msg, AdsbMessage)
            assert msg.callsign is None
            assert msg.latitude is None
            assert msg.longitude is None
            assert msg.groundspeed is None
            assert msg.track is None

    def test_df4_df5_not_appended_to_bootstrap(self):
        """DF4/DF5 carry no CPR data, so they never enter the bootstrap buffer."""
        decoder = AdsbDecoder()
        _seed_trust(decoder, DF4_ICAO, ts=1.0)
        _seed_trust(decoder, DF5_ICAO, ts=1.0)
        assert decoder.decode(DF4_MSG, timestamp=2.0) is not None
        assert decoder.decode(DF5_MSG, timestamp=2.0) is not None
        assert decoder._pending_bootstrap == []


class TestAdsbDecoderTrustGate:
    """TD-54-6 fix: pyModeS 3.3.0's crc_valid for DF4/DF5 is unconditionally
    True (`self.crc_valid = self.df in (0, 4, 5, 11, 16, 20, 21)` in
    message.py) — it is not an independent check. Mimir enforces its own:
    a DF4/DF5-derived ICAO is only trusted once it has been confirmed by a
    genuine CRC-valid DF17/18 extended squitter for the same ICAO.
    """

    def test_df4_rejected_without_prior_trust(self):
        """A DF4 frame for an ICAO never seen via DF17/18 is rejected."""
        decoder = AdsbDecoder()
        assert decoder.decode(DF4_MSG, timestamp=1.0) is None

    def test_df5_rejected_without_prior_trust(self):
        """A DF5 frame for an ICAO never seen via DF17/18 is rejected."""
        decoder = AdsbDecoder()
        assert decoder.decode(DF5_MSG, timestamp=1.0) is None

    def test_df4_accepted_after_genuine_df17_for_same_icao(self):
        """DF4 is accepted once its own ICAO has real DF17 confirmation.

        Genuine DF17 traffic for a DIFFERENT ICAO (IDENT_MSG -> 406B90) does
        not accidentally trust DF4_MSG's ICAO (6BC876) — trust is per-ICAO.
        """
        decoder = AdsbDecoder()
        ident_msg = decoder.decode(IDENT_MSG, timestamp=1.0)
        assert ident_msg is not None
        assert ident_msg.icao == "406B90"
        assert decoder.decode(DF4_MSG, timestamp=1.5) is None

        _seed_trust(decoder, DF4_ICAO, ts=2.0)
        msg = decoder.decode(DF4_MSG, timestamp=2.5)
        assert isinstance(msg, AdsbMessage)
        assert msg.altitude_ft == 2850

    def test_trust_expires_after_ttl(self):
        """A DF4 frame is rejected once its trust entry has gone stale."""
        decoder = AdsbDecoder()
        _seed_trust(decoder, DF4_ICAO, ts=1000.0)
        msg = decoder.decode(DF4_MSG, timestamp=1000.0 + 299.0)
        assert isinstance(msg, AdsbMessage)
        msg2 = decoder.decode(DF4_MSG, timestamp=1000.0 + 301.0)
        assert msg2 is None

    def test_trust_refreshed_by_repeated_df17(self):
        """Repeated genuine DF17 traffic keeps the trust window rolling."""
        decoder = AdsbDecoder()
        _seed_trust(decoder, DF4_ICAO, ts=0.0)
        _seed_trust(decoder, DF4_ICAO, ts=250.0)
        msg = decoder.decode(DF4_MSG, timestamp=350.0)
        assert isinstance(msg, AdsbMessage)


def _position_result() -> Decoded:
    """Build an unresolved airborne result with raw 17-bit CPR fields."""
    return {
        "df": 17, "crc_valid": True, "icao": "ABC123", "typecode": 11,
        "cpr_format": 0, "cpr_lat": 12345, "cpr_lon": 67890,
        "latitude": None, "longitude": None,
    }


class TestAdsbDecoderLocalCpr:
    """Aircraft-relative CPR, global precedence and timestamp regressions."""

    @pytest.mark.parametrize(
        ("first_frame", "position_frame"),
        [(POS_EVEN_MSG, POS_ODD_MSG), (POS_ODD_MSG, POS_EVEN_MSG)],
    )
    def test_global_pair_seeds_later_single_frame(
        self, first_frame: str, position_frame: str,
    ) -> None:
        """Local CPR matches the same frame's global fix for either parity."""
        decoder = AdsbDecoder()
        decoder.decode(first_frame, timestamp=1000.0)
        decoder.decode(position_frame, timestamp=1000.5)
        harvested = decoder.flush()
        assert harvested
        # Global CPR selects the arriving frame's parity. These fixtures
        # encode different positions, so replay that same frame locally.
        reference = harvested[-1]
        assert reference.raw_hex == position_frame

        # Both opposite-parity frames are outside PipeDecoder's 10 s window.
        msg = decoder.decode(position_frame, timestamp=1020.0)
        assert msg is not None
        assert msg.latitude == pytest.approx(
            reference.latitude, rel=0.0, abs=1e-6,
        )
        assert msg.longitude == pytest.approx(
            reference.longitude, rel=0.0, abs=1e-6,
        )
        assert msg.timestamp == datetime.fromtimestamp(1020.0, timezone.utc)
        assert decoder.stats()["positions_local"] == 1
        assert decoder._pending_bootstrap == []

    def test_no_local_decode_without_prior_fix(self) -> None:
        """An unseeded aircraft waits for a global pair."""
        decoder = AdsbDecoder()
        with patch("modules.adsb.decoder.airborne_position_with_ref") as local:
            msg = decoder.decode(POS_EVEN_MSG, timestamp=1000.0)
        assert msg is not None and msg.latitude is None
        local.assert_not_called()
        assert decoder._last_fix == {}

    @pytest.mark.parametrize("age", [-1.0, 0.0, 30.0, 30.001])
    def test_reference_age_uses_frame_time(self, age: float) -> None:
        """Local references accept the inclusive window, never future fixes."""
        decoder = AdsbDecoder()
        decoder._pipe = MagicMock()
        decoder._pipe.decode.return_value = _position_result()
        decoder._last_fix["ABC123"] = (0.0, 0.0, 1000.0)
        with patch(
            "modules.adsb.decoder.airborne_position_with_ref",
            return_value=(0.0, 0.0),
        ) as local:
            msg = decoder.decode(POS_EVEN_MSG, timestamp=1000.0 + age)
        assert msg is not None
        if 0.0 <= age <= LOCAL_REF_MAX_AGE_SEC:
            assert msg.latitude == 0.0
            local.assert_called_once_with(0, 12345, 67890, 0.0, 0.0)
        else:
            assert msg.latitude is None
            local.assert_not_called()

    @pytest.mark.parametrize(
        ("dt", "latitude", "accepted"),
        [(0.0, 0.017, True), (0.0, 0.02, False), (1.0, 0.02, True)],
    )
    def test_local_motion_gate(
        self, dt: float, latitude: float, accepted: bool,
    ) -> None:
        """Reject motion beyond speed times elapsed frame time plus 2 km."""
        decoder = AdsbDecoder()
        decoder._pipe = MagicMock()
        decoder._pipe.decode.return_value = _position_result()
        decoder._last_fix["ABC123"] = (0.0, 0.0, 1000.0)
        distance = _haversine_km(0.0, 0.0, latitude, 0.0)
        limit = LOCAL_MAX_SPEED_KT * 1.852 * dt / 3600.0 + 2.0
        assert (distance <= limit) is accepted
        with patch(
            "modules.adsb.decoder.airborne_position_with_ref",
            return_value=(latitude, 0.0),
        ):
            msg = decoder.decode(POS_EVEN_MSG, timestamp=1000.0 + dt)
        assert msg is not None
        assert (msg.latitude is not None) is accepted
        assert decoder.stats()["local_rejected"] == int(not accepted)
        if accepted:
            assert decoder._last_fix["ABC123"] == (latitude, 0.0, 1000.0 + dt)
            assert decoder._pending_bootstrap == []
            assert decoder._pipe.decode.return_value["latitude"] is None
        else:
            assert decoder._last_fix["ABC123"] == (0.0, 0.0, 1000.0)
            assert len(decoder._pending_bootstrap) == 1

    @pytest.mark.parametrize(
        ("field", "value"),
        [
            ("cpr_lat", 0.5), ("cpr_lon", -1), ("cpr_lat", 131072),
            ("cpr_format", 2), ("cpr_format", True),
        ],
    )
    def test_invalid_raw_cpr_is_rejected(
        self, field: str, value: object,
    ) -> None:
        """Only raw 17-bit CPR integers reach pyModeS."""
        decoder = AdsbDecoder()
        result = _position_result()
        result[field] = value
        decoder._pipe = MagicMock()
        decoder._pipe.decode.return_value = result
        decoder._last_fix["ABC123"] = (0.0, 0.0, 1000.0)
        with patch("modules.adsb.decoder.airborne_position_with_ref") as local:
            msg = decoder.decode(POS_EVEN_MSG, timestamp=1001.0)
        assert msg is not None and msg.latitude is None
        local.assert_not_called()
        assert decoder.stats()["local_rejected"] == 1

    @pytest.mark.parametrize("field", ["cpr_format", "cpr_lat", "cpr_lon"])
    def test_missing_cpr_fields_do_not_decode_locally(
        self, field: str,
    ) -> None:
        """All three raw CPR fields must be present before local decoding."""
        decoder = AdsbDecoder()
        result = _position_result()
        result[field] = None
        decoder._pipe = MagicMock()
        decoder._pipe.decode.return_value = result
        decoder._last_fix["ABC123"] = (0.0, 0.0, 1000.0)
        with patch("modules.adsb.decoder.airborne_position_with_ref") as local:
            msg = decoder.decode(POS_EVEN_MSG, timestamp=1001.0)
        assert msg is not None and msg.latitude is None
        local.assert_not_called()

    @pytest.mark.parametrize("typecode", [5, 8, 19, 20, 22])
    def test_other_typecodes_cannot_decode_locally(
        self, typecode: int,
    ) -> None:
        """Only barometric airborne position typecodes can use local CPR."""
        decoder = AdsbDecoder()
        result = _position_result()
        result["typecode"] = typecode
        decoder._pipe = MagicMock()
        decoder._pipe.decode.return_value = result
        decoder._last_fix["ABC123"] = (0.0, 0.0, 1000.0)
        with patch("modules.adsb.decoder.airborne_position_with_ref") as local:
            msg = decoder.decode(POS_EVEN_MSG, timestamp=1001.0)
        assert msg is not None and msg.latitude is None
        local.assert_not_called()

    @pytest.mark.parametrize(
        "position",
        [None, (None, 0.0), (float("nan"), 0.0), (0.0, float("inf"))],
    )
    def test_invalid_local_return_is_rejected(self, position: object) -> None:
        """Missing or non-finite local coordinates cannot seed references."""
        decoder = AdsbDecoder()
        decoder._pipe = MagicMock()
        decoder._pipe.decode.return_value = _position_result()
        decoder._last_fix["ABC123"] = (0.0, 0.0, 1000.0)
        with patch(
            "modules.adsb.decoder.airborne_position_with_ref",
            return_value=position,
        ):
            msg = decoder.decode(POS_EVEN_MSG, timestamp=1001.0)
        assert msg is not None and msg.latitude is None
        assert decoder.stats()["local_rejected"] == 1
        assert decoder._last_fix["ABC123"] == (0.0, 0.0, 1000.0)

    def test_global_harvest_replaces_disagreeing_local_fix(self) -> None:
        """A newer global pair replaces a local fix with original times."""
        decoder = AdsbDecoder()
        decoder._pipe = MagicMock()
        decoder._pipe.decode.return_value = _position_result()
        decoder._last_fix["ABC123"] = (0.0, 0.0, 1000.0)
        with patch(
            "modules.adsb.decoder.airborne_position_with_ref",
            return_value=(0.0, 0.0),
        ):
            msg = decoder.decode(POS_EVEN_MSG, timestamp=1001.0)
        assert msg is not None and msg.latitude == 0.0
        assert decoder._last_released_ts["ABC123"] == 1001.0
        even, odd = _position_result(), _position_result()
        odd["cpr_format"] = 1
        decoder._pipe.decode.side_effect = [even, odd]
        # The aircraft's reference has expired, so these frames await a pair.
        decoder.decode(POS_EVEN_MSG, timestamp=1040.0)
        decoder.decode(POS_ODD_MSG, timestamp=1040.5)
        even.update(latitude=10.0, longitude=10.0)
        odd.update(latitude=10.0, longitude=10.0)
        harvested = decoder.flush()
        assert [m.timestamp.timestamp() for m in harvested] == [1040.0, 1040.5]
        assert decoder._last_fix["ABC123"] == (10.0, 10.0, 1040.5)
        assert decoder._last_released_ts["ABC123"] == 1040.5
        assert decoder.stats()["global_local_disagree"] == 1
        assert decoder.stats()["harvest_released"] == 2

    def test_direct_global_wins_without_attempting_local(self) -> None:
        """A pipe position immediately replaces a disagreeing local fix."""
        decoder = AdsbDecoder()
        decoder._pipe = MagicMock()
        result = _position_result()
        result.update(latitude=10.0, longitude=10.0)
        decoder._pipe.decode.return_value = result
        decoder._last_fix["ABC123"] = (0.0, 0.0, 1000.0)
        with patch("modules.adsb.decoder.airborne_position_with_ref") as local:
            msg = decoder.decode(POS_EVEN_MSG, timestamp=1001.0)
        assert msg is not None and msg.latitude == 10.0
        local.assert_not_called()
        assert decoder._last_fix["ABC123"] == (10.0, 10.0, 1001.0)
        assert decoder._last_released_ts["ABC123"] == 1001.0
        assert decoder.stats()["global_local_disagree"] == 1

    def test_older_global_cannot_rewind_reference_or_release_time(
        self,
    ) -> None:
        """A delayed global frame is returned without replacing newer state."""
        decoder = AdsbDecoder()
        decoder._pipe = MagicMock()
        result = _position_result()
        result.update(latitude=10.0, longitude=10.0)
        decoder._pipe.decode.return_value = result
        decoder._last_fix["ABC123"] = (0.0, 0.0, 1002.0)
        decoder._last_released_ts["ABC123"] = 1002.0
        msg = decoder.decode(POS_EVEN_MSG, timestamp=1001.0)
        assert msg is not None and msg.latitude == 10.0
        assert decoder._last_fix["ABC123"] == (0.0, 0.0, 1002.0)
        assert decoder._last_released_ts["ABC123"] == 1002.0
        assert decoder.stats()["global_local_disagree"] == 0

    @pytest.mark.parametrize("harvest_ts", [1000.0, 1001.0])
    def test_harvest_skips_positions_at_or_before_local_release(
        self, harvest_ts: float,
    ) -> None:
        """Retro-filled positions cannot replay an older or equal fix."""
        decoder = AdsbDecoder()
        decoder._pipe = MagicMock()
        pending = _position_result()
        decoder._pipe.decode.return_value = pending
        decoder.decode(POS_EVEN_MSG, timestamp=harvest_ts)
        decoder._last_fix["ABC123"] = (0.0, 0.0, 1000.0)
        decoder._pipe.decode.return_value = _position_result()
        with patch(
            "modules.adsb.decoder.airborne_position_with_ref",
            return_value=(0.0, 0.0),
        ):
            decoder.decode(POS_ODD_MSG, timestamp=1001.0)
        pending.update(latitude=10.0, longitude=10.0)
        assert decoder.flush() == []
        assert decoder._last_fix["ABC123"] == (0.0, 0.0, 1001.0)
        assert decoder._last_released_ts["ABC123"] == 1001.0
        assert decoder.stats()["harvest_skipped_stale"] == 1
        assert decoder.stats()["positions_global"] == 0
        assert decoder._pending_bootstrap == []

    def test_harvest_uses_decode_time_instead_of_flush_time(self) -> None:
        """A real retro-filled pair retains its UTC decode timestamps."""
        decoder = AdsbDecoder()
        decoder.decode(POS_EVEN_MSG, timestamp=1000.0)
        decoder.decode(POS_ODD_MSG, timestamp=1000.5)
        with patch("modules.adsb.decoder.time.time", return_value=9000.0):
            harvested = decoder.flush()
        assert [m.timestamp for m in harvested] == [
            datetime.fromtimestamp(1000.0, timezone.utc),
            datetime.fromtimestamp(1000.5, timezone.utc),
        ]
        assert decoder.stats()["harvest_released"] == 2
        assert decoder.stats()["positions_global"] == 2

    def test_position_state_pruned_using_frame_time(self) -> None:
        """Frame time evicts reference and release entries after 300 s."""
        decoder = AdsbDecoder()
        decoder._last_fix = {
            "STALE": (0.0, 0.0, 1000.0), "FRESH": (0.0, 0.0, 1001.0),
        }
        decoder._last_released_ts = {"STALE": 1000.0, "FRESH": 1001.0}
        decoder.decode(IDENT_MSG, timestamp=1301.0)
        assert decoder._last_fix == {"FRESH": (0.0, 0.0, 1001.0)}
        assert decoder._last_released_ts == {"FRESH": 1001.0}

    def test_position_pruning_has_its_own_frame_time_cadence(self) -> None:
        """Only advancing frame time triggers pruning, even at epoch zero."""
        decoder = AdsbDecoder()
        with (
            patch(
                "modules.adsb.decoder.time.monotonic",
                return_value=decoder._last_flush_ts,
            ),
            patch.object(
                decoder, "_prune_position_state",
                wraps=decoder._prune_position_state,
            ) as prune,
        ):
            decoder.decode(IDENT_MSG, timestamp=0.0)
            decoder.decode(IDENT_MSG, timestamp=FLUSH_INTERVAL_SEC - 0.001)
            decoder.decode(IDENT_MSG, timestamp=-1.0)
            decoder.decode(IDENT_MSG, timestamp=FLUSH_INTERVAL_SEC)
        assert prune.call_args_list == [call(0.0), call(FLUSH_INTERVAL_SEC)]

    def test_external_flushes_cannot_suppress_position_pruning(self) -> None:
        """Repeated five-second harvests cannot keep stale position entries."""
        decoder = AdsbDecoder()
        decoder._last_fix["STALE"] = (0.0, 0.0, 1000.0)
        decoder._last_released_ts["STALE"] = 1000.0
        clock_start = decoder._last_flush_ts
        with patch("modules.adsb.decoder.time.monotonic") as clock:
            for elapsed in range(0, 606, 5):
                ts = 1000.0 + elapsed
                clock.return_value = clock_start + elapsed
                # Refresh one aircraft while another falls silent.
                decoder._last_fix["FRESH"] = (0.0, 0.0, ts)
                decoder._last_released_ts["FRESH"] = ts
                # Harvest before decode, suppressing its internal flush gate.
                decoder.flush()
                decoder.decode(IDENT_MSG, timestamp=ts)
                if elapsed == 300:
                    assert "STALE" in decoder._last_fix
                    assert "STALE" in decoder._last_released_ts
                elif elapsed > 300:
                    assert "STALE" not in decoder._last_fix
                    assert "STALE" not in decoder._last_released_ts
        assert decoder._last_fix == {"FRESH": (0.0, 0.0, 1605.0)}
        assert decoder._last_released_ts == {"FRESH": 1605.0}

    def test_trusted_icaos_pruned_using_frame_time(self) -> None:
        """Frame time evicts stale trust while retaining entries at the TTL."""
        decoder = AdsbDecoder()
        decoder._trusted_icaos = {"STALE": 1000.0, "FRESH": 1001.0}
        decoder.decode(IDENT_MSG, timestamp=1301.0)
        assert "STALE" not in decoder._trusted_icaos
        assert "FRESH" in decoder._trusted_icaos

    def test_external_flushes_cannot_suppress_trusted_icao_pruning(self) -> None:
        """Repeated five-second harvests cannot keep stale trusted ICAOs."""
        decoder = AdsbDecoder()
        decoder._trusted_icaos["STALE"] = 1000.0
        clock_start = decoder._last_flush_ts
        with patch("modules.adsb.decoder.time.monotonic") as clock:
            for elapsed in range(0, 606, 5):
                ts = 1000.0 + elapsed
                clock.return_value = clock_start + elapsed
                # Refresh one aircraft while another falls silent.
                decoder._trusted_icaos["FRESH"] = ts
                # Harvest before decode, suppressing its internal flush gate.
                decoder.flush()
                decoder.decode(IDENT_MSG, timestamp=ts)
        assert "STALE" not in decoder._trusted_icaos
        assert "FRESH" in decoder._trusted_icaos

    def test_default_timestamp_is_frame_decode_time(self) -> None:
        """Calls without an explicit timestamp use time.time at decode."""
        decoder = AdsbDecoder()
        with patch("modules.adsb.decoder.time.time", return_value=1234.5):
            msg = decoder.decode(IDENT_MSG)
        assert msg is not None
        assert msg.timestamp == datetime.fromtimestamp(1234.5, timezone.utc)

    def test_cumulative_stats_and_snapshot_copy(self) -> None:
        """Counters separate input, accepted, airborne and position totals."""
        decoder = AdsbDecoder()
        assert all(
            type(value) is int and value == 0
            for value in decoder.stats().values()
        )
        decoder.decode("")
        decoder.decode(IDENT_MSG, timestamp=999.0)
        decoder.decode(POS_EVEN_MSG, timestamp=1000.0)
        decoder.decode(POS_ODD_MSG, timestamp=1000.5)
        decoder.flush()
        decoder.decode(POS_EVEN_MSG, timestamp=1020.0)
        expected = {
            "frames_in": 5, "accepted": 4, "position_frames": 3,
            "positions_global": 2, "positions_local": 1, "local_rejected": 0,
            "global_local_disagree": 0, "harvest_released": 2,
            "harvest_skipped_stale": 0,
        }
        assert decoder.stats() == expected
        snapshot = decoder.stats()
        snapshot["frames_in"] = -1
        assert decoder.stats() == expected


@pytest.mark.parametrize(
    ("coords", "expected"),
    [
        ((0.0, 0.0, 0.0, 0.0), 0.0),
        ((0.0, 0.0, 0.0, 1.0), 111.195),
        ((0.0, 179.5, 0.0, -179.5), 111.195),
        ((0.0, 0.0, 0.0, 180.0), 20015.087),
    ],
)
def test_haversine_distance(
    coords: tuple[float, float, float, float], expected: float,
) -> None:
    """Synthetic coordinates cover zero, dateline and antipodal distances."""
    assert _haversine_km(*coords) == pytest.approx(expected, abs=0.001)
    assert _haversine_km(*coords) == pytest.approx(
        _haversine_km(coords[2], coords[3], coords[0], coords[1]),
    )
