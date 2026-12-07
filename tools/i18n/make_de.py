# -*- coding: utf-8 -*-
"""Write the German catalog and report UI strings it does not cover.

Usage: python -I tools/i18n/make_de.py [--check]
  --check  exit 1 when a menu string (app.json) has no German entry.
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))
from de_source import DE  # noqa: E402

KIT = ROOT / 'vendor/cauliflowermossgrape-idrive7-apps/kit/runtime/locales'
APP = ROOT / 'apps/livecockpit'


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
        for item in screen.get('settings', []) if isinstance(screen.get('settings'), list) else []:
            if isinstance(item, list) and len(item) > 2 and isinstance(item[2], str):
                out.append(item[2])
    for setting in spec.get('settings', []):
        out.append(setting['label'])
        for option in setting.get('options', []):
            out.append(option[1])
    return out


def runtime_strings():
    """String literals passed to tr(...) in the app's JavaScript."""
    found = set()
    for js in APP.glob('*.js'):
        for m in re.finditer(r"\btr\(\s*'((?:[^'\\]|\\.)*)'\s*\)", js.read_text(encoding='utf-8')):
            found.add(m.group(1).replace("\\'", "'"))
    return found


def main():
    zh = json.loads((KIT / 'zh-CN.json').read_text(encoding='utf-8'))
    spec = json.loads((APP / 'app.json').read_text(encoding='utf-8'))
    menu = [s for s in dict.fromkeys(menu_strings(spec)) if re.search('[A-Za-z]', s)]
    missing_menu = [s for s in menu if s not in DE]
    missing_rt = sorted(s for s in runtime_strings() if s not in DE and s in zh)
    out = {k: DE[k] for k in DE}
    (KIT / 'de.json').write_text(json.dumps(out, ensure_ascii=False, indent=2) + '\n', encoding='utf-8', newline='\n')
    print('de.json: %d entries' % len(out))
    print('menu strings without German: %d' % len(missing_menu))
    for s in missing_menu:
        print('  MENU ' + repr(s))
    print('runtime strings (also in zh-CN) without German: %d' % len(missing_rt))
    for s in missing_rt:
        print('  RT   ' + repr(s))
    if '--check' in sys.argv and missing_menu:
        sys.exit(1)


if __name__ == '__main__':
    main()
