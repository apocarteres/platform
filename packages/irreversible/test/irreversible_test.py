# PLT-32, REQ-DEPLOYMENT-032

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
PACKAGE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PACKAGE))
from irreversible import breaks, created  # noqa: E402

CHANGELOG = 'service/src/main/resources/db/changelog'
MASTER = f'{CHANGELOG}/db.changelog-master.yaml'


def column(*lines):
    return '        - addColumn:\n            columns:\n              - column:\n' + ''.join(f'                  {one}\n' for one in lines)


NOT_NULL = ('constraints:', '    nullable: false')


class StatementTests(unittest.TestCase):
    def check(self, breaking, cases):
        for case in cases:
            with self.subTest(case=case):
                self.assertEqual(breaks(case, created(case)), breaking)

    def test_removal_and_change_in_sql(self):
        self.check(True, [
            'DROP TABLE item;', 'ALTER TABLE item DROP COLUMN note;', 'ALTER TABLE item DROP note;', 'DELETE FROM item WHERE id = 1;',
            'TRUNCATE item;', 'ALTER TABLE item ALTER COLUMN note SET NOT NULL;', 'ALTER TABLE item RENAME COLUMN note TO text;',
            'ALTER TABLE item RENAME TO thing;', 'ALTER TABLE item ALTER COLUMN note TYPE TEXT;',
            'ALTER TABLE item ALTER note SET DATA TYPE NUMERIC(10, 2);', 'ALTER TABLE item ADD COLUMN age INTEGER NOT NULL;',
            'ALTER TABLE item ADD age NUMERIC(10, 2) NOT NULL;', 'ALTER TABLE item\n  ADD COLUMN a TEXT,\n  ADD COLUMN b TEXT NOT NULL;',
            'UPDATE item SET note = NULL;', 'UPDATE item i SET note = NULL;', 'ALTER TABLE item ALTER COLUMN kind DROP DEFAULT;',
            'ALTER TABLE item ALTER COLUMN number DROP IDENTITY', 'ALTER TABLE item SET SCHEMA old;',
            'INSERT INTO item (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET note = NULL;',
            'MERGE INTO item i USING s ON i.id = s.id WHEN MATCHED THEN UPDATE SET note = s.note;',
            'MERGE INTO item i USING s ON i.id = s.id WHEN MATCHED THEN DELETE;',
        ])

    def test_constraints_on_tables_that_already_hold_rows(self):
        self.check(True, [
            'ALTER TABLE item ADD CONSTRAINT one CHECK (a > 0);', 'ALTER TABLE item ADD UNIQUE (note);',
            'ALTER TABLE ONLY public.item ADD CONSTRAINT one FOREIGN KEY (a) REFERENCES b (id);',
            'ALTER TABLE item ADD CONSTRAINT one CHECK ((a IS NULL) = (b IS NOT NULL));',
            'CREATE UNIQUE INDEX one ON item (note);', 'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS one ON item (note);',
            'CREATE TABLE t (id BIGINT); ALTER TABLE item ADD CHECK (a > 0);',
            'CREATE TABLE IF NOT EXISTS item (id BIGINT); CREATE UNIQUE INDEX one ON item (id);', '  ADD CONSTRAINT one CHECK (a > 0);',
        ])

    def test_comments_and_strings_of_sql(self):
        self.check(True, [
            "INSERT INTO t VALUES ('--'); DROP TABLE item;", "INSERT INTO t VALUES ('/*'); DROP TABLE item; -- */", 'DROP /* x */ TABLE item;',
            "-- it's\nDROP TABLE item;", "/* don't */ DROP TABLE item;", "INSERT INTO t VALUES ('a\n--'); DROP TABLE item;",
            'SELECT 1 AS "a--b"; DROP TABLE item;', '        - sql: "SELECT \'--\'; DROP TABLE item"',
            'INSERT INTO item (id) VALUES (1) ON CONFLICT (id) DO /* */ UPDATE SET note = NULL;',
            'MERGE INTO item i USING s ON i.id = s.id WHEN MATCHED THEN /* */ DELETE;',
            'INSERT INTO item (id) VALUES (1) ON CONFLICT (id) DO -- keep\n UPDATE SET note = NULL;',
            '        - sql: "INSERT INTO item (id) VALUES (1) ON CONFLICT (id) DO /* */ UPDATE SET note = NULL"',
        ])
        self.check(False, ['-- DROP TABLE item;', '/* DROP TABLE item; */', '/*\n  DROP TABLE item;\n*/'])

    def test_labels_of_change_sets(self):
        self.check(True, [
            '      labels: breaking', '      labels: contract', '      labels: contract, closes-one', '--changeset a:1 labels:breaking',
            '-- changeset a:1 labels:contract', '  - changeSet: {id: 1, author: a, labels: breaking}',
        ])
        self.check(False, ['      labels: additive', '      labels: expand', '--changeset a:1 labels:additive'])

    def test_change_types_of_yaml(self):
        self.check(True, [
            '        - dropColumn:', '        - renameTable:', '        - addNotNullConstraint:', '        - update:', '        - mergeColumns:',
            '        - loadUpdateData:', '        - customChange:', '        - addUniqueConstraint:', '        - addForeignKeyConstraint:',
            '        - createIndex:\n            unique: true', '        - createIndex:\n            unique: TRUE', '        - createIndex:\n            unique: "true"',
            '      changes: [{dropColumn: {tableName: item, columnName: note}}]', '        - {delete: {tableName: item}}',
        ])
        self.check(False, ['        - createIndex:', '        - dropIndex:', '      changes: [{dropIndex: {indexName: one}}]'])

    def test_added_column_that_refuses_null(self):
        self.check(True, [
            column(*NOT_NULL),
            '        - addColumn:\n            columns:\n              -\n                column:\n'
            '                  constraints:\n                    nullable: false',
            '        -\n          addColumn:\n            columns:\n              -\n                # a note\n\n'
            '                column: {name: a, constraints: {nullable: false}}',
            column('defaultValue: a') + '              - column:\n                  constraints:\n                    nullable: "false"',
            column('defaultValueNumeric: 0') + '              - column:\n                  constraints:\n                    nullable: false',
            column('constraints:', '    nullable: False'), column('constraints:', '    nullable: FALSE'), column('constraints:', "    nullable: 'false'"),
            column('constraints:', '    nullable: no'),
            column('# defaultValue: a', *NOT_NULL), column('name: a # defaultValue: a', *NOT_NULL),
            column("remarks: it's # the client's defaultValue: a", *NOT_NULL),
            column('remarks: "defaultValue: a"', *NOT_NULL),
            '        - addColumn:\n            tableName: item\n            columns: [{column: {name: a, type: int, constraints: {nullable: false}}}]',
            '        - addColumn: {tableName: item, columns: [{column: {name: a, constraints: {nullable: false}}}]}',
            '      changes: [{addColumn: {tableName: item, columns: [{column: {name: a, defaultValue: 1}}, {column: {name: b, constraints: {nullable: false}}}]}}]',
        ])
        self.check(False, [
            column('defaultValueNumeric: 0', *NOT_NULL), column('autoIncrement: true', *NOT_NULL), column('autoIncrement: True', *NOT_NULL),
            column('defaultValue: "#"', *NOT_NULL), column('# nullable: false', 'name: a'),
            '        - addColumn:\n            columns: [{column: {name: a, defaultValue: 1, constraints: {nullable: false}}}]',
            '        - createTable:\n            columns:\n              - column:\n                  constraints:\n                    nullable: false',
            '        - createTable:\n            columns:\n              - column:\n                  constraints:\n                    nullable: false\n'
            '        - addColumn:\n            columns:\n              - column:\n                  name: note',
        ])

    def test_what_does_not_break(self):
        self.check(False, [
            'ALTER TABLE item ADD COLUMN closed_at TIMESTAMP WITH TIME ZONE;', 'ALTER TABLE item ADD COLUMN age INTEGER NOT NULL DEFAULT 0;',
            "ALTER TABLE item ADD COLUMN closed_by VARCHAR(16) CHECK (closed_by IN ('A', 'B'));",
            'CREATE TABLE pair (a TEXT, b TEXT); ALTER TABLE pair ADD CONSTRAINT one CHECK ((a IS NULL) = (b IS NOT NULL));',
            'CREATE TABLE "T" (a TEXT); CREATE UNIQUE INDEX one ON public.t (a) WHERE a IS NOT NULL;',
            'CREATE TABLE t (id BIGINT NOT NULL, note TEXT NOT NULL)',
            'CREATE TABLE t (id UUID REFERENCES a (id) ON DELETE CASCADE ON UPDATE CASCADE)', 'CREATE INDEX one ON t (due_at)',
            'ALTER TABLE t DROP CONSTRAINT t_pkey;', 'ALTER TABLE t ALTER COLUMN a DROP NOT NULL;',
            'INSERT INTO item (id) VALUES (1) ON CONFLICT (id) DO NOTHING;',
        ])

    def test_a_table_counts_as_new_only_outside_comments(self):
        self.check(True, ['-- CREATE TABLE item (id INT);\nALTER TABLE item ADD UNIQUE (id);'])


class Repository:
    def __init__(self, directory):
        self.directory = Path(directory)
        self.directory.mkdir(parents=True, exist_ok=True)
        self.git('init', '-q', '-b', 'main')

    def git(self, *args):
        return subprocess.run(
            ['git', '-C', str(self.directory), '-c', 'user.name=t', '-c', 'user.email=t@invalid', '-c', 'commit.gpgsign=false',
             '-c', 'tag.gpgsign=false', '-c', 'core.hooksPath=/dev/null', *args],
            check=True, capture_output=True, text=True, env=environment()).stdout.strip()

    def commit(self, files, tag=None):
        for name, text in files.items():
            path = self.directory / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding='utf-8')
        self.git('add', '-A')
        self.git('commit', '-q', '--allow-empty', '-m', 'change')
        if tag:
            self.git('tag', tag)
        return self.git('rev-parse', 'HEAD')


def environment(**more):
    return {**{name: value for name, value in os.environ.items() if not name.startswith('GIT_')}, **more}


class CommandTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.project = Repository(self.root / 'project')
        self.core = Repository(self.root / 'core')

    def run_check(self, *args, changelog=CHANGELOG, below='.', **env):
        return subprocess.run(
            [sys.executable, '-B', str(PACKAGE / 'irreversible.py'), '--changelog', changelog, *args],
            cwd=self.project.directory / below, capture_output=True, text=True, env=environment(**env))

    def refused(self, reason, *args, **more):
        result = self.run_check(*args, **more)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual(result.stdout, '')
        self.assertTrue(result.stderr.startswith('irreversible: '), result.stderr)
        self.assertIn(reason, result.stderr)

    def found(self, *args, **env):
        result = self.run_check(*args, **env)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout.split('\n')[:-1] if result.stdout.strip() else []

    def releases(self, newer_files, older_files=None, core=('v1', 'v1')):
        older = self.release({MASTER: self.master(), f'{CHANGELOG}/001.sql': 'CREATE TABLE a (id INT);\n', **(older_files or {})}, core[0])
        return older, self.release(newer_files, core[1])

    def release(self, files, core='v1'):
        return self.project.commit({'.platform-version': f'{core}\n', **files})

    def master(self, *includes):
        return 'databaseChangeLog:\n' + ''.join(f'  - include:\n      file: {one}\n' for one in includes)

    def core_releases(self):
        self.core.commit({'one/src/main/resources/platform/changelog/platform-one.yaml': 'databaseChangeLog:\n',
                          'two/src/main/resources/platform/changelog/platform-two.yaml': 'databaseChangeLog:\n'}, tag='v1')
        self.core.commit({'one/src/main/resources/platform/changelog/platform-one/002.sql': 'DROP TABLE one;\n',
                          'two/src/main/resources/platform/changelog/platform-two/002.sql': 'DROP TABLE two;\n'}, tag='v2')

    def test_only_added_lines_under_the_named_changelog_are_read(self):
        older = self.release({MASTER: self.master(), f'{CHANGELOG}/001.sql': 'DROP TABLE a;\n'})
        newer = self.release({f'{CHANGELOG}/002.sql': 'CREATE TABLE b (id INT);\n', f'{CHANGELOG}/003.sql': 'DROP TABLE c;\n',
                              'other/004.sql': 'DROP TABLE d;\n'})
        self.assertEqual(self.found(older, newer), [f'{CHANGELOG}/003.sql'])

    def test_a_file_name_that_git_would_quote_is_read(self):
        older = self.release({MASTER: self.master()})
        newer = self.release({f'{CHANGELOG}/002-удаление.sql': 'DROP TABLE c;\n'})
        self.assertEqual(self.found(older, newer), [f'{CHANGELOG}/002-удаление.sql'])

    def test_a_file_that_is_not_utf8_does_not_stop_the_reading(self):
        older = self.release({MASTER: self.master()})
        (self.project.directory / CHANGELOG / 'seed.bin').write_bytes(b'\x00\xff\xfe\n')
        newer = self.release({f'{CHANGELOG}/002.sql': 'DROP TABLE c;\n'})
        self.assertEqual(self.found(older, newer), [f'{CHANGELOG}/002.sql'])

    def test_a_changelog_that_is_not_there_is_refused(self):
        older = self.release({MASTER: self.master()})
        newer = self.release({f'{CHANGELOG}/002.sql': 'DROP TABLE c;\n'})
        self.refused('src/main/resources/db/changelog', older, newer, changelog='src/main/resources/db/changelog')

    def test_a_file_in_place_of_the_changelog_directory_is_refused(self):
        older, newer = self.releases({f'{CHANGELOG}/002.sql': 'DROP TABLE c;\n'})
        self.refused(MASTER, older, newer, changelog=MASTER)

    def test_a_run_below_the_root_of_the_repository_is_refused(self):
        older, newer = self.releases({f'{CHANGELOG}/002.sql': 'DROP TABLE c;\n'})
        self.refused('из корня', older, newer, below='service')
        self.refused('из корня', older, newer, below='service', changelog='src/main/resources/db/changelog')

    def test_a_trailing_slash_of_the_directory_changes_nothing(self):
        older, newer = self.releases({f'{CHANGELOG}/002.sql': 'DROP TABLE c;\n'})
        result = self.run_check(older, newer, changelog=f'{CHANGELOG}/')
        self.assertEqual(result.stdout, f'{CHANGELOG}/002.sql\n', result.stderr)

    def test_an_unknown_commit_is_refused(self):
        older = self.release({MASTER: self.master()})
        self.refused('no-such-commit', older, 'no-such-commit')
        self.refused('rev-parse', '', older)

    def test_a_changelog_without_change_sets_is_refused(self):
        older = self.release({MASTER: self.master()})
        newer = self.release({f'{CHANGELOG}/README.md': 'notes\n', f'{CHANGELOG}/data.yaml': '# changeSet: none\nname: a\n'})
        self.refused('ни одного набора переходов', older, newer)

    def test_a_changelog_of_yaml_change_sets_alone_is_read(self):
        older = self.release({MASTER: 'databaseChangeLog:\n  - changeSet:\n      id: 1\n'})
        self.assertEqual(self.found(older, self.release({})), [])

    def test_change_sets_in_a_form_that_is_not_read_are_refused(self):
        older, _ = self.releases({})
        for name, text in (
                ('002.xml', '<changeSet id="2" author="a"><dropTable tableName="a"/></changeSet>\n'),
                ('003.XML', '<dropColumn tableName="a" columnName="id"/>\n'),
                ('002.json', '{"databaseChangeLog": [{"changeSet": {"changes": [{"sql": {"sql": "--\\nDROP TABLE a"}}]}}]}\n'),
                ('002.groovy', 'databaseChangeLog { changeSet(id: "2") { dropTable(tableName: "a") } }\n')):
            with self.subTest(name=name):
                newer = self.release({f'{CHANGELOG}/{name}': text})
                self.refused(f'{CHANGELOG}/{name}', older, newer)
                self.refused(f'{CHANGELOG}/{name}', '--back', older, newer)
                (self.project.directory / CHANGELOG / name).unlink()

    def test_change_sets_that_are_not_utf8_text_are_refused(self):
        older, _ = self.releases({})
        (self.project.directory / CHANGELOG / '002.sql').write_bytes('DROP TABLE a;\n'.encode('utf-16'))
        self.refused('002.sql', older, self.release({}))

    def test_a_link_in_the_changelog_is_refused(self):
        older, _ = self.releases({})
        (self.project.directory / CHANGELOG / '002.sql').symlink_to('../../elsewhere.sql')
        self.refused('002.sql', older, self.release({}))

    def test_a_file_named_from_outside_the_changelog_is_refused(self):
        older, _ = self.releases({})
        for text in ('  - include:\n      file: db/other/002.sql\n', '  - include: {file: ../other/002.yaml, relativeToChangelogFile: true}\n',
                     '  - includeAll:\n      path: "db/other/"\n', '  - changeSet:\n      changes:\n        - sqlFile:\n            path: ../other.sql\n'):
            with self.subTest(text=text):
                newer = self.release({MASTER: f'databaseChangeLog:\n{text}'})
                self.refused('other', older, newer)

    def test_files_named_from_inside_the_changelog_are_read(self):
        older, _ = self.releases({})
        newer = self.release({
            MASTER: 'databaseChangeLog:\n  - includeAll:\n      path: project/\n      relativeToChangelogFile: true\n'
                    '  - include:\n      file: db/changelog/001.sql\n  # - include: {file: db/gone.yaml}\n',
            f'{CHANGELOG}/project/002.yaml': 'databaseChangeLog:\n  - changeSet:\n      changes:\n'
                                             '        - sqlFile:\n            path: ../sql/002.sql\n'
                                             '        - loadData:\n            file: db/data/kinds.csv\n',
            f'{CHANGELOG}/sql/002.sql': 'DROP TABLE a;\n',
        })
        self.assertEqual(self.found(older, newer), [f'{CHANGELOG}/sql/002.sql'])

    def test_a_table_created_by_another_file_of_the_range_is_new(self):
        older = self.release({MASTER: self.master()})
        newer = self.release({f'{CHANGELOG}/002.sql': 'CREATE TABLE b (id INT);\n', f'{CHANGELOG}/003.sql': 'ALTER TABLE b ADD UNIQUE (id);\n'})
        self.assertEqual(self.found(older, newer), [])

    def test_included_change_sets_of_the_core_are_read(self):
        self.core_releases()
        older = self.release({MASTER: self.master('classpath:platform/changelog/platform-one.yaml')})
        newer = self.release({}, core='v2')
        self.assertEqual(self.found('--core-variable', 'CORE_ADDRESS', older, newer, CORE_ADDRESS=str(self.core.directory)),
                         ['platform: one/src/main/resources/platform/changelog/platform-one/002.sql'])

    def test_an_include_outside_the_master_and_without_classpath_counts(self):
        self.core_releases()
        older = self.release({MASTER: self.master(f'{CHANGELOG}/nested.yml'),
                              f'{CHANGELOG}/nested.yml': self.master('platform/changelog/platform-two.yaml')})
        newer = self.release({}, core='v2')
        self.assertEqual(self.found('--core-variable', 'CORE_ADDRESS', older, newer, CORE_ADDRESS=str(self.core.directory)),
                         ['platform: two/src/main/resources/platform/changelog/platform-two/002.sql'])

    def test_a_core_directory_taken_whole_means_every_change_set_of_it(self):
        self.core_releases()
        older = self.release({MASTER: 'databaseChangeLog:\n  - includeAll:\n      path: classpath:platform/changelog\n'})
        newer = self.release({}, core='v2')
        self.assertEqual(self.found('--core-variable', 'CORE_ADDRESS', older, newer, CORE_ADDRESS=str(self.core.directory)), [
            'platform: one/src/main/resources/platform/changelog/platform-one/002.sql',
            'platform: two/src/main/resources/platform/changelog/platform-two/002.sql',
        ])

    def test_the_same_core_version_asks_nothing_of_the_core(self):
        older = self.release({MASTER: self.master('classpath:platform/changelog/platform-one.yaml')})
        newer = self.release({f'{CHANGELOG}/002.sql': 'CREATE TABLE b (id INT);\n'})
        self.assertEqual(self.found('--core-variable', 'CORE_ADDRESS', older, newer, CORE_ADDRESS=str(self.root / 'none')), [])

    def test_a_core_that_cannot_be_read_is_refused(self):
        older = self.release({MASTER: self.master('classpath:platform/changelog/platform-one.yaml')})
        newer = self.release({}, core='v2')
        result = self.run_check('--core-variable', 'CORE_ADDRESS', older, newer, CORE_ADDRESS=str(self.root / 'none'))
        self.assertNotEqual(result.returncode, 0)

    def test_a_core_changelog_that_is_not_in_the_core_is_refused(self):
        self.core_releases()
        older = self.release({MASTER: self.master('classpath:platform/changelog/platform-three.yaml')})
        self.refused('platform-three', '--core-variable', 'CORE_ADDRESS', older, self.release({}, core='v2'),
                     CORE_ADDRESS=str(self.core.directory))

    def test_a_core_without_change_sets_under_the_directory_taken_whole_is_refused(self):
        self.core.commit({'readme': 'a\n'}, tag='v1')
        self.core.commit({'one/src/main/resources/db/002.sql': 'DROP TABLE one;\n'}, tag='v2')
        older = self.release({MASTER: 'databaseChangeLog:\n  - includeAll:\n      path: classpath:platform/changelog\n'})
        self.refused('platform/changelog', '--core-variable', 'CORE_ADDRESS', older, self.release({}, core='v2'),
                     CORE_ADDRESS=str(self.core.directory))

    def test_core_change_sets_in_xml_are_refused(self):
        self.core_releases()
        self.core.commit({'one/src/main/resources/platform/changelog/platform-one/003.xml': '<dropTable tableName="one"/>\n'}, tag='v3')
        older = self.release({MASTER: self.master('classpath:platform/changelog/platform-one.yaml')})
        self.refused('003.xml', '--core-variable', 'CORE_ADDRESS', older, self.release({}, core='v3'),
                     CORE_ADDRESS=str(self.core.directory))

    def pinned_releases(self, older, newer):
        self.core_releases()
        first = self.release({MASTER: self.master('classpath:platform/changelog/platform-one.yaml')}, core=older)
        return first, self.release({}, core=newer)

    def commit_of(self, tag):
        return subprocess.run(['git', '-C', str(self.core.directory), 'rev-parse', f'{tag}^{{commit}}'],
                              check=True, capture_output=True, text=True).stdout.strip()

    def test_a_moved_core_tag_is_refused(self):
        self.core_releases()
        pin = self.commit_of('v2')
        older = self.release({MASTER: self.master('classpath:platform/changelog/platform-one.yaml')}, core='v1')
        newer = self.release({}, core=f'v2 {pin}')
        subprocess.run(['git', '-C', str(self.core.directory), 'tag', '-f', 'v2', 'v1'], check=True, capture_output=True)
        self.refused('тег ядра v2', '--core-variable', 'CORE_ADDRESS', older, newer, CORE_ADDRESS=str(self.core.directory))

    def test_a_core_pinned_by_hash_is_read_and_one_without_is_said_once(self):
        self.core_releases()
        master = {MASTER: self.master('classpath:platform/changelog/platform-one.yaml')}
        for older, newer, said in ((f'v1 {self.commit_of("v1")}', f'v2\n{self.commit_of("v2")}', 0), ('v1', 'v2', 1)):
            with self.subTest(newer=newer):
                run = self.run_check('--core-variable', 'CORE_ADDRESS', self.release(master, core=older),
                                       self.release({}, core=newer), CORE_ADDRESS=str(self.core.directory))
                self.assertEqual(run.returncode, 0, run.stderr)
                self.assertIn('platform-one/002.sql', run.stdout)
                self.assertEqual(run.stderr.count('нет хеша'), said)

    def test_a_core_hash_that_is_not_one_is_refused(self):
        older, newer = self.pinned_releases('v1', 'v2 main')
        self.refused('полный хеш', '--core-variable', 'CORE_ADDRESS', older, newer, CORE_ADDRESS=str(self.core.directory))

    def test_an_empty_core_version_is_refused(self):
        older = self.release({MASTER: self.master('classpath:platform/changelog/platform-one.yaml')}, core='')
        self.refused('.platform-version', older, self.release({}, core=''))

    def test_the_way_back_counts_labels_only(self):
        older = self.release({MASTER: self.master()})
        newer = self.release({f'{CHANGELOG}/002.sql': 'DROP TABLE c;\n', f'{CHANGELOG}/003.sql': '--changeset a:1 labels:contract\nSELECT 1;\n'})
        self.assertEqual(self.found('--back', older, newer), [f'{CHANGELOG}/003.sql'])
        self.assertEqual(self.found(older, newer), [f'{CHANGELOG}/002.sql', f'{CHANGELOG}/003.sql'])

    def test_the_core_is_read_in_full_both_ways(self):
        self.core_releases()
        older = self.release({MASTER: self.master('classpath:platform/changelog/platform-one.yaml')})
        newer = self.release({}, core='v2')
        for way in ((), ('--back',)):
            with self.subTest(way=way):
                self.assertEqual(self.found(*way, '--core-variable', 'CORE_ADDRESS', older, newer, CORE_ADDRESS=str(self.core.directory)),
                                 ['platform: one/src/main/resources/platform/changelog/platform-one/002.sql'])


if __name__ == '__main__':
    unittest.main()
