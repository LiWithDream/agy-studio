import test from 'node:test';
import assert from 'node:assert/strict';
import {
  activeEnvironments, computeEnvBarModel, extractRawLocations, hasCloudInLocations,
  isCloudLocation, isMachine, isPaginationExpandedLabel, pendingSubkindOf, readMachineList,
} from '../../studio/shared/sidebar-env.mjs';

const LABELS = {
  all: 'All',
  cloud: 'Cloud',
  switchTerminal: 'Switch terminal',
  multipleTerminals: 'Multiple terminals',
};

test('location classifiers separate machines from cloud locations', () => {
  const locs = [
    { id: 'local', kind: 'machine' },
    { id: 'rc~mac-mini' },
    { id: 'cloud', kind: 'cloud' },
    { id: 'other', kind: 'unknown' },
  ];
  assert.equal(isMachine(locs[0]), true);
  assert.equal(isMachine(locs[1]), true);
  assert.equal(isMachine(locs[2]), false);
  assert.equal(isCloudLocation(locs[2]), true);
  assert.deepEqual(readMachineList({ state: { locations: locs } }), [locs[0], locs[1]]);
  assert.equal(hasCloudInLocations({ locationsProvider: { getState: () => ({ locations: locs }) } }), true);
  assert.equal(hasCloudInLocations({ hasCloud: true }), true);
  assert.equal(hasCloudInLocations({}), false);
  assert.equal(extractRawLocations(null), null);
});

test('activeEnvironments normalizes arrays, Sets, and flag objects', () => {
  assert.deepEqual(activeEnvironments({ filterBy: ['env:local', 'status:open', 'env:local'] }), ['env:local']);
  assert.deepEqual(activeEnvironments({ filterBy: new Set(['env:cloud', 'env:rc~a']) }), ['env:cloud', 'env:rc~a']);
  assert.deepEqual(activeEnvironments({ filterBy: { 'env:local': true, 'env:cloud': false } }), ['env:local']);
  assert.deepEqual(activeEnvironments({}), []);
});

test('pendingSubkindOf and isPaginationExpandedLabel classify accurately', () => {
  assert.equal(pendingSubkindOf({ metadata: { toolCall: { name: 'run_command' } } }), 'terminal');
  assert.equal(
    pendingSubkindOf({ step: { metadata: { toolCall: { name: 'ask_permission', argumentsJson: '{"command":"ls"}' } } } }),
    'terminal',
  );
  assert.equal(
    pendingSubkindOf({ metadata: { toolCall: { name: 'ask_permission', argumentsJson: '{"path":"/a"}' } } }),
    'lock',
  );
  assert.equal(pendingSubkindOf({ metadata: { toolCall: { name: 'ask_question' } } }), 'bell');
  assert.equal(isPaginationExpandedLabel('Show less'), true);
  assert.equal(isPaginationExpandedLabel(' 收起 '), true);
  assert.equal(isPaginationExpandedLabel('Show more'), false);
});

test('computeEnvBarModel handles visibility, cloud selection, unresolved filters, and waiting badges', () => {
  const local = { id: 'local', label: 'Mac', online: true, counts: { waiting: 0 } };
  const remote = { id: 'rc~win', label: 'Win', online: true, counts: { waiting: 2 } };
  const offline = { id: 'rc~old', label: 'Old', online: false, counts: { waiting: 1 } };

  const single = computeEnvBarModel({
    active: [], machines: [local, offline], hasCloud: false, labels: LABELS, formatMachineLabel: m => m.label,
  });
  assert.equal(single.visible, false);
  assert.equal(single.title, 'All');

  const withCloud = computeEnvBarModel({
    active: ['env:cloud'], machines: [local], hasCloud: true, labels: LABELS, formatMachineLabel: m => m.label,
  });
  assert.equal(withCloud.visible, true);
  assert.equal(withCloud.cloudSelected, true);
  assert.equal(withCloud.title, 'Cloud');

  const unresolved = computeEnvBarModel({
    active: ['env:rc~offline'], machines: [local], hasCloud: false, labels: LABELS, formatMachineLabel: m => m.label,
  });
  assert.equal(unresolved.visible, true);
  assert.equal(unresolved.unresolved, true);
  assert.equal(unresolved.title, 'Switch terminal');

  const selectedLocal = computeEnvBarModel({
    active: ['env:local'], machines: [local, remote], hasCloud: false, labels: LABELS, formatMachineLabel: m => m.label,
  });
  assert.equal(selectedLocal.visible, true);
  assert.equal(selectedLocal.title, 'Mac');
  assert.equal(selectedLocal.hasOtherWaiting, true);
});
