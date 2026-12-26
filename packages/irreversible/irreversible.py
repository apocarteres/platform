#!/usr/bin/env python3
# PLT-32, REQ-DEPLOYMENT-032

import argparse
import os
import posixpath
import re
import subprocess
import sys
import tempfile

CORE = 'https://github.com/apocarteres/platform.git'
READ = ('.sql', '.yaml', '.yml')
UNREAD = ('.xml', '.json', '.groovy', '.kts')
FLAGS = re.MULTILINE | re.IGNORECASE
HASH = re.compile(r'[0-9a-f]{40}', re.IGNORECASE)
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
CHANGE = re.compile(r"""(?:^[ \t]*-\s+["']?(\w+)|[\[{,]\s*["']?(addColumn|createTable|column))["']?[ \t]*:""", re.MULTILINE)
REFUSES_NULL = re.compile(r"""\bnullable["']?\s*:\s*["']?(?:false|no|off)\b""", re.IGNORECASE)
FILLS = re.compile(r"""(?:^[ \t]*|[{,]\s*)["']?(?:defaultValue\w*["']?[ \t]*:|autoIncrement["']?[ \t]*:[ \t]*["']?true\b)""", FLAGS)
CHANGE_SET = re.compile(rf"""{KEY}changeSet["']?\s*:""", FLAGS)
CORE_INCLUDE = re.compile(r'\bplatform/changelog\b(?:/([\w-]+)\.ya?ml)?')
NAMED = re.compile(
    r"""(?:^[ \t]*(?:-\s+)?|[{,]\s*)["']?(?:file|path)["']?[ \t]*:[ \t]*(?:"([^"\n]*)"|'([^'\n]*)'|([^\s,{}\[\]]+))""", re.MULTILINE)


def refuse(reason):
    sys.exit(f'irreversible: {reason}')


def git(directory, *args):
    return subprocess.run(['git', '-C', directory, *args], check=True, capture_output=True, encoding='utf-8', errors='replace').stdout


def listed(directory, *args):
    return [name for name in git(directory, *args).split('\0') if name]


def without_comments(text):
    return YAML_COMMENT.sub(lambda one: one[1] or '', text)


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
    text = without_comments(text)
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
        text = '\n'.join(line[1:] for line in diff.splitlines() if line.startswith('+') and not line.startswith('+++ '))
        if text.strip() and name.lower().endswith(UNREAD):
            refuse(f'{name}: переходы в этой форме не читаются')
        if '\0' in text and name.lower().endswith(READ):
            refuse(f'{name}: не читается как текст UTF-8')
        added[name] = text
    new = set().union(*map(created, added.values()))
    return [name for name, text in added.items() if (LABEL.search(text) if back else breaks(text, new))]


def entries(commit, changelog):
    return {name: entry.split()[0] for entry, name in (one.split('\t', 1) for one in listed('.', 'ls-tree', '-r', '-z', commit, '--', changelog))}


def texts(commit, files):
    return {name: git('.', 'show', f'{commit}:{name}') for name, mode in files.items()
            if mode.startswith('100') and not name.lower().endswith('.sql')}


def core_names(read):
    return {name for text in read for name in CORE_INCLUDE.findall(text)}


def core_places(names):
    if '' in names:
        return ['*/platform/changelog/*']
    return [f'*/platform/changelog/{one}{tail}' for one in sorted(names) for tail in ('.yaml', '.yml', '/*')]


def outside(read, files, changelog):
    known = set(files)
    for name in files:
        while name != changelog and '/' in name:
            name = name.rsplit('/', 1)[0]
            known.add(name)
    for source, text in read.items():
        for groups in NAMED.findall(text):
            value = re.sub(r'^classpath\*?:', '', ''.join(groups)).lstrip('/')
            if value.startswith('platform/changelog') or value.lower().endswith(('.csv', '.properties')):
                continue
            beside = posixpath.normpath(posixpath.join(posixpath.dirname(source), value))
            tail = '/' + posixpath.normpath(value)
            if beside not in known and not any(f'/{one}'.endswith(tail) for one in known):
                yield source, value


def checked(newer, changelog):
    """Refuses what cannot be read in the changelog of `newer`; returns the texts of its non-SQL files."""
    files = entries(newer, changelog)
    for name, mode in files.items():
        if not mode.startswith('100'):
            refuse(f'{name}: ссылка или подмодуль, переходы за ней не читаются')
    read = texts(newer, files)
    bare = {name: without_comments(text) for name, text in read.items() if name.lower().endswith(READ)}
    written = list(bare.values())
    if not (any(name.lower().endswith('.sql') for name in files) or any(map(CHANGE_SET.search, written)) or core_names(written)):
        refuse(f'в журнале {changelog} нет ни одного набора переходов, который можно прочитать')
    for source, value in outside(bare, files, changelog):
        refuse(f'{source} называет {value}: этого нет в журнале {changelog}, переходы оттуда не читаются')
    return read


def core_version(commit):
    """The tag of `.platform-version` of `commit` and the hash of its commit, or None."""
    words = git('.', 'show', f'{commit}:.platform-version').split()
    if not words:
        refuse('.platform-version пуст: переходы ядра не прочитать')
    if len(words) > 2 or not all(map(HASH.fullmatch, words[1:])):
        refuse('.platform-version: после тега допустим только полный хеш его коммита')
    return words[0], words[1].lower() if len(words) == 2 else None


def pinned(core, tag, commit):
    got = git(core, 'rev-parse', '--verify', f'refs/tags/{tag}^{{commit}}').strip()
    if commit and got != commit:
        refuse(f'тег ядра {tag} указывает на {got}, а .platform-version называет {commit}: тег переставлен или хеш неверен')


def core_changes(address, wanted, named, places, back):
    versions = [tag for tag, _ in wanted]
    if not all(commit for _, commit in wanted):
        print('irreversible: в .platform-version нет хеша коммита ядра — тег принят по имени', file=sys.stderr)
    with tempfile.TemporaryDirectory() as core:
        git(core, 'init', '-q', '--bare')
        git(core, 'fetch', '-q', '--depth=1', address, *(f'refs/tags/{one}:refs/tags/{one}' for one in versions))
        for tag, commit in wanted:
            pinned(core, tag, commit)
        older, newer = (f'refs/tags/{one}' for one in versions)
        present = listed(core, 'ls-tree', '-r', '-z', '--name-only', newer)
        for one in sorted(named):
            pattern = re.compile('/platform/changelog/' + (rf'{re.escape(one)}(?:\.ya?ml$|/)' if one else ''))
            if not any(map(pattern.search, present)):
                refuse(f'в ядре {versions[1]} нет журнала platform/changelog/{one}')
        return [f'platform: {name}' for name in found(core, older, newer, places, back)]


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
    if git('.', 'rev-parse', '--show-prefix').strip():
        refuse('запускается из корня репозитория, а не из подкаталога')
    changelog = asked.changelog.rstrip('/')
    older, newer = (git('.', 'rev-parse', '--verify', f'{one}^{{commit}}').strip() for one in (asked.older, asked.newer))
    if not git('.', 'ls-tree', '-d', newer, '--', changelog).startswith('040000 '):
        refuse(f'в {asked.newer} нет каталога журнала {asked.changelog}')
    read = checked(newer, changelog)
    names = found('.', older, newer, [changelog], asked.back)
    places = core_places(core_names([*texts(older, entries(older, changelog)).values(), *read.values()]))
    if places:
        wanted = [core_version(commit) for commit in (older, newer)]
        (tag, commit), (other_tag, other_commit) = wanted
        if tag != other_tag or (commit and other_commit and commit != other_commit):
            address = os.environ.get(asked.core_variable, CORE) if asked.core_variable else CORE
            names += core_changes(address, wanted, core_names(map(without_comments, read.values())), places, asked.back)
    print('\n'.join(names))


if __name__ == '__main__':
    try:
        main()
    except subprocess.CalledProcessError as failed:
        refuse(f'{" ".join(failed.cmd)}: {failed.stderr.strip()}')
