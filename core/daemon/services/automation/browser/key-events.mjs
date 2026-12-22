/**
 * CDP keyboard event encoders for single key chords (`buildCdpKeyEvents`) and
 * literal text typing (`buildCdpTextSequence`) compatible with Canvas/noVNC/xterm
 * surfaces without relying on DOM input elements or `Runtime.evaluate`.
 */

export const MAX_KEY_TEXT_LENGTH = 1024;

const NAMED_CDP_KEYS = Object.freeze({
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  del: { key: 'Delete', code: 'Delete', vk: 46 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
});

const MODIFIER_SPECS = Object.freeze({
  alt: { bit: 1, key: 'Alt', code: 'AltLeft', vk: 18 },
  option: { bit: 1, key: 'Alt', code: 'AltLeft', vk: 18 },
  ctrl: { bit: 2, key: 'Control', code: 'ControlLeft', vk: 17 },
  control: { bit: 2, key: 'Control', code: 'ControlLeft', vk: 17 },
  meta: { bit: 4, key: 'Meta', code: 'MetaLeft', vk: 91 },
  cmd: { bit: 4, key: 'Meta', code: 'MetaLeft', vk: 91 },
  command: { bit: 4, key: 'Meta', code: 'MetaLeft', vk: 91 },
  shift: { bit: 8, key: 'Shift', code: 'ShiftLeft', vk: 16 },
});

const US_PUNCTUATION_SPECS = Object.freeze({
  '-': { code: 'Minus', vk: 189, shift: false },
  _: { code: 'Minus', vk: 189, shift: true },
  '=': { code: 'Equal', vk: 187, shift: false },
  '+': { code: 'Equal', vk: 187, shift: true },
  '[': { code: 'BracketLeft', vk: 219, shift: false },
  '{': { code: 'BracketLeft', vk: 219, shift: true },
  ']': { code: 'BracketRight', vk: 221, shift: false },
  '}': { code: 'BracketRight', vk: 221, shift: true },
  '\\': { code: 'Backslash', vk: 220, shift: false },
  '|': { code: 'Backslash', vk: 220, shift: true },
  ';': { code: 'Semicolon', vk: 186, shift: false },
  ':': { code: 'Semicolon', vk: 186, shift: true },
  '\'': { code: 'Quote', vk: 222, shift: false },
  '"': { code: 'Quote', vk: 222, shift: true },
  ',': { code: 'Comma', vk: 188, shift: false },
  '<': { code: 'Comma', vk: 188, shift: true },
  '.': { code: 'Period', vk: 190, shift: false },
  '>': { code: 'Period', vk: 190, shift: true },
  '/': { code: 'Slash', vk: 191, shift: false },
  '?': { code: 'Slash', vk: 191, shift: true },
  '`': { code: 'Backquote', vk: 192, shift: false },
  '~': { code: 'Backquote', vk: 192, shift: true },
  '!': { code: 'Digit1', vk: 49, shift: true },
  '@': { code: 'Digit2', vk: 50, shift: true },
  '#': { code: 'Digit3', vk: 51, shift: true },
  '$': { code: 'Digit4', vk: 52, shift: true },
  '%': { code: 'Digit5', vk: 53, shift: true },
  '^': { code: 'Digit6', vk: 54, shift: true },
  '&': { code: 'Digit7', vk: 55, shift: true },
  '*': { code: 'Digit8', vk: 56, shift: true },
  '(': { code: 'Digit9', vk: 57, shift: true },
  ')': { code: 'Digit0', vk: 48, shift: true },
});

function resolveMainKeySpec(token) {
  if (token === ' ') return NAMED_CDP_KEYS.space;
  const lower = token.toLowerCase();
  if (NAMED_CDP_KEYS[lower]) return NAMED_CDP_KEYS[lower];
  if (/^[a-zA-Z]$/.test(token)) {
    const upper = token.toUpperCase();
    return {
      key: token,
      code: `Key${upper}`,
      vk: upper.charCodeAt(0),
      text: token,
      impliedShift: token !== lower,
    };
  }
  if (/^[0-9]$/.test(token)) {
    return { key: token, code: `Digit${token}`, vk: token.charCodeAt(0), text: token };
  }
  if (Object.hasOwn(US_PUNCTUATION_SPECS, token)) {
    const p = US_PUNCTUATION_SPECS[token];
    return { key: token, code: p.code, vk: p.vk, text: token, impliedShift: p.shift };
  }
  return { key: token };
}

export function buildCdpKeyEvents(rawKey) {
  const input = String(rawKey || '');
  const tokens = input === ' ' ? [' '] : input.split('+').map((p) => p.trim()).filter(Boolean);
  if (tokens.length === 0) {
    return [{ type: 'keyDown', key: input }, { type: 'keyUp', key: input }];
  }
  const mods = [];
  const seenBits = new Set();
  const mainToken = tokens[tokens.length - 1];
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const mod = MODIFIER_SPECS[tokens[i].toLowerCase()];
    if (mod && !seenBits.has(mod.bit)) {
      seenBits.add(mod.bit);
      mods.push(mod);
    }
  }
  const spec = resolveMainKeySpec(mainToken);
  if (spec.impliedShift && !seenBits.has(8)) {
    seenBits.add(8);
    mods.push(MODIFIER_SPECS.shift);
  }
  let modifiersMask = 0;
  for (const m of mods) modifiersMask |= m.bit;
  const hasNonShiftMod = (modifiersMask & (1 | 2 | 4)) !== 0;
  const shiftHeld = (modifiersMask & 8) !== 0;
  const effectiveKey = /^[a-zA-Z]$/.test(mainToken)
    ? (shiftHeld ? mainToken.toUpperCase() : mainToken.toLowerCase())
    : spec.key;
  const effectiveText = /^[a-zA-Z]$/.test(mainToken)
    ? effectiveKey
    : spec.text;

  const events = [];
  let runningMask = 0;
  for (const m of mods) {
    runningMask |= m.bit;
    events.push({
      type: 'rawKeyDown',
      key: m.key,
      code: m.code,
      windowsVirtualKeyCode: m.vk,
      nativeVirtualKeyCode: m.vk,
      modifiers: runningMask,
    });
  }
  const downEvt = {
    type: hasNonShiftMod ? 'rawKeyDown' : 'keyDown',
    key: effectiveKey,
    ...(spec.code ? { code: spec.code } : {}),
    ...(spec.vk ? { windowsVirtualKeyCode: spec.vk, nativeVirtualKeyCode: spec.vk } : {}),
    ...(modifiersMask ? { modifiers: modifiersMask } : {}),
    ...(!hasNonShiftMod && effectiveText ? { text: effectiveText, unmodifiedText: effectiveText } : {}),
  };
  const upEvt = {
    type: 'keyUp',
    key: effectiveKey,
    ...(spec.code ? { code: spec.code } : {}),
    ...(spec.vk ? { windowsVirtualKeyCode: spec.vk, nativeVirtualKeyCode: spec.vk } : {}),
    ...(modifiersMask ? { modifiers: modifiersMask } : {}),
  };
  events.push(downEvt, upEvt);

  for (let i = mods.length - 1; i >= 0; i -= 1) {
    const m = mods[i];
    runningMask &= ~m.bit;
    events.push({
      type: 'keyUp',
      key: m.key,
      code: m.code,
      windowsVirtualKeyCode: m.vk,
      nativeVirtualKeyCode: m.vk,
      modifiers: runningMask,
    });
  }
  return events;
}

function buildCharKeyEvents(ch) {
  if (ch === '\n') return buildCdpKeyEvents('Enter');
  if (ch === '\t') return buildCdpKeyEvents('Tab');
  if (ch === '+') {
    const p = US_PUNCTUATION_SPECS['+'];
    const shift = MODIFIER_SPECS.shift;
    return [
      { type: 'rawKeyDown', key: shift.key, code: shift.code, windowsVirtualKeyCode: shift.vk, nativeVirtualKeyCode: shift.vk, modifiers: shift.bit },
      { type: 'keyDown', key: '+', code: p.code, windowsVirtualKeyCode: p.vk, nativeVirtualKeyCode: p.vk, modifiers: shift.bit, text: '+', unmodifiedText: '+' },
      { type: 'keyUp', key: '+', code: p.code, windowsVirtualKeyCode: p.vk, nativeVirtualKeyCode: p.vk, modifiers: shift.bit },
      { type: 'keyUp', key: shift.key, code: shift.code, windowsVirtualKeyCode: shift.vk, nativeVirtualKeyCode: shift.vk, modifiers: 0 },
    ];
  }
  return buildCdpKeyEvents(ch);
}

/**
 * Encodes a literal text string into an ordered sequence of CDP calls
 * (`Input.dispatchKeyEvent` for ASCII/Enter/Tab so Canvas/noVNC/xterm receive
 * real keycodes, and `Input.insertText` for non-ASCII Unicode characters).
 */
export function buildCdpTextSequence(rawText) {
  const normalized = String(rawText ?? '').replace(/\r\n?/g, '\n');
  const calls = [];
  for (const ch of normalized) {
    const codePoint = ch.codePointAt(0);
    if (ch === '\n' || ch === '\t' || (codePoint >= 0x20 && codePoint <= 0x7e)) {
      for (const evt of buildCharKeyEvents(ch)) {
        calls.push({ method: 'Input.dispatchKeyEvent', params: evt });
      }
    } else {
      calls.push({ method: 'Input.insertText', params: { text: ch } });
    }
  }
  return calls;
}
