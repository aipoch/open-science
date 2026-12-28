"""Prepare and record first-party releases of the optional speech engine."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
from urllib.request import urlopen
import zipfile

ARCHIVES = {
    "darwin-arm64": "afc9415260e232c4dadc25a29a8645acb0ba06ef989060d32274f4c749a4830e",
    "darwin-x64": "e95e4addd3d02919ae61f311effd6e5349e00b50985c4a8c9a3bcb03dc6d6325",
    "linux-arm64": "b8f18ee34c8e14bbafb7f51332361a6ab91f4ddbb4a4eac58f74ec0dafb39e87",
    "linux-x64": "08c6fe2b65838febbd0c260aaa9991990d2d592e503e758bfd2f5db6cbc79338",
    "win32-x64": "217cec234c6026dbfd2b9c06523507180796fe4227c7cc9d11cfe218260a2519",
}
CDN = "https://statics.aipoch.com/open-science/dictation"
OUTPUT = Path("out/dictation-engine")
NOTICES = ["sherpa-license.txt", "onnx-license.txt", "onnx-notices.txt", "attribution.txt"]


def binaries(target):
    if target.startswith("win32"):
        return ["sherpa-onnx.node", "sherpa-onnx-c-api.dll", "sherpa-onnx-cxx-api.dll",
                "onnxruntime.dll", "onnxruntime_providers_shared.dll"]
    suffix = ".dylib" if target.startswith("darwin") else ".so"
    return ["sherpa-onnx.node", "libonnxruntime" + suffix, "libsherpa-onnx-c-api" + suffix,
            "libsherpa-onnx-cxx-api" + suffix]


def verified_input(url, checksum, cache):
    path = cache / url.rsplit("/", 1)[1]
    if not path.exists():
        cache.mkdir(parents=True, exist_ok=True)
        with urlopen(url, timeout=90) as response:
            data = response.read()
        if hashlib.sha256(data).hexdigest() != checksum:
            raise ValueError(f"Upstream checksum mismatch: {path.name}")
        path.write_bytes(data)
    if hashlib.sha256(path.read_bytes()).hexdigest() != checksum:
        raise ValueError(f"Cached checksum mismatch: {path.name}")
    return path


def stage(target, cache):
    OUTPUT.mkdir(parents=True, exist_ok=False)
    package = "sherpa-onnx-" + target.replace("win32-", "win-")
    url = f"https://registry.npmjs.org/{package}/-/{package}-2.0.1.tgz"
    with tarfile.open(verified_input(url, ARCHIVES[target], cache)) as archive:
        for name in binaries(target):
            member = archive.getmember("package/" + name)
            if not member.isfile():
                raise ValueError(name)
            (OUTPUT / name).write_bytes(archive.extractfile(member).read())
    # All selected packages use ORT 1.28.2. Read its notices from the distribution
    # identified by sherpa-onnx v2.0.1's cmake/onnxruntime-osx-arm64.cmake.
    ort = "onnxruntime-osx-arm64-1.28.2"
    with zipfile.ZipFile(verified_input(
        f"https://github.com/csukuangfj/onnxruntime-libs/releases/download/v1.28.2/{ort}.zip",
        "d9e5c0c79929e201f5b8eb095e6809a91ce78be9866a1bca0dfab7e20b40ae40", cache
    )) as archive:
        for name, dest in [("LICENSE", "onnx-license.txt"), ("ThirdPartyNotices.txt", "onnx-notices.txt")]:
            (OUTPUT / dest).write_bytes(archive.read(f"{ort}/{name}"))
    license_file = verified_input(
        "https://raw.githubusercontent.com/k2-fsa/sherpa-onnx/af2d8d81dbfa61c4cea4c568da78f3982edca005/LICENSE",
        "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30", cache)
    (OUTPUT / "sherpa-license.txt").write_bytes(license_file.read_bytes())
    (OUTPUT / "attribution.txt").write_text(
        "SenseVoice Small by the FunAudioLLM team, Alibaba Group. https://github.com/FunAudioLLM/SenseVoice\n"
        "2024-07-17 int8 ONNX conversion by the sherpa-onnx project. "
        "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17\n"
        "sherpa-onnx 2.0.1 by the next-gen Kaldi team. https://github.com/k2-fsa/sherpa-onnx\n"
        "ONNX Runtime 1.28.2 by Microsoft Corporation. https://github.com/microsoft/onnxruntime\n",
        encoding="utf-8")


def record(target, publish):
    assets = []
    minimum_macos = None
    if target.startswith('darwin-'):
        # Inspect the target slice, not the build runner or MACOSX_DEPLOYMENT_TARGET.
        versions = []
        for name in binaries(target):
            commands = subprocess.check_output(['otool', '-arch', target.split('-')[1].replace('x64', 'x86_64'),
                                                '-l', str(OUTPUT / name)], text=True)
            matches = re.findall(r'cmd LC_(?:BUILD_VERSION|VERSION_MIN_MACOSX)\n\s*cmdsize \d+\n(?:\s*platform \S+\n)?\s*(?:minos|version) (\d+(?:\.\d+){0,2})\b', commands)
            if len(matches) != 1:
                raise ValueError(f'Unknown macOS deployment target: {name}')
            versions.append(tuple(map(int, matches[0].split('.'))))
        minimum_macos = '.'.join(map(str, max(versions)))
    for name in binaries(target) + NOTICES:
        path = OUTPUT / name
        data = path.read_bytes()
        digest = hashlib.sha256(data).digest()
        key = f"open-science/dictation/{target}/{digest.hex()}/{name}"
        asset = dict(file=name, sha256=digest.hex(), size=len(data), url=f"{CDN}/{target}/{digest.hex()}/{name}")
        if publish:
            # Publish only from the signed workflow. Never replace an immutable object.
            checksum = base64.b64encode(digest).decode()
            obj = ["--bucket", os.environ["S3_BUCKET"], "--key", key]
            put = subprocess.run(["aws", "s3api", "put-object", *obj, "--body", str(path),
                                  "--if-none-match", "*", "--checksum-algorithm", "SHA256",
                                  "--checksum-sha256", checksum, "--cache-control", "public,max-age=31536000,immutable"],
                                 capture_output=True, text=True)
            if put.returncode:
                if "PreconditionFailed" not in put.stderr:
                    raise RuntimeError(f"Upload failed for {name}: {put.stderr}")
                head = json.loads(subprocess.check_output(["aws", "s3api", "head-object", *obj,
                                  "--checksum-mode", "ENABLED", "--output", "json"]))
                if head.get("ChecksumSHA256") != checksum or head.get("ContentLength") != len(data):
                    raise ValueError(f"Existing CDN object differs: {name}")
        assets.append(asset)
    fingerprint = hashlib.sha256("".join(a["sha256"] for a in assets).encode()).hexdigest()[:16]
    revision = {"revision": f"sensevoice-20240717-{target}-{fingerprint}", "assets": assets}
    if minimum_macos:
        revision['minimumMacOS'] = minimum_macos
    # Only the publication job produces a candidate application catalog.
    name = "release" if publish else "dry-run"
    Path(f"out/dictation-{name}-{target}.json").write_text(
        json.dumps({target: [revision]}, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=["stage", "dry-run", "publish"])
    parser.add_argument("target", choices=list(ARCHIVES))
    parser.add_argument("--cache", type=Path, default=Path("out/dictation-inputs"))
    args = parser.parse_args()
    if args.operation == "stage":
        stage(args.target, args.cache)
    else:
        record(args.target, args.operation == "publish")
