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
