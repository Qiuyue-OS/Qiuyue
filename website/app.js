import { translator } from './i18n.js';

const $ = selector => document.querySelector(selector);
const all = selector => [...document.querySelectorAll(selector)];
const root = document.documentElement;
const translate = translator(document);
const language = $('#language');
const hero = $('.hero');
let strings;
let drink = null;
let entry = 0;
let voice = 'qiuyue';

function remember(key, value) {
  try { localStorage.setItem('qiuyue.site.' + key, value); } catch {}
}

function setTheme(theme) {
  root.dataset.theme = theme;
  $('#theme').setAttribute('aria-label', strings.theme[theme]);
  $('meta[name="theme-color"]').content = drink || theme === 'dark' ? '#142344' : '#fff3e5';
  $('#architecture').href = `assets/architecture-${root.dataset.lang}-${theme}.svg`;
}

function renderStory() {
  const selected = strings.drinks[drink];
  const [from, to] = all('.route > span');
  from.setAttribute('aria-current', selected ? 'false' : 'step');
  to.setAttribute('aria-current', selected ? 'step' : 'false');
  $('.afternoon').hidden = Boolean(selected);
  $('.evening').hidden = !selected;
  $('.scenery').setAttribute('aria-label', selected?.scene ?? strings.afternoon);
  if (selected) {
    const finish = document.createElement('strong');
    finish.textContent = selected.finish;
    $('#answer').replaceChildren(selected.reply + ' ', finish);
    $('#quote').textContent = selected.quote;
    $('#memory img').src = $(`[data-pick="${drink}"] img`).src;
    hero.dataset.drink = drink;
  } else {
    delete hero.dataset.drink;
  }
  setTheme(root.dataset.theme);
}

function choose(choice) {
  drink = choice;
  renderStory();
  $('#story-status').textContent = choice ? strings.tonight + $('#answer').textContent : strings.afternoon;
  (choice ? $('#again-button') : $('[data-pick]')).focus({ preventScroll: true });
}

// Keep the daylight image painted until the selected night image has decoded.
// A late load must never change a subsequent choice.
for (const button of all('[data-pick]')) {
  const choice = button.dataset.pick;
  const scene = $(`[data-scene="${choice}"]`);
  const source = scene.previousElementSibling;
  const prepare = () => {
    if (scene.hasAttribute('src')) return;
    source.srcset = source.dataset.srcset;
    scene.src = scene.dataset.src;
  };
  button.addEventListener('pointerenter', prepare);
  button.addEventListener('focus', prepare);
  button.addEventListener('pointerdown', prepare);
  button.addEventListener('click', () => {
    if (drink) return;
    prepare();
    choose(choice);
  });
  scene.addEventListener('load', () => scene.classList.add('ready'));
  scene.addEventListener('error', () => {
    // A missing portrait file can still fall back to the full frame.
    scene.classList.remove('ready');
    if (source.hasAttribute('srcset')) source.removeAttribute('srcset');
    else scene.removeAttribute('src');
  });
}

$('#again-button').addEventListener('click', () => choose(null));
$('#again').addEventListener('click', event => openDialog($('#memory'), event.currentTarget));
$('#change').addEventListener('click', () => {
  $('#memory').close();
  choose(null);
});

const pages = [
  { time: '21:08' },
  { time: '17:36', image: 'assets/coast/stars.webp' },
  { time: '22:14', image: 'assets/coast/home.webp' },
];

function renderDiary() {
  const [date, title, text, alt] = strings.entries[entry];
  const { time, image } = pages[entry];
  $('.entry-date span').textContent = date;
  $('.entry-date time').textContent = time;
  $('.entry h3').textContent = title;
  $('.entry-text').textContent = text;
  $('.paper').alt = alt;
  const painting = $('.painting');
  painting.hidden = !image;
  if (image) painting.src = image;
  $('.page-count').textContent = `0${entry + 1} / 0${pages.length}`;
}

for (const button of all('[data-turn]')) {
  button.addEventListener('click', () => {
    entry = (entry + Number(button.dataset.turn) + pages.length) % pages.length;
    renderDiary();
  });
}

function markPressed(group, active) {
  for (const item of group) item.setAttribute('aria-pressed', String(item === active));
}

function renderVoice() {
  const [name, role, line] = strings.voices[voice];
  $('.personas').dataset.persona = voice;
  const image = $('.portrait img');
  const path = `assets/coast/${voice}.webp`;
  if (image.getAttribute('src') !== path) image.src = path;
  $('.portrait strong').textContent = name;
  $('.portrait figcaption span').textContent = role;
  $('.voice b').textContent = name;
  $('.voice span').textContent = line;
  const lang = root.dataset.lang;
  const pack = voice === 'shen-zhou' ? 'night-owl-sound' : voice;
  const template = voice === 'qiuyue'
    ? (lang === 'en' ? 'persona.example.md' : 'persona.example.zh.md')
    : `src/starter-personas/${pack}.${lang}.qiuyue-persona.json`;
  $('#persona-file').href = 'https://github.com/Qiuyue-OS/Qiuyue/blob/main/' + template;
  $('#persona-file span').textContent = strings.personaLink(name);
  markPressed(all('[data-voice]'), $(`[data-voice="${voice}"]`));
}

for (const button of all('[data-voice]')) {
  button.addEventListener('click', () => {
    voice = button.dataset.voice;
    renderVoice();
  });
}

// Native dialogs handle modality, Escape, and tab containment. Focus the
// opener first so browsers that don't focus clicked buttons can restore it.
function openDialog(dialog, opener) {
  if (dialog.open) return;
  opener.focus({ preventScroll: true });
  dialog.showModal();
  dialog.scrollTop = 0;
}

for (const dialog of all('dialog')) {
  dialog.querySelector('.close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const { left, top, right, bottom } = dialog.getBoundingClientRect();
    if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) {
      dialog.close();
    }
  });
}

const gallery = $('#gallery');
const zoom = $('#zoom');
const viewer = $('.viewer');
const video = $('#gallery video');

function screenshot(view) {
  if (view === 'group') return `assets/coast/group-${root.dataset.lang}.webp`;
  if (view === 'memories') return `assets/coast/people-${root.dataset.lang}.webp`;
  return mediaPath(view === 'chat' ? 'preview-local-chat' : 'preview-chronicle', 'png');
}

function mediaPath(name, extension) {
  const suffix = root.dataset.lang === 'zh' ? '-zh' : '';
  return `assets/${name}${suffix}.${extension}`;
}

function setZoom(active) {
  viewer.classList.toggle('enlarged', active);
  viewer.scrollLeft = viewer.scrollTop = 0;
  zoom.setAttribute('aria-pressed', String(active));
  zoom.setAttribute('aria-label', active ? strings.shrink : strings.enlarge);
  zoom.querySelector('use').setAttribute('href', active ? '#icon-shrink' : '#icon-magnify');
}

function showView(view) {
  const diagram = view === 'architecture';
  const movie = view === 'video';
  const caption = strings.captions[view];
  video.pause();
  video.hidden = !movie;
  viewer.hidden = zoom.hidden = movie;
  $('.gallery-tools .switcher').hidden = diagram;
  $('#gallery-heading').textContent = diagram ? strings.architecture : strings.gallery;
  $('#caption').textContent = caption;
  setZoom(false);
  markPressed(all('[data-view]'), $(`[data-view="${view}"]`));

  if (movie) {
    if (video.canPlayType('video/mp4')) {
      video.poster = mediaPath('preview-chronicle', 'png');
      video.src = mediaPath('demo-overview', 'mp4');
      return;
    }
    // Browsers without an H.264 decoder can still open the same silent walkthrough.
    video.hidden = true;
    viewer.hidden = false;
  }
  const shot = $('#screenshot');
  shot.alt = caption;
  shot.src = diagram ? $('#architecture').href
    : movie ? mediaPath('demo-overview', 'gif') : screenshot(view);
}

for (const opener of all('[data-gallery], #architecture')) {
  opener.addEventListener('click', event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    showView(opener.dataset.gallery || 'architecture');
    openDialog(gallery, opener);
  });
}
for (const button of all('[data-view]')) button.addEventListener('click', () => showView(button.dataset.view));
gallery.addEventListener('close', () => video.pause());
zoom.addEventListener('click', () => setZoom(!viewer.classList.contains('enlarged')));
viewer.addEventListener('click', () => setZoom(!viewer.classList.contains('enlarged')));

$('#ecosystem').addEventListener('click', event => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  openDialog($('#directory'), event.currentTarget);
});
for (const button of all('[data-filter]')) {
  button.addEventListener('click', () => {
    markPressed(all('[data-filter]'), button);
    const filter = button.dataset.filter;
    for (const app of all('[data-cat]')) app.hidden = filter !== 'all' && filter !== app.dataset.cat;
  });
}

// All options remain reachable with Tab. Arrow keys also work within the
// compact choice groups. Only the installation panels are actual tabs.
for (const group of all('.tabs, .voices, .switcher')) {
  group.addEventListener('keydown', event => {
    const buttons = [...group.querySelectorAll('button')];
    const current = buttons.indexOf(event.target);
    if (current < 0) return;
    const index = {
      Home: 0, End: buttons.length - 1,
      ArrowLeft: (current + buttons.length - 1) % buttons.length,
      ArrowRight: (current + 1) % buttons.length,
    }[event.key];
    if (index === undefined) return;
    event.preventDefault();
    buttons[index].focus();
    buttons[index].click();
  });
}
const tabs = all('[role="tab"]');
for (const button of tabs) {
  button.addEventListener('click', () => {
    for (const tab of tabs) {
      const active = tab === button;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      document.getElementById(tab.getAttribute('aria-controls')).hidden = !active;
    }
  });
}

const os = $('#os');
// A Mac's browser may report Intel on Apple Silicon, so show both options.
const platform = navigator.userAgentData?.platform || navigator.platform;
if (/mac/i.test(platform)) os.value = 'mac';
else if (/linux/i.test(platform) && !/android/i.test(navigator.userAgent)) os.value = 'linux';

function showInstaller() {
  $('#filename').textContent = strings.platform[os.value];
}
os.addEventListener('change', showInstaller);

const copyTimers = new WeakMap();
async function copyCommand(button) {
  const code = document.getElementById(button.dataset.copy);
  let copied = false;
  try {
    await navigator.clipboard.writeText(code.textContent);
    copied = true;
  } catch {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(code);
    selection.removeAllRanges();
    selection.addRange(range);
    try { copied = document.execCommand('copy'); } catch {}
    if (copied) selection.removeAllRanges();
  }
  const message = copied ? strings.copied : strings.select;
  $('#copy-status').textContent = message;
  button.textContent = message;
  clearTimeout(copyTimers.get(button));
  copyTimers.set(button, setTimeout(() => { button.textContent = strings.copy; }, 2200));
}
for (const button of all('[data-copy]')) button.addEventListener('click', () => copyCommand(button));

function applyLanguage(lang) {
  strings = translate(lang);
  const en = lang === 'en';
  const next = en ? 'zh' : 'en';
  const url = new URL(location.href);
  url.searchParams.set('lang', next);
  language.href = url;
  language.lang = language.hreflang = next;
  language.textContent = en ? '中文' : 'EN';
  language.setAttribute('aria-label', en ? '切换到中文' : 'EN · Switch to English');

  $('#story-status').textContent = '';
  renderStory();
  renderDiary();
  renderVoice();
  showInstaller();
  $('.snapshot').href = screenshot('group');
  $('.diary [data-gallery]').href = screenshot('chronicle');
  $('#code-docker').textContent = (en ? '' : 'QIUYUE_LANG=zh ') + 'docker compose up -d qiuyue-webui\ndocker compose logs -f qiuyue-webui';
  $('#code-source').textContent = 'nvm install && nvm use\nnpm ci\nnpm run dev -- init' + (en ? '' : ' --lang zh') + ' --config config.json';
  for (const button of all('[data-copy]')) button.textContent = strings.copy;
}

language.addEventListener('click', event => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  const lang = language.hreflang;
  const url = new URL(location.href);
  url.searchParams.set('lang', lang);
  remember('lang', lang);
  try { history.replaceState(history.state, '', url.href); } catch {}
  applyLanguage(lang);
});
$('#theme').addEventListener('click', () => {
  const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
  setTheme(next);
  remember('theme', next);
});

applyLanguage(root.dataset.lang);

// Keep links to the original architecture and ecosystem sections useful now
// that these details live in the two viewers.
function followFragment() {
  if (location.hash === '#architecture' || location.hash === '#ecosystem') {
    document.getElementById(location.hash.slice(1)).click();
  }
}
window.addEventListener('hashchange', followFragment);
followFragment();
