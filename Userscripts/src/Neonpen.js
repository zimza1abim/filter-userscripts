// ==UserScript==
// @name         Neonpen
// @namespace    http://tampermonkey.net/
// @version      1.0.1
// @description  Highlight selected text
// @updateURL    https://raw.githubusercontent.com/zimza1abim/filter-userscripts/main/Userscripts/Neonpen.user.js
// @downloadURL  https://raw.githubusercontent.com/zimza1abim/filter-userscripts/main/Userscripts/Neonpen.user.js
// @author       zimza1abim
// @match        *://*/*
// @grant        none
// @run-at       document-end
// @noframes
// ==/UserScript==

(() => {
  'use strict';

  // Requires Safari 17.2+ / Chromium 105+
  if (!window.CSS?.highlights || typeof Highlight !== 'function') return;

  // Config

  const COLORS = [
    ['#FFF59D', 'Yellow'],
    ['#D1E8FF', 'Blue'],
    ['#FFD1D1', 'Pink'],
    ['#A5F1A7', 'Green'],
    ['#E6D5FF', 'Purple']
  ];

  const STORAGE_KEY = 'uth:lastColor';
  const HEX = /^#[0-9a-f]{6}$/i;

  const EDGE = 8;
  const GAP = 8;

  const MOUSE_DELAY = 80;
  const TOUCH_DELAY = 250;
  const SCROLL_DELAY = 150;

  const IS_ANDROID = /Android/i.test(navigator.userAgent);
  const IS_IOS =
    /iPad|iPhone|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const IS_APPLE = IS_IOS || /Mac/i.test(navigator.platform);
  const IS_WEBKIT = /^Apple/.test(navigator.vendor);

  // Space reserved for native UI (px). flipZone: menu may open below this close to the top
  const SYSTEM =
    IS_ANDROID ? { menu: 60, handle: 26, bottom: 76, flipZone: 68 } :
    IS_IOS ? { menu: 70, handle: 20, bottom: EDGE, flipZone: 160 } :
    { menu: 0, handle: 0, bottom: EDGE, flipZone: 0 };

  // State

  let highlights = []; // { range, color }
  let paintedNames = [];

  let host = null;
  let wrapper = null;
  let customButton = null;
  let customColor = null; // last custom color

  let target = null; // range to paint

  let selectionTimer = 0;
  let scrollTimer = 0;
  let releaseTimer = 0;

  let pointerType = 'mouse';
  let mouseDown = false; // dragging
  let pressingUI = false;
  let pickingColor = false;
  let contextMenuOpen = false;

  // Highlight

  const sheet = new CSSStyleSheet();

  const highlightName = (color) => `uth-${color.slice(1).toLowerCase()}`;

  const inkFor = (color) => {
    const [r, g, b] = [1, 3, 5].map(i => {
      const v = parseInt(color.slice(i, i + 2), 16) / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });

    return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.18 ? '#1a1a1a' : '#ffffff';
  };

  const render = () => {
    const groups = new Map();

    for (const { range, color } of highlights) {
      const name = highlightName(color);
      if (!groups.has(name)) groups.set(name, { color, ranges: [] });
      groups.get(name).ranges.push(range);
    }

    for (const name of paintedNames) {
      if (!groups.has(name)) CSS.highlights.delete(name);
    }

    sheet.replaceSync(
      [...groups].map(([name, { color }]) =>
        `::highlight(${name}){background-color:${color};color:${inkFor(color)}}`
      ).join('')
    );

    if (!document.adoptedStyleSheets.includes(sheet)) {
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    }

    for (const [name, { ranges }] of groups) {
      CSS.highlights.set(name, new Highlight(...ranges));
    }

    paintedNames = [...groups.keys()];
  };

  // Parts of item outside cut
  const subtract = (item, cut) => {
    const { range, color } = item;

    if (range.collapsed || !range.startContainer.isConnected) return [];

    const overlaps =
      cut.compareBoundaryPoints(Range.START_TO_END, range) > 0 &&
      cut.compareBoundaryPoints(Range.END_TO_START, range) < 0;

    if (!overlaps) return [item];

    const rest = [];

    if (range.compareBoundaryPoints(Range.START_TO_START, cut) < 0) {
      const before = range.cloneRange();
      before.setEnd(cut.startContainer, cut.startOffset);
      rest.push(before);
    }

    if (range.compareBoundaryPoints(Range.END_TO_END, cut) > 0) {
      const after = range.cloneRange();
      after.setStart(cut.endContainer, cut.endOffset);
      rest.push(after);
    }

    return rest
      .filter(part => part.toString())
      .map(part => ({ range: part, color }));
  };

  // WebKit does not paint ::highlight on text in anonymous boxes; wrap that text

  const WRAPPER_TAG = 'uth-text';

  const isBlockLevel = (style) =>
    style.float === 'none' &&
    !/^(absolute|fixed)$/.test(style.position) &&
    !/^(none|contents|inline.*|ruby.*)$/.test(style.display);

  const hasBlockChild = (el) =>
    [...el.children].some(child => {
      const style = getComputedStyle(child);
      return style.display === 'contents'
        ? hasBlockChild(child)
        : isBlockLevel(style);
    }) ||
    ['::before', '::after'].some(name => {
      const style = getComputedStyle(el, name);
      return !/^(none|normal)$/.test(style.content) && isBlockLevel(style);
    });

  const makesAnonymousBox = (el) => {
    while (el && getComputedStyle(el).display === 'contents') {
      el = el.parentElement;
    }

    if (!(el instanceof HTMLElement) || isEditable(el)) return false;

    const style = getComputedStyle(el);
    if (/^(none|inline|ruby.*)$/.test(style.display)) return false;

    return (
      /flex|grid/.test(style.display) ||
      style.columnCount !== 'auto' ||
      style.columnWidth !== 'auto' ||
      el.localName === 'button' ||
      hasBlockChild(el)
    );
  };

  const guardedParents = new WeakSet();

  // Unwrap before frameworks (React) move or remove the text node
  const guardParent = (parent) => {
    if (guardedParents.has(parent)) return;
    guardedParents.add(parent);

    for (const method of ['removeChild', 'insertBefore', 'replaceChild']) {
      const original = parent[method];

      parent[method] = function (...nodes) {
        for (const node of nodes) {
          const wrapper = node?.parentNode;

          if (wrapper?.localName === WRAPPER_TAG && wrapper.parentNode === this) {
            wrapper.replaceWith(node);
          }
        }

        return original.apply(this, nodes);
      };
    }
  };

  const wrapUnpaintableText = (range) => {
    const root = range.commonAncestorContainer;
    const walker = document.createTreeWalker(
      root.nodeType === Node.TEXT_NODE ? root.parentNode : root,
      NodeFilter.SHOW_TEXT
    );
    const cache = new Map();
    const nodes = [];

    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.data.trim() || !range.intersectsNode(node)) continue;

      const parent = node.parentElement;
      if (!cache.has(parent)) cache.set(parent, makesAnonymousBox(parent));
      if (cache.get(parent)) nodes.push(node);
    }

    if (!nodes.length) return;

    // Moving nodes resets ranges; restore them
    const ranges = [range, ...highlights.map(item => item.range)];
    const boundaries = ranges.map(r => [
      r.startContainer, r.startOffset, r.endContainer, r.endOffset
    ]);

    for (const node of nodes) {
      const wrapper = document.createElement(WRAPPER_TAG);
      wrapper.style.all = 'unset';
      guardParent(node.parentNode);
      node.replaceWith(wrapper);
      wrapper.append(node);
    }

    ranges.forEach((r, i) => {
      const [start, startOffset, end, endOffset] = boundaries[i];
      r.setStart(start, startOffset);
      r.setEnd(end, endOffset);
    });
  };

  const paint = (range, color) => {
    if (IS_WEBKIT) wrapUnpaintableText(range);

    highlights = highlights.flatMap(item => subtract(item, range));
    highlights.push({ range: range.cloneRange(), color });
    render();
  };

  // Last color

  const getLastColor = () => {
    try {
      const color = localStorage.getItem(STORAGE_KEY);
      if (HEX.test(color)) return color.toUpperCase();
    } catch {}

    return COLORS[0][0];
  };

  const saveLastColor = (color) => {
    try {
      localStorage.setItem(STORAGE_KEY, color);
    } catch {}
  };

  // Selection

  const elementOf = (node) =>
    node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;

  const isEditable = (node) => {
    const el = elementOf(node);

    return !!el && (
      el.isContentEditable ||
      document.designMode === 'on' ||
      !!el.closest('input, textarea')
    );
  };

  const getSelectedRange = () => {
    const selection = window.getSelection();

    if (
      !selection ||
      selection.rangeCount === 0 ||
      selection.isCollapsed ||
      isEditable(selection.anchorNode) ||
      isEditable(selection.focusNode) ||
      !selection.toString().trim()
    ) {
      return null;
    }

    return selection.getRangeAt(0).cloneRange();
  };

  const isTargetSelected = () => {
    const selection = window.getSelection();
    if (!target || !selection?.rangeCount) return false;

    const range = selection.getRangeAt(0);

    return (
      range.startContainer === target.startContainer &&
      range.startOffset === target.startOffset &&
      range.endContainer === target.endContainer &&
      range.endOffset === target.endOffset
    );
  };

  const clearSelection = () => window.getSelection()?.removeAllRanges();

  // Menu style: Material 3 Expressive / Liquid Glass

  const BASE_CSS = `
    *, *::before, *::after { box-sizing: border-box; }

    .uth-wrapper {
      position: fixed;
      max-width: calc(100vw - ${EDGE * 2}px);
      pointer-events: auto;
      touch-action: manipulation;
      -webkit-user-select: none;
      user-select: none;
      -webkit-touch-callout: none;
      -webkit-tap-highlight-color: transparent;
      transform-origin: 50% 0;
    }

    .uth-wrapper[data-side="above"] { transform-origin: 50% 100%; }

    .uth-palette {
      position: relative;
      display: flex;
      align-items: center;
      overflow-x: auto;
      scrollbar-width: none;
    }

    .uth-palette::-webkit-scrollbar { display: none; }

    .uth-button {
      position: relative;
      display: grid;
      place-items: center;
      margin: 0;
      padding: 0;
      border: 0;
      background: none;
      -webkit-appearance: none;
      appearance: none;
      cursor: pointer;
    }

    .uth-swatch {
      position: relative;
      display: grid;
      place-items: center;
      background: var(--uth-color);
      pointer-events: none;
    }

    /* Dot: last custom color */
    .uth-custom .uth-swatch {
      background:
        radial-gradient(circle, var(--uth-color, transparent) 9px, transparent 10px),
        conic-gradient(#ff5f57, #febc2e, #28c840, #4da3ff, #a970ff, #ff5f57);
    }

    /* Keep rendered so the color picker stays open */
    .uth-wrapper[data-picking] { opacity: 0; pointer-events: none; }

    .uth-custom input {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      margin: 0;
      padding: 0;
      border: 0;
      opacity: 0;
      cursor: pointer;
    }

    .uth-button:focus-visible .uth-swatch,
    .uth-custom:focus-within .uth-swatch {
      outline: 2px solid var(--uth-ink);
      outline-offset: 2px;
    }

    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { animation: none !important; transition: none !important; }
    }
  `;

  const MATERIAL_CSS = `
    .uth-wrapper {
      --uth-ink: #1d1b20;
      --uth-surface: #f3edf7;
      /* M3 spring: damping 0.6, stiffness 800 */
      --uth-spring: 366ms cubic-bezier(0.34, 1.56, 0.64, 1);
      animation: uth-in var(--uth-spring);
    }

    @supports (transition-timing-function: linear(0, 1)) {
      .uth-wrapper {
        --uth-spring: 366ms linear(0, 0.159, 0.469, 0.761, 0.962, 1.066, 1.095, 1.081, 1.052, 1.024, 1.005, 0.994, 0.991, 0.992, 0.995, 0.998, 1);
      }
    }

    @keyframes uth-in { from { transform: scale(0.6); } }

    .uth-palette {
      width: 324px;
      max-width: 100%;
      height: 64px;
      gap: 4px;
      padding: 8px;
      border-radius: 32px;
      background: var(--uth-surface);
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3), 0 4px 8px 3px rgba(0, 0, 0, 0.15);
    }

    .uth-button {
      flex: 1 0 44px;
      height: 48px;
      transition: flex-grow var(--uth-spring);
    }

    .uth-swatch {
      width: 100%;
      height: 40px;
      border-radius: 20px;
      box-shadow: inset 0 0 0 1px rgba(29, 27, 32, 0.12);
      transition: border-radius var(--uth-spring), height var(--uth-spring);
    }

    .uth-button[data-selected] .uth-swatch { height: 48px; border-radius: 14px; }
    .uth-button:active { flex-grow: 5; }
    .uth-button:active .uth-swatch { border-radius: 10px; }

    .uth-button[data-selected] .uth-swatch::after {
      content: "";
      width: 8px;
      height: 14px;
      margin-top: -4px;
      border: solid var(--uth-check, #1d1b20);
      border-width: 0 2.5px 2.5px 0;
      transform: rotate(45deg);
    }

    @media (hover: hover) {
      .uth-button:hover .uth-swatch { border-radius: 14px; }
    }

    @media (prefers-color-scheme: dark) {
      .uth-wrapper { --uth-ink: #e6e0e9; --uth-surface: #2b2930; }
    }
  `;

  const GLASS_CSS = `
    .uth-wrapper {
      --uth-ink: #1c1c1e;
      --uth-tint: rgba(250, 250, 252, 0.58);
      --uth-solid: #f7f7f9;
      --uth-rim: rgba(255, 255, 255, 0.95);
      --uth-rim-soft: rgba(255, 255, 255, 0.4);
      --uth-hairline: rgba(0, 0, 0, 0.1);
      --uth-spring: 399ms cubic-bezier(0.3, 1.3, 0.5, 1);
      animation: uth-in var(--uth-spring);
    }

    @keyframes uth-in { from { transform: scale(0.82); } }

    .uth-palette {
      height: 52px;
      padding: 4px;
      border-radius: 26px;
      background:
        linear-gradient(160deg, rgba(255, 255, 255, 0.28), rgba(255, 255, 255, 0) 45%),
        var(--uth-tint);
      -webkit-backdrop-filter: blur(22px) saturate(1.9);
      backdrop-filter: blur(22px) saturate(1.9);
      box-shadow:
        inset 0 1px 1px var(--uth-rim),
        inset 1px 0 1px var(--uth-rim-soft),
        inset -1px 0 1px var(--uth-rim-soft),
        inset 0 -1px 1px var(--uth-rim-soft),
        0 0 0 0.5px var(--uth-hairline),
        0 10px 30px rgba(0, 0, 0, 0.18),
        0 2px 6px rgba(0, 0, 0, 0.08);
    }

    /* WebKit ignores flex-basis in max-content width */
    .uth-button { flex: none; width: 44px; height: 44px; }

    .uth-swatch {
      width: 30px;
      height: 30px;
      border-radius: 50%;
      box-shadow:
        inset 0 1px 1px rgba(255, 255, 255, 0.85),
        inset 0 -2px 4px rgba(0, 0, 0, 0.08),
        0 0 0 0.5px rgba(0, 0, 0, 0.16),
        0 1px 3px rgba(0, 0, 0, 0.14);
      transition: transform var(--uth-spring);
    }

    .uth-button[data-selected] .uth-swatch::after {
      content: "";
      position: absolute;
      inset: -5px;
      border: 2px solid var(--uth-ink);
      border-radius: 50%;
      opacity: 0.7;
    }

    .uth-button:active .uth-swatch { transform: scale(1.22); }

    @media (hover: hover) {
      .uth-button:hover:not(:active) .uth-swatch { transform: scale(1.08); }
    }

    @media (prefers-color-scheme: dark) {
      .uth-wrapper {
        --uth-ink: #f5f5f7;
        --uth-tint: rgba(38, 38, 42, 0.6);
        --uth-solid: #2c2c2e;
        --uth-rim: rgba(255, 255, 255, 0.38);
        --uth-rim-soft: rgba(255, 255, 255, 0.14);
        --uth-hairline: rgba(0, 0, 0, 0.5);
      }
      .uth-palette {
        background:
          linear-gradient(160deg, rgba(255, 255, 255, 0.12), rgba(255, 255, 255, 0) 45%),
          var(--uth-tint);
      }
    }

    @media (prefers-reduced-transparency: reduce), (prefers-contrast: more) {
      .uth-palette {
        background: var(--uth-solid);
        -webkit-backdrop-filter: none;
        backdrop-filter: none;
      }
    }
  `;

  // Menu

  const markSelected = (color) => {
    const buttons = [...wrapper.querySelectorAll('.uth-button')];
    const chosen =
      buttons.find(button => button.dataset.color === color.toUpperCase()) ||
      customButton;

    for (const button of buttons) {
      button.toggleAttribute('data-selected', button === chosen);
    }
  };

  const applyColor = (color) => {
    paint(target, color);
    saveLastColor(color);
    markSelected(color);
    clearSelection();
  };

  const createSwatch = () => {
    const swatch = document.createElement('span');
    swatch.className = 'uth-swatch';
    return swatch;
  };

  const createUI = () => {
    host = document.createElement('div');

    Object.assign(host.style, {
      all: 'initial',
      position: 'fixed',
      inset: '0',
      width: '0',
      height: '0',
      pointerEvents: 'none',
      zIndex: '2147483647'
    });

    // Top layer: above modals and fullscreen
    host.popover = 'manual';

    // Not blocked by CSP, unlike <style>
    const style = new CSSStyleSheet();
    style.replaceSync(BASE_CSS + (IS_APPLE ? GLASS_CSS : MATERIAL_CSS));

    const shadow = host.attachShadow({ mode: 'closed' });
    shadow.adoptedStyleSheets = [style];

    wrapper = document.createElement('div');
    wrapper.className = 'uth-wrapper';

    const palette = document.createElement('div');
    palette.className = 'uth-palette';
    palette.setAttribute('role', 'toolbar');
    palette.setAttribute('aria-label', 'Highlight color');

    for (const [color, name] of COLORS) {
      const button = document.createElement('button');

      button.type = 'button';
      button.className = 'uth-button';
      button.dataset.color = color;
      button.style.setProperty('--uth-color', color);
      button.setAttribute('aria-label', name);
      button.append(createSwatch());

      button.addEventListener('click', () => {
        if (!target) return;
        applyColor(color);
        closeMenu();
      });

      palette.append(button);
    }

    customButton = document.createElement('div');
    customButton.className = 'uth-button uth-custom';

    const colorInput = document.createElement('input');
    colorInput.type = 'color';
    colorInput.setAttribute('aria-label', 'Custom color');

    const setCustomColor = (color) => {
      customColor = color;
      customButton.style.setProperty('--uth-color', color);
      customButton.style.setProperty('--uth-check', inkFor(color));
    };

    const applyCustomColor = () => {
      if (!target) return;
      applyColor(customColor);
      wrapper.toggleAttribute('data-picking', true);
    };

    const lastColor = getLastColor();

    if (!COLORS.some(([color]) => color === lastColor)) setCustomColor(lastColor);
    colorInput.value = customColor || '#fefefe';

    // Picking the same color fires no event, so apply it on click
    colorInput.addEventListener('click', () => {
      pickingColor = true;
      if (customColor) applyCustomColor();
    });

    colorInput.addEventListener('input', () => {
      pickingColor = true;
      setCustomColor(colorInput.value);
      applyCustomColor();
    });

    customButton.append(createSwatch(), colorInput);
    palette.append(customButton);
    wrapper.append(palette);
    shadow.append(wrapper);

    // Keep the selection
    wrapper.addEventListener('mousedown', event => {
      if (event.target !== colorInput) event.preventDefault();
    });

    for (const type of [
      'pointerdown', 'mousedown', 'mouseup', 'click', 'touchstart'
    ]) {
      wrapper.addEventListener(
        type,
        event => event.stopPropagation(),
        { passive: true }
      );
    }

    markSelected(getLastColor());
  };

  const hideMenu = () => host?.remove();

  const closeMenu = () => {
    clearTimeout(selectionTimer);
    clearTimeout(scrollTimer);
    pickingColor = false;
    target = null;
    hideMenu();
  };

  const showMenu = () => {
    if (!target || target.collapsed) {
      closeMenu();
      return;
    }

    const box = getVisibleBox(target);

    if (!box) {
      hideMenu();
      return;
    }

    if (!host) createUI();
    wrapper.removeAttribute('data-picking');

    // Elements outside a modal are inert
    const parent =
      elementOf(target.startContainer)?.closest('dialog:modal') ||
      document.documentElement;

    if (host.parentNode !== parent) parent.append(host);
    if (host.showPopover && !host.matches(':popover-open')) host.showPopover();

    placeMenu(box);
  };

  // Menu position

  const getViewport = () => {
    const vv = window.visualViewport;
    const left = vv ? vv.offsetLeft : 0;
    const top = vv ? vv.offsetTop : 0;

    return {
      left,
      top,
      right: left + (vv ? vv.width : window.innerWidth),
      bottom: top + (vv ? vv.height : window.innerHeight)
    };
  };

  // Visible part of the selection
  const getVisibleBox = (range) => {
    const vp = getViewport();
    let first = null;
    let last = null;

    for (const rect of range.getClientRects()) {
      if (
        rect.width <= 0 || rect.height <= 0 ||
        rect.bottom <= vp.top || rect.top >= vp.bottom ||
        rect.right <= vp.left || rect.left >= vp.right
      ) {
        continue;
      }

      // Prefer text boxes over block boxes
      if (
        !first || rect.top < first.top - 1 ||
        (rect.top < first.top + 1 && rect.width < first.width)
      ) {
        first = rect;
      }

      if (
        !last || rect.bottom > last.bottom + 1 ||
        (rect.bottom > last.bottom - 1 && rect.width < last.width)
      ) {
        last = rect;
      }
    }

    return first && {
      top: Math.max(first.top, vp.top),
      bottom: Math.min(last.bottom, vp.bottom),
      firstCenter: first.left + first.width / 2,
      lastCenter: last.left + last.width / 2
    };
  };

  const placeMenu = (box) => {
    const vp = getViewport();
    const width = wrapper.offsetWidth;
    const height = wrapper.offsetHeight;

    const systemSpace = SYSTEM.menu + GAP;
    const roomAbove = box.top - vp.top >= systemSpace;
    const roomBelow = vp.bottom - box.bottom >= systemSpace;
    const systemMenuBelow = box.top - vp.top < SYSTEM.flipZone;

    const below =
      box.bottom + SYSTEM.handle + GAP +
      (systemMenuBelow ? SYSTEM.menu : 0);
    const above = box.top - SYSTEM.menu - GAP - height;
    const lowest = vp.bottom - SYSTEM.bottom - height;

    let top;
    let side = 'below';

    if (below <= lowest) {
      top = below;
    } else if (above >= vp.top + EDGE) {
      top = above;
      side = 'above';
    } else if (SYSTEM.menu && (roomAbove || roomBelow)) {
      // Long selection: native menu is outside, use the center
      top = (box.top + box.bottom - height) / 2;
    } else {
      top = Math.max(lowest, vp.top + EDGE);
    }

    const center = side === 'above' ? box.firstCenter : box.lastCenter;
    const left = Math.max(
      vp.left + EDGE,
      Math.min(center - width / 2, vp.right - EDGE - width)
    );

    wrapper.dataset.side = side;
    wrapper.style.left = `${Math.round(left)}px`;
    wrapper.style.top = `${Math.round(top)}px`;
  };

  // Events

  const checkSelection = () => {
    if (mouseDown || pressingUI || pickingColor || contextMenuOpen) return;

    target = getSelectedRange();
    showMenu();
  };

  const scheduleCheck = (delay) => {
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(checkSelection, delay);
  };

  const selectionDelay = () =>
    pointerType === 'touch' ? TOUCH_DELAY : MOUSE_DELAY;

  const isInMenu = (event) => !!host && event.composedPath().includes(host);

  const onPress = (event) => {
    if (event.pointerType) pointerType = event.pointerType;

    if (isInMenu(event)) {
      clearTimeout(releaseTimer);
      pressingUI = true;
      return;
    }

    pressingUI = false;
    contextMenuOpen = false;
    mouseDown =
      pointerType !== 'touch' && event.button === 0 && !event.ctrlKey;

    closeMenu();
  };

  const onRelease = (event) => {
    if (pressingUI) {
      clearTimeout(releaseTimer);
      releaseTimer = setTimeout(() => {
        pressingUI = false;
        checkSelection();
      }, 300);
      return;
    }

    if (/^(pointer|mouse)up$/.test(event.type) && event.button !== 0) return;

    mouseDown = false;
    scheduleCheck(selectionDelay());
  };

  const onSelectionChange = () => {
    if (pressingUI || pickingColor || isTargetSelected()) return;

    closeMenu();
    scheduleCheck(selectionDelay());
  };

  const onContextMenu = (event) => {
    // Touch long-press also fires contextmenu
    if (pointerType === 'touch' || isInMenu(event)) return;

    mouseDown = false;
    contextMenuOpen = true;
    closeMenu();
  };

  const onKeyDown = (event) => {
    if (isInMenu(event) && event.key !== 'Escape') return;

    pressingUI = false;
    pickingColor = false;
    contextMenuOpen = false;

    if (event.key === 'Escape' && host?.isConnected) {
      clearSelection();
      closeMenu();
    }
  };

  const reposition = () => {
    if (!target || pickingColor) return;

    hideMenu();
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(showMenu, SCROLL_DELAY);
  };

  const onScroll = (event) => {
    if (target && event.target.contains?.(target.startContainer)) reposition();
  };

  const listen = (eventTarget, types, handler) => {
    for (const type of types) {
      eventTarget?.addEventListener(type, handler, {
        capture: true,
        passive: true
      });
    }
  };

  // WebKit sometimes skips pointer events, so listen to mouse events too
  listen(document, ['pointerdown', 'mousedown'], onPress);
  listen(document, ['pointerup', 'pointercancel', 'mouseup', 'touchend', 'touchcancel'], onRelease);
  listen(document, ['selectionchange'], onSelectionChange);
  listen(document, ['contextmenu'], onContextMenu);
  listen(document, ['keydown'], onKeyDown);
  listen(document, ['scroll'], onScroll);
  listen(window, ['resize'], reposition);
  listen(window.visualViewport, ['resize', 'scroll'], reposition);
})();
