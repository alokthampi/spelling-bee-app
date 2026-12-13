"""Build and check bundled pronunciations from pronunciation_audio/manifest.json.

Each word records its source and variants in playback order. Use full phonetic
forms for synthesis, expanding abbreviated variants before adding them. A variant
has a written form and an audio_url, plus IPA for a local WAV in
mw_audio/<letter>/synth_<name>.wav (use number/ for stems starting with a digit).
Existing MW audio URLs can be mirrored with download_mw_audio.py.

    python generate_pronunciation_audio.py --generate  # Windows with Zira and David Desktop
    python generate_pronunciation_audio.py --list-missing
    python generate_pronunciation_audio.py --difficulty three --list-missing
"""

import argparse
import array
import hashlib
import json
from pathlib import Path
import re
import subprocess
import uuid
import wave

ROOT = Path(__file__).resolve().parent
MANIFEST = ROOT / "pronunciation_audio" / "manifest.json"
LOCAL_WAV = re.compile(r"mw_audio/([a-z]|number)/synth_([a-z0-9])[a-z0-9-]*\.wav")
MW_MP3 = re.compile(r"https://media\.merriam-webster\.com/audio/prons/en/us/mp3/([a-z0-9_]+/[A-Za-z0-9_-]+\.mp3)")
POWERSHELL_SYNTHESIZE = """
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$jobs = [Console]::In.ReadToEnd() | ConvertFrom-Json
$voice = [System.Speech.Synthesis.SpeechSynthesizer]::new()
try {
    $voice.SelectVoice($jobs[0].voice)
    $voice.Rate = -2
    $format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(16000,
        [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,
        [System.Speech.AudioFormat.AudioChannel]::Mono)
    $failed = @()
    foreach ($job in $jobs) {
        try {
            $words = $job.word.Split(' ')
            $phones = $job.ipa.Split(' ')
            if ($words.Length -ne $phones.Length) { throw "Expected one IPA form per word." }
            $segments = for ($i = 0; $i -lt $words.Length; $i++) {
                $word = [Security.SecurityElement]::Escape($words[$i])
                $ipa = [Security.SecurityElement]::Escape($phones[$i])
                '<phoneme alphabet="ipa" ph="{0}">{1}</phoneme>' -f $ipa, $word
            }
            $ssml = '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US">{0}</speak>' -f ($segments -join ' ')
            $voice.SetOutputToWaveFile($job.target, $format)
            $voice.SpeakSsml($ssml)
        } catch {
            $failed += "$($job.word) [$($job.ipa)]: $($_.Exception.Message)"
        } finally {
            $voice.SetOutputToNull()
        }
    }
    if ($failed.Count) { throw ($failed -join [Environment]::NewLine) }
} finally {
    $voice.Dispose()
}
"""


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def validate_manifest(manifest):
    files = set()
    for word, entry in manifest.items():
        if not word.strip() or not entry["source"] or not entry["variants"]:
            raise ValueError(f"{word!r} needs a source and at least one variant")
        for variant in entry["variants"]:
            url = variant["audio_url"]
            if not variant["written"].strip():
                raise ValueError(f"{word!r} needs a written pronunciation")
            if variant.get("ipa"):
                match = LOCAL_WAV.fullmatch(url)
                if not match or url in files:
                    raise ValueError(f"{word!r} needs a unique local WAV path: {url}")
                bucket = "number" if match[2].isdigit() else match[2]
                if match[1] != bucket:
                    raise ValueError(f"{word!r} needs the {bucket}/ subfolder: {url}")
                files.add(url)
            elif not MW_MP3.fullmatch(url):
                raise ValueError(f"{word!r} needs IPA or an MW recording URL: {url}")


def trimmed_wav(source, target):
    with wave.open(str(source)) as clip:
        if (clip.getnchannels(), clip.getsampwidth(), clip.getframerate()) != (1, 2, 16000):
            raise ValueError(f"Unexpected WAV format: {source.name}")
        samples = array.array("h", clip.readframes(clip.getnframes()))
    first = next((i for i, sample in enumerate(samples) if sample), None)
    if first is None:
        raise ValueError(f"Silent clip: {source.name}")
    last = len(samples) - next(i for i, sample in enumerate(reversed(samples)) if sample)
    # Keep 20 ms before speech and 30 ms after it, preserving every spoken sample.
    samples = samples[max(0, first - 320):last + 480]
    with wave.open(str(target), "wb") as clip:
        clip.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        clip.writeframes(samples.tobytes())


def render_variants(jobs, voice):
    subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", POWERSHELL_SYNTHESIZE],
                   input=json.dumps([dict(job, voice=voice) for job in jobs]), text=True, check=True)
    rendered = {}
    identical_variants = set()
    for job in jobs:
        source = Path(job["target"])
        target = source.with_suffix(".trimmed")
        trimmed_wav(source, target)
        clips = rendered.setdefault(job["word"], set())
        digest = hashlib.sha256(target.read_bytes()).digest()
        if digest in clips:
            identical_variants.add(job["word"])
        clips.add(digest)
    return identical_variants


def generate(manifest):
    # Keep clips rendered with MaryTTS voices that support phones unavailable in SAPI.
    variants = [(word, variant) for word, entry in manifest.items()
                for variant in entry["variants"] if variant.get("ipa") and variant.get("renderer") != "marytts"]
    if not variants:
        return
    stage = MANIFEST.parent / f".synthesis-{uuid.uuid4().hex}"
    stage.mkdir()
    try:
        jobs = [{"word": word, "ipa": variant["ipa"],
                 "target": str(stage / Path(variant["audio_url"]).name)}
                for word, variant in variants]
        identical_variants = render_variants(jobs, "Microsoft Zira Desktop")
        if identical_variants:
            retry = [job for job in jobs if job["word"] in identical_variants]
            identical_variants = render_variants(retry, "Microsoft David Desktop")
        if identical_variants:
            raise ValueError("Voice produced identical variants for: "
                             + ", ".join(sorted(identical_variants)))
        for _, variant in variants:
            dest = ROOT / variant["audio_url"]
            dest.parent.mkdir(parents=True, exist_ok=True)
            (stage / dest.with_suffix(".trimmed").name).replace(dest)
    finally:
        for path in stage.iterdir():
            path.unlink()
        stage.rmdir()
    print(f"Generated {len(variants)} synthesized pronunciations.")


def check_coverage(manifest, list_missing, difficulty):
    missing_words = set()
    for scope in ("school", "regional"):
        for item in read_json(ROOT / f"word_list_{scope}.json"):
            if difficulty and item["difficulty"] != difficulty:
                continue
            if not item.get("audio_url") and not any(
                variant.get("audio_url") for variant in item.get("pronunciations", [])
            ):
                missing_words.add(item["word"])

    unavailable = set()
    for word, entry in manifest.items():
        for variant in entry["variants"]:
            url = variant["audio_url"]
            mw = MW_MP3.fullmatch(url)
            clip = ROOT / "mw_audio" / mw[1] if mw else ROOT / url
            try:
                with clip.open("rb") as audio:
                    available = bool(audio.read(1))
            except OSError:
                available = False
            if not available:
                print(f"Missing clip for {word}: {clip.relative_to(ROOT)}")
                unavailable.add(word)

    covered = (missing_words & manifest.keys()) - unavailable
    unresolved = missing_words - covered
    print(f"{len(covered)}/{len(missing_words)} words without MW recordings have bundled fallbacks.")
    print(f"{len(unresolved)} still need pronunciation data or audio.")
    if list_missing:
        for word in sorted(unresolved, key=str.casefold):
            print(word)
    return 1 if unavailable else 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--generate", action="store_true", help="Synthesize the IPA variants on Windows.")
    parser.add_argument("--list-missing", action="store_true", help="List words still missing a bundled fallback.")
    parser.add_argument("--difficulty", choices=("one", "two", "three"), help="Limit the coverage report to one difficulty.")
    args = parser.parse_args()
    manifest = read_json(MANIFEST)
    validate_manifest(manifest)
    if args.generate:
        generate(manifest)
    return check_coverage(manifest, args.list_missing, args.difficulty)


if __name__ == "__main__":
    raise SystemExit(main())
