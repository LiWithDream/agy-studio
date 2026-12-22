import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AUTOMATION_PROTOCOL_VERSION,
  BROWSER_TOOL_NAMES,
  COMPUTER_TOOL_NAMES,
  ERROR_CODES,
  MAX_CONTROL_BYTES,
  MAX_DATA_ENVELOPE_BYTES,
  computeApprovalDigest,
  validateAutomationEnvelope,
} from '../../core/shared/automation-protocol.mjs';
import {
  ensureAutomationIpcToken,
  isAutomationWindowsNamedPipe,
  resolveAutomationIpcPaths,
  verifyAutomationIpcToken,
} from '../../core/shared/automation-ipc.mjs';

test('automation-protocol validates envelopes, budgets, and deterministic approval digests', () => {
  assert.equal(BROWSER_TOOL_NAMES.length, 13);
  assert.ok(BROWSER_TOOL_NAMES.includes('browser_batch'));
  assert.equal(COMPUTER_TOOL_NAMES.length, 11);

  const okReq = validateAutomationEnvelope({
    type: 'request',
    version: AUTOMATION_PROTOCOL_VERSION,
    requestId: 'req_1',
    operation: 'browser_open',
    arguments: { url: 'https://example.com' },
    timeoutMs: 5000,
  });
  assert.equal(okReq.ok, true);

  const oversized = validateAutomationEnvelope({
    type: 'request',
    version: AUTOMATION_PROTOCOL_VERSION,
    requestId: 'req_big',
    operation: 'browser_fill',
    arguments: { text: 'x'.repeat(MAX_CONTROL_BYTES + 100) },
  });
  assert.equal(oversized.ok, false);
  assert.equal(oversized.code, ERROR_CODES.PAYLOAD_TOO_LARGE);

  const bigData = validateAutomationEnvelope({
    type: 'result',
    version: AUTOMATION_PROTOCOL_VERSION,
    requestId: 'req_2',
    data: 'y'.repeat(MAX_DATA_ENVELOPE_BYTES + 100),
  });
  assert.equal(bigData.ok, false);
  assert.equal(bigData.code, ERROR_CODES.PAYLOAD_TOO_LARGE);

  const okWithApproval = validateAutomationEnvelope({
    type: 'request',
    version: AUTOMATION_PROTOCOL_VERSION,
    requestId: 'req_with_apr',
    operation: 'browser_file',
    taskId: 'task_1',
    approvalId: 'apr_0123456789abcdef',
    arguments: { tabId: 1, ref: '@r1:0', files: ['/tmp/a.txt'] },
    timeoutMs: 5000,
  });
  assert.equal(okWithApproval.ok, true);

  const badApproval = validateAutomationEnvelope({
    type: 'request',
    version: AUTOMATION_PROTOCOL_VERSION,
    requestId: 'req_bad_apr',
    operation: 'browser_file',
    approvalId: 'bad approval id!',
    arguments: {},
  });
  assert.equal(badApproval.ok, false);
  assert.equal(badApproval.code, 'invalid_approval_id');

  const d1 = computeApprovalDigest({
    brokerEpoch: 'ep1',
    taskId: 'task_a',
    taskGen: 2,
    action: 'browser_click',
    arguments: { b: 2, a: 1 },
    target: { tabId: 3, origin: 'https://example.com' },
    docRev: 'r1',
    policyRev: 'p1',
  });
  const d2 = computeApprovalDigest({
    brokerEpoch: 'ep1',
    taskId: 'task_a',
    taskGen: 2,
    action: 'browser_click',
    arguments: { a: 1, b: 2 },
    target: { origin: 'https://example.com', tabId: 3 },
    docRev: 'r1',
    policyRev: 'p1',
  });
  assert.equal(d1, d2);

  const dOtherTask = computeApprovalDigest({
    brokerEpoch: 'ep1',
    taskId: 'task_b',
    taskGen: 2,
    action: 'browser_click',
    arguments: { a: 1, b: 2 },
    target: { origin: 'https://example.com', tabId: 3 },
    docRev: 'r1',
    policyRev: 'p1',
  });
  assert.notEqual(d1, dOtherTask);
});

test('automation-ipc resolves macOS UDS fallback, Windows Named Pipe, and timing-safe tokens', () => {
  const win = resolveAutomationIpcPaths({ stateDir: 'C:\\Users\\Alice\\.agy', platform: 'win32' });
  assert.equal(isAutomationWindowsNamedPipe(win.sockPath), true);
  assert.match(win.sockPath, /^\\\\\.\\pipe\\agy-auto-[0-9a-f]{16}$/);

  const longDir = path.join('/tmp', 'a'.repeat(95), 'state');
  const macLong = resolveAutomationIpcPaths({ stateDir: longDir, platform: 'darwin' });
  assert.equal(isAutomationWindowsNamedPipe(macLong.sockPath), false);
  assert.ok(Buffer.byteLength(macLong.sockPath, 'utf8') <= 95);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-auto-ipc-'));
  try {
    const tokenPath = path.join(tmp, 'automation-broker.token');
    const tok1 = ensureAutomationIpcToken(tokenPath);
    const tok2 = ensureAutomationIpcToken(tokenPath);
    assert.equal(tok1, tok2);
    assert.equal(verifyAutomationIpcToken(tok1, tok2), true);
    assert.equal(verifyAutomationIpcToken(tok1, 'wrong'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
