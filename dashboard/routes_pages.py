"""Serve the dashboard's React pages.

Legal: Receive-only. Radiocommunications Act 1992 (Cth).
       No transmission. Jurisdiction: AU/SA. Authority: ACMA.
"""

from flask import Response, send_from_directory

import dashboard.server as _server


def _serve_index() -> Response:
    """Serve index.html from the app's current static folder.

    Read static_folder at call time so tests can redirect it. Flask types
    it as str or None, but the dashboard app always sets it to "static".
    """
    return send_from_directory(_server.app.static_folder, "index.html")


@_server.app.route("/")
def index() -> Response:
    """Serve the main React dashboard from the app's current static folder."""
    return _serve_index()


@_server.app.route("/vectordb")
def vector_space_page() -> Response:
    """Serve the React app for the isolated vector-space visualisation page.

    The /vectordb route is reached directly; the React entry point then
    inspects window.location.pathname and renders VectorSpacePage instead
    of the main dashboard App.

    Returns:
        Response: index.html from the app's current static folder.
    """
    return _serve_index()


@_server.app.route("/radar")
def radar_page() -> Response:
    """Serve the React app for the isolated radar scope page.

    The /radar route is reached directly; the React entry point
    then inspects window.location.pathname and renders RadarPage
    instead of the main dashboard App.

    Returns:
        Response: index.html from the app's current static folder.
    """
    return _serve_index()


@_server.app.route("/replay")
def replay_page() -> Response:
    """Serve the React app for the replay page.

    The /replay route is reached directly; the React entry point
    then inspects window.location.pathname and renders ReplayPage
    instead of the main dashboard App.

    Returns:
        Response: index.html from the app's current static folder.
    """
    return _serve_index()
