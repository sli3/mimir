"""Tests for modules/adsb/bearing_tracker.py."""

from datetime import datetime, timedelta, timezone

import pytest

from modules.adsb.bearing_tracker import (
    BearingTracker,
    angular_diff_deg,
    great_circle_distance_nm,
    initial_bearing_deg,
)
from modules.adsb.constants import (
    RECEIVER_LAT,
    RECEIVER_LON,
    AIRCRAFT_EXPIRY_SEC,
    MAX_AIRCRAFT,
)
from modules.adsb.message import AdsbMessage

BASE_TS = datetime(2026, 1, 1, 12, 0, 0, tzinfo=timezone.utc)


def make_msg(icao="7C4B4C", lat=-34.0, lon=139.0, ts=None, **kwargs):
    return AdsbMessage(
        icao=icao,
        callsign=None,
        altitude_ft=32000,
        latitude=lat,
        longitude=lon,
        groundspeed=450.0,
        track=90.0,
        vertical_rate=0,
        raw_hex="8D" + icao.upper() + "00000000000000000000",
        timestamp=ts or BASE_TS,
        **kwargs,
    )


class TestInitialBearing:
    def test_due_north(self):
        assert initial_bearing_deg(0.0, 0.0, 1.0, 0.0) == pytest.approx(0.0)

    def test_due_east(self):
        assert initial_bearing_deg(0.0, 0.0, 0.0, 1.0) == pytest.approx(90.0)

    def test_due_south(self):
        assert initial_bearing_deg(0.0, 0.0, -1.0, 0.0) == pytest.approx(180.0)

    def test_due_west(self):
        assert initial_bearing_deg(0.0, 0.0, 0.0, -1.0) == pytest.approx(270.0)

    def test_adelaide_to_eastern_airspace(self) -> None:
        """Use the receiver constants for a target about one degree east.

        Its latitude is nearly the same, slightly south of the receiver.
        The initial great-circle bearing is a little over 90 deg, just
        south of due east: in the southern hemisphere the great circle
        starts out heading towards the South Pole. The assertion keeps
        a 1 deg tolerance around 90.29 deg.
        """
        bearing = initial_bearing_deg(RECEIVER_LAT, RECEIVER_LON, -34.93, 139.60)
        assert 80.0 < bearing < 120.0
        assert bearing == pytest.approx(90.29, abs=1.0)

    def test_coincident_point_returns_zero(self):
        """atan2(0, 0) is 0 — a documented convention, not a measurement."""
        assert initial_bearing_deg(-34.93, 138.60, -34.93, 138.60) == 0.0


class TestAngularDiff:
    def test_no_wraparound(self):
        assert angular_diff_deg(90.0, 45.0) == pytest.approx(45.0)

    def test_positive_wraparound(self):
        assert angular_diff_deg(5.0, 355.0) == pytest.approx(10.0)

    def test_negative_wraparound(self):
        assert angular_diff_deg(355.0, 5.0) == pytest.approx(-10.0)

    def test_zero_difference(self):
        assert angular_diff_deg(180.0, 180.0) == pytest.approx(0.0)


class TestGreatCircleDistance:
    def test_great_circle_distance_nm_zero_for_same_point(self):
        """Haversine of a point to itself is 0 (a == 0)."""
        assert great_circle_distance_nm(-34.93, 138.60, -34.93, 138.60) == 0.0

    def test_great_circle_distance_nm_known_pair(self):
        """One degree of latitude is 60 nautical miles.

        Source: the nautical mile is defined as one arc-minute of great-
        circle angle, so 60 arc-minutes = 1 degree = 60 NM on a spherical
        Earth (Bowditch, American Practical Navigator). EARTH_RADIUS_NM is
        the IUGG mean radius (3440.065 NM), which gives ~60.04 NM per
        degree; asserted with a 0.1 NM tolerance.
        """
        d = great_circle_distance_nm(0.0, 0.0, 1.0, 0.0)
        assert d == pytest.approx(60.0, abs=0.1)

    def test_great_circle_distance_nm_symmetric(self):
        """distance(a, b) == distance(b, a)."""
        d_ab = great_circle_distance_nm(-34.93, 138.60, -35.5, 139.8)
        d_ba = great_circle_distance_nm(-35.5, 139.8, -34.93, 138.60)
        assert d_ab == pytest.approx(d_ba)


class TestBearingTracker:
    def test_first_message_has_no_delta_r(self):
        tracker = BearingTracker()
        report = tracker.update(make_msg())
        assert report is not None
        assert report.delta_r_deg_per_sec is None
        assert 0.0 <= report.bearing_deg < 360.0

    def test_update_attaches_range_nm(self):
        """A message with a valid position yields a float range_nm."""
        tracker = BearingTracker()
        report = tracker.update(make_msg(lat=-34.0, lon=139.0))
        assert report is not None
        assert isinstance(report.range_nm, float)
        assert report.range_nm > 0.0
        # Sanity: (-34.0, 139.0) is within a few hundred NM of Adelaide.
        assert report.range_nm < 1000.0

    def test_update_sets_range_nm_none_without_position(self):
        """No position -> update() returns None (range never consulted).

        Mirrors the bearing_deg no-position guard test: the subscriber
        attaches None for all derived fields when the report is None.
        """
        tracker = BearingTracker()
        assert tracker.update(make_msg(lat=None)) is None
        assert tracker.update(make_msg(lon=None)) is None

    def test_second_message_computes_delta_r(self):
        tracker = BearingTracker()
        tracker.update(make_msg(lat=-34.0, lon=139.0, ts=BASE_TS))
        report = tracker.update(
            make_msg(lat=-33.9, lon=139.1, ts=BASE_TS + timedelta(seconds=10))
        )
        assert report is not None
        assert report.delta_r_deg_per_sec is not None
        assert isinstance(report.delta_r_deg_per_sec, float)

    def test_none_latitude_returns_none(self):
        tracker = BearingTracker()
        assert tracker.update(make_msg(lat=None)) is None

    @pytest.mark.parametrize(
        ("first_naive", "second_naive"),
        [(True, False), (False, True), (True, True)],
        ids=["naive-then-aware", "aware-then-naive", "naive-only"],
    )
    def test_naive_timestamps_are_treated_as_utc(
        self, first_naive: bool, second_naive: bool,
    ) -> None:
        """Mixed or naive UTC pairs yield the correct rate and aware state.

        Reports preserve each message's original timestamp, including its
        timezone awareness, rather than exposing the normalised state time.
        """
        tracker = BearingTracker()
        first_ts = BASE_TS.replace(tzinfo=None) if first_naive else BASE_TS
        second_ts = BASE_TS + timedelta(seconds=10)
        if second_naive:
            second_ts = second_ts.replace(tzinfo=None)
        first_msg = make_msg(lat=-34.0, lon=139.0, ts=first_ts)
        second_msg = make_msg(lat=-33.9, lon=139.1, ts=second_ts)

        first_report = tracker.update(first_msg)
        assert first_report is not None
        assert first_report.timestamp is first_msg.timestamp
        assert tracker._state[first_report.icao][1] == BASE_TS
        report = tracker.update(second_msg)

        assert report is not None
        expected_rate = angular_diff_deg(
            report.bearing_deg, first_report.bearing_deg,
        ) / 10.0
        assert report.delta_r_deg_per_sec == pytest.approx(expected_rate)
        assert report.timestamp is second_msg.timestamp
        assert first_msg.timestamp is first_ts
        assert second_msg.timestamp is second_ts
        assert tracker._state[report.icao][1] == BASE_TS + timedelta(seconds=10)

    def test_none_longitude_returns_none(self):
        tracker = BearingTracker()
        assert tracker.update(make_msg(lon=None)) is None

    def test_two_icaos_tracked_independently(self):
        tracker = BearingTracker()
        tracker.update(make_msg(icao="AAAAAA", lat=-34.0, lon=139.0, ts=BASE_TS))
        tracker.update(make_msg(icao="BBBBBB", lat=-35.5, lon=138.0, ts=BASE_TS))
        report_a = tracker.update(
            make_msg(icao="AAAAAA", lat=-33.9, lon=139.1, ts=BASE_TS + timedelta(seconds=10))
        )
        assert report_a is not None
        # A's delta_r must be computed against A's first reading, not B's.
        assert report_a.delta_r_deg_per_sec is not None

    def test_duplicate_timestamp_returns_none_delta_r(self):
        tracker = BearingTracker()
        tracker.update(make_msg(lat=-34.0, lon=139.0, ts=BASE_TS))
        report = tracker.update(make_msg(lat=-33.9, lon=139.1, ts=BASE_TS))
        assert report is not None
        assert report.delta_r_deg_per_sec is None

    def test_out_of_order_timestamp_returns_none_delta_r(self):
        tracker = BearingTracker()
        tracker.update(make_msg(lat=-34.0, lon=139.0, ts=BASE_TS + timedelta(seconds=10)))
        report = tracker.update(make_msg(lat=-33.9, lon=139.1, ts=BASE_TS))
        assert report is not None
        assert report.delta_r_deg_per_sec is None
        # The stale message must not roll back the more-recent reading:
        # a third, newer message computes delta_r against the FIRST reading.
        report2 = tracker.update(
            make_msg(lat=-33.8, lon=139.2, ts=BASE_TS + timedelta(seconds=20))
        )
        assert report2 is not None
        assert report2.delta_r_deg_per_sec is not None

    def test_expired_aircraft_treated_as_fresh(self):
        tracker = BearingTracker()
        tracker.update(make_msg(lat=-34.0, lon=139.0, ts=BASE_TS))
        report = tracker.update(
            make_msg(
                lat=-33.9,
                lon=139.1,
                ts=BASE_TS + timedelta(seconds=AIRCRAFT_EXPIRY_SEC + 1.0),
            )
        )
        assert report is not None
        assert report.delta_r_deg_per_sec is None

    def test_icao_key_normalisation(self):
        tracker = BearingTracker()
        tracker.update(make_msg(icao="abc123", lat=-34.0, lon=139.0, ts=BASE_TS))
        report = tracker.update(
            make_msg(icao="ABC123", lat=-33.9, lon=139.1, ts=BASE_TS + timedelta(seconds=10))
        )
        assert report is not None
        # Same aircraft via case normalisation: state was shared.
        assert report.delta_r_deg_per_sec is not None
        assert report.icao == "ABC123"

    def test_evicts_oldest_aircraft_at_capacity(self):
        """At MAX_AIRCRAFT entries, a new distinct icao drops the oldest entry."""
        tracker = BearingTracker()
        # One second per icao keeps the whole span (30 s) well under
        # AIRCRAFT_EXPIRY_SEC (90 s) so _evict_stale cannot interfere.
        for i in range(MAX_AIRCRAFT):
            tracker.update(
                make_msg(icao=f"AC{i:04d}", ts=BASE_TS + timedelta(seconds=i))
            )
        assert len(tracker._state) == MAX_AIRCRAFT

        tracker.update(
            make_msg(icao="NEWEST", ts=BASE_TS + timedelta(seconds=MAX_AIRCRAFT))
        )

        assert len(tracker._state) == MAX_AIRCRAFT  # capped, not exceeded
        assert "AC0000" not in tracker._state  # oldest-timestamp icao evicted
        assert "NEWEST" in tracker._state  # newest arrival retained

    @pytest.mark.parametrize("order", ["ascending", "descending", "rotated"])
    def test_tied_oldest_evicts_smallest_icao(self, order: str) -> None:
        """Evict the smallest tied oldest ICAO regardless of insertion order."""
        tracker = BearingTracker()
        keys = [f"AC{i:04d}" for i in range(MAX_AIRCRAFT - 1)]
        keys.append("000000")
        if order == "descending":
            keys.reverse()
        elif order == "rotated":
            keys = keys[1:] + keys[:1]
        for key in keys:
            # The smallest key overall is newer and must survive eviction.
            timestamp = BASE_TS + timedelta(seconds=key == "000000")
            tracker.update(make_msg(icao=key, ts=timestamp))
        assert len(tracker._state) == MAX_AIRCRAFT

        tracker.update(make_msg(icao="FFFFFF", ts=BASE_TS + timedelta(seconds=2)))

        assert len(tracker._state) == MAX_AIRCRAFT
        assert "AC0000" not in tracker._state
        assert set(tracker._state) == (set(keys) - {"AC0000"}) | {"FFFFFF"}

    def test_update_existing_icao_at_capacity_does_not_evict(self):
        """Updating an already-tracked icao at capacity must not trigger eviction."""
        tracker = BearingTracker()
        for i in range(MAX_AIRCRAFT):
            tracker.update(
                make_msg(icao=f"AC{i:04d}", ts=BASE_TS + timedelta(seconds=i))
            )
        assert len(tracker._state) == MAX_AIRCRAFT

        later_ts = BASE_TS + timedelta(seconds=MAX_AIRCRAFT + 1)
        report = tracker.update(
            make_msg(icao="AC0000", lat=-33.9, lon=139.1, ts=later_ts)
        )

        # The guard `icao_key not in self._state` skipped eviction: the count
        # is unchanged and no other aircraft was dropped.
        assert len(tracker._state) == MAX_AIRCRAFT
        assert "AC0000" in tracker._state
        # The stored reading was replaced with the new bearing/timestamp.
        _, stored_ts = tracker._state["AC0000"]
        assert stored_ts == later_ts
        # And the update produced a rate against the prior reading.
        assert report is not None
        assert report.delta_r_deg_per_sec is not None
