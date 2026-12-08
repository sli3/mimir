"""
tests/core/test_config_loader.py
Mimir RF Scanner — Config Loader Tests

Tests for core/config/loader.py
"""

import copy
import os
import sys
import tempfile
from dataclasses import fields
from pathlib import Path

import pytest
import yaml

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))

from core.config.loader import ConfigError, MimirConfig, load_config


class TestMimirConfigDefaults:
    """Tests for MimirConfig dataclass defaults."""

    def test_llm_url_default_is_empty(self) -> None:
        """MimirConfig.llm_url has no default network endpoint."""
        assert MimirConfig().llm_url == ""

    def test_antenna_default_is_empty(self) -> None:
        """The default declares no connected antenna."""
        assert MimirConfig().antenna == ""

    def test_defaults_match_repo_config(self) -> None:
        """Guard deliberately coupled dataclass defaults and repo config.

        The dataclass defaults and the scanner and dashboard sections of
        config/mimir.yaml are deliberately coupled, so changing one means
        changing the other. This test also proves the repo config still loads.
        llm_url is excluded because it has no default endpoint.
        """
        path = Path(__file__).resolve().parents[2] / "config" / "mimir.yaml"
        loaded = load_config(str(path))
        defaults = MimirConfig()
        for config_field in fields(MimirConfig):
            if config_field.name == "llm_url":
                continue
            assert getattr(defaults, config_field.name) == getattr(
                loaded, config_field.name
            ), config_field.name

    def test_lna_gain_default_is_calibrated(self):
        """MimirConfig.lna_gain_db default must be 24.0 after calibration."""
        cfg = MimirConfig()
        assert cfg.lna_gain_db == 24.0

    def test_vga_gain_default_is_calibrated(self):
        """MimirConfig.vga_gain_db default must be 26.0 after calibration."""
        cfg = MimirConfig()
        assert cfg.vga_gain_db == 26.0

    def test_amp_enable_default_is_false(self):
        """MimirConfig.amp_enable default must remain False for safety."""
        cfg = MimirConfig()
        assert cfg.amp_enable is False

    def test_unchanged_emit_interval_default_is_5(self):
        """MimirConfig.unchanged_emit_interval_sec default must be 5.0."""
        cfg = MimirConfig()
        assert cfg.unchanged_emit_interval_sec == 5.0

    def test_llm_reason_timeout_default_is_45(self):
        """MimirConfig.llm_reason_timeout_sec default must be 45.0 (Phase 53)."""
        cfg = MimirConfig()
        assert cfg.llm_reason_timeout_sec == 45.0

    def test_llm_reason_cooldown_default_is_60(self):
        """MimirConfig.llm_reason_cooldown_sec default must be 60.0 (Phase 53)."""
        cfg = MimirConfig()
        assert cfg.llm_reason_cooldown_sec == 60.0


def _valid_config() -> dict:
    return copy.deepcopy({
        "scanner": {
            "frequencies_hz": [98000000, 145175000, 915000000, 1090000000],
            "dwell_time_sec": 2.0,
            "num_samples": 2000000,
            "lna_gain_db": 32,
            "vga_gain_db": 40,
            "amp_enable": False,
            "queue_maxsize": 20,
            "llm_url": "http://192.168.0.66:8080/v1",
        },
        "dashboard": {
            "host": "127.0.0.1",
            "port": 5000,
        },
    })


def _write_config(data: dict) -> str:
    tmp = tempfile.NamedTemporaryFile(mode="w", suffix=".yaml", delete=False)
    yaml.dump(data, tmp)
    tmp.close()
    return tmp.name


class TestConfigLoader:
    @pytest.mark.parametrize("antenna", [
        "", "telescopic whip", "spiral discone",
    ])
    def test_reads_antenna(self, tmp_path: Path, antenna: str) -> None:
        """Preserve the antenna description, including empty text."""
        data = _valid_config()
        data["scanner"]["antenna"] = antenna
        path = tmp_path / "mimir.yaml"
        path.write_text(yaml.safe_dump(data), encoding="utf-8")
        assert load_config(str(path)).antenna == antenna

    def test_missing_antenna_is_optional(self, tmp_path: Path) -> None:
        """Configs without antenna still load with empty text."""
        path = tmp_path / "mimir.yaml"
        path.write_text(yaml.safe_dump(_valid_config()), encoding="utf-8")
        assert load_config(str(path)).antenna == ""

    @pytest.mark.parametrize("antenna", [None, 1, False, [], {}])
    def test_rejects_non_string_antenna(
        self, tmp_path: Path, antenna: object,
    ) -> None:
        """A present antenna value must be text."""
        data = _valid_config()
        data["scanner"]["antenna"] = antenna
        path = tmp_path / "mimir.yaml"
        path.write_text(yaml.safe_dump(data), encoding="utf-8")
        with pytest.raises(ConfigError, match="scanner.antenna"):
            load_config(str(path))

    def test_loads_valid_yaml(self):
        path = _write_config(_valid_config())
        try:
            cfg = load_config(path)
            assert isinstance(cfg, MimirConfig)
            assert cfg.frequencies_hz == [98_000_000, 145_175_000, 915_000_000, 1_090_000_000]
            assert cfg.dwell_time_sec == 2.0
            assert cfg.num_samples == 2_000_000
            assert cfg.lna_gain_db == 32.0
            assert cfg.vga_gain_db == 40.0
            assert cfg.amp_enable is False
            assert cfg.queue_maxsize == 20
            assert cfg.dashboard_host == "127.0.0.1"
            assert cfg.dashboard_port == 5000
        finally:
            os.unlink(path)

    def test_missing_key_raises_config_error(self):
        for section, key in [("scanner", "frequencies_hz"), ("dashboard", "host")]:
            data = _valid_config()
            del data[section][key]
            path = _write_config(data)
            try:
                with pytest.raises(ConfigError, match=key):
                    load_config(path)
            finally:
                os.unlink(path)

    def test_wrong_type_raises_config_error(self):
        data = _valid_config()
        data["scanner"]["dwell_time_sec"] = "not_a_number"
        path = _write_config(data)
        try:
            with pytest.raises(ConfigError, match="dwell_time_sec"):
                load_config(path)
        finally:
            os.unlink(path)

    def test_frequencies_list_parsed_correctly(self):
        path = _write_config(_valid_config())
        try:
            cfg = load_config(path)
            expected = [98_000_000.0, 145_175_000.0, 915_000_000.0, 1_090_000_000.0]
            assert cfg.frequencies_hz == expected
            assert all(isinstance(f, float) for f in cfg.frequencies_hz)
        finally:
            os.unlink(path)

    def test_loads_unchanged_emit_interval_when_present(self):
        """An explicit unchanged_emit_interval_sec in scanner: is honoured."""
        data = _valid_config()
        data["scanner"]["unchanged_emit_interval_sec"] = 7.5
        path = _write_config(data)
        try:
            cfg = load_config(path)
            assert cfg.unchanged_emit_interval_sec == 7.5
        finally:
            os.unlink(path)

    def test_missing_unchanged_emit_interval_falls_back_to_5(self):
        """The key is optional: a config without it falls back to 5.0."""
        path = _write_config(_valid_config())
        try:
            cfg = load_config(path)
            assert cfg.unchanged_emit_interval_sec == 5.0
        finally:
            os.unlink(path)

    def test_missing_llm_reason_keys_fall_back_to_defaults(self):
        """Phase 53 keys are optional: a config without them falls back
        to llm_reason_timeout_sec=45.0 and llm_reason_cooldown_sec=60.0."""
        path = _write_config(_valid_config())
        try:
            cfg = load_config(path)
            assert cfg.llm_reason_timeout_sec == 45.0
            assert cfg.llm_reason_cooldown_sec == 60.0
        finally:
            os.unlink(path)

    def test_llm_reason_keys_override_from_yaml(self):
        """Explicit Phase 53 keys in scanner: are honoured."""
        data = _valid_config()
        data["scanner"]["llm_reason_timeout_sec"] = 30.0
        data["scanner"]["llm_reason_cooldown_sec"] = 120.0
        path = _write_config(data)
        try:
            cfg = load_config(path)
            assert cfg.llm_reason_timeout_sec == 30.0
            assert cfg.llm_reason_cooldown_sec == 120.0
        finally:
            os.unlink(path)
