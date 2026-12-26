import test from 'node:test';
import assert from 'node:assert/strict';
import { matrixAssignmentChanges, renderSkillDeviceMatrix, skillSelectionChanges } from '../src/core/matrix.js';

function observeArrayReads(values, onRead) {
  return new Proxy(values, {
    get(array, property, receiver) {
      if (typeof property === 'string' && /^\d+$/.test(property)) onRead();
      return Reflect.get(array, property, receiver);
    },
  });
}

for (const count of [32, 128, 512]) {
  const skills = Array.from({ length: count }, (_, index) => `skill-${String(index).padStart(3, '0')}`);
  const assigned = skills.filter((_, index) => index % 2 === 0);
  const device = { device_id: 'local', display_name: 'Local', installed: {} };
  const readLimit = 8 * count;

  test(`rendering ${count} matrix rows reads inventory at most a few times per skill`, () => {
    let reads = 0;
    const onRead = () => { reads++; };
    const detected = skills.filter((_, index) => index % 4 === 1).map((name) => ({ name }));
    const output = renderSkillDeviceMatrix({ skills, devices: [{
      ...device,
      global_installed: observeArrayReads([...assigned], onRead),
      detected: { codex: observeArrayReads(detected, onRead) },
    }] });
    const rows = output.split('\n').slice(2, 2 + count);
    assert.deepEqual(rows.map((row) => row.trim().split(/\s+\|\s+/)),
      skills.map((name, index) => [name, ['✓', '○', '✓', '·'][index % 4]]));
    assert.ok(reads <= readLimit, `Read ${reads} inventory entries for ${count} rendered skills`);
  });

  test(`comparing ${count} matrix skills reads assignments at most a few times per skill`, () => {
    let reads = 0;
    const onRead = () => { reads++; };
    const removed = assigned[0];
    const added = skills.at(-1);
    const initial = { ...device, global_installed: observeArrayReads([...assigned], onRead) };
    const draft = { ...device, global_installed: observeArrayReads([...assigned.slice(1), added], onRead) };
    const result = matrixAssignmentChanges([initial], [draft]);
    const identity = { deviceId: 'local', displayName: 'Local' };
    assert.deepEqual(result, [
      { ...identity, skillName: removed, before: ['global'], after: [] },
      { ...identity, skillName: added, before: [], after: ['global'] },
    ]);
    assert.ok(reads <= readLimit, `Read ${reads} global assignments for ${count} compared skills`);
  });
}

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

test('matrix headers tell devices with a long shared prefix apart', () => {
  const devices = ['workstation-development-east', 'workstation-development-west', 'a-long-but-different-name'].map((device_id) => ({
    device_id, installed: {}, detected: {}, global_installed: device_id.endsWith('east') ? ['demo'] : [],
  }));
  const [header, , row] = renderSkillDeviceMatrix({ skills: ['demo'], devices }).split('\n');
  const cells = (line) => line.split(' | ').map((cell) => cell.trim());
  assert.deepEqual(cells(header), ['Skill', 'a-long-but-diff…', 'workstation-development-east', 'workstation-development-west']);
  assert.deepEqual(cells(row), ['demo', '·', '✓', '·']);
});

test('matrix rows tell skills with a long shared prefix apart', () => {
  const skills = ['one', 'two'].map((end) => `quarterly-marketing-report-generator-for-${end}`);
  const devices = [{ device_id: 'laptop', installed: { [skills[1]]: ['codex'] }, detected: {}, global_installed: [] }];
  const rows = renderSkillDeviceMatrix({ skills, devices, maxWidth: 57 }).split('\n').slice(2, 4);
  assert.match(rows[0], /^quarterly.*….*-for-one +\| ·/);
  assert.match(rows[1], /^quarterly.*….*-for-two +\| ✓/);
});

test('ten device keys fit the narrowest matrix', () => {
  const devices = Array.from({ length: 10 }, (_, i) => ({ device_id: `dev-shared-${i}-tail` }));
  const matrix = renderSkillDeviceMatrix({ skills: ['demo'], devices, maxWidth: 11 });
  const sections = matrix.split('\n\n');
  const notes = sections.pop().replaceAll('\n', '');
  const headers = sections.map((section) => section.split('\n')[0].split(' | ')[1].trim());
  assert.equal(new Set(headers).size, devices.length);
  for (const [i, device] of devices.entries()) assert.ok(notes.includes(`${headers[i]} ${device.device_id}`));
  for (const line of matrix.split('\n')) assert.ok(line.length <= 11, line);
});

test('a thousand skill keys fit beside long device names', () => {
  const devices = ['a', 'b'].map((suffix) => ({ device_id: 'd'.repeat(114) + suffix }));
  const skills = Array.from({ length: 1000 }, (_, i) => `skill-${i}-tail`).sort();
  const matrix = renderSkillDeviceMatrix({ skills, devices, maxWidth: 120 });
  const [first, second, notes] = matrix.split('\n\n');
  assert.notEqual(first.split('\n')[0], second.split('\n')[0]);
  const keys = first.split('\n').slice(2).map((row) => row.split(' | ')[0].trim());
  assert.equal(new Set(keys).size, skills.length);
  assert.ok(notes.includes(`${keys.at(-1)} ${skills.at(-1)}`));
  for (const line of matrix.split('\n')) assert.ok(line.length <= 120, line);
});

test('a narrow matrix identifies skills and pending devices that differ only in the middle', () => {
  const skills = ['a', 'b'].map((letter) => `abcdefghijklmnopqrstuvwxyz---------------${letter}-installation-guide`);
  const devices = ['east', 'west'].map((side) => ({
    device_id: `workstation-london-${side}-development-server`,
    global_installed: side === 'east' ? [skills[0]] : [], blocked: true,
  }));
  for (const maxWidth of [27, 80]) {
    const matrix = renderSkillDeviceMatrix({ skills, devices, maxWidth });
    const [table, ...rest] = matrix.split('\n\n');
    const [header, , first, second] = table.split('\n');
    const label = (row) => row.split(' | ')[0].trim();
    assert.notEqual(label(first), label(second));
    assert.match(first, /\| ✓/);
    assert.match(second, /\| ·/);
    const notes = rest.join('').replaceAll('\n', '');
    assert.ok(notes.includes(`${label(first)} ${skills[0]}`));
    assert.ok(notes.includes(`${label(second)} ${skills[1]}`));
    assert.ok(notes.includes(`Pending sync: ${devices[0].device_id}, ${devices[1].device_id}`));
    if (maxWidth === 27) assert.ok(notes.includes(`${header.split(' | ')[1].trim()} ${devices[0].device_id}`));
    for (const line of matrix.split('\n')) assert.ok(line.length <= maxWidth, line);
  }
});
