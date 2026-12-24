import { COPY } from './i18n.js';

const state = {
  lang: document.documentElement.dataset.lang === 'en' ? 'en' : 'zh',
  theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
  phase: 'focusing',
  activeNode: 1,
  scenario: 'memory',
  focusedRoomIdx: null,
  preview: 'demo',
  appFilter: 'all',
  qsTab: 'desktop',
};

const PHASE_STREAM_MAP = {
  focusing: 1,
  silence: 0,
  pursuit: 3,
  resting: -1,
};

const NODE_TO_PHASE = {
  0: 'silence',
  1: 'focusing',
  2: 'focusing',
  3: 'pursuit',
  4: 'pursuit',
  5: 'pursuit',
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/* ---------- 1. Observatory Radial Ticks & Phase Control ---------- */

function buildObservatoryTicks() {
  const host = $('#obs-ticks');
  if (!host) return;
  const ns = 'http://www.w3.org/2000/svg';
  const radius = 126;
  for (let deg = 0; deg < 360; deg += 6) {
    const rad = (deg * Math.PI) / 180;
    const major = deg % 30 === 0;
    const len = major ? 10 : 4.5;
    const line = document.createElementNS(ns, 'line');
    line.setAttribute('x1', (Math.cos(rad) * radius).toFixed(2));
    line.setAttribute('y1', (Math.sin(rad) * radius).toFixed(2));
    line.setAttribute('x2', (Math.cos(rad) * (radius + len)).toFixed(2));
    line.setAttribute('y2', (Math.sin(rad) * (radius + len)).toFixed(2));
    line.setAttribute('class', major ? 'obs-tick is-major' : 'obs-tick');
    line.setAttribute('stroke-width', major ? '1.3' : '0.9');
    host.appendChild(line);
  }
}

function renderObservatory() {
  const dict = COPY[state.lang];
  const card = $('#observatory-card');
  const badge = $('#obs-phase-badge');
  const note = $('#obs-note');
  if (!card) return;

  const activeIdx = state.phase === 'resting' ? -1 : state.activeNode;
  card.dataset.phase = state.phase;
  if (badge) {
    badge.textContent = (activeIdx >= 0 && dict.obsNodeBadges?.[activeIdx])
      || dict.obsBadges[state.phase];
  }
  if (note) {
    note.innerHTML = (activeIdx >= 0 && dict.obsNodeNotes?.[activeIdx])
      || dict.obsNotes[state.phase];
  }

  $$('[data-phase-btn]').forEach((btn) => {
    const active = btn.dataset.phaseBtn === state.phase;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  $$('.stream-path').forEach((path, i) => {
    const active = i === activeIdx;
    path.classList.toggle('is-active', active);
    path.setAttribute('stroke', active ? 'url(#obs-stream)' : 'url(#obs-stream-muted)');
    path.setAttribute('stroke-width', active ? '2.1' : '1.3');
  });

  const mainPulse = $('#obs-main-pulse');
  const mainMotion = $('#obs-main-pulse-motion');
  if (mainPulse && mainMotion) {
    if (activeIdx >= 0) {
      const activeStream = $(`#stream-${activeIdx}`);
      const d = activeStream?.getAttribute('d');
      mainPulse.style.display = '';
      mainPulse.dataset.stream = String(activeIdx);
      if (d && mainMotion.getAttribute('path') !== d) {
        mainMotion.setAttribute('path', d);
      }
    } else {
      mainPulse.style.display = 'none';
    }
  }

  $$('.obs-node').forEach((node) => {
    const active = Number(node.dataset.node) === activeIdx;
    node.classList.toggle('is-active', active);
    node.setAttribute('aria-pressed', String(active));
  });
}

/* ---------- 2. Interactive Thought X-Ray Playground ---------- */

function renderPlayground(animate = false) {
  const dict = COPY[state.lang];
  const sc = dict.scenarios[state.scenario];
  if (!sc) return;

  $$('[data-scenario]').forEach((tab) => {
    const active = tab.dataset.scenario === state.scenario;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
  });

  const roomsEl = $('#sim-rooms');
  const badgeEl = $('#sim-channel-badge');
  const msgsEl = $('#sim-messages');
  const footEl = $('#sim-footnote');
  const outcomeEl = $('#xray-outcome');
  const metaEl = $('#xray-meta');
  const bodyEl = $('#xray-body');

  const defaultRoomIdx = Math.max(0, sc.rooms.indexOf(sc.activeRoom));
  const activeRoomIdx = state.focusedRoomIdx !== null && state.focusedRoomIdx < sc.rooms.length
    ? state.focusedRoomIdx
    : defaultRoomIdx;
  const multiRoom = sc.rooms.length > 1;

  if (roomsEl) {
    roomsEl.innerHTML = sc.rooms
      .map((r, idx) => {
        const active = idx === activeRoomIdx;
        if (!multiRoom) {
          return `<span class="room-pill is-static is-active">${escapeHtml(r)}</span>`;
        }
        return `<button type="button" class="room-pill ${active ? 'is-active' : ''}" data-room-idx="${idx}" aria-pressed="${active}">${escapeHtml(r)}</button>`;
      })
      .join('');
  }
  if (badgeEl) badgeEl.textContent = sc.channelBadge;
  if (footEl) footEl.textContent = sc.footnote;

  if (msgsEl) {
    let segmentIdx = -1;
    msgsEl.innerHTML = sc.messages
      .map((m, i) => {
        if (m.type === 'divider') segmentIdx += 1;
        const msgRoomIdx = segmentIdx >= 0 ? segmentIdx : 0;
        const focusCls = multiRoom && state.focusedRoomIdx !== null
          ? (msgRoomIdx === state.focusedRoomIdx ? 'is-room-focused' : 'is-room-muted')
          : '';
        const delay = animate ? `style="animation-delay:${i * 120}ms"` : '';
        if (m.type === 'divider') {
          return `<div class="chat-divider ${focusCls}" data-room-segment="${msgRoomIdx}">${escapeHtml(m.text)}</div>`;
        }
        if (m.type === 'silence') {
          return `<div class="chat-msg is-silence ${focusCls}" data-room-segment="${msgRoomIdx}" ${delay}>${escapeHtml(m.text)}</div>`;
        }
        const cls = m.type === 'agent' ? 'is-agent' : 'is-user';
        return `
          <div class="chat-msg ${cls} ${focusCls}" data-room-segment="${msgRoomIdx}" ${delay}>
            <div class="chat-msg-meta">
              <span>${escapeHtml(m.sender)}</span>
              <span>${escapeHtml(m.time)}</span>
            </div>
            <p class="chat-msg-text">${escapeHtml(m.text)}</p>
          </div>
        `;
      })
      .join('');
  }

  if (outcomeEl) {
    outcomeEl.textContent = sc.outcome;
    outcomeEl.classList.toggle('is-warn', Boolean(sc.outcomeWarn));
  }
  if (metaEl) metaEl.textContent = sc.meta;

  if (bodyEl) {
    const recallBlock = sc.recalled
      ? `
        <div>
          <div class="xray-section-label">${escapeHtml(sc.recallLabel)}</div>
          <div class="memory-hit">
            <div class="memory-hit-top">
              <span class="memory-hit-title">${escapeHtml(sc.recalled.title)}</span>
              <span class="memory-hit-score">${escapeHtml(sc.recalled.score)}</span>
            </div>
            <p class="memory-hit-text">${escapeHtml(sc.recalled.summary)}</p>
          </div>
        </div>
      `
      : '';

    bodyEl.innerHTML = `
      ${recallBlock}
      <div>
        <div class="xray-section-label">${escapeHtml(sc.growthLabel)}</div>
        <div class="tag-row">
          ${sc.growthTags.map((t) => `<span class="xray-tag">${escapeHtml(t)}</span>`).join('')}
        </div>
      </div>
      <div>
        <div class="xray-section-label">${escapeHtml(sc.actionLabel)}</div>
        <span class="action-chip">${escapeHtml(sc.actionChip)}</span>
      </div>
    `;
  }
}

/* ---------- 3. Architecture SVG & Preview Showcase ---------- */

function renderArchitecture() {
  const img = $('#arch-svg');
  if (!img) return;
  const langKey = state.lang === 'zh' ? 'zh' : 'en';
  const themeKey = state.theme === 'dark' ? 'dark' : 'light';
  img.src = `assets/architecture-${langKey}-${themeKey}.svg`;
  img.alt = COPY[state.lang].archAlt;
}

function renderPreview() {
  const dict = COPY[state.lang];
  const item = dict.previews[state.preview] || dict.previews.demo || dict.previews.chronicle;
  const img = $('#preview-img');
  const imgTrigger = $('#preview-img-trigger');
  const videoWrap = $('#preview-video-wrap');
  const video = $('#preview-video');
  const videoSrc = $('#preview-video-src');
  const videoFallback = $('#preview-video-fallback');
  const zoomBtn = $('#preview-zoom-btn');
  const text = $('#preview-caption-text');

  const isVideo = item.kind === 'video';
  if (videoWrap) videoWrap.hidden = !isVideo;
  if (imgTrigger) imgTrigger.hidden = isVideo;
  if (zoomBtn) zoomBtn.hidden = isVideo;

  if (isVideo && video && videoSrc) {
    if (videoSrc.getAttribute('src') !== item.videoSrc) {
      videoSrc.setAttribute('src', item.videoSrc);
      if (item.poster) video.poster = item.poster;
      if (videoFallback && item.gifSrc) videoFallback.src = item.gifSrc;
      video.load();
    }
    video.play?.().catch(() => {});
  } else {
    video?.pause?.();
    if (img) {
      img.src = item.src;
      img.alt = item.title;
    }
  }
  if (text) text.textContent = item.text;

  $$('[data-preview]').forEach((tab) => {
    const active = tab.dataset.preview === state.preview;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
  });
}

/* ---------- 4. Ecosystem Apps & Docs Cards ---------- */

function renderApps() {
  const grid = $('#apps-grid');
  if (!grid) return;
  const dict = COPY[state.lang];
  const list = dict.apps.filter(
    (app) => state.appFilter === 'all' || app.cat === state.appFilter,
  );
  const cards = list.map(
    (app) => `
      <a class="app-card" href="${escapeHtml(app.url)}" target="_blank" rel="noopener noreferrer">
        <div class="app-card-top">
          <span class="app-pkg">${escapeHtml(app.id)}</span>
          <span class="app-cat">${escapeHtml(app.catLabel)}</span>
        </div>
        <p class="app-desc">${escapeHtml(app.desc)}</p>
      </a>
    `,
  );
  if (state.appFilter === 'all' && dict.appCta) {
    cards.push(`
      <a class="app-card is-cta" href="${escapeHtml(dict.appCta.url)}" target="_blank" rel="noopener noreferrer">
        <div class="app-card-top">
          <span class="app-pkg">${escapeHtml(dict.appCta.id)}</span>
          <span class="app-cat">${escapeHtml(dict.appCta.catLabel)}</span>
        </div>
        <p class="app-desc">${escapeHtml(dict.appCta.desc)}</p>
      </a>
    `);
  }
  grid.innerHTML = cards.join('');

  $$('[data-filter]').forEach((btn) => {
    const active = btn.dataset.filter === state.appFilter;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  });
}

function renderDocs() {
  const grid = $('#docs-grid');
  if (!grid) return;
  grid.innerHTML = COPY[state.lang].docs
    .map(
      (doc) => `
      <a class="doc-card" href="${escapeHtml(doc.url)}" target="_blank" rel="noopener noreferrer">
        <div class="doc-card-head">
          <strong>${escapeHtml(doc.title)}</strong>
          <span class="arrow" aria-hidden="true">↗</span>
        </div>
        <p>${escapeHtml(doc.desc)}</p>
      </a>
    `,
    )
    .join('');
}

/* ---------- 5. Quick Start Tabs & OS Detection ---------- */

function renderQuickStart() {
  const dict = COPY[state.lang];
  const dockerEl = $('#code-docker');
  const sourceEl = $('#code-source');
  if (dockerEl) dockerEl.textContent = dict.dockerCmd;
  if (sourceEl) sourceEl.textContent = dict.sourceCmd;

  $$('[data-qs]').forEach((tab) => {
    const active = tab.dataset.qs === state.qsTab;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
  });

  $$('[data-qs-panel]').forEach((panel) => {
    panel.hidden = panel.dataset.qsPanel !== state.qsTab;
  });
}

function highlightDetectedOS() {
  const ua = `${navigator.userAgent || ''} ${navigator.platform || ''}`.toLowerCase();
  let detected = null;
  if (ua.includes('win')) detected = 'win';
  else if (ua.includes('mac')) detected = ua.includes('intel') ? 'mac-intel' : 'mac-arm';
  else if (ua.includes('linux')) detected = 'linux';

  if (!detected) return;
  $$('[data-os]').forEach((card) => {
    const match = card.dataset.os === detected;
    card.classList.toggle('is-detected', match);
    const badge = $('.detected-badge', card);
    if (badge) badge.hidden = !match;
  });
}

/* ---------- 6. Bilingual i18n & Theme Sync ---------- */

function applyLanguage(lang, persist = true) {
  state.lang = lang === 'en' ? 'en' : 'zh';
  const dict = COPY[state.lang];

  document.documentElement.dataset.lang = state.lang;
  document.documentElement.lang = state.lang === 'zh' ? 'zh-CN' : 'en';
  document.title = dict.pageTitle;
  const descMeta = $('meta[name="description"]');
  if (descMeta) descMeta.setAttribute('content', dict.pageDesc);

  if (persist) {
    try { localStorage.setItem('qiuyue.site.lang', state.lang); } catch {}
  }

  $$('[data-lang-set]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.langSet === state.lang));
  });

  $$('[data-i18n]').forEach((el) => {
    const key = el.dataset.i18n;
    if (typeof dict[key] === 'string') el.textContent = dict[key];
  });

  $$('[data-i18n-html]').forEach((el) => {
    const key = el.dataset.i18nHtml;
    if (typeof dict[key] === 'string') el.innerHTML = dict[key];
  });

  const sdkLink = $('#sdk-doc-link');
  const benchLink = $('#bench-doc-link');
  if (sdkLink) sdkLink.href = dict.links.sdk;
  if (benchLink) benchLink.href = dict.links.benchmark;

  const mascotLinks = $('#mascot-links');
  const tplZh = $('#mascot-tpl-zh');
  const tplEn = $('#mascot-tpl-en');
  if (mascotLinks && tplZh && tplEn) {
    const primary = state.lang === 'en' ? tplEn : tplZh;
    const secondary = state.lang === 'en' ? tplZh : tplEn;
    primary.className = 'btn btn-secondary';
    secondary.className = 'btn btn-ghost';
    mascotLinks.append(primary, secondary);
  }

  renderObservatory();
  renderPlayground(false);
  renderArchitecture();
  renderPreview();
  renderApps();
  renderQuickStart();
  renderDocs();
}

function applyTheme(theme, persist = true) {
  state.theme = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = state.theme;
  const meta = $('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', state.theme === 'dark' ? '#1c1411' : '#fff7ee');
  if (persist) {
    try { localStorage.setItem('qiuyue.site.theme', state.theme); } catch {}
  }
  renderArchitecture();
}

/* ---------- 7. Lightbox, Clipboard & Navigation Polish ---------- */

function openLightbox(src, caption) {
  const lb = $('#lightbox');
  const img = $('#lightbox-img');
  const cap = $('#lightbox-caption');
  if (!lb || !img) return;
  img.src = src;
  img.alt = caption || '';
  if (cap) cap.textContent = caption || '';
  lb.hidden = false;
  document.body.style.overflow = 'hidden';
  $('#lightbox-close')?.focus();
}

function closeLightbox() {
  const lb = $('#lightbox');
  if (!lb || lb.hidden) return;
  lb.hidden = true;
  document.body.style.overflow = '';
}

async function copyText(text, btn) {
  let copied = false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      // Fallback below for non-HTTPS or restricted clipboard contexts.
    }
  }
  if (!copied) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch {}
    ta.remove();
  }
  clearTimeout(btn._copyTimer);
  const orig = COPY[state.lang].copy;
  btn.textContent = COPY[state.lang].copied;
  btn._copyTimer = setTimeout(() => {
    btn.textContent = COPY[state.lang].copy || orig;
  }, 1600);
}

function setupScrollEffects() {
  const header = $('#site-header');
  const onScroll = () => {
    header?.classList.toggle('is-scrolled', window.scrollY > 12);
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  const revealImmediate = () => {
    const vh = window.innerHeight || 900;
    $$('.reveal:not(.is-visible)').forEach((el) => {
      const rect = el.getBoundingClientRect();
      if (rect.top < vh + 60) el.classList.add('is-visible');
    });
    if (location.hash && location.hash.length > 1) {
      const target = $(location.hash);
      if (target) {
        if (target.classList.contains('reveal')) target.classList.add('is-visible');
        $$('.reveal', target).forEach((el) => el.classList.add('is-visible'));
        let parent = target.parentElement;
        while (parent) {
          if (parent.classList.contains('reveal')) parent.classList.add('is-visible');
          parent = parent.parentElement;
        }
      }
    }
  };

  if ('IntersectionObserver' in window) {
    const revealObs = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            entry.target.classList.add('is-visible');
            revealObs.unobserve(entry.target);
          }
        }
      },
      { threshold: 0.01, rootMargin: '0px 0px -20px 0px' },
    );
    $$('.reveal').forEach((el) => revealObs.observe(el));
    revealImmediate();
    requestAnimationFrame(revealImmediate);
    setTimeout(revealImmediate, 350);
    window.addEventListener('hashchange', revealImmediate);
    window.addEventListener('scroll', revealImmediate, { passive: true });

    const navLinks = $$('.nav-links a');
    const sections = navLinks
      .map((a) => $(a.getAttribute('href')))
      .filter(Boolean);

    const spyObs = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const id = `#${entry.target.id}`;
          navLinks.forEach((a) => a.classList.toggle('is-active', a.getAttribute('href') === id));
        }
      },
      { rootMargin: '-25% 0px -60% 0px' },
    );
    sections.forEach((s) => spyObs.observe(s));
  } else {
    $$('.reveal').forEach((el) => el.classList.add('is-visible'));
  }
}

/* ---------- 8. Event Bindings & Boot ---------- */

function bindEvents() {
  $$('[data-lang-set]').forEach((btn) => {
    btn.addEventListener('click', () => applyLanguage(btn.dataset.langSet));
  });

  $('#theme-toggle')?.addEventListener('click', () => {
    applyTheme(state.theme === 'dark' ? 'light' : 'dark');
  });

  const menuToggle = $('#menu-toggle');
  const drawer = $('#mobile-drawer');
  menuToggle?.addEventListener('click', () => {
    const nextOpen = drawer.hidden;
    drawer.hidden = !nextOpen;
    menuToggle.setAttribute('aria-expanded', String(nextOpen));
  });
  $$('.mobile-nav a').forEach((a) => {
    a.addEventListener('click', () => {
      if (drawer) drawer.hidden = true;
      menuToggle?.setAttribute('aria-expanded', 'false');
    });
  });

  $$('[data-phase-btn]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.phase = btn.dataset.phaseBtn;
      state.activeNode = PHASE_STREAM_MAP[state.phase] ?? -1;
      renderObservatory();
    });
  });

  const selectObsNode = (node) => {
    const idx = Number(node.dataset.node);
    if (!Number.isInteger(idx)) return;
    state.activeNode = idx;
    state.phase = NODE_TO_PHASE[idx] || 'focusing';
    renderObservatory();
  };

  $$('.obs-node').forEach((node) => {
    node.addEventListener('click', () => selectObsNode(node));
    node.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        selectObsNode(node);
      }
    });
  });

  $$('[data-scenario]').forEach((tab) => {
    tab.addEventListener('click', () => {
      state.scenario = tab.dataset.scenario;
      state.focusedRoomIdx = null;
      renderPlayground(true);
    });
  });

  $('#sim-rooms')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-room-idx]');
    if (!btn) return;
    const idx = Number(btn.dataset.roomIdx);
    if (!Number.isInteger(idx)) return;
    state.focusedRoomIdx = idx;
    renderPlayground(false);
  });

  $('#sim-replay-btn')?.addEventListener('click', () => {
    state.focusedRoomIdx = null;
    renderPlayground(true);
  });

  $$('[data-preview]').forEach((tab) => {
    tab.addEventListener('click', () => {
      state.preview = tab.dataset.preview;
      renderPreview();
    });
  });

  $$('[data-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.appFilter = btn.dataset.filter;
      renderApps();
    });
  });

  $$('[data-qs]').forEach((tab) => {
    tab.addEventListener('click', () => {
      state.qsTab = tab.dataset.qs;
      renderQuickStart();
    });
  });

  $$('.copy-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.copyTarget;
      const text = targetId ? ($(`#${targetId}`)?.textContent || '') : (btn.dataset.copy || '');
      if (text) copyText(text, btn);
    });
  });

  const zoomArch = () => {
    const img = $('#arch-svg');
    if (img) openLightbox(img.src, COPY[state.lang].archAlt);
  };
  $('#arch-zoom-btn')?.addEventListener('click', zoomArch);
  $('#arch-img-trigger')?.addEventListener('click', zoomArch);

  const zoomPreview = () => {
    const item = COPY[state.lang].previews[state.preview];
    if (item) openLightbox(item.src, item.title);
  };
  $('#preview-zoom-btn')?.addEventListener('click', zoomPreview);
  $('#preview-img-trigger')?.addEventListener('click', zoomPreview);

  $('#lightbox-close')?.addEventListener('click', closeLightbox);
  $('#lightbox-backdrop')?.addEventListener('click', closeLightbox);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeLightbox();
      if (drawer && !drawer.hidden) {
        drawer.hidden = true;
        menuToggle?.setAttribute('aria-expanded', 'false');
      }
    }
  });
}

buildObservatoryTicks();
highlightDetectedOS();
bindEvents();
applyTheme(state.theme, false);
applyLanguage(state.lang, false);
setupScrollEffects();
