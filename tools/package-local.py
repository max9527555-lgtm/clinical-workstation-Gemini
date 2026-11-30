"""Package the reviewed local runtime only. This script never contacts GitHub."""
from pathlib import Path
import hashlib
import json
import zipfile

root = Path(__file__).resolve().parent.parent
output = root.parent / 'ClinicalWorkstation-临床工作站-发布版.zip'
with zipfile.ZipFile(output, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
    for file in sorted((root / 'dist').rglob('*')):
        if file.is_file():
            archive.write(file, file.relative_to(root).as_posix())
    for name in ['打开临床工作站.html', '实机验证说明.md', 'reports/medication-integration-20261122.md']:
        archive.write(root / name, name)
    for file in sorted((root / 'reports').glob('medication-tests-*.json')):
        archive.write(file, file.relative_to(root).as_posix())
with zipfile.ZipFile(output) as archive:
    bad = archive.testzip()
    if bad:
        raise ValueError('ZIP integrity failure: ' + bad)
    runtime = [x for x in archive.namelist() if x.startswith('dist/')]
    assert len(runtime) == sum(p.is_file() for p in (root / 'dist').rglob('*'))
    for file in (root / 'dist').rglob('*'):
        if file.is_file():
            assert archive.read(file.relative_to(root).as_posix()) == file.read_bytes()
report = {'file': str(output), 'bytes': output.stat().st_size,
          'sha256': hashlib.sha256(output.read_bytes()).hexdigest(),
          'runtimeFiles': len(runtime), 'archiveVerified': True,
          'packagingOnly': True}
(root / 'reports/local-package.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
print(json.dumps(report, ensure_ascii=False, indent=2))
