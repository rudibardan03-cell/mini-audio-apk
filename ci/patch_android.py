#!/usr/bin/env python3
"""Tempelkan plugin audio USB ke proyek Android yang dibuat oleh `npx cap add android`."""
import pathlib
import re
import sys

root = pathlib.Path('android')
mains = list(root.glob('app/src/main/java/**/MainActivity.java'))
if not mains:
    sys.exit('MainActivity.java tidak ditemukan. Apakah "npx cap add android" berhasil?')
main = mains[0]
m = re.search(r'^package\s+([\w.]+);', main.read_text(encoding='utf-8'), re.M)
if not m:
    sys.exit('Tidak bisa membaca nama package dari MainActivity.java')
pkg = m.group(1)
print('package:', pkg)

tpl = pathlib.Path('ci/android')
for name in ('MainActivity.java', 'UsbStereoPlugin.java'):
    src = (tpl / name).read_text(encoding='utf-8').replace('__PACKAGE__', pkg)
    (main.parent / name).write_text(src, encoding='utf-8')
    print('ditulis  :', main.parent / name)

# izin mikrofon
mf = root / 'app/src/main/AndroidManifest.xml'
t = mf.read_text(encoding='utf-8')
perms = ['android.permission.RECORD_AUDIO', 'android.permission.MODIFY_AUDIO_SETTINGS']
add = ''.join('    <uses-permission android:name="%s" />\n' % p for p in perms if p not in t)
if add:
    t = t.replace('</manifest>', add + '</manifest>')
    mf.write_text(t, encoding='utf-8')
print('izin     :', 'ditambahkan' if add else 'sudah ada')

# minSdk 29 (Android 10): dibutuhkan untuk menyimpan file ke Download tanpa izin tambahan
vg = root / 'variables.gradle'
v = vg.read_text(encoding='utf-8')
v2 = re.sub(r'minSdkVersion\s*=\s*\d+', 'minSdkVersion = 29', v)
vg.write_text(v2, encoding='utf-8')
print('minSdk   : 29')
