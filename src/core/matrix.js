import stringWidth from 'fast-string-width';

import { skillAssignmentTargets } from './device-assignments.js';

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
function segmentsOf(text) {
  graphemes ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  return [...graphemes.segment(text)].map(({ segment }) => segment);
}

function takeCells(segments, limit) {
  const taken = [];
  let remaining = limit;
  for (const segment of segments) {
    const cells = cellWidth(segment);
    if (cells > remaining) break;
    taken.push(segment);
    remaining -= cells;
  }
  return taken;
}

// Text is usually cut at its end. `keepEnd` cuts the middle instead.
function truncate(label, width, { keepEnd = false } = {}) {
  let cell = label;
  if (cellWidth(label) > width) {
    const segments = segmentsOf(label);
    const end = keepEnd ? takeCells(segments.toReversed(), Math.floor((width - 1) / 2)).reverse().join('') : '';
    cell = `${takeCells(segments, width - 1 - cellWidth(end)).join('')}…${end}`;
  }
  return cell.trimEnd();
}

function padCell(cell, width) {
  return cell + ' '.repeat(width - cellWidth(cell));
}

function duplicates(cells) {
  const seen = new Set();
  const repeated = new Set();
  for (const cell of cells) {
    if (seen.has(cell)) repeated.add(cell);
    seen.add(cell);
  }
  return repeated;
}

// Try the suffix first. If the names differ only in the hidden middle, give
// those rows or columns a key and show their complete names below the table.
function columnLabels(labels, width, expandedWidth, key) {
  const cells = labels.map((label) => truncate(label, width));
  const repeated = duplicates(cells);
  for (const [i, cell] of cells.entries()) {
    if (repeated.has(cell)) cells[i] = truncate(labels[i], expandedWidth, { keepEnd: true });
  }
  const ambiguous = duplicates(cells);
  if (ambiguous.size) {
    const used = new Set(cells.filter((cell) => !ambiguous.has(cell)));
    let number = 0;
    for (const [i, cell] of cells.entries()) {
      if (!ambiguous.has(cell)) continue;
      let id;
      do { id = `#${++number}`; } while (used.has(id) || key.has(id));
      key.set(id, labels[i]);
      cells[i] = id;
    }
  }
  return cells;
}

function wrapLine(text, width) {
  if (cellWidth(text) <= width) return text;
  const lines = [];
  let line = '';
  let cells = 0;
  for (const segment of segmentsOf(text)) {
    const size = cellWidth(segment);
    if (cells + size > width) {
      lines.push(line);
      line = '';
      cells = 0;
    }
    line += segment;
    cells += size;
  }
  return [...lines, line].join('\n');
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

const DEVICE_WIDTH = 16;

export function renderSkillDeviceMatrix({ skills, devices, maxWidth = 120 }) {
  const names = [...new Set(skills)].sort();
  const sortedDevices = [...devices].sort((a, b) => a.device_id.localeCompare(b.device_id));
  if (!names.length) return 'No skills in the vault.';
  if (!sortedDevices.length) return 'No devices are registered.';

  // A key can skip existing labels and the keys already assigned to devices.
  const minSkillWidth = Math.max(5, `#${names.length + sortedDevices.length}`.length);
  const minDeviceWidth = Math.max(3, `#${sortedDevices.length}`.length);
  const tableWidth = Math.max(minSkillWidth + 3 + minDeviceWidth, maxWidth);
  const deviceLimit = tableWidth - minSkillWidth - 3;
  const key = new Map();
  const headers = columnLabels(sortedDevices.map((device) => cellText(device.device_id)),
    Math.min(DEVICE_WIDTH, deviceLimit), deviceLimit, key);
  const deviceColumns = sortedDevices.map((device, index) => ({
    label: headers[index],
    width: Math.max(3, cellWidth(headers[index])),
    assigned: assignedSkillNames(device),
    detected: detectedSkillNames(device),
  }));
  const widestDevice = deviceColumns.reduce((max, column) => Math.max(max, column.width), 0);
  const limit = Math.min(40, tableWidth - widestDevice - 3);
  const labels = names.map(cellText);
  const skillWidth = Math.min(limit, labels.reduce((max, label) => Math.max(max, cellWidth(label)), minSkillWidth));
  const skillCells = columnLabels(labels, skillWidth, skillWidth, key).map((cell) => padCell(cell, skillWidth));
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
    .filter((device) => device.blocked || device.desired_generation !== device.applied_generation)
    .map((device) => cellText(device.device_id));
  const legend = ['✓ assigned', '○ detected locally', '· absent'];
  const line = legend.join('  ');
  const notes = cellWidth(line) > tableWidth ? legend : [line];
  if (pending.length) notes.push(`Pending sync: ${pending.join(', ')}`);
  for (const [id, name] of key) notes.push(`${id} ${name}`);
  return `${sections.join('\n\n')}\n\n${notes.map((line) => wrapLine(line, tableWidth)).join('\n')}`;
}
