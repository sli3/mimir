"""Check shared capture logging with all driver and workflow calls avoided."""

import logging
from collections.abc import Iterator

import pytest

from tools.capture import _common


@pytest.fixture(autouse=True)
def restore_console_logging() -> Iterator[None]:
    """Restore handlers and every logger level changed by shared setup."""
    root = logging.getLogger()
    handlers, root_level = root.handlers[:], root.level
    names = (
        _common.__name__, "capture_test_caller", "capture_test_caller.child",
        "core", "embeddings", "llm", "tools", "capture_test_library",
    )
    levels = {name: logging.getLogger(name).level for name in names}
    try:
        yield
    finally:
        for handler in root.handlers[:]:
            root.removeHandler(handler)
        for handler in handlers:
            root.addHandler(handler)
        root.setLevel(root_level)
        for name, level in levels.items():
            logging.getLogger(name).setLevel(level)


@pytest.mark.parametrize("verbose", [False, True])
def test_configure_logging_honours_caller_name(
    capsys: pytest.CaptureFixture[str], verbose: bool,
) -> None:
    """Use the supplied caller outside tools and filter library INFO on repeats."""
    caller = logging.getLogger("capture_test_caller")
    caller.setLevel(logging.ERROR)
    child = logging.getLogger("capture_test_caller.child")
    child.setLevel(logging.NOTSET)
    library = logging.getLogger("capture_test_library")
    library.setLevel(logging.INFO)
    for _ in range(2):
        _common._configure_console_logging(verbose, caller.name)
    root = logging.getLogger()
    assert root.level == logging.WARNING
    assert len(root.handlers) == 1
    assert caller.level == (logging.INFO if verbose else logging.NOTSET)
    caller.info("caller detail")
    child.info("child detail")
    library.info("hidden library detail")
    library.warning("library warning")
    captured = capsys.readouterr()
    assert captured.out == ""
    if verbose:
        assert captured.err.count("INFO capture_test_caller: caller detail") == 1
        assert "INFO capture_test_caller.child: child detail" in captured.err
        assert "library warning" in captured.err
    else:
        assert isinstance(root.handlers[0], logging.NullHandler)
        assert captured.err == ""
    assert "hidden library detail" not in captured.err
