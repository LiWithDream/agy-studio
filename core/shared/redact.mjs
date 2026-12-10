export function redactSensitiveText(raw) {
  let s = String(raw || '');
  if (!s) return '';
  s = s.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_KEY]');
  s = s.replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{28,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g, '[REDACTED_TOKEN]');
  s = s.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, '$1[REDACTED_TOKEN]');
  s = s.replace(
    /((?:password|passwd|pwd|secret|token|api[_-]?key)\s*[:：=]\s*)(?:['"][^'"]{3,}['"]|[^\s，。；、）)】」』]{4,})/gi,
    '$1[REDACTED]'
  );
  s = s.replace(
    /((?:密码|口令|密钥|秘钥|令牌)\s*[:：=]\s*)(?:['"][^'"]{3,}['"]|[^\s，。；、）)】」』]{4,})/g,
    '$1[REDACTED]'
  );
  s = s.replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]@');
  return s;
}
