// Every story is readable before the controls are enabled.
const pages = [...document.querySelectorAll('article')];
const links = [...document.querySelectorAll('.contents a')];
const book = document.querySelector('.book');
const mode = document.querySelector('#mode');
const turns = document.querySelector('.turns');
const previous = document.querySelector('#prev');
const next = document.querySelector('#next');
const nextLabel = next.textContent;
const end = document.querySelector('footer');
const language = document.querySelector('#language');
const status = document.querySelector('[role="status"]');
let current = 0;
let paged = true;

function fromHash() {
  return Math.max(0, pages.findIndex(page => '#' + page.id === location.hash));
}

function show(index, initial = false) {
  if (!pages[index]) return;
  current = index;
  document.documentElement.classList.toggle('paged', paged);
  pages.forEach((page, i) => {
    page.hidden = paged && i !== current;
    if (paged && i === current) links[i].setAttribute('aria-current', 'page');
    else links[i].removeAttribute('aria-current');
  });
  end.hidden = paged && current !== pages.length - 1;
  turns.hidden = !paged;
  turns.querySelector('.hint').hidden = current === pages.length - 1;
  previous.setAttribute('aria-disabled', String(current === 0));
  next.textContent = current === pages.length - 1 ? next.dataset.again : nextLabel;
  language.hash = pages[current].id;
  if (initial) return;

  status.textContent = links[current].getAttribute('aria-label');
  if (paged || current === 0) window.scrollTo(0, 0);
  else pages[current].scrollIntoView();
  history.replaceState(null, '', '#' + pages[current].id);
}

function readingIndex() {
  if (paged) return current;
  // A short story can share the screen with the next one. Keep the first in view
  // until it scrolls past, except at the bottom where the last can't move up.
  if (window.scrollY + innerHeight >= document.documentElement.scrollHeight - 1) return pages.length - 1;
  const index = pages.findLastIndex(page => page.getBoundingClientRect().top <= innerHeight / 3);
  return Math.max(0, index);
}

language.addEventListener('click', () => { language.hash = pages[readingIndex()].id; });
mode.addEventListener('click', () => {
  const index = readingIndex();
  paged = !paged;
  show(index);
});
links.forEach((link, i) => link.addEventListener('click', event => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  show(i);
}));
window.addEventListener('hashchange', () => show(fromHash()));
previous.addEventListener('click', () => show(current - 1));
next.addEventListener('click', () => show((current + 1) % pages.length));
document.addEventListener('keydown', event => {
  if (!paged || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  event.preventDefault();
  show(current + (event.key === 'ArrowRight' ? 1 : -1));
});

let start;
function horizontalMove(touch, threshold) {
  const dx = touch.clientX - start.clientX;
  const dy = touch.clientY - start.clientY;
  return Math.abs(dx) > Math.max(threshold, Math.abs(dy) * 1.5) ? dx : 0;
}
book.addEventListener('touchstart', event => {
  start = paged && event.touches.length === 1 ? event.touches[0] : null;
}, { passive: true });
// Native fling handling can swallow a tap just after a swipe. Keep vertical scroll and zoom native.
book.addEventListener('touchmove', event => {
  if (start && event.touches.length === 1 && event.cancelable && horizontalMove(event.touches[0], 8)) {
    event.preventDefault();
  }
}, { passive: false });
book.addEventListener('touchcancel', () => { start = null; });
book.addEventListener('touchend', event => {
  if (!start) return;
  const dx = horizontalMove(event.changedTouches[0], 36);
  start = null;
  if (dx && !window.getSelection().toString()) {
    show(current + (dx < 0 ? 1 : -1));
  }
}, { passive: true });

show(fromHash(), true);
mode.hidden = false;
