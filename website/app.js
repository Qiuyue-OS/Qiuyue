import { COPY, localizeSchema } from './i18n.js';
import { desktopRelease, detectDesktop, latestDesktopRelease } from './downloads.js';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const root = document.documentElement;
const reduceMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const phone = typeof matchMedia === 'function' ? matchMedia('(max-width: 760px)') : { matches: false };

/* On a phone the thing that changed can be below the fold. */
function reveal(element, block = 'nearest') {
  if (!phone.matches || !element?.getBoundingClientRect) return;
  const box = element.getBoundingClientRect();
  if (box.top < topBar.getBoundingClientRect().bottom || box.bottom > innerHeight) {
    element.scrollIntoView({ block, behavior: reduceMotion ? 'auto' : 'smooth' });
  }
}

const el = (tag, className, ...children) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.append(...children);
  return element;
};

const svgUse = id => {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', `#${id}`);
  svg.append(use);
  return svg;
};

function remember(key, value) {
  try { localStorage.setItem('qiuyue.site.' + key, value); } catch {}
}

/* Chinese may break between any two characters; keep each clause together. */
function setPhrases(element, text, lang) {
  if (lang !== 'zh') {
    element.textContent = text;
    return;
  }
  const parts = text.split(/(?<=[，。；：、？！·])|(?=「)/);
  const nodes = [];
  for (const part of parts) {
    if (!part.trim()) continue;
    if (part[0] === ' ') nodes.push(' ');
    nodes.push(el('span', 'nb', part.trim()));
    if (part[part.length - 1] === ' ') nodes.push(' ');
  }
  element.replaceChildren(...nodes);
}

/* ---------- state ---------- */
const staticLang = root.dataset.staticLang === 'en' ? 'en' : 'zh';
const assetBase = root.dataset.assetBase || '';
const assetUrl = path => (path.startsWith('http') || path.startsWith('/') ? path : assetBase + path);
let lang = root.dataset.lang === 'en' ? 'en' : 'zh';
let spec = COPY[lang];
let activeFocus = 'online';
let activeRound = 'joke';

/* ---------- tab lists: click plus arrow keys ---------- */
function tabs(list, select) {
  const items = $$('[role="tab"]', list);
  const activate = (tab, focus) => {
    for (const item of items) {
      item.setAttribute('aria-selected', String(item === tab));
      item.tabIndex = item === tab ? 0 : -1;
    }
    if (focus) tab.focus();
    select(tab);
  };
  for (const tab of items) tab.addEventListener('click', () => activate(tab));
  list.addEventListener('keydown', event => {
    const index = items.indexOf(document.activeElement);
    if (index < 0) return;
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    const next = step ? items[(index + step + items.length) % items.length]
      : event.key === 'Home' ? items[0] : event.key === 'End' ? items.at(-1) : null;
    if (!next) return;
    event.preventDefault();
    activate(next, true);
  });
}

/* ---------- full-screen sections and sticky top bar ---------- */
const topBar = $('[data-top]');
const story = $('#playground');
const product = $('#product');
const startSection = $('#start');
const sections = $$('main > section');
let alignedSection;

// The two illustrated sections extend behind the bar. The others start below it.
function sectionTop(section, barHeight) {
  return section.getBoundingClientRect().top - (section.classList.contains('sec') ? barHeight : 0);
}

function paintTopBar() {
  const line = window.innerHeight / 3;
  const coversLine = ({ top, bottom }) => top <= line && bottom > line;
  const barHeight = topBar.getBoundingClientRect().height;
  alignedSection = sections.find(section => Math.abs(sectionTop(section, barHeight)) <= 1);
  const onProduct = coversLine(product.getBoundingClientRect());
  topBar.classList.toggle('scrolled', window.scrollY > 8);
  topBar.classList.toggle('dark', onProduct || coversLine(startSection.getBoundingClientRect()));
  topBar.classList.toggle('studio', onProduct);
}
window.addEventListener('scroll', paintTopBar, { passive: true });
window.addEventListener('resize', () => {
  if (alignedSection && !phone.matches) alignedSection.scrollIntoView({ behavior: 'instant' });
  paintTopBar();
});

function pageOffsets() {
  const barHeight = topBar.getBoundingClientRect().height;
  const available = window.innerHeight - barHeight;
  if (available <= 0) return [];
  const offsets = [];
  for (const section of sections) {
    const first = sectionTop(section, barHeight);
    const last = section.getBoundingClientRect().bottom - window.innerHeight;
    offsets.push(first);
    // Recompute after translations and expanded details. Overlap long pages
    // slightly and use the same stops when travelling in either direction.
    const steps = Math.ceil((last - first) / (available * .9));
    for (let i = 1; i <= steps; i++) offsets.push(first + (last - first) * i / steps);
  }
  offsets.push(root.scrollHeight - window.innerHeight - window.scrollY);
  return offsets;
}

let turnDirection = 0;
let lastWheel = 0;
let lastTurn = 0;
let turnDestination = 0;
let turnFrame;

function cancelTurn() {
  if (turnFrame) window.cancelAnimationFrame(turnFrame);
  turnFrame = null;
}
window.addEventListener('hashchange', cancelTurn);
window.addEventListener('keydown', event => {
  if (['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' '].includes(event.key)) cancelTurn();
});

function slideBy(distance) {
  cancelTurn();
  const start = window.scrollY;
  const started = window.performance.now();
  function step(now) {
    const progress = reduceMotion ? 1 : Math.min(1, Math.max(0, now - started) / 340);
    const eased = progress * progress * (3 - 2 * progress);
    window.scrollTo({ top: start + distance * eased, behavior: 'instant' });
    turnFrame = progress < 1 ? window.requestAnimationFrame(step) : null;
  }
  turnFrame = window.requestAnimationFrame(step);
}

function turnPage(event) {
  if (phone.matches || !event.cancelable || event.defaultPrevented || event.ctrlKey || event.metaKey ||
      event.altKey || event.shiftKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX) ||
      event.target.closest?.('textarea, select, [contenteditable="true"]') || $('dialog[open]')) return;

  // Ignore trackpad momentum, but allow sustained wheel input to keep paging.
  const direction = Math.sign(event.deltaY);
  const tail = Math.abs(window.scrollY - turnDestination) <= 1 && event.timeStamp - lastWheel < 150 &&
    (event.timeStamp - lastTurn < 400 || (event.deltaMode === 0 && Math.abs(event.deltaY) < 40));
  if (direction === turnDirection && (turnFrame || tail)) {
    lastWheel = event.timeStamp;
    event.preventDefault();
    return;
  }

  const offsets = pageOffsets();
  const distance = direction > 0 ? offsets.find(y => y > 1) : offsets.findLast(y => y < -1);
  if (distance === undefined) return;

  event.preventDefault();
  turnDirection = direction;
  lastWheel = lastTurn = event.timeStamp;
  turnDestination = window.scrollY + distance;
  slideBy(distance);
}
document.addEventListener('wheel', turnPage, { passive: false });

/* ---------- three days at the desk ---------- */
// Only switch between the published examples. The story never reads a file,
// saves a choice, or submits anything to a model or chat service.
const scenes = $$('[data-scene]', story);
const prints = $$('[data-art]', story);
const pages = $$('[data-page]', story);
const turn = $('[data-turn]', story);
const previous = $('[data-prev]', story);
const next = $('[data-next]', story);
const viewer = $('[data-art-view]');
const pair = $('[data-pair]', viewer);
const mix = $('#art-mix', viewer);
let day = 0;

function showDay(index) {
  if (index < 0 || index >= scenes.length) return;
  day = index;
  story.dataset.day = String(day + 1);
  $('[data-current-day]', story).textContent = String(day + 1).padStart(2, '0');
  scenes.forEach((scene, i) => {
    scene.hidden = prints[i].hidden = i !== day;
    if (i === day) pages[i].setAttribute('aria-current', 'step');
    else pages[i].removeAttribute('aria-current');
  });
  previous.setAttribute('aria-disabled', String(day === 0));
  const last = day === scenes.length - 1;
  next.setAttribute('aria-label', last ? spec.aria.replay : spec.aria.nextDay);
  $('use', next).setAttribute('href', last ? '#i-reset' : '#i-chevron');
  $('span', turn).textContent = [spec.text.sendPhoto, spec.text.seeCover, spec.text.compare][day];
  $('.story-note', story).textContent = day === 0 ? spec.text.storyNote : spec.text.drawingNote;
  $('use', turn).setAttribute('href', last ? '#i-compare' : '#i-arrow');
  $('.story-get', story).hidden = !last;
  if (last) turn.setAttribute('aria-haspopup', 'dialog');
  else turn.removeAttribute('aria-haspopup');
}

function revealDrawing() {
  pair.style.setProperty('--mix', mix.value + '%');
  mix.setAttribute('aria-valuetext', spec.text[prints[day].dataset.art + 'Label'] + ' ' + mix.value + '%');
}

function inspectPrint() {
  const original = $('img', prints[0]).cloneNode();
  pair.replaceChildren(original);
  $('[data-adjust]', viewer).hidden = day === 0;
  $('#art-title', viewer).textContent = pages[day].getAttribute('aria-label');
  if (day > 0) {
    pair.append($('img', prints[day]).cloneNode());
    $('[data-result-label]', viewer).textContent = spec.text[prints[day].dataset.art + 'Label'];
    mix.value = '50';
    revealDrawing();
  }
  viewer.showModal();
  if (day > 0) mix.focus();
}

mix.addEventListener('input', revealDrawing);
function moveDivider(event) {
  const box = pair.getBoundingClientRect();
  mix.value = String(Math.round(100 * (event.clientX - box.left) / box.width));
  revealDrawing();
}
pair.addEventListener('pointerdown', event => {
  if (!day || event.button !== 0 || !event.isPrimary) return;
  event.preventDefault();
  pair.setPointerCapture(event.pointerId);
  moveDivider(event);
});
pair.addEventListener('pointermove', event => {
  if (pair.hasPointerCapture(event.pointerId)) moveDivider(event);
});
$('[data-close-art]', viewer).addEventListener('click', () => viewer.close());
viewer.addEventListener('click', event => { if (event.target === viewer) viewer.close(); });
for (const print of prints) {
  print.disabled = false;
  print.addEventListener('click', inspectPrint);
}
turn.addEventListener('click', () => day === scenes.length - 1 ? inspectPrint() : showDay(day + 1));
previous.addEventListener('click', () => showDay(day - 1));
next.addEventListener('click', () => showDay((day + 1) % scenes.length));
pages.forEach((page, i) => page.addEventListener('click', () => showDay(i)));
let swipeStart;
story.addEventListener('touchstart', event => {
  swipeStart = event.touches.length === 1 ? event.touches[0] : null;
}, { passive: true });
story.addEventListener('touchcancel', () => { swipeStart = null; });
story.addEventListener('touchend', event => {
  if (!swipeStart) return;
  const touch = event.changedTouches[0];
  const dx = touch.clientX - swipeStart.clientX;
  const dy = touch.clientY - swipeStart.clientY;
  swipeStart = null;
  if (Math.abs(dx) > Math.max(36, Math.abs(dy) * 1.5)) showDay(day + (dx < 0 ? 1 : -1));
}, { passive: true });
story.addEventListener('keydown', event => {
  if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
  const index = { ArrowLeft: day - 1, ArrowRight: day + 1, Home: 0, End: scenes.length - 1 }[event.key];
  if (typeof index !== 'number') return;
  event.preventDefault();
  showDay(index);
  if (pages.includes(event.target)) pages[day].focus();
  if (prints.includes(event.target)) prints[day].focus();
  if (event.target.closest('.story-get')?.hidden) turn.focus();
});
$('[data-story-fallback]', story).hidden = true;
$('.story-controls', story).hidden = turn.hidden = false;

/* ---------- life record: a row lights up its entry ---------- */
const dayCard = $('#day-card');
const dayList = $('[data-day-list]');

function renderDayList() {
  const evidenceWasOpen = $('.evidence', dayList)?.open ?? false;
  const items = spec.dayEntries.map(item => {
    const timeEl = el('time', '', item.time);
    if (item.endTime) timeEl.append(el('span', '', item.endTime));
    const dot = el('span', item.tone ? `dot ${item.tone}` : 'dot', svgUse(item.icon));
    const kindHead = el('p', 'entry-kind', el('b', item.tone || '', item.kind), el('span', '', item.origin));
    const titleEl = el('p', 'entry-title', item.title);
    if (item.badge) titleEl.append(' ', el('small', '', item.badge));
    const textEl = el('p', 'entry-text', item.text);
    const body = el('div', 'entry-body', kindHead, titleEl, textEl);
    if (item.evidenceSummary) {
      const details = el('details', 'evidence',
        el('summary', '', item.evidenceSummary),
        el('blockquote', '', el('span', '', item.evidenceMeta), item.evidenceText));
      details.open = evidenceWasOpen;
      body.append(details);
    }
    const li = el('li', item.id === activeFocus ? 'entry on' : 'entry', timeEl, dot, body);
    li.dataset.entry = item.id;
    return li;
  });
  dayList.replaceChildren(...items);
}

tabs($('#life .rows'), tab => {
  activeFocus = tab.dataset.focus;
  dayCard.setAttribute('aria-labelledby', tab.id);
  $('[data-row-desc]').textContent = $('span', tab).textContent;
  for (const entry of $$('.entry', dayCard)) {
    const chosen = entry.dataset.entry === activeFocus;
    entry.classList.toggle('on', chosen);
    if (chosen) reveal(entry, 'center');
  }
});

/* ---------- group chat: each message opens the thought it belongs to ---------- */
const picks = $$('#group button[data-round]');
function renderRound(name) {
  activeRound = name;
  for (const round of $$('#xray .round')) round.hidden = round.dataset.round !== name;
  for (const other of picks) other.setAttribute('aria-pressed', String(other.dataset.round === name));
  $('[data-round-of]').textContent = spec.roundOf[name];
}
for (const pick of picks) {
  pick.addEventListener('click', () => {
    renderRound(pick.dataset.round);
    reveal($('#xray'));
  });
}

/* ---------- one memory: trace, correct, retire, forget, as the console does them ---------- */
const memo = $('[data-memo]');
let versions = [spec.memory.original];
let retired = false;
let gone = false;
let openPanel = 'source';
let statusKey = '';

const part = name => $(`[data-panel="${name}"]`, memo);
const trigger = name => $(`[data-act="${name}"]`, memo);
const editor = $('[data-editor]', memo);
const status = $('[data-status]', memo);
const tag = (kind, text) => el('span', `tag tag-${kind}`, text);

function records() {
  const m = spec.memory;
  const rows = [];
  for (let k = versions.length - 1; k > 0; k--) {
    rows.push(['info', m.kindLabel, m.impressionRow(k === versions.length - 1 ? m.currentSuffix : m.historySuffix, versions[k])]);
    rows.push(['plain', m.correctionRecordLabel, versions[k]]);
  }
  rows.push(['info', m.kindLabel, m.impressionRow(versions.length > 1 ? m.historySuffix : '', versions[0])]);
  rows.push(['plain', spec.text.sourceKind, m.sourceRecordText]);
  for (let k = versions.length - 1; k > 0; k--) rows.push(['plain', m.revisionLabel, m.revisionNote]);
  return rows;
}

function sourcesOfCurrent() {
  const m = spec.memory;
  const k = versions.length - 1;
  const correction = el('li', '',
    el('p', 'source-head', tag('plain', m.correctionRecordLabel)),
    el('p', 'source-text', versions[k]));
  const previous = el('li', '',
    el('p', 'source-head', tag('info', m.kindLabel), el('b', '', m.person), tag('warn', m.historicalTag)),
    el('p', 'source-text', versions[k - 1]));
  return [correction, previous];
}

function renderMemory() {
  const m = spec.memory;
  const current = versions.length - 1;
  $('[data-content]', memo).textContent = versions[current];
  const state = $('[data-state]', memo);
  state.textContent = retired ? m.stateRetired : m.stateActive;
  state.className = `tag tag-${retired ? 'warn' : 'ok'}`;
  memo.classList.toggle('is-retired', retired);
  trigger('correct').hidden = retired;
  trigger('retire').hidden = retired;

  $('[data-sources="0"]', memo).hidden = current > 0;
  const later = $('[data-sources="n"]', memo);
  later.hidden = current === 0;
  later.replaceChildren(...(current ? sourcesOfCurrent() : []));
  $('[data-source-count]', memo).textContent = current ? '(2)' : '(1)';

  const rows = records();
  $('[data-forget-r0]', memo).textContent = m.impressionRow('', versions[0]);
  $('[data-forget-r1]', memo).textContent = m.sourceRecordText;
  $('[data-records="0"]', memo).hidden = current > 0;
  const list = $('[data-records="n"]', memo);
  list.hidden = current === 0;
  list.replaceChildren(...(current ? rows.map(([kind, label, text]) => el('li', '', tag(kind, label), el('span', '', text))) : []));
  $('[data-forget-count]', memo).textContent = m.forgetCount(rows.length);
  $('[data-gone-text]', memo).textContent = m.goneText(rows.length);

  $('[data-history]', memo).hidden = current === 0;
  $('[data-versions]', memo).replaceChildren(...versions.map((text, k) => k === current
    ? el('p', 'version', tag('ok', retired ? m.latestTag : m.currentTag), el('span', '', text))
    : el('p', 'version old', tag('plain', m.oldTag), el('del', '', text))).reverse());

  $('[data-memo-live]', memo).hidden = gone;
  $('[data-gone]', memo).hidden = !gone;
  $('[data-foot]', memo).hidden = !(current || retired || gone);
  status.textContent = statusKey === 'corrected' ? m.statusCorrected : statusKey === 'retired' ? m.statusRetired : '';
}

function focusMemoryControl(control) {
  control.focus({ preventScroll: true });
  const box = control.getBoundingClientRect?.();
  if (box && (box.top < $('[data-top]').getBoundingClientRect().bottom + 6 || box.bottom > window.innerHeight - 6)) {
    control.scrollIntoView?.({ block: 'center', behavior: 'instant' });
  }
}

function showPanel(name) {
  openPanel = name;
  for (const panel of $$('[data-panel]', memo)) panel.hidden = panel.dataset.panel !== name;
  for (const button of $$('[data-act]', memo)) button.setAttribute('aria-expanded', String(button.dataset.act === name));
  if (name === 'correct') {
    editor.value = versions.at(-1);
    paintDiff();
    focusMemoryControl(editor);
  }
  if (name) reveal(part(name));
}

function paintDiff() {
  const before = versions.at(-1);
  const after = editor.value.trim();
  const changed = after !== before;
  $('[data-diff]', memo).replaceChildren(...(changed ? [el('del', '', before), el('ins', '', after)] : []));
  $('[data-save]', memo).disabled = !after || !changed;
}

for (const button of $$('[data-act]', memo)) {
  button.addEventListener('click', () => {
    statusKey = '';
    status.textContent = '';
    showPanel(openPanel === button.dataset.act ? null : button.dataset.act);
  });
}
for (const button of $$('[data-cancel]', memo)) {
  button.addEventListener('click', () => {
    const name = openPanel;
    showPanel(null);
    if (name) focusMemoryControl(trigger(name));
  });
}
editor.addEventListener('input', paintDiff);
part('correct').addEventListener('submit', event => {
  event.preventDefault();
  const next = editor.value.trim();
  if (!next || next === versions.at(-1)) return;
  versions.push(next);
  statusKey = 'corrected';
  showPanel(null);
  renderMemory();
  focusMemoryControl(trigger('correct'));
});
$('[data-confirm="retire"]', memo).addEventListener('click', () => {
  retired = true;
  statusKey = 'retired';
  showPanel(null);
  renderMemory();
  focusMemoryControl(trigger('source'));
});
$('[data-confirm="forget"]', memo).addEventListener('click', () => {
  gone = true;
  statusKey = '';
  showPanel(null);
  renderMemory();
  focusMemoryControl($('[data-reset]', memo));
});
$('[data-reset]', memo).addEventListener('click', () => {
  versions = [spec.memory.original];
  retired = false;
  gone = false;
  statusKey = '';
  showPanel('source');
  renderMemory();
  focusMemoryControl(trigger('source'));
});

/* ---------- install ---------- */
const downloadDialog = $('[data-download-dialog]');
downloadDialog.append($('[data-picker]').cloneNode(true));
let release = desktopRelease($('[data-version]').textContent);
const hints = navigator.userAgentData;
let device = detectDesktop(navigator);
let selected = null;

function renderDownloads() {
  const { os, installer } = selected || device;
  const copy = spec.download;
  for (const group of $$('[data-picker] .segment')) group.hidden = false;
  for (const button of $$('[data-os]')) button.setAttribute('aria-pressed', String(button.dataset.os === os));
  for (const group of $$('[data-system]')) group.hidden = group.dataset.system !== os;
  for (const prompt of $$('[data-prompt]')) {
    prompt.hidden = !!os;
    prompt.textContent = device.mobile ? copy.phone : copy.chooseSystem;
  }
  for (const link of $$('[data-installer]')) {
    const key = link.dataset.installer;
    const file = release.files[key];
    const label = [$('span', link).textContent, $('small', link).textContent, release.tag].join(' ');
    link.href = file.url;
    link.title = file.name;
    link.setAttribute('aria-label', `${copy.action} ${label}`);
    const mirror = $(`[data-mirror="${key}"]`, link.parentElement);
    mirror.href = file.mirror;
    mirror.setAttribute('aria-label', `${spec.text.quickMirror} · ${label}`);
    const primary = installer ? key === installer : key !== 'deb';
    link.classList.toggle('btn-primary', primary);
    link.classList.toggle('btn-line', !primary);
  }
  for (const version of $$('[data-version]')) version.textContent = release.tag;
  for (const notes of $$('[data-notes]')) notes.href = release.notes;
  $('[data-first]').innerHTML = spec.os[os]?.first || copy.first;

  const target = installer && $(`#download [data-installer="${installer}"]`);
  const label = target ? target.getAttribute('aria-label') : os === 'mac' ? copy.chooseMac : spec.text.ctaDownload;
  for (const link of $$('[data-download]')) {
    link.setAttribute('href', target ? target.href : '#download');
    link.setAttribute('aria-label', label);
    link.title = label;
    if (target) {
      link.setAttribute('download', '');
      link.removeAttribute('aria-haspopup');
    } else {
      link.removeAttribute('download');
      link.setAttribute('aria-haspopup', 'dialog');
    }
  }
  $('[data-t="ctaDownload"]').textContent = target ? copy.action : label;
  $('.download-info').hidden = !target;
  $('[data-quick-mirror]').href = target ? release.files[installer].mirror : '#download';
  $('[data-target]').textContent = target
    ? [$('span', target).textContent, $('small', target).textContent, release.tag].join(' · ')
    : '';
}

for (const link of $$('[data-download], [data-choose]')) {
  link.addEventListener('click', event => {
    if (link.hasAttribute('download') || !downloadDialog.showModal || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    downloadDialog.showModal();
  });
}
$('[data-dismiss]').addEventListener('click', () => downloadDialog.close());
for (const button of $$('[data-os]')) {
  button.addEventListener('click', () => {
    const os = button.dataset.os;
    selected = os === 'mac' ? { os, installer: device.os === 'mac' ? device.installer : undefined } : { os, installer: os };
    renderDownloads();
  });
}
for (const link of $$('[data-installer], [data-mirror]')) {
  link.addEventListener('click', () => {
    selected = { os: link.closest('[data-system]').dataset.system, installer: link.dataset.installer || link.dataset.mirror };
    renderDownloads();
    if (downloadDialog.open) downloadDialog.close();
  });
}

if (!device.mobile && hints?.getHighEntropyValues) {
  hints.getHighEntropyValues(['architecture', 'bitness']).catch(() => undefined).then(values => {
    device = detectDesktop(navigator, values);
    renderDownloads();
  });
}
// Static links are usable immediately, including offline from the GitHub API.
// Only a native link click requests a file. Never queue or replay a download.
latestDesktopRelease(release).catch(() => release).then(latest => {
  if (release.tag !== latest.tag) {
    release = latest;
    renderDownloads();
  }
});

tabs($('.get-server .segment'), tab => {
  for (const panel of $$('[data-panel-way]')) panel.hidden = panel.dataset.panelWay !== tab.dataset.way;
});

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const box = document.createElement('textarea');
    box.value = text;
    box.style.position = 'fixed';
    box.style.opacity = '0';
    document.body.append(box);
    box.select();
    let done = false;
    try { done = document.execCommand('copy'); } catch {}
    box.remove();
    return done;
  }
}
const copyTimers = new WeakMap();
for (const button of $$('[data-copy]')) {
  button.addEventListener('click', async () => {
    const code = button.parentElement.querySelector('[data-code]');
    const done = await copyText(code.textContent);
    if (!done && typeof getSelection === 'function') getSelection().selectAllChildren(code);
    $('use', button).setAttribute('href', done ? '#i-check' : '#i-copy');
    $('span', button).textContent = done ? spec.copy.copied : spec.copy.fallback;
    clearTimeout(copyTimers.get(button));
    copyTimers.set(button, setTimeout(() => {
      $('use', button).setAttribute('href', '#i-copy');
      $('span', button).textContent = spec.copy.idle;
    }, 1800));
  });
}

/* ---------- enlarge the screenshot ---------- */
const lightbox = $('[data-lightbox]');
const lbImage = $('[data-lb-img]');
const lbFit = $('[data-lb-fit]');
let lbActual = false;
function setFit(actual) {
  lbActual = actual;
  lbImage.parentElement.classList.toggle('actual', actual);
  lbFit.setAttribute('aria-pressed', String(actual));
  lbFit.textContent = actual ? spec.lightbox.fit : spec.lightbox.actual;
}
for (const button of $$('[data-zoom]')) {
  button.addEventListener('click', () => {
    const figure = button.closest('.window');
    const shown = $('img', figure);
    lbImage.src = shown.currentSrc || shown.src;
    lbImage.alt = shown.alt;
    $('[data-lb-caption]').textContent = $('figcaption span', figure).textContent;
    setFit(false);
    lightbox.showModal();
    lbImage.parentElement.scrollTo?.(0, 0);
  });
}
lbFit.addEventListener('click', () => setFit(!lbActual));
$('[data-lb-close]').addEventListener('click', () => lightbox.close());
lightbox.addEventListener('click', event => { if (event.target === lightbox) lightbox.close(); });

/* ---------- bilingual rendering ---------- */
const docLinks = $$('[data-doc]').map(a => {
  const href = a.getAttribute('href');
  const enHref = href.replace(/\.zh\.md$/, '.md');
  const zhHref = enHref.replace(/\.md$/, '.zh.md');
  return [a, zhHref, enHref];
});
const languageLink = $('#language');

function syncLanguageLink() {
  const url = new URL(location.href);
  const toEnglish = lang === 'zh';
  if (toEnglish) url.searchParams.delete('lang');
  else url.searchParams.set('lang', 'zh');
  const path = staticLang === 'en'
    ? (toEnglish ? './' : '../')
    : (toEnglish ? 'en/' : url.pathname);
  languageLink.href = path + url.search + url.hash;
}

function renderPersonas() {
  const list = $('[data-personas]');
  list.replaceChildren(...spec.personas.map(p => {
    const li = el('li', '',
      el('h3', '', p.name),
      el('p', '', p.tagline),
      el('p', 'chips', ...p.tags.map(t => el('span', 'chip', t))));
    li.dataset.persona = p.id;
    return li;
  }));
}

function renderApps() {
  for (const li of $$('[data-app]')) {
    const [name, desc, builtin] = spec.apps[li.dataset.app];
    const children = [el('b', '', name)];
    if (builtin) children.push(el('em', '', spec.builtinBadge));
    children.push(el('span', '', desc));
    li.replaceChildren(...children);
  }
}

function applyLanguage(nextLang) {
  const prevOriginal = spec.memory.original;
  lang = nextLang === 'en' ? 'en' : 'zh';
  spec = COPY[lang];

  root.dataset.lang = lang;
  root.lang = spec.htmlLang;

  // Keep user-edited memory versions if already modified; update default original text cleanly.
  if (versions[0] === prevOriginal) {
    versions[0] = spec.memory.original;
  }

  // Document & SEO metadata
  document.title = spec.pageTitle;
  const setMeta = (selector, value) => { const m = $(selector); if (m) m.content = value; };
  setMeta('meta[name="description"]', spec.pageDesc);
  setMeta('meta[property="og:site_name"]', spec.ogSiteName);
  setMeta('meta[property="og:locale"]', spec.ogLocale);
  setMeta('meta[property="og:locale:alternate"]', spec.ogLocaleAlt);
  setMeta('meta[property="og:title"]', spec.pageTitle);
  setMeta('meta[property="og:description"]', spec.pageDesc);
  setMeta('meta[property="og:image"]', spec.ogImage);
  setMeta('meta[property="og:image:alt"]', spec.ogImageAlt);
  setMeta('meta[name="twitter:title"]', spec.pageTitle);
  setMeta('meta[name="twitter:description"]', spec.pageDesc);
  setMeta('meta[name="twitter:image"]', spec.ogImage);
  setMeta('meta[name="twitter:image:alt"]', spec.ogImageAlt);

  localizeSchema($('script[type="application/ld+json"]'), spec, COPY[staticLang].canonicalUrl);

  // Language switcher link (preserves hash; links static entry points cleanly)
  syncLanguageLink();
  languageLink.lang = spec.langSwitchLang;
  languageLink.setAttribute('hreflang', spec.langSwitchLang);
  languageLink.textContent = spec.langSwitchLabel;
  languageLink.setAttribute('aria-label', spec.langSwitchAria);

  // Plain text, aria-labels, multi-span headings, clause-wrapped paragraphs
  for (const node of $$('[data-t]')) {
    const val = spec.text[node.dataset.t];
    if (val !== undefined) node.textContent = val;
  }
  for (const node of $$('[data-aria]')) {
    const val = spec.aria[node.dataset.aria];
    if (val !== undefined) node.setAttribute('aria-label', val);
  }
  for (const node of $$('[data-lines]')) {
    const parts = spec.lines[node.dataset.lines];
    if (!parts) continue;
    const nodes = [];
    parts.forEach((part, i) => {
      if (i > 0 && lang === 'en') nodes.push(' ');
      nodes.push(el('span', '', part));
    });
    node.replaceChildren(...nodes);
  }
  for (const node of $$('[data-phrases]')) {
    const val = spec.phrases[node.dataset.phrases];
    if (val !== undefined) setPhrases(node, val, lang);
  }

  // The same story art is used in both languages.
  for (const image of $$('[data-alt]')) image.alt = spec.alt[image.dataset.alt];
  showDay(day);

  // Life Chronicle screenshots
  const heroMobile = $('[data-hero-mobile]');
  heroMobile.setAttribute('srcset', assetUrl(spec.heroMobile.srcset));
  heroMobile.setAttribute('width', String(spec.heroMobile.width));
  heroMobile.setAttribute('height', String(spec.heroMobile.height));
  const heroDesktop = $('[data-hero-desktop]');
  heroDesktop.setAttribute('src', assetUrl(spec.heroDesktop.src));
  heroDesktop.setAttribute('width', String(spec.heroDesktop.width));
  heroDesktop.setAttribute('height', String(spec.heroDesktop.height));
  heroDesktop.dataset.uiDesktop = String(spec.heroDesktop.uiWidth);
  heroDesktop.dataset.uiPhone = String(spec.heroMobile.uiWidth);
  heroDesktop.alt = spec.heroDesktop.alt;

  // Life record timeline & active mobile description
  renderDayList();
  const activeTab = $(`#life [data-focus="${activeFocus}"]`);
  if (activeTab) $('[data-row-desc]').textContent = $('span', activeTab).textContent;

  // Group chat thought x-ray chips & round heading
  for (const key of ['quiet', 'joke']) {
    $(`[data-xray-chips="${key}"]`).replaceChildren(...spec.xrayChips[key].map(c => el('span', 'chip', c)));
  }
  renderRound(activeRound);

  // Memory card
  renderMemory();
  if (openPanel === 'correct') {
    if (editor.value === prevOriginal) editor.value = spec.memory.original;
    paintDiff();
  }

  // Personas & Apps
  renderPersonas();
  renderApps();

  // Install block & localized docs links
  renderDownloads();
  $('[data-source-note]').innerHTML = spec.sourceNoteHtml;
  $('[data-code="source"]').textContent = spec.sourceCmd;
  $('[data-recall-guide]').href = spec.recallGuide;
  for (const [a, zhHref, enHref] of docLinks) {
    a.href = lang === 'en' ? enHref : zhHref;
  }
  $('.top-stories').href = assetUrl(lang === 'en' ? 'en/stories/' : 'stories/');
  for (const link of $$('[data-guide]')) {
    link.href = assetUrl(`${lang === 'en' ? 'en/' : ''}guides/${link.dataset.guide}/`);
  }

  // Lightbox button label
  setFit(lbActual);
  if (lightbox.open) {
    $('[data-lb-caption]').textContent = spec.text.heroCaption;
    lbImage.src = heroDesktop.currentSrc || heroDesktop.src;
    lbImage.alt = heroDesktop.alt;
  }

  root.dataset.i18nReady = '1';
}

languageLink.addEventListener('click', event => {
  syncLanguageLink();
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  const next = lang === 'en' ? 'zh' : 'en';
  remember('lang', next);
  event.preventDefault();
  const url = new URL(location.href);
  url.searchParams.set('lang', next);
  try { history.replaceState(history.state, '', url.href); } catch {}
  applyLanguage(next);
  // The translated sections above the fragment may have different heights.
  const hash = LEGACY_HASH[url.hash] || url.hash;
  if (hash) document.getElementById(hash.slice(1))?.scrollIntoView?.({ behavior: 'instant' });
});

// Preserve compatibility with legacy inbound anchor links.
const LEGACY_HASH = {
  '#preview': '#product',
  '#why': '#life',
  '#mascot': '#persona',
  '#quickstart': '#start',
  '#ecosystem': '#apps',
};
function followLegacyHash() {
  const target = LEGACY_HASH[location.hash];
  if (target) $(target)?.scrollIntoView?.({ behavior: 'auto' });
}
if (typeof addEventListener === 'function') {
  addEventListener('hashchange', () => {
    syncLanguageLink();
    followLegacyHash();
  });
  addEventListener('popstate', () => {
    const requested = new URL(location.href).searchParams.get('lang');
    if ((requested === 'zh' || requested === 'en') && requested !== lang) applyLanguage(requested);
    else syncLanguageLink();
  });
}

applyLanguage(lang);
followLegacyHash();
paintTopBar();
