"""Share console logging and band-card advice for receive-only AU/SA capture.

SoapySDR supports RX/TX; this module uses only its logging controls.
"""

import logging

from tools._console import SpinnerLogHandler

logger = logging.getLogger(__name__)


def _configure_console_logging(verbose: bool, logger_name: str) -> None:
    """Replace root console handlers with silent or spinner-aware logging.

    Default mode hides root-propagated records, including WARNING messages
    from core/ and libraries. Uncaught exceptions still print their traceback.
    Verbose mode enables INFO for Mimir only, keeps the root at WARNING and
    routes messages around active progress, filtering explicitly enabled
    third-party INFO. Repeated setup replaces handlers rather than
    duplicating console output. The caller supplies its logger name so
    its records receive the same level and filtering as other Mimir logs.
    """
    root = logging.getLogger()
    for handler in root.handlers[:]:
        root.removeHandler(handler)
    root.setLevel(logging.WARNING)
    mimir_names = (logger_name, "core", "embeddings", "llm", "tools")
    for name in mimir_names:
        logging.getLogger(name).setLevel(
            logging.INFO if verbose else logging.NOTSET
        )
    if not verbose:
        root.addHandler(logging.NullHandler())
        return

    def include_record(record: logging.LogRecord) -> bool:
        """Suppress third-party INFO even if a library enables it explicitly."""
        return record.levelno >= logging.WARNING or any(
            record.name == name or record.name.startswith(name + ".")
            for name in mimir_names
        )

    handler = SpinnerLogHandler(level=logging.INFO)
    handler.setFormatter(logging.Formatter(
        "%(levelname)s %(name)s: %(message)s"
    ))
    handler.addFilter(include_record)
    root.addHandler(handler)


def _quiet_soapy_info_logs() -> None:
    """Suppress SoapySDR INFO chatter while retaining driver warnings/errors.

    The RX/TX-capable binding is used only for logging here, without opening
    a device. Capture paths remain receive-only.
    Support both binding names and carry on when the binding is unavailable.
    """
    try:
        import SoapySDR
    except ImportError:
        logger.debug("SoapySDR unavailable; leaving driver logging unchanged")
        return
    setter = (
        getattr(SoapySDR, "SoapySDR_setLogLevel", None)
        or getattr(SoapySDR, "setLogLevel", None)
    )
    level = getattr(SoapySDR, "SOAPY_SDR_WARNING", None)
    if setter is None or level is None:
        logger.debug("SoapySDR log controls unavailable; leaving logging unchanged")
        return
    setter(level)


def _band_signal_lines(label: str) -> list[str]:
    """Return concise live-traffic warnings for inclusion in the band card.

    Include traffic requirements and live-traffic links.
    Aircraft/vessel bands need traffic within range; otherwise captures
    contain only noise. The card replaces the warning box and its prompt.
    """
    warnings = {
        "ADS_B": [
            "Aircraft overhead, otherwise only noise",
            "Live traffic: flightradar24.com",
        ],
        "ACARS": [
            "Active aircraft traffic, otherwise only noise",
            "Live traffic: flightradar24.com",
        ],
        "AIS": [
            "Vessels within range, otherwise only noise",
            "Live traffic: marinetraffic.com",
        ],
    }
    return warnings.get(label, [])
