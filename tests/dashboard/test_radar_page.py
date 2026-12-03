"""
Tests for the dashboard's four React page routes.

Check that each route serves index.html from the app's current static
folder using a temporary HTML stub, and verify the default static path.

Run with:
    uv run pytest tests/dashboard/test_radar_page.py -v
"""

import sys
from collections.abc import Iterator
from pathlib import Path

import pytest
from flask.testing import FlaskClient

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from dashboard.server import app


@pytest.fixture
def stub_index(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> str:
    """Redirect the app's static folder to a temporary index.html stub."""
    body = '<div id="root"></div>'
    (tmp_path / "index.html").write_text(body, encoding="utf-8")
    monkeypatch.setattr(app, "static_folder", str(tmp_path))
    return body


@pytest.fixture
def client() -> Iterator[FlaskClient]:
    """Yield a Flask test client for the dashboard server."""
    app.config["TESTING"] = True
    with app.test_client() as c:
        yield c


class TestPageRoutes:
    """Tests for the React page routes and their default static folder."""

    @pytest.mark.parametrize("route", ["/", "/vectordb", "/radar", "/replay"])
    def test_route_returns_200_and_serves_html(
        self, client: FlaskClient, stub_index: str, route: str
    ) -> None:
        """Each page serves the stub and closes its response deterministically."""
        with client.get(route) as response:
            assert response.status_code == 200
            assert "html" in response.mimetype
            assert response.data == stub_index.encode("utf-8")

    def test_default_static_folder(self) -> None:
        """The app defaults to dashboard/static without the stub fixture."""
        assert Path(app.static_folder).parts[-2:] == ("dashboard", "static")
