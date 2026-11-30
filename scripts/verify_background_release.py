"""Verify the exact application the iPhone patcher will reconstruct before publishing."""

import json
from pathlib import Path
import plistlib
import sys
from zipfile import ZipFile

from build_patch_package import APP, MANIFEST, digest, files, same_contents


def require(condition, error):
    if not condition:
        raise ValueError(error)


def verify(build_number, out):
    catalog_path = out / 'patcher' / 'latest.json'
    catalog = json.loads(catalog_path.read_bytes())
    require(catalog['build'] == build_number, 'Unexpected build number in the release catalog')
    base_path = catalog_path.parent / 'Telegram.ipa'
    patch_path = catalog_path.parent / 'VeilGram-patch.zip'
    for key, path in (('base', base_path), ('patch', patch_path)):
        require(catalog[key]['sha256'] == digest(path), f'Incorrect catalog checksum for {path.name}')
    with ZipFile(base_path) as base, ZipFile(patch_path) as patch, ZipFile(out / 'VeilGram-unsigned.ipa') as full:
        info = plistlib.loads(full.read(APP + 'Info.plist'))
        require(info['CFBundleVersion'] == build_number, 'Unexpected IPA build')
        require({'audio', 'fetch'}.issubset(info['UIBackgroundModes']) and any(
            name.endswith('.refresh') for name in info['BGTaskSchedulerPermittedIdentifiers']
        ), 'Missing iOS background refresh configuration')
        ui = full.read(APP + 'Frameworks/TelegramUIFramework.framework/TelegramUIFramework')
        require(b'veilgram.messages.enteredBackground' in ui, 'Missing background message handling')
        require(b'UklGRqQ+AABXQVZFZm10' in ui, 'Missing background audio implementation')
        del ui
        patch_info = json.loads(patch.read(APP + MANIFEST))
        require(patch_info['baseSHA256'] == catalog['base']['sha256'], 'Incorrect base in patch manifest')
        removed = patch_info['remove']
        rebuilt = {name: (base, entry) for name, entry in files(base).items()
                   if not any(name == path or name.startswith(path + '/') for path in removed)}
        for entry in patch.infolist():
            if entry.filename.startswith(APP) and not entry.is_dir() and entry.filename != APP + MANIFEST:
                rebuilt[entry.filename[len(APP):]] = (patch, entry)
        expected = files(full)
        require(rebuilt.keys() == expected.keys(), 'Files differ after applying the patch')
        for name, (archive, entry) in rebuilt.items():
            require(same_contents(archive, entry, full, expected[name]), f'File differs after applying patch: {name}')
        print(f'Verified build {build_number} and all {len(expected)} reconstructed app files.')


if __name__ == '__main__':
    verify(sys.argv[1], Path('out'))
