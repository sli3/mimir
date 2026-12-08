"""
test_agent_guard.py — Runs the agent guard's own allow/block cases in the suite.

.claude/hooks/check_agent_guard.py feeds sample tool calls to the PreToolUse
hook (agent_guard.py) and checks each is allowed or blocked as intended. Running
it here means a guard regression fails `uv run pytest`, not just a manual check.
"""
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
CHECKER = REPO_ROOT / ".claude" / "hooks" / "check_agent_guard.py"


def test_agent_guard_cases_all_pass() -> None:
    """Every case in check_agent_guard.py behaves as expected."""
    result = subprocess.run(
        [sys.executable, str(CHECKER)], capture_output=True, text=True, timeout=120, check=False
    )
    failures = [line for line in result.stdout.splitlines() if line.startswith("FAIL")]
    assert result.returncode == 0 and not failures, "\n".join(failures) or result.stdout[-2000:]


# --- SDR tools after the rf#87 move (capture, diagnose) -----------------------
# These call the guard's every-session check directly, so each case tests the
# SDR rule itself, not a named agent's allowlist.
import importlib.util
import json
import os

import pytest

GUARD_PATH = REPO_ROOT / ".claude" / "hooks" / "agent_guard.py"
_spec = importlib.util.spec_from_file_location("agent_guard", GUARD_PATH)
guard = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(guard)

SDR_BLOCKED = [
    # Old script names, blocked wherever they live
    "python tools/calibrate_thresholds.py",
    "python3 tools/compare_decode_rate.py --help",
    "env PYTHONPATH=. .venv-scan/bin/python -s tools/diagnose_pluto_gain.py",
    "python -m tools.diagnose_threshold",
    "python tools/capture/calibrate_thresholds.py",
    # The new packages as files or folders
    "python tools/capture/calibrate.py",
    "python tools/capture",
    "python tools/capture/",
    "python3 ./tools/diagnose/gain.py",
    "python tools/diagnose/__main__.py fingerprints",
    "./tools/capture/__main__.py calibrate",
    "tools/diagnose/gain.py",
    "python tools/vectors/../capture/store.py",
    "python /home/someone/mimir/tools/capture/store.py",
    "python tools/c*/calibrate.py",
    "python tools/diag?ose/gain.py",
    "python capture/calibrate.py",
    # The new packages as modules
    "python -m tools.capture calibrate",
    "python -m tools.capture",
    "python -m tools.capture.store",
    "python -m tools.diagnose.gain",
    "python -mtools.diagnose decode-rate",
    "python -I -m tools.capture calibrate",
    "python -u -X dev -m tools.diagnose threshold",
    "python -m tools",
    "python -m capture calibrate",
    "python capture calibrate",
    # Other interpreters and runners
    "uv run python -m tools.capture calibrate",
    "uv run tools/diagnose/gain.py",
    "uv run --with numpy python -m tools.diagnose",
    "/usr/bin/python3.13 -m tools.capture",
    ".venv/bin/python -m tools.diagnose.gain",
    "ipython tools/capture/calibrate.py",
    "pytest tools/diagnose/fingerprints.py",
    "uv run pytest -p tools.diagnose.fingerprints",
    # Wrappers
    "sudo -n python -m tools.capture calibrate",
    "timeout -k 5 10 python -m tools.diagnose gain",
    "env -i PATH=/usr/bin python3 -m tools.capture store",
    "nohup python -m tools.capture store",
    'bash -c "python -m tools.capture calibrate"',
    "sh -c 'python tools/diagnose/gain.py'",
    "eval python -m tools.capture",
    "cd tools && python -m capture calibrate",
    "echo x | xargs python -m tools.diagnose gain",
    # Code given inline
    "python -c 'import tools.capture'",
    'python -c "from tools import capture"',
    "python -c 'import runpy; runpy.run_module(\"tools.diagnose\")'",
    # The launcher
    "./mimir tool calibrate_thresholds",
    "./mimir scan",
    "echo | ./mimir scan",
    "bash mimir tool diagnose_threshold",
    "./mim* scan",
]

SDR_ALLOWED = [
    # The tools that never open the SDR
    "python tools/vectors/snr.py --path x",
    "python -m tools.vectors snr --label AIS",
    "python -m tools.offline replay",
    "uv run python -m tools.offline demo-cache",
    "python tools/inspect_snr.py --max-snr 3",
    "python tools/replay_capture.py",
    "python3 tools/seed_chromadb.py",
    # Reading, staging and compiling SDR tool files
    "cat tools/capture/calibrate.py",
    "git diff tools/diagnose/gain.py",
    "git add tools/capture/__init__.py",
    "grep -n calibrate tools/capture/calibrate.py",
    "ls tools/capture",
    "graft skeleton tools/diagnose/gain.py",
    "uv run python -m py_compile tools/capture/calibrate.py tools/diagnose/gain.py",
    "git commit -m 'Move calibrate into tools/capture'",
    "cat mimir",
    "git diff mimir",
    # Tests whose names or filters mention the tools
    "uv run pytest tests/test_capture_calibrate.py",
    "uv run pytest -k capture",
    "uv run pytest -m diagnose",
    "uv run python -m pytest tests -k diagnose",
]


@pytest.mark.parametrize("command", SDR_BLOCKED)
def test_sdr_tool_forms_blocked(command: str) -> None:
    """Every way of starting an SDR tool counts as running hardware."""
    assert guard.runs_hardware(command), command


@pytest.mark.parametrize("command", SDR_ALLOWED)
def test_non_sdr_forms_allowed(command: str) -> None:
    """Reads, non-SDR tools and test filters are not hardware runs."""
    assert not guard.runs_hardware(command), command


def run_hook(agent: str, command: str) -> subprocess.CompletedProcess[str]:
    """Feed one Bash call to the hook as Claude Code would."""
    payload = {"agent_type": agent, "tool_name": "Bash", "tool_input": {"command": command}}
    return subprocess.run(
        [sys.executable, str(GUARD_PATH)],
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
        cwd=REPO_ROOT,
        env={**os.environ, "CLAUDE_PROJECT_DIR": str(REPO_ROOT)},
    )


@pytest.mark.parametrize("agent", ["", "pm", "code-writer", "deep-bug-hunter"])
@pytest.mark.parametrize("command", ["python -m tools.capture calibrate", "./mimir scan"])
def test_sdr_blocked_for_every_session(agent: str, command: str) -> None:
    """The SDR rule blocks plain sessions and every named agent alike."""
    result = run_hook(agent, command)
    assert result.returncode == 2
    assert "radio-hardware" in result.stderr


def test_pm_may_run_graft_build() -> None:
    """pm may rebuild the graft index, exactly as `graft build`."""
    result = run_hook("pm", "graft build")
    assert result.returncode == 0, result.stderr


LIB = str(Path.home() / "Repository/agentic-library")


@pytest.mark.parametrize("tail", [
    "status --short",
    "pull --ff-only origin main",
    "add -- Mimir/Sessions/2026-12-04-rf68-band-profiles-to-core.md",
    'commit -m "docs: moved the Mimir vault notes in"',
    "push origin main",
])
def test_pm_may_run_library_git(tail: str) -> None:
    """pm may run the fixed git forms in the agentic library."""
    result = run_hook("pm", f"git -C {LIB} {tail}")
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize("tail", [
    "push --force origin main",
    "push origin HEAD:other",
    "add -A",
    "add -- .git/config",
    "add -- notes/secret.txt",
    'commit -m "x $HOME"',
    "pull origin main",
])
def test_pm_library_git_other_forms_blocked(tail: str) -> None:
    """Anything outside the fixed forms is still blocked."""
    assert run_hook("pm", f"git -C {LIB} {tail}").returncode == 2


@pytest.mark.parametrize("agent", ["", "code-writer", "deep-bug-hunter"])
def test_library_push_is_pm_only(agent: str) -> None:
    """No other session may push the library."""
    assert run_hook(agent, f"git -C {LIB} push origin main").returncode == 2


def test_pm_still_may_not_push_mimir() -> None:
    """The mimir repo stays push-blocked for pm."""
    assert run_hook("pm", "git push origin main").returncode == 2


STATS = "env PYTHONPATH=. .venv-scan/bin/python -s -m tools.offline stats"
CAP_A = "data/captures/capture_162000000hz_20261201_101500.sigmf-meta"
CAP_B = "data/captures/capture_1090000000hz_20261201_102000.sigmf-meta"


@pytest.mark.parametrize("command", [f"{STATS} {CAP_A}", f"{STATS} {CAP_A} {CAP_B}"])
def test_pm_may_run_offline_stats(command: str) -> None:
    """pm may run the read-only rf#146 stats command on one or more captures."""
    result = run_hook("pm", command)
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize("command", [
    f"{STATS} --help {CAP_A}",
    f"{STATS} /tmp/capture_162000000hz_20261201_101500.sigmf-meta",
    f"env PYTHONPATH=. .venv-scan/bin/python -s -m tools.offline replay {CAP_A}",
    f"env PYTHONPATH=. .venv-scan/bin/python -s -m tools.capture stats {CAP_A}",
])
def test_pm_offline_stats_other_forms_blocked(command: str) -> None:
    """Anything outside the fixed stats form is still blocked for pm."""
    assert run_hook("pm", command).returncode == 2


def test_offline_stats_is_pm_only() -> None:
    """code-writer may not run the stats command."""
    assert run_hook("code-writer", f"{STATS} {CAP_A}").returncode == 2


@pytest.mark.parametrize(
    ("agent", "command"),
    [("pm", "graft build --force"), ("pm", "graft init"), ("pm", "graft upgrade"),
     ("code-writer", "graft build"), ("plan-reviewer", "graft build")],
)
def test_other_graft_writes_blocked(agent: str, command: str) -> None:
    """Only pm, and only the plain `graft build`, may write the index."""
    assert run_hook(agent, command).returncode == 2


# --- Scripts that wipe data/ (seed_chromadb.py) -------------------------------
WIPER_BLOCKED = [
    "python3 tools/seed_chromadb.py",
    "python tools/archive/seed_chromadb.py",
    "uv run python tools/archive/seed_chromadb.py",
    "env PYTHONPATH=. .venv-scan/bin/python -s tools/archive/seed_chromadb.py",
    "./tools/archive/seed_chromadb.py",
    "python -m tools.seed_chromadb",
    "python -m tools.archive.seed_chromadb",
    "cd tools && python -m seed_chromadb",
    "python tools/archive/seed_chroma*.py",
    "uv run pytest -p tools.archive.seed_chromadb",
    "python -c 'import tools.archive.seed_chromadb'",
    'bash -c "python3 tools/archive/seed_chromadb.py"',
    "timeout 60 python3 tools/seed_chromadb.py",
]

WIPER_ALLOWED = [
    "cat tools/archive/seed_chromadb.py",
    "git diff tools/seed_chromadb.py",
    "git add tools/archive/seed_chromadb.py",
    "graft skeleton tools/archive/seed_chromadb.py",
    "uv run python -m py_compile tools/archive/seed_chromadb.py",
    "uv run pytest tests/tools/test_vectors_snr.py -k seed_chromadb",
    "git commit -m 'Move seed_chromadb.py to tools/archive'",
    "python -m tools.vectors snr --label AIS",
]


@pytest.mark.parametrize("command", WIPER_BLOCKED)
def test_data_wiper_forms_blocked(command: str) -> None:
    """Every way of running seed_chromadb.py counts as wiping data/."""
    assert guard.runs_data_wiper(command), command


@pytest.mark.parametrize("command", WIPER_ALLOWED)
def test_data_wiper_reads_allowed(command: str) -> None:
    """Reading, staging, compiling or naming the script is not running it."""
    assert not guard.runs_data_wiper(command), command


@pytest.mark.parametrize("agent", ["", "pm", "code-writer"])
def test_data_wiper_blocked_for_every_session(agent: str) -> None:
    """The seed block applies to plain sessions and every named agent alike."""
    result = run_hook(agent, "python3 tools/archive/seed_chromadb.py")
    assert result.returncode == 2
    assert "seed_chromadb" in result.stderr


def test_pm_may_run_pytest_fd_report() -> None:
    """pm may pass the conftest --fd-report switch to pytest; it only prints."""
    result = run_hook("pm", "uv run pytest tests -q --fd-report")
    assert result.returncode == 0, result.stderr


def test_pytest_fd_report_takes_no_value() -> None:
    """--fd-report is a switch: a value after = is still refused."""
    assert run_hook("pm", "uv run pytest tests --fd-report=out.txt").returncode == 2

# --- pm's agentic library folder (LIBRARY_PM_DIR) -----------------------------
# Each test points LIBRARY_PM_DIR at a temporary folder, so the real library repo
# is never touched. A blocked call exits with code 2 (guard.block).


@pytest.fixture
def library(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A temporary stand-in for the agentic library, with one existing note."""
    monkeypatch.setattr(guard, "LIBRARY_PM_DIR", tmp_path)
    (tmp_path / "existing.md").write_text("first line\nsecond line\n", encoding="utf-8")
    (tmp_path / ".git").mkdir()
    return tmp_path


def pm_file_call(tool: str, tool_input: dict) -> None:
    """Run pm's file-tool rule for one call; raises SystemExit if it is blocked."""
    guard.check_file_tool("pm", tool, tool_input, REPO_ROOT)


def test_pm_may_write_new_library_note(library: Path) -> None:
    """pm may create a new Markdown note in the library with Write."""
    pm_file_call("Write", {"file_path": str(library / "Mimir" / "new.md"), "content": "x"})


def test_pm_may_edit_library_note_targeted(library: Path) -> None:
    """pm may change an existing library note with a targeted Edit."""
    pm_file_call("Edit", {
        "file_path": str(library / "existing.md"),
        "old_string": "second line",
        "new_string": "changed line",
    })


@pytest.mark.parametrize(
    ("tool", "name", "extra"),
    [
        ("Write", "existing.md", {"content": "x"}),
        ("Write", "notes.txt", {"content": "x"}),
        ("Write", ".git/notes.md", {"content": "x"}),
        ("Write", ".git/config", {"content": "x"}),
        ("Edit", "existing.md", {"old_string": "line", "new_string": "y"}),
        ("MultiEdit", "existing.md", {"edits": []}),
    ],
)
def test_pm_library_writes_blocked(library: Path, tool: str, name: str, extra: dict) -> None:
    """Overwrites, non-Markdown files, anything in .git/, non-targeted Edits and
    other file tools are refused in the library."""
    with pytest.raises(SystemExit) as err:
        pm_file_call(tool, {"file_path": str(library / name), **extra})
    assert err.value.code == 2


def test_pm_may_ls_library(library: Path) -> None:
    """pm may list the library with plain ls and the allowed flags."""
    assert guard.pm_library_ls_ok(["ls", "-l", str(library)])


@pytest.mark.parametrize("args", [["-la"], ["-R"], [".git"]])
def test_pm_library_ls_limits(library: Path, args: list[str]) -> None:
    """Combined or recursive flags, and the library's .git folder, stay refused."""
    words = ["ls"] + [a for a in args if a.startswith("-")]
    words += [str(library / a) for a in args if not a.startswith("-")] or [str(library)]
    assert not guard.pm_library_ls_ok(words)


def test_library_missing_fails_closed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """If the library folder does not exist, nothing counts as inside it."""
    monkeypatch.setattr(guard, "LIBRARY_PM_DIR", tmp_path / "missing")
    assert guard.library_relative(str(tmp_path / "missing" / "note.md")) is None


@pytest.mark.parametrize("command", [
      "grep -n -E 'import.*capture' tools/offline/stats.py",
      "grep -n 'setupStream.*SOAPY_SDR_CF32' core/device/pluto_rx.py",
  ])
def test_pm_regex_dot_is_not_a_secret(command: str) -> None:
      """A regex .* inside a grep pattern is not a .env glob (rf#150)."""
      result = run_hook("pm", command)
      assert result.returncode == 0, result.stderr

  @pytest.mark.parametrize("command", [
      "cat '.e*'",
      "grep x 'config/.e*'",
      "git diff -- '*.e*'",
      "grep -r x --include='.e*' tools",
  ])
def test_pm_dot_env_globs_still_blocked(command: str) -> None:
      """Globs that could match .env stay blocked (rf#150)."""
      assert run_hook("pm", command).returncode == 2

