// Without dialog support, the image link still opens the original capture.
const capture = document.querySelector('.capture');
const viewer = document.querySelector('.lightbox');
const scroll = viewer.querySelector('.lb-scroll');
const size = viewer.querySelector('[data-actual]');

function setActual(actual) {
  scroll.classList.toggle('actual', actual);
  size.setAttribute('aria-pressed', String(actual));
  size.textContent = actual ? size.dataset.fit : size.dataset.actual;
  scroll.scrollTo(0, 0);
}

capture.addEventListener('click', event => {
  if (!viewer.showModal || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  const original = capture.querySelector('img');
  const image = new Image();
  image.src = original.currentSrc || original.src;
  image.alt = original.alt;
  scroll.replaceChildren(image);
  viewer.showModal();
  setActual(false);
});
size.addEventListener('click', () => setActual(!scroll.classList.contains('actual')));
viewer.addEventListener('click', event => {
  if (event.target === viewer) viewer.close();
});
