import { html } from './lib.js';

/** A small horizon in the active theme. Decorative, never a status indicator. */
export function MoonScene() {
  return html`<svg class="moon-scene" viewBox="0 0 480 196" aria-hidden="true" focusable="false">
    <g fill="none" stroke="currentColor" stroke-width=".8" opacity=".34">
      <circle cx="339" cy="82" r="79" /><circle cx="339" cy="82" r="65" stroke-dasharray="2 5" />
      <path d="M79 119h89m-56-6h27m246-20h95m-67-5h32M192 70h66m-40-5h19" />
    </g>
    <circle cx="339" cy="82" r="53" fill="var(--moon-to)" opacity=".13" />
    <path d="M349 41a42 42 0 1 0 30 52 38 38 0 0 1-30-52Z" fill="var(--moon-to)" />
    <path d="M349 41a42 42 0 0 0-49 56q0-29 23-39t26-17Z" fill="var(--moon-from)" opacity=".75" />
    <g fill="currentColor">
      <path d="m375 42 2 8 8 2-8 2-2 8-2-8-8-2 8-2Zm-107-27 1.5 6 6 1.5-6 1.5-1.5 6-1.5-6-6-1.5 6-1.5Zm-76 65 1 4 4 1-4 1-1 4-1-4-4-1 4-1ZM429 19l1 4 4 1-4 1-1 4-1-4-4-1 4-1Z" />
      <circle cx="156" cy="47" r="2" /><circle cx="251" cy="101" r="1.6" /><circle cx="354" cy="70" r="1.5" /><circle cx="443" cy="56" r="1.7" />
      <path d="M13 188Q82 173 126 145T207 133Q250 150 287 126T355 121Q385 132 416 111T480 92V196H13Z" opacity=".11" />
      <path d="M0 196Q138 149 198 161T305 157Q354 148 410 119T480 109V196Z" opacity=".23" />
      <path d="M136 196Q208 168 255 171T350 169Q423 135 480 151V196Z" opacity=".31" />
      <path d="M288 196Q342 182 388 184T480 159V196Z" opacity=".46" />
    </g>
    <g fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" opacity=".72">
      <path d="M190 104q7-3 12 2 3-8 10-8m8 11q6-3 9 0 2-5 8-6" />
      <path d="M143 180h89m-60 6h32m48-5h33m131-40v-15m-18 15v-9" />
    </g>
    <g fill="currentColor" opacity=".88">
      <path d="M373 153v-14l15-11 15 11v11Zm-6-12 21-16 21 16h-5l-16-12-17 12Zm10-10v-8h4v5Z" />
      <path d="m434 148 5-13h-3l6-15 6 15h-3l5 13Zm-17 2 4-10h-2l5-13 5 13h-2l4 10Z" />
    </g>
    <path fill="var(--moon-from)" d="M379 142h5v5h-5zm13 0h5v5h-5z" />
  </svg>`;
}
