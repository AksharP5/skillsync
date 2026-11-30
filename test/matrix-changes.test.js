import test from 'node:test';
import assert from 'node:assert/strict';
import { matrixAssignmentChanges, renderSkillDeviceMatrix, skillSelectionChanges } from '../src/core/matrix.js';

test('matrix changes observe global and target edits afresh on each comparison', () => {
  const initial = [{ device_id: 'local', display_name: 'Local', installed: { demo: ['codex'] }, global_installed: ['demo'] }];
  const draft = structuredClone(initial);
  draft[0].global_installed = [];
  assert.deepEqual(matrixAssignmentChanges(initial, draft), [{
    deviceId: 'local', displayName: 'Local', skillName: 'demo', before: ['codex', 'global'], after: ['codex'],
  }]);

  initial[0].global_installed = [];
  draft[0].global_installed = ['demo'];
  draft[0].installed.demo = ['claude'];
  assert.deepEqual(matrixAssignmentChanges(initial, draft), [{
    deviceId: 'local', displayName: 'Local', skillName: 'demo', before: ['codex'], after: ['claude', 'global'],
  }]);
  assert.deepEqual(initial[0].installed, { demo: ['codex'] });
  assert.deepEqual(initial[0].global_installed, []);
});

test('selection changes are exactly the skills whose checkbox changed', () => {
  const skills = ['alpha', 'beta', 'gamma'];
  const selectedSkills = (mask) => skills.filter((_, index) => mask & (1 << index));
  for (let before = 0; before < 8; before++) {
    for (let after = 0; after < 8; after++) {
      const installed = [...selectedSkills(before), 'offscreen'];
      const selected = selectedSkills(after).reverse();
      assert.deepEqual(skillSelectionChanges({ skills, installed, selected: [...selected, ...selected] }), {
        toInstall: selectedSkills(after & ~before),
        toUninstall: selectedSkills(before & ~after),
      });
    }
  }
});

test('matrix columns align for wide letters, combining marks and control characters', () => {
  const skills = ['文'.repeat(35), '𠀀'.repeat(25), 'e\u0301', '한'.normalize('NFD'), '日\u200b本', 'line\nbreak'];
  const devices = ['東京'.repeat(9), 'e\u0301', 'tab\tdesk'].map((device_id) => ({
    device_id, global_installed: [skills[0]],
  }));
  // Widths of the characters in this fixture, independent of the table formatter.
  function columns(text) {
    let width = 0;
    for (const char of text) {
      if ('\u0301\u1161\u11ab'.includes(char)) continue;
      width += '文東京𠀀日本\u1112'.includes(char) ? 2 : 1;
    }
    return width;
  }
  for (const maxWidth of [40, 41, 57, 80, 120]) {
    const table = renderSkillDeviceMatrix({ skills, devices, maxWidth }).split('\n\n✓ assigned')[0];
    assert.ok(table.includes('line\\u000abreak'));
    assert.ok(table.includes('tab\\u0009desk'));
    assert.ok(table.includes('e\u0301'));
    assert.ok(table.includes('한'.normalize('NFD')));
    assert.ok(table.includes('日\\u200b本'));
    assert.ok(table.isWellFormed());
    for (const section of table.split('\n\n')) {
      const [header, separator, ...rows] = section.split('\n');
      assert.equal(rows.length, skills.length);
      assert.ok(separator.length <= maxWidth);
      const widths = header.split(' | ').map(columns);
      for (const row of rows) {
        assert.deepEqual(row.split(' | ').map(columns), widths, row);
        assert.equal(columns(row), separator.length);
      }
    }
  }
});
