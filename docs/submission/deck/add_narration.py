"""Puts the clean narration.m4a onto a screen recording, replacing whatever audio it has.

macOS screen recording does not capture audio the Mac itself plays. Record with the built-in
microphone on (Cmd+Shift+5 > Options > Microphone) while play_narration.py plays through the
speakers; this script finds where the narration starts in that mic track and lines the clean
file up with it. Without a mic track, pass --offset (seconds of video before the narration).

The video is trimmed to start LEAD_S before the narration and end TAIL_S after it, so the dead air
before you pressed Enter does not count towards the five-minute limit (re-encodes the video).

  python3 add_narration.py ~/Desktop/recording.mov              -> recording-narrated.mp4
  python3 add_narration.py rec.mov --offset 4.2 --out final.mp4
  python3 add_narration.py rec.mov --no-trim                     keep the whole recording, copy video
"""
import argparse
import subprocess
import sys
from array import array
from pathlib import Path

HERE = Path(__file__).resolve().parent
NARRATION = HERE / "narration.m4a"
RATE, HOP = 8000, 80          # decode at 8 kHz, envelope at 100 Hz (10 ms resolution)
PROBE_S, SEARCH_S = 25, 90    # match the first 25 s of narration within the first 90 s of video
LEAD_S, TAIL_S = 0.5, 1.5     # kept before the narration starts and after it ends


def envelope(path: Path, seconds: float) -> list:
    """Mean absolute amplitude per 10 ms window, zero-mean, from the first `seconds` of audio."""
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-t", str(seconds), "-vn", "-ac", "1",
                          "-ar", str(RATE), "-f", "s16le", "-"], capture_output=True, check=True).stdout
    pcm = array("h")
    pcm.frombytes(raw[: len(raw) // 2 * 2])
    env = [sum(abs(v) for v in pcm[i:i + HOP]) / HOP for i in range(0, len(pcm) - HOP + 1, HOP)]
    mean = sum(env) / max(1, len(env))
    return [v - mean for v in env]


def duration(path: Path) -> float:
    return float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                                 "-of", "default=nw=1:nk=1", str(path)], capture_output=True, text=True).stdout)


def has_audio(path: Path) -> bool:
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index",
                          "-of", "csv=p=0", str(path)], capture_output=True, text=True).stdout
    return bool(out.strip())


def find_offset(recording: Path) -> tuple:
    """Lag (seconds) where the narration best matches the recording's audio, and a match strength."""
    ref = envelope(NARRATION, PROBE_S)
    rec = envelope(recording, SEARCH_S)
    if len(rec) <= len(ref):
        sys.exit("The recording is too short to align; pass --offset.")
    ref_energy = sum(v * v for v in ref) ** 0.5
    squares = [0.0]
    for v in rec:
        squares.append(squares[-1] + v * v)
    scores = []
    for lag in range(len(rec) - len(ref)):
        energy = max(0.0, squares[lag + len(ref)] - squares[lag]) ** 0.5
        dot = sum(a * b for a, b in zip(ref, rec[lag:lag + len(ref)]))
        scores.append(dot / (ref_energy * energy) if energy else 0.0)
    best = max(range(len(scores)), key=scores.__getitem__)
    return best * HOP / RATE, scores[best]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("recording", type=Path)
    ap.add_argument("--offset", type=float, help="seconds of video before the narration starts")
    ap.add_argument("--out", type=Path)
    ap.add_argument("--no-trim", action="store_true", help="keep the whole recording")
    args = ap.parse_args()
    rec = args.recording.expanduser().resolve()
    out = (args.out or rec.with_name(rec.stem + "-narrated.mp4")).expanduser().resolve()
    offset = args.offset
    if offset is None:
        if not has_audio(rec):
            sys.exit("The recording has no audio track to align with; pass --offset SECONDS.")
        offset, strength = find_offset(rec)
        print(f"Narration starts {offset:.2f} s into the video (match {strength:.2f}).")
        if strength < 0.5:
            print("Weak match: check the result, or pass --offset yourself.")
    if args.no_trim:
        cmd = ["-i", str(rec), "-itsoffset", f"{offset:.3f}", "-i", str(NARRATION),
               "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy"]
    else:
        cut = max(0.0, offset - LEAD_S)
        length = (offset - cut) + duration(NARRATION) + TAIL_S
        delay_ms = int(round((offset - cut) * 1000))
        graph = (f"[0:v]trim=start={cut:.3f}:duration={length:.3f},setpts=PTS-STARTPTS[v];"
                 f"[1:a]adelay=delays={delay_ms}:all=1[a]")
        cmd = ["-i", str(rec), "-i", str(NARRATION), "-filter_complex", graph, "-map", "[v]", "-map", "[a]",
               "-t", f"{length:.3f}", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
               "-pix_fmt", "yuv420p"]
        print(f"Trimming {cut:.1f} s of lead-in; the video runs {length:.1f} s.")
    subprocess.run(["ffmpeg", "-y", "-v", "error", *cmd, "-c:a", "aac", "-b:a", "192k",
                    "-movflags", "+faststart", str(out)], check=True)
    print(f"Wrote {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
