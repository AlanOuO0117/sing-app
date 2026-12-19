"""Mic test: level analysis, volume suggestion, playback."""

import numpy as np

from singapp import fx, mictest

SR = 48000


def _voice(level: float, seconds: float = 3.0) -> np.ndarray:
    t = np.arange(int(SR * seconds)) / SR
    return (level * np.sin(2 * np.pi * 220 * t)).astype(np.float32)


def _stereo(x: np.ndarray) -> np.ndarray:
    return np.repeat(x[:, None], 2, axis=1)


def test_quiet_mic_gets_a_higher_volume():
    x = _voice(0.01)  # peaks at -40 dBFS, like a Scarlett with its gain knob low
    r = mictest.analyse(x, _stereo(x), SR, volume=1.0)
    assert r["verdict"] == "quiet"
    assert 5.0 < r["recommended"] <= fx.VOLUME_MAX
    assert len(r["envelope_db"]) == mictest.ENVELOPE_BINS


def test_suggestion_does_not_depend_on_the_volume_it_was_recorded_at():
    x = _voice(0.1)
    a = mictest.analyse(x, _stereo(x), SR, volume=1.0)["recommended"]
    b = mictest.analyse(x, _stereo(x * 2), SR, volume=2.0)["recommended"]
    assert a == b and a is not None


def test_silence_and_clipping():
    assert mictest.analyse(np.zeros(SR, np.float32), np.zeros((SR, 2), np.float32), SR, 1.0)["verdict"] == "silent"
    x = np.clip(_voice(2.0), -1, 1)
    assert mictest.analyse(x, _stereo(x), SR, 1.0)["verdict"] == "clip"


def test_record_then_play_back():
    t = mictest.MicTest()
    t.start(SR, seconds=1.0, volume=1.0, cable=False)
    x = _voice(0.1, 1.2)
    for i in range(0, len(x), 480):
        t.feed(x[i : i + 480], _stereo(x[i : i + 480]))
    assert t.phase == "done" and t.result is not None and t.take_changed()
    t.play("fx", SR)
    blocks = [t.render(256, volume=2.0) for _ in range(SR // 256 + 1)]
    assert t.phase == "done" and t.render(256, 2.0) is None
    played = np.concatenate(blocks)
    assert abs(np.abs(played).max() - 0.2) < 0.01  # rescaled to the new volume


def test_take_from_the_cable_measures_windows_turning_it_down():
    t = mictest.MicTest()
    t.start(SR, seconds=1.0, volume=1.0, cable=True)
    x = _voice(0.1, 1.5)
    for i in range(0, len(x), 480):
        t.feed_cable(_stereo(x[i : i + 480]) * 0.224)  # CABLE Input at 42%: -13 dB
        t.feed(x[i : i + 480], _stereo(x[i : i + 480]))
    r = t.result
    assert r is not None and r["source"] == "cable"
    assert abs(r["cable_loss_db"] - 13.0) < 0.3
    # the suggestion assumes the cable is fixed (set to 100%), not +13 dB on top
    assert r["recommended"] == mictest.analyse(x[:SR], _stereo(x[:SR]), SR, 1.0)["recommended"]


def test_a_silent_cable_falls_back_to_the_app_take():
    t = mictest.MicTest()
    t.start(SR, seconds=1.0, volume=1.0, cable=True)
    x = _voice(0.1, 2.5)
    for i in range(0, len(x), 480):
        t.feed(x[i : i + 480], _stereo(x[i : i + 480]))
    assert t.phase == "done" and t.result["source"] == "app"


def test_volume_boosts_full_and_never_clips():
    chain = fx.FxChain(SR, cleanup=False)
    x = _voice(0.3, 1.0)
    for bypass in (True, False):
        full, _ = chain.process(x, bypass, volume=8.0)
        assert np.abs(full).max() <= 1.0
        assert np.abs(full[SR // 2 :]).max() > 0.8  # loud, held by the limiter
