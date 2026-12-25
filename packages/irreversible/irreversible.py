#!/usr/bin/env python3
# PLT-32, REQ-DEPLOYMENT-032

import argparse
import os
import re
import subprocess
import sys
import tempfile

CORE = 'https://github.com/apocarteres/platform.git'
FLAGS = re.MULTILINE | re.IGNORECASE
SQL_COMMENTS = (
    re.compile(r"""((?:'[^'\n]*')+)|--[^\n]*|/\*.*?\*/""", re.DOTALL),
    re.compile(r"""((?:'[^']*')+|(?:"[^"]*")+)|--[^\n]*|/\*.*?\*/""", re.DOTALL),
)
YAML_COMMENT = re.compile(r"""([:\[{,-][ \t]*(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\n]|'')*'))|(?<!\S)#[^\n]*""")
KEY = r"""(?:^\s*-?\s*|[\[{,]\s*)["']?"""
LABEL = re.compile(rf"""(?:{KEY}labels["']?\s*:|^\s*--\s*changeset\b.*\blabels:).*\b(?:breaking|contract)\b""", FLAGS)
KEYS = re.compile(
    rf"""{KEY}(?:drop(?!Index|ForeignKey|UniqueConstraint|PrimaryKey|NotNull|All\w*Constraints)\w+|delete|update|rename\w+|modifyDataType|"""
    r"""merge\w+|loadUpdateData|customChange|add(?:NotNull|Unique|ForeignKey|Check)Constraint|addPrimaryKey)["']?\s*:""",
    FLAGS)
NAME = r'[\w".]+'
STATEMENTS = re.compile('|'.join([
    r'\bDELETE\s+FROM\b', r'\bTRUNCATE\b', r'\bRENAME\b', r'\bSET\s+NOT\s+NULL\b', r'\bSET\s+SCHEMA\b',
    r'\bDO\s+UPDATE\b', r'\bTHEN\s+(?:UPDATE|DELETE)\b',
    r'\bDROP\s+(?!CONSTRAINT\b|INDEX\b|NOT\s+NULL\b|EXPRESSION\b)\w',
    rf'\bALTER\s+(?:COLUMN\s+)?{NAME}\s+(?:SET\s+DATA\s+)?TYPE\b',
    rf'\bUPDATE\s+(?:ONLY\s+)?{NAME}\s+(?:(?:AS\s+)?\w+\s+)?SET\b',
]), FLAGS)
ADDED = re.compile(
    rf'\bADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?!CONSTRAINT\b|PRIMARY\b|UNIQUE\b|CHECK\b|FOREIGN\b|EXCLUDE\b){NAME}\s[^,;]*', FLAGS)
CREATED = re.compile(rf'\bCREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?!IF\b)({NAME})', FLAGS)
BOUND = re.compile(
    rf'\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?P<altered>{NAME})|\bCREATE\s+UNIQUE\s+INDEX\b[^;]*?\bON\s+(?:ONLY\s+)?(?P<indexed>{NAME})'
    r'|(?P<rule>\bADD\s+(?:CONSTRAINT\s+[\w"]+\s+)?(?:CHECK|UNIQUE|FOREIGN|PRIMARY|EXCLUDE)\b)|(?P<end>;)', FLAGS)
FILLED = re.compile(r'\bDEFAULT\b|\bGENERATED\b|\b(?:BIG|SMALL)?SERIAL\b', re.IGNORECASE)
CHANGE = re.compile(r"""(?:^[ \t]*-[ \t]+["']?(\w+)|[\[{,]\s*["']?(addColumn|createTable|column))["']?[ \t]*:""", re.MULTILINE)
REFUSES_NULL = re.compile(r"""\bnullable["']?\s*:\s*["']?(?:false|no|off)\b""", re.IGNORECASE)
FILLS = re.compile(r"""(?:^[ \t]*|[{,]\s*)["']?(?:defaultValue\w*["']?[ \t]*:|autoIncrement["']?[ \t]*:[ \t]*["']?true\b)""", FLAGS)


def git(directory, *args):
    return subprocess.run(['git', '-C', directory, *args], check=True, capture_output=True, encoding='utf-8', errors='replace').stdout


def listed(directory, *args):
    return [name for name in git(directory, *args).split('\0') if name]


def plain(name):
    return name.replace('"', '').lower().removeprefix('public.')


def readings(text):
    return [pattern.sub(lambda one: one[1] or ' ', text) for pattern in SQL_COMMENTS]


def created(text):
    return set.intersection(*({plain(name) for name in CREATED.findall(one)} for one in readings(text)))


def binds(text, new):
    table = None
    for one in BOUND.finditer(text):
        if one['altered']:
            table = plain(one['altered'])
        elif one['end']:
            table = None
        elif (table if one['rule'] else plain(one['indexed'])) not in new:
            return True
    return False


def requires(text):
    text = YAML_COMMENT.sub(lambda one: one[1] or '', text)
    change = None
    marks = list(CHANGE.finditer(text))
    for mark, following in zip(marks, [*marks[1:], None]):
        name = mark[1] or mark[2]
        if name != 'column':
            change = name
        elif change == 'addColumn':
            column = text[mark.start():following.start() if following else len(text)]
            if REFUSES_NULL.search(column) and not FILLS.search(column):
                return True
    return False


def not_null_added(text):
    while (bare := re.sub(r'\([^()]*\)', '', text)) != text:
        text = bare
    return any(re.search(r'\bNOT\s+NULL\b', one, re.IGNORECASE) and not FILLED.search(one) for one in ADDED.findall(text))


def stops(text, new):
    if KEYS.search(text) or STATEMENTS.search(text) or binds(text, new):
        return True
    if re.search(r'\bcreateIndex\b', text, re.IGNORECASE) and re.search(r"""\bunique["']?\s*:\s*["']?true\b""", text, re.IGNORECASE):
        return True
    return requires(text) or not_null_added(text)


def breaks(text, new=frozenset()):
    return bool(LABEL.search(text)) or any(stops(one, new) for one in readings(text))


def found(directory, older, newer, places, back=False):
    added = {}
    for name in listed(directory, 'diff', '-z', '--name-only', '--no-renames', older, newer, '--', *places):
        diff = git(directory, 'diff', '-U0', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', '--text', older, newer, '--', f':(literal){name}')
        added[name] = '\n'.join(line[1:] for line in diff.splitlines() if line.startswith('+') and not line.startswith('+++ '))
    new = set().union(*map(created, added.values()))
    return [name for name, text in added.items() if (LABEL.search(text) if back else breaks(text, new))]


def core_places(commits, changelog):
    taken = set()
    for commit in commits:
        for name in listed('.', 'ls-tree', '-r', '-z', '--name-only', commit, '--', changelog):
            if not name.endswith('.sql'):
                taken |= set(re.findall(r'\bplatform/changelog\b(?:/([\w-]+)\.ya?ml)?', git('.', 'show', f'{commit}:{name}')))
    if '' in taken:
        return ['*/platform/changelog/*']
    return [f'*/platform/changelog/{one}{tail}' for one in sorted(taken) for tail in ('.yaml', '.yml', '/*')]


def arguments():
    parser = argparse.ArgumentParser(prog='irreversible', allow_abbrev=False)
    parser.add_argument('--changelog', required=True)
    parser.add_argument('--core-variable')
    parser.add_argument('--back', action='store_true')
    parser.add_argument('older')
    parser.add_argument('newer')
    return parser.parse_args()


def main():
    asked = arguments()
    older, newer = asked.older, asked.newer
    if not git('.', 'ls-tree', '--name-only', newer, '--', asked.changelog).strip():
        sys.exit(f'irreversible: в {newer} нет журнала {asked.changelog}')
    names = found('.', older, newer, [asked.changelog], asked.back)
    versions = [git('.', 'show', f'{commit}:.platform-version').strip() for commit in (older, newer)]
    places = core_places((older, newer), asked.changelog)
    if versions[0] != versions[1] and places:
        address = os.environ.get(asked.core_variable, CORE) if asked.core_variable else CORE
        with tempfile.TemporaryDirectory() as core:
            git(core, 'init', '-q', '--bare')
            git(core, 'fetch', '-q', '--depth=1', address, *(f'refs/tags/{one}:refs/tags/{one}' for one in versions))
            names += [f'platform: {name}' for name in found(core, *(f'refs/tags/{one}' for one in versions), places)]
    print('\n'.join(names))


if __name__ == '__main__':
    main()
