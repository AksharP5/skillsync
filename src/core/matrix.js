import stringWidth from 'fast-string-width';

import { assignedTargets } from './device-assignments.js';

export function assignedSkillNames(device) {
  return new Set([
    ...Object.keys(device.installed || {}),
    ...(device.global_installed || []),
  ]);
}

function detectedSkillNames(device) {
  return new Set(Object.values(device.detected || {})
    .flatMap((skills) => Array.isArray(skills) ? skills : [])
    .map((skill) => skill?.name)
    .filter(Boolean));
}

export function skillDeviceState(device, skillName) {
  if (assignedSkillNames(device).has(skillName)) return 'assigned';
  if (detectedSkillNames(device).has(skillName)) return 'detected';
  return 'absent';
}

export function skillDeviceMarker(device, skillName) {
  const state = skillDeviceState(device, skillName);
  if (state === 'assigned') return '✓';
  if (state === 'detected') return '○';
  return '·';
}

export function skillAssignmentTargets(device, skillName, globalSkills) {
  const assignedGlobally = globalSkills
    ? globalSkills.has(skillName)
    : device?.global_installed?.includes(skillName);
  return [
    ...(assignedGlobally ? ['global'] : []),
    ...assignedTargets(device, skillName),
  ].sort();
}

export function setDraftSkillAssignmentTargets(device, skillName, targets) {
  const targetNames = [...new Set(targets.filter((target) => target !== 'global'))].sort();
  if (targetNames.length) device.installed[skillName] = targetNames;
  else delete device.installed[skillName];
  const global = new Set(device.global_installed || []);
  if (targets.includes('global')) global.add(skillName);
  else global.delete(skillName);
  device.global_installed = [...global].sort();
}

export function matrixAssignmentChanges(initialDevices, draftDevices) {
  const initialById = new Map(initialDevices.map((device) => [device.device_id, device]));
  const changes = [];
  for (const draft of draftDevices) {
    const initial = initialById.get(draft.device_id);
    const initialGlobal = new Set(initial?.global_installed || []);
    const draftGlobal = new Set(draft.global_installed || []);
    const skillNames = new Set([
      ...Object.keys(initial?.installed || {}),
      ...(initial?.global_installed || []),
      ...Object.keys(draft.installed || {}),
      ...(draft.global_installed || []),
    ]);
    for (const skillName of skillNames) {
      const before = skillAssignmentTargets(initial, skillName, initialGlobal);
      const after = skillAssignmentTargets(draft, skillName, draftGlobal);
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        changes.push({
          deviceId: draft.device_id,
          displayName: draft.display_name,
          skillName,
          before,
          after,
        });
      }
    }
  }
  return changes.sort((a, b) => a.skillName.localeCompare(b.skillName)
    || a.deviceId.localeCompare(b.deviceId));
}

export function skillSelectionChanges({ skills, selected, installed }) {
  const selectedNames = new Set(selected);
  const installedNames = new Set(installed);
  return {
    toInstall: skills.filter((name) => selectedNames.has(name) && !installedNames.has(name)),
    toUninstall: skills.filter((name) => !selectedNames.has(name) && installedNames.has(name)),
  };
}

export function renderSkillSelectionChanges({ toInstall, toUninstall }) {
  const changes = [];
  if (toInstall.length) changes.push(`Install: ${toInstall.join(', ')}`);
  if (toUninstall.length) changes.push(`Remove: ${toUninstall.join(', ')}`);
  return changes.join('; ') || 'No changes';
}

function cellText(value) {
  return value.replace(/[\p{Cc}\p{Bidi_Control}\u200b\u2028\u2029\u2060\ufeff]/gu,
    (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
}

// Decomposed Hangul and its precomposed syllable occupy the same terminal cells.
function cellWidth(text) {
  return stringWidth(text.normalize('NFC'));
}

let graphemes;
function padCell(label, width) {
  const size = cellWidth(label);
  if (size <= width) return label + ' '.repeat(width - size);

  graphemes ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  let remaining = width - 1;
  let prefix = '';
  for (const { segment } of graphemes.segment(label)) {
    const cells = cellWidth(segment);
    if (cells > remaining) break;
    prefix += segment;
    remaining -= cells;
  }
  return prefix + '…' + ' '.repeat(remaining);
}

function deviceChunks(columns, skillWidth, maxWidth) {
  const chunks = [];
  let current = [];
  let width = skillWidth;
  for (const column of columns) {
    const nextWidth = column.width + 3;
    if (current.length && width + nextWidth > maxWidth) {
      chunks.push(current);
      current = [];
      width = skillWidth;
    }
    current.push(column);
    width += nextWidth;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

export function renderSkillDeviceMatrix({ skills, devices, maxWidth = 120 }) {
  const names = [...new Set(skills)].sort();
  const sortedDevices = [...devices].sort((a, b) => a.device_id.localeCompare(b.device_id));
  if (!names.length) return 'No skills in the vault.';
  if (!sortedDevices.length) return 'No devices are registered.';

  const tableWidth = Math.max(40, maxWidth);
  const deviceColumns = sortedDevices.map((device) => {
    const label = cellText(device.device_id);
    return {
      label,
      width: Math.min(16, Math.max(3, cellWidth(label))),
      assigned: assignedSkillNames(device),
      detected: detectedSkillNames(device),
    };
  });
  const widestDevice = deviceColumns.reduce((max, column) => Math.max(max, column.width), 0);
  const limit = Math.min(40, tableWidth - widestDevice - 3);
  const labels = names.map(cellText);
  const skillWidth = Math.min(limit, labels.reduce((max, label) => Math.max(max, cellWidth(label)), 5));
  const skillCells = labels.map((label) => padCell(label, skillWidth));
  const sections = deviceChunks(deviceColumns, skillWidth, tableWidth).map((columns) => {
    const header = `${padCell('Skill', skillWidth)} | ${columns.map(({ label, width }) => padCell(label, width)).join(' | ')}`;
    const separator = `${'-'.repeat(skillWidth)}-+-${columns.map(({ width }) => '-'.repeat(width)).join('-+-')}`;
    const rows = names.map((name, index) => `${skillCells[index]} | ${columns.map(({ width, assigned, detected }) => {
      const marker = assigned.has(name) ? '✓' : detected.has(name) ? '○' : '·';
      return marker.padEnd(width);
    }).join(' | ')}`);
    return [header, separator, ...rows].join('\n');
  });

  const pending = sortedDevices
    .filter((device) => device.desired_generation !== device.applied_generation)
    .map((device) => cellText(device.device_id));
  return `${sections.join('\n\n')}\n\n✓ assigned  ○ detected locally  · absent${pending.length ? `\nPending sync: ${pending.join(', ')}` : ''}`;
}
