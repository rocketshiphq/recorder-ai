"""Install pinned CPU models in the optional meeting image layer, never at request time."""
import hashlib
from pathlib import Path
import tarfile
from tempfile import TemporaryDirectory
from urllib.request import urlopen

RELEASES = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/'
DESTINATION = Path('/opt/meeting-turns')


def download(path, relative, digest):
    checksum = hashlib.sha256()
    with urlopen(RELEASES + relative, timeout=120) as response, path.open('wb') as out:
        while chunk := response.read(1024 * 1024):
            checksum.update(chunk)
            out.write(chunk)
    if checksum.hexdigest() != digest:
        raise ValueError('Unexpected model checksum')


def install():
    DESTINATION.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory() as tmp:
        archive = Path(tmp) / 'archive'
        download(archive, 'speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2',
                 '24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488')
        with tarfile.open(archive) as bundle:
            for member, name in [('model.onnx', 'segmentation.onnx'), ('LICENSE', 'SEGMENTATION-LICENSE')]:
                (DESTINATION / name).write_bytes(bundle.extractfile('sherpa-onnx-pyannote-segmentation-3-0/' + member).read())
        download(archive, 'asr-models/sherpa-onnx-nemo-ctc-en-conformer-small.tar.bz2',
                 '83dcb462aece5bef4e8072c267419389f0b8d1f91152d8851765f284ff664caa')
        with tarfile.open(archive) as bundle:
            for member, name in [('model.int8.onnx', 'align.onnx'), ('tokens.txt', 'tokens.txt')]:
                (DESTINATION / name).write_bytes(bundle.extractfile('sherpa-onnx-nemo-ctc-en-conformer-small/' + member).read())
        download(DESTINATION / 'speaker.onnx', 'speaker-recongition-models/3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx',
                 '98daf9bcf1c8abf3db374fec4c27a5eda7c58705bb3f180d057b085a72a88bb5')


if __name__ == '__main__':
    install()
