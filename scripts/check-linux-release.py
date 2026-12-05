import hashlib
import json
from pathlib import Path
import sys
import tarfile


def sha256(file):
    return hashlib.file_digest(file, 'sha256').hexdigest()


def check(archive_path):
    root = Path(__file__).resolve().parents[1]
    review = json.loads((root / 'licenses/review.json').read_text(encoding='utf-8'))
    expected = {}
    for name in ('LICENSE', 'THIRD-PARTY-NOTICES.txt'):
        with (root / name).open('rb') as file:
            expected[name] = sha256(file)
    for source in review['sourceArchives']:
        expected[f"third-party-source/{source['name']}"] = source['sha256']

    executable = 'QuickOpenMD'
    with tarfile.open(archive_path, 'r:gz') as archive:
        members = archive.getmembers()
        if (len(members) != len(expected) + 1 or
                {member.name for member in members} != {*expected, executable} or
                any(not member.isfile() for member in members)):
            raise ValueError('The archive must contain exactly the application and reviewed license files.')
        if archive.getmember(executable).mode != 0o755:
            raise ValueError('The QuickOpenMD binary must have mode 0755.')
        with archive.extractfile(executable) as file:
            if file.read(4) != b'\x7fELF':
                raise ValueError('QuickOpenMD must be an ELF binary.')
        for name, digest in expected.items():
            with archive.extractfile(name) as file:
                if sha256(file) != digest:
                    raise ValueError(f'Checksum mismatch for release archive entry {name}.')
    print(f'Verified all {len(members)} Linux release archive entries.')


if __name__ == '__main__':
    try:
        if len(sys.argv) != 2:
            raise ValueError('Usage: python3 scripts/check-linux-release.py <archive.tar.gz>')
        check(sys.argv[1])
    except (OSError, ValueError, tarfile.TarError) as error:
        sys.exit(f'Linux release archive check failed. {error}')
