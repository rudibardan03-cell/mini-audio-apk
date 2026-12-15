#!/usr/bin/env python3
"""Sisipkan <script src="usb-stereo-shim.js"> ke setiap file HTML di folder www/.
Aman dijalankan berulang kali (tidak menyisipkan dua kali)."""
import pathlib
import re
import sys

TAG = '<script src="usb-stereo-shim.js"></script>'
www = pathlib.Path('www')
if not www.is_dir():
    sys.exit('Folder www/ tidak ditemukan')

for f in sorted(www.glob('*.html')):
    t = f.read_text(encoding='utf-8')
    if 'usb-stereo-shim.js' in t:
        print('sudah ada :', f.name)
        continue
    m = re.search(r'<meta[^>]*charset[^>]*>', t, re.I)
    if m:
        t = t[:m.end()] + TAG + t[m.end():]
    else:
        m = re.search(r'<head[^>]*>', t, re.I)
        if m:
            t = t[:m.end()] + TAG + t[m.end():]
        else:
            t = TAG + t
    f.write_text(t, encoding='utf-8')
    print('disisipkan:', f.name)
