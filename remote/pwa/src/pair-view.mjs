/**
 * AGY Studio Remote PWA — Pairing View & WebCrypto Device Key Enrollment
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import {
  defaultDeviceName,
  generateDeviceKeyPair,
  saveDeviceIdentity,
} from './crypto-store.mjs';
import {
  clearNode,
  el,
  formatPresetBadge,
  requiresTurboAck,
  shortFingerprint,
} from './ui-helpers.mjs';
import { completeGatewayPairing, fetchGatewayHealth } from './ws-client.mjs';

export function normalizePairingCodeInput(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  // Allow pasting a full pairing URL or fragment containing ?code=, ?pair=, #code=, or #pair=
  if (/^https?:\/\//i.test(s) || /[?&#](?:code|pair)=/i.test(s)) {
    try {
      const u = new URL(/^https?:\/\//i.test(s) ? s : `https://local.invalid/${s.replace(/^\/+/, '')}`);
      const qCode = u.searchParams.get('code') || u.searchParams.get('pair');
      if (qCode) s = qCode.trim();
      else if (u.hash) {
        const hm = /(?:^|[&#])(?:code|pair)=([^&#]+)/i.exec(u.hash.slice(1));
        if (hm) {
          try {
            s = decodeURIComponent(hm[1]).trim();
          } catch {
            s = hm[1].trim();
          }
        }
      }
    } catch {}
  }
  return s.replace(/\s+/g, '').toUpperCase();
}

export function classifyPairingCodeInput(raw) {
  const normalized = normalizePairingCodeInput(raw);
  if (!normalized) return { normalized: '', kind: 'empty', error: '' };
  if (/^[0-9A-F]{64}$/i.test(normalized)) {
    return {
      normalized,
      kind: 'proxy_token',
      error: '这是 64 位反代代理密钥，不是手机配对码。请在电脑端 AGY Studio → 设置 → 远程控制 点击「生成配对码」获取 16 位配对码。',
    };
  }
  return { normalized, kind: 'ok', error: '' };
}

export function formatPairingError(err) {
  const code = String(err?.code || '').trim();
  if (code === 'no_active_pairing') {
    return '电脑端当前没有有效配对码：请在电脑端 AGY Studio → 设置 → 远程控制 先点击生成 16 位配对码，再提交。';
  }
  if (code === 'pairing_expired') {
    return '该配对码已过期：请在电脑端重新生成一个新的 16 位配对码。';
  }
  if (code === 'invalid_pairing_code') {
    return '配对码不正确：请检查已输入的 16 位字符是否与电脑端一致（无需重新生成）。';
  }
  if (code === 'rate_limited') {
    const sec = Number(err?.retryAfterSec);
    return Number.isFinite(sec) && sec > 0
      ? `尝试次数过多，请等待 ${Math.ceil(sec)} 秒后再试。`
      : '尝试次数过多，请稍后再试。';
  }
  if (code === 'turbo_acknowledgement_required') {
    return '本机当前为 TURBO 权限模式，请先勾选上方安全告知确认框后再提交。';
  }
  return String(err?.message || '配对失败');
}

export function createPairViewController({ state, rootEl, render, onPaired }) {
  let pairSubmitBtn = null;
  let pairCodeWarnEl = null;
  let healthReqSeq = 0;

  function computePairSubmitDisabled() {
    if (state.pairingBusy) return true;
    const check = classifyPairingCodeInput(state.pairingCode);
    if (check.kind !== 'ok') return true;
    if (requiresTurboAck(state.health?.globalPreset) && !state.turboAcknowledged) return true;
    return false;
  }

  function updatePairSubmitButton() {
    const doc = typeof document !== 'undefined' ? document : null;
    const btn = pairSubmitBtn || doc?.getElementById('rc-pair-submit') || null;
    if (btn) btn.disabled = computePairSubmitDisabled();
    const warn = pairCodeWarnEl || doc?.getElementById('rc-pair-code-warn') || null;
    if (warn) {
      const check = classifyPairingCodeInput(state.pairingCode);
      if (check.error) {
        warn.textContent = check.error;
        warn.classList.remove('rc-hidden');
      } else {
        warn.textContent = '';
        warn.classList.add('rc-hidden');
      }
    }
  }

  async function loadHealthForPairing() {
    const seq = ++healthReqSeq;
    try {
      const health = await fetchGatewayHealth();
      if (seq !== healthReqSeq || state.identity) return;
      state.health = health;
      state.globalPreset = health.globalPreset ?? null;
      state.hostAttached = Boolean(health.hostAttached);
      state.capabilities = health.capabilities || null;
      state.pairingError = '';
    } catch (err) {
      if (seq !== healthReqSeq || state.identity) return;
      state.pairingError = String(err?.message || '无法连接到 AGY Studio Remote 网关');
    }
    render();
  }

  async function handlePairSubmit(ev) {
    ev?.preventDefault?.();
    if (state.pairingBusy) return;
    const check = classifyPairingCodeInput(state.pairingCode);
    const code = check.normalized;
    state.pairingCode = code;
    const deviceName = String(state.deviceName || '').trim() || defaultDeviceName();
    if (check.kind === 'proxy_token') {
      state.pairingError = check.error;
      render();
      return;
    }
    if (!code) {
      state.pairingError = '请输入 16 位一次性配对码';
      render();
      return;
    }

    healthReqSeq += 1;
    state.pairingBusy = true;
    state.pairingError = '';
    render();

    try {
      // Re-check health immediately before pairing so TURBO / unknown preset cannot be bypassed
      const freshHealth = await fetchGatewayHealth();
      state.health = freshHealth;
      state.globalPreset = freshHealth.globalPreset ?? null;
      state.hostAttached = Boolean(freshHealth.hostAttached);
      state.capabilities = freshHealth.capabilities || null;

      if (requiresTurboAck(freshHealth.globalPreset) && !state.turboAcknowledged) {
        state.pairingBusy = false;
        state.pairingError =
          Number(freshHealth.globalPreset) === 3
            ? '本机当前为 TURBO 权限模式，请先阅读安全告知并勾选确认框'
            : '未能确认本机安全预设（按 TURBO 最高风险门禁），请先阅读告知并勾选确认框';
        render();
        return;
      }

      const { privateKey, publicKeyJwk } = await generateDeviceKeyPair();
      const res = await completeGatewayPairing({
        code,
        deviceName,
        publicKeyJwk,
        turboAcknowledged: Boolean(state.turboAcknowledged),
      });

      const identity = await saveDeviceIdentity({
        deviceId: res.deviceId,
        deviceName,
        role: res.role || 'observe',
        gatewayFingerprint: res.gatewayFingerprint || freshHealth.gatewayFingerprint || '',
        privateKey,
        publicKeyJwk,
      });

      healthReqSeq += 1;
      state.identity = identity;
      state.pairingCode = '';
      state.pairingBusy = false;
      onPaired();
    } catch (err) {
      state.pairingBusy = false;
      state.pairingError = formatPairingError(err);
      render();
    }
  }

  function renderPairingScreen() {
    clearNode(rootEl);
    rootEl.setAttribute('data-mobile-view', 'list');

    const preset = state.health?.globalPreset;
    const needTurboAck = requiresTurboAck(preset);
    const isExplicitTurbo = Number(preset) === 3;
    const presetInfo = formatPresetBadge(preset);
    const fp = state.health?.gatewayFingerprint || '';

    pairSubmitBtn = el('button', {
      id: 'rc-pair-submit',
      type: 'submit',
      className: 'rc-btn is-primary',
      disabled: computePairSubmitDisabled(),
      text: state.pairingBusy ? '正在生成不可导出密钥并配对…' : '生成设备密钥并完成配对',
    });

    const form = el(
      'form',
      { className: 'rc-pair-card', onSubmit: handlePairSubmit },
      el(
        'div',
        { className: 'rc-pair-brand' },
        el(
          'div',
          {},
          el('h1', { className: 'rc-pair-title', text: 'AGY Studio Remote' }),
          el('p', {
            className: 'rc-pair-sub',
            text: '设备密钥由浏览器 WebCrypto 生成且不可导出',
          })
        ),
        el(
          'button',
          {
            type: 'button',
            className: 'rc-btn is-sm',
            onClick: () => loadHealthForPairing(),
            text: '刷新状态',
          }
        )
      ),
      el(
        'div',
        { className: 'rc-meta-box' },
        el(
          'div',
          { className: 'rc-meta-row' },
          el('span', { text: '网关传输与宿主' }),
          el('span', {
            className: 'rc-pill',
            'data-tone': state.health?.hostAttached ? 'ok' : 'warn',
            text: state.health
              ? `${state.health.transport || 'loopback'} · ${state.health.hostAttached ? 'CDP 已挂载' : '宿主离线(磁盘只读)'}`
              : '检测中…',
          })
        ),
        el(
          'div',
          { className: 'rc-meta-row' },
          el('span', { text: '本机权限预设' }),
          el('span', {
            className: 'rc-pill',
            'data-tone': presetInfo.tone,
            text: presetInfo.label,
          })
        ),
        el(
          'div',
          { className: 'rc-meta-row' },
          el('span', { text: '网关指纹' }),
          el(
            'button',
            {
              type: 'button',
              className: 'rc-btn is-ghost is-sm rc-mono',
              onClick: () => {
                state.showFullFingerprint = !state.showFullFingerprint;
                render();
              },
              text: state.showFullFingerprint ? fp || '未知' : shortFingerprint(fp),
            }
          )
        )
      ),
      needTurboAck
        ? el(
            'div',
            { className: 'rc-turbo-alert', role: 'alert' },
            el('div', {
              className: 'rc-turbo-alert-title',
              text: isExplicitTurbo
                ? '⚠ 高危安全告知：本机当前为 TURBO 权限模式 (globalPreset = 3)'
                : '⚠ 安全告知：未能确认本机权限预设（按 TURBO 门禁处理）',
            }),
            el('div', {
              text: '若授予受控协作 (steer) 角色，远程发送指令在 TURBO 模式下会直接执行本机操作。请务必核对网关指纹，仅配对您本人完全信任的设备。',
            }),
            el(
              'label',
              { className: 'rc-turbo-check', for: 'rc-turbo-ack' },
              el('input', {
                id: 'rc-turbo-ack',
                type: 'checkbox',
                checked: state.turboAcknowledged,
                onChange: (ev) => {
                  state.turboAcknowledged = Boolean(ev.target.checked);
                  updatePairSubmitButton();
                },
              }),
              el('span', { text: '我已知晓本机当前为 TURBO 权限模式' })
            )
          )
        : null,
      el(
        'div',
        { className: 'rc-field' },
        el('label', {
          className: 'rc-label',
          for: 'rc-pair-code',
          text: '一次性 16 位配对码（电脑端 AGY Studio → 设置 → 远程控制）',
        }),
        el('input', {
          id: 'rc-pair-code',
          className: 'rc-input is-code',
          type: 'text',
          autocomplete: 'one-time-code',
          autocapitalize: 'characters',
          spellcheck: 'false',
          placeholder: '输入 16 位配对码（或粘贴配对链接）',
          value: state.pairingCode,
          onInput: (ev) => {
            const norm = normalizePairingCodeInput(ev.target.value);
            state.pairingCode = norm;
            if (ev.target.value !== norm) ev.target.value = norm;
            updatePairSubmitButton();
          },
        }),
        (pairCodeWarnEl = el('div', {
          id: 'rc-pair-code-warn',
          role: 'alert',
          'aria-live': 'polite',
          className: `rc-error-banner${classifyPairingCodeInput(state.pairingCode).error ? '' : ' rc-hidden'}`,
          text: classifyPairingCodeInput(state.pairingCode).error || '',
        }))
      ),
      el(
        'div',
        { className: 'rc-field' },
        el('label', { className: 'rc-label', for: 'rc-device-name', text: '设备备注名称' }),
        el('input', {
          id: 'rc-device-name',
          className: 'rc-input',
          type: 'text',
          maxlength: '48',
          placeholder: '例如：iPhone 16 Pro',
          value: state.deviceName,
          onInput: (ev) => {
            state.deviceName = ev.target.value;
          },
        })
      ),
      state.pairingError
        ? el('div', { className: 'rc-error-banner', role: 'alert', 'aria-live': 'polite', text: state.pairingError })
        : null,
      pairSubmitBtn
    );

    rootEl.appendChild(el('div', { className: 'rc-pair-wrap' }, form));
  }

  return {
    loadHealthForPairing,
    renderPairingScreen,
    updatePairSubmitButton,
  };
}
