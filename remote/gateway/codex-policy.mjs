const VALID_SANDBOX_POLICY_TYPES = new Set(['workspaceWrite', 'dangerFullAccess', 'readOnly', 'externalSandbox']);
const VALID_APPROVAL_POLICIES = new Set(['untrusted', 'on-request', 'never']);

export function normalizeSandboxMode(raw) {
  const s = raw && typeof raw === 'object' ? String(raw.type || '').trim() : String(raw || '').trim();
  if (s === 'workspaceWrite' || s === 'workspace-write') return 'workspace-write';
  if (s === 'readOnly' || s === 'read-only') return 'read-only';
  if (s === 'dangerFullAccess' || s === 'danger-full-access') return 'danger-full-access';
  return '';
}

export function normalizeSandboxPolicy(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const t = typeof raw.type === 'string' ? raw.type : '';
    return VALID_SANDBOX_POLICY_TYPES.has(t) ? { ...raw } : null;
  }
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (s === 'danger-full-access' || s === 'dangerFullAccess') return { type: 'dangerFullAccess' };
    if (s === 'workspace-write' || s === 'workspaceWrite') return { type: 'workspaceWrite' };
    if (s === 'read-only' || s === 'readOnly') return { type: 'readOnly' };
  }
  return null;
}

export function inferPermissionMode(approvalPolicy, sandboxOrPolicy) {
  if (
    approvalPolicy === 'never' &&
    (sandboxOrPolicy === 'danger-full-access' ||
      sandboxOrPolicy === 'dangerFullAccess' ||
      sandboxOrPolicy?.type === 'dangerFullAccess')
  ) {
    return 'full-access';
  }
  if (approvalPolicy || sandboxOrPolicy) return 'approval';
  return '';
}

function normalizeApprovalPolicyValue(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).length > 0) {
    return { ...raw };
  }
  const s = typeof raw === 'string' ? raw.trim() : '';
  return VALID_APPROVAL_POLICIES.has(s) ? s : '';
}

export function resolvePermissionSpec({ permissionMode = '', approvalPolicy = '', sandbox = '', sandboxPolicy = null } = {}) {
  const pm = typeof permissionMode === 'string' ? permissionMode.trim() : '';
  if (pm === 'full-access') {
    return {
      permissionMode: 'full-access',
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      sandboxPolicy: { type: 'dangerFullAccess' },
    };
  }
  if (pm === 'approval') {
    return {
      permissionMode: 'approval',
      approvalPolicy: 'on-request',
      sandbox: 'workspace-write',
      sandboxPolicy: { type: 'workspaceWrite' },
    };
  }
  const resolvedApproval = normalizeApprovalPolicyValue(approvalPolicy);
  const resolvedPolicy = normalizeSandboxPolicy(sandboxPolicy) || normalizeSandboxPolicy(sandbox);
  const resolvedSandbox = normalizeSandboxMode(sandbox) || normalizeSandboxMode(resolvedPolicy);
  return {
    permissionMode: inferPermissionMode(resolvedApproval, resolvedPolicy || resolvedSandbox),
    approvalPolicy: resolvedApproval,
    sandbox: resolvedSandbox,
    sandboxPolicy: resolvedPolicy,
  };
}

export function buildInboxRpcResponse(entry, { answers, decision, permissions, scope, action, selectedOptions, freeformAnswer } = {}) {
  if (entry.method === 'item/tool/requestUserInput') {
    const normalized = {};
    if (answers && typeof answers === 'object') {
      for (const [qid, val] of Object.entries(answers)) {
        normalized[qid] = {
          answers: Array.isArray(val?.answers)
            ? val.answers.map(String)
            : Array.isArray(val)
              ? val.map(String)
              : [String(val ?? '')],
        };
      }
    }
    return { ok: true, payload: { answers: normalized }, auditMeta: { answers: normalized } };
  }
  if (entry.method === 'item/tool/requestOptionPicker') {
    if (action !== undefined || selectedOptions !== undefined || freeformAnswer !== undefined) {
      const sel = Array.isArray(selectedOptions) ? selectedOptions.map(String).filter(Boolean) : [];
      const ff = typeof freeformAnswer === 'string' && freeformAnswer.trim() ? freeformAnswer.trim() : null;
      const act = action === 'skip' || action === 'dismiss' || action === 'submit'
        ? action
        : ((sel.length > 0 || ff) ? 'submit' : 'dismiss');
      return {
        ok: true,
        payload: { action: act, selectedOptions: sel, freeformAnswer: ff },
        auditMeta: { action: act, selectedOptions: sel },
      };
    }
    if (answers && typeof answers === 'object') {
      const optionSet = new Set(
        (Array.isArray(entry.options) ? entry.options : []).map((o) => String(o?.value ?? o?.label ?? '')).filter(Boolean)
      );
      const labelSet = new Set(
        (Array.isArray(entry.options) ? entry.options : []).map((o) => String(o?.label ?? '')).filter(Boolean)
      );
      const sel = [];
      let ff = null;
      for (const val of Object.values(answers)) {
        const list = Array.isArray(val?.answers) ? val.answers : (Array.isArray(val) ? val : [val]);
        for (const rawItem of list) {
          const itemStr = String(rawItem ?? '').trim();
          if (!itemStr) continue;
          if (optionSet.has(itemStr) || labelSet.has(itemStr)) sel.push(itemStr);
          else ff = ff ? `${ff}\n${itemStr}` : itemStr;
        }
      }
      if (sel.length === 0 && !ff) return { ok: false, error: 'invalid_option_picker_response' };
      return {
        ok: true,
        payload: { action: 'submit', selectedOptions: sel, freeformAnswer: ff },
        auditMeta: { action: 'submit', selectedOptions: sel, answers },
      };
    }
    return { ok: false, error: 'invalid_option_picker_response' };
  }
  if (entry.method === 'item/commandExecution/requestApproval' || entry.method === 'item/fileChange/requestApproval') {
    if (!decision) return { ok: false, error: 'invalid_decision' };
    return { ok: true, payload: { decision }, auditMeta: { decision } };
  }
  if (entry.method === 'item/permissions/requestApproval') {
    const grantedScope = scope === 'session' ? 'session' : 'turn';
    return { ok: true, payload: { permissions: permissions ?? entry.permissions ?? {}, scope: grantedScope }, auditMeta: { scope: grantedScope } };
  }
  return { ok: false, error: 'unsupported_inbox_method' };
}
