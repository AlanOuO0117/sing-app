"""Vocal effects: chain output, clean-up buffering, FIFOs, macros, presets, A/B."""

import numpy as np
import pytest

from singapp import fx, rnnoise


def _sine(sr: int, seconds: float = 1.0) -> np.ndarray:
    t = np.arange(int(sr * seconds)) / sr
    return (0.2 * np.sin(2 * np.pi * 220 * t)).astype(np.float32)


@pytest.mark.parametrize("sr", [44100, 48000])
def test_chain_shapes_and_bypass(sr):
    chain = fx.FxChain(sr)
    p = fx.default_params()
    p.update(fx.macro_patch("echo", 0.5))
    chain.configure(p)
    x = _sine(sr)
    full, wet = chain.process(x[:256], bypass=False)
    assert full.shape == (256, 2) and wet.shape == (256, 2)
    assert full.dtype == np.float32 and np.isfinite(full).all()
    full, wet = chain.process(x[256:512], bypass=True)
    assert not wet.any()  # bypass: no effects in the headphones


@pytest.mark.skipif(not rnnoise.available()[0], reason="RNNoise library not installed")
@pytest.mark.parametrize("sr", [44100, 48000, 96000])
@pytest.mark.parametrize("block", [64, 256, 1024])
def test_cleanup_never_underruns(sr, block):
    c = fx.Cleanup(sr)
    x = (np.random.default_rng(0).standard_normal(sr * 3) * 0.05).astype(np.float32)
    for i in range(0, len(x) - block, block):
        assert len(c.process(x[i : i + block], 0.8)) == block
    assert c.underruns == 0
    assert 25 < c.latency_ms < 40


def test_fifo_primes_underruns_and_trims():
    q = fx.AudioFifo(capacity=48000, target=256)
    assert not q.pull(128).any()  # not primed yet: silence
    q.push(np.ones((512, 2), np.float32))
    assert q.pull(128).all()
    q.pull(512)  # more than left: underrun
    assert q.underruns == 1
    q.push(np.ones((20000, 2), np.float32))  # far too much: trimmed back to target
    assert q.n == 256 and q.trims == 1


def test_macros_move_pro_params():
    assert fx.macro_patch("reverb", 0.0)["reverb.on"] is False
    hi = fx.macro_patch("reverb", 1.0)
    assert hi["reverb.on"] and hi["reverb.mix"] == pytest.approx(0.6)
    warm, bright = fx.macro_patch("tone", -1.0), fx.macro_patch("tone", 1.0)
    assert warm["eq.low_db"] > 0 > warm["eq.high_db"]
    assert bright["eq.high_db"] > 0 > bright["eq.low_db"]


def test_clean_params_clamps_and_ignores_unknown():
    out = fx.clean_params({"reverb.mix": 9, "echo.on": 1, "nope": 3})
    assert out == {"reverb.mix": 1.0, "echo.on": True}


def test_presets_and_ab(tmp_path):
    e = fx.FxEngine(tmp_path / "fx.json")
    e.update({"params": {"cleanup.strength": 0.3}})
    e.preset("load", "Radio")
    s = e.s
    assert s["preset"] == "Radio" and not s["modified"]
    assert s["params"]["cleanup.strength"] == pytest.approx(0.3)  # room settings survive presets
    e.update({"macros": {"echo": 0.4}})
    assert s["modified"]
    e.preset("save", "Mine")
    with pytest.raises(ValueError):
        e.preset("save", "Radio")  # built-in names are protected
    e.preset("rename", "Mine", "Ours")
    assert e.s["preset"] == "Ours"
    e.ab("switch")  # B starts as a copy of A
    e.update({"macros": {"reverb": 0.9}})
    e.ab("switch")
    assert e.s["ab"]["active"] == "A" and e.s["macros"]["reverb"] != 0.9
    # persisted and reloaded
    again = fx.FxEngine(tmp_path / "fx.json")
    assert "Ours" in again.s["user_presets"] and again.s["ab"]["other"]["macros"]["reverb"] == pytest.approx(0.9)


def test_fifo_follows_clock_drift():
    """Producer 0.3% slower than the consumer: adaptive pulls never run dry."""
    q = fx.AudioFifo(capacity=48000, target=1024)
    q.push(np.ones((1600, 2), np.float32))
    acc = 0.0
    for _ in range(3000):
        acc += 512 * 0.997
        k = int(acc)
        acc -= k
        q.push(np.ones((k, 2), np.float32))
        out = q.pull_adaptive(512)
        assert out.shape == (512, 2)
    assert q.underruns == 0


def test_limiter_is_a_ceiling_not_a_boost():
    sr = 48000
    chain = fx.FxChain(sr, cleanup=False)
    p = fx.default_params()
    p.update({"gate.on": False, "eq.on": False, "comp.on": False, "reverb.on": False})
    chain.configure(p)
    quiet = _sine(sr) * 0.1  # -34 dBFS: far under the -1 dB ceiling
    full, _ = chain.process(quiet, bypass=False)
    assert abs(np.abs(full[sr // 2 :]).max() / np.abs(quiet).max() - 1.0) < 0.02
    loud = _sine(sr) * 20  # +12 dBFS
    full, _ = chain.process(loud, bypass=False)
    assert np.abs(full[sr // 2 :]).max() < 10 ** (0.5 / 20)  # held near -1 dB (within the attack's overshoot)
