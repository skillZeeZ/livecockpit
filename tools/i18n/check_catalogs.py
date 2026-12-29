# -*- coding: utf-8 -*-
"""Check that every language catalog covers every text LiveCockpit shows.

Usage: python -I tools/i18n/check_catalogs.py [--check]
  --check  exit 1 when a catalog lacks a text.

The catalogs are vendor/.../kit/runtime/locales/<tag>.json (key = English text). The German catalog
(de.json) is the reference list: it also holds texts the app passes to tr() through variables, which a
search of the source cannot find. A new text goes into de.json and every other catalog.
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
KIT = ROOT / 'vendor/cauliflowermossgrape-idrive7-apps/kit/runtime/locales'
APP = ROOT / 'apps/livecockpit'
# Option labels of "Display language" are the languages' own names and stay as they are.
OWN_NAMES = {'uiLanguage'}


def menu_strings(spec):
    """Every string the build bakes into the menu (see kit/tools/localize.py)."""
    out = [spec['title']]
    for screen in spec.get('screens', []):
        if 'title' in screen:
            out.append(screen['title'])
        for button in screen.get('buttons', []):
            out.append(button[1])
        for item in screen.get('items', []):
            if len(item) > 2 and isinstance(item[2], str):
                out.append(item[2])
    for setting in spec.get('settings', []):
        out.append(setting['label'])
        if setting.get('key') not in OWN_NAMES:
            for option in setting.get('options', []):
                out.append(option[1])
    return out


def runtime_strings():
    """String literals passed to tr(...) in the app's JavaScript."""
    found = set()
    for js in APP.glob('*.js'):
        src = js.read_text(encoding='utf-8')
        for m in re.finditer(r"\btr\(\s*'((?:[^'\\]|\\.)*)'\s*[),]", src):
            found.add(m.group(1).replace("\\'", "'"))
        for m in re.finditer(r'\btr\(\s*"((?:[^"\\]|\\.)*)"\s*[),]', src):
            found.add(m.group(1))
    return found


def main():
    spec = json.loads((APP / 'app.json').read_text(encoding='utf-8'))
    de = json.loads((KIT / 'de.json').read_text(encoding='utf-8'))
    wanted = set(s for s in menu_strings(spec) if re.search('[A-Za-z]', s))
    wanted |= set(s for s in runtime_strings() if re.search('[A-Za-z]', s))
    wanted |= set(de)
    bad = 0
    for path in sorted(KIT.glob('*.json')):
        cat = json.loads(path.read_text(encoding='utf-8'))
        missing = sorted(s for s in wanted if not str(cat.get(s, '')).strip())
        print('%-6s %4d entries, %d missing' % (path.stem, len(cat), len(missing)))
        for s in missing[:20]:
            print('         %r' % s)
        bad += len(missing)
    if '--check' in sys.argv and bad:
        sys.exit(1)


if __name__ == '__main__':
    main()
