import { html, t, useState } from '../lib.js';

function WindowSketch() {
  return html`<svg class="story-window" viewBox="0 0 74 62" aria-hidden="true" fill="none"
    stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
    <path fill="var(--life-gold)" fill-opacity=".64" stroke="none" d="M6 24 43 19 42 55 3 57Z" />
    <path stroke="var(--life-gold)" stroke-width="2.4"
      d="m7 30 7-6-8 13 16-14L6 44l25-22L5 51l34-30L7 56l35-30-28 30 28-24-20 23 19-16-12 16 12-9-5 8" />
    <path d="M5 22 44 18 43 56 2 58 5 22Zm19-2-2 37M4 39l39-3" />
    <path opacity=".48" stroke-width=".7" d="m4 23 41-6-1 40-40 2M23 20l-2 36M4 40l38-3" />
    <path d="m49 12 8-10m-2 17 14-6m-11 15 13 .4" />
  </svg>`;
}

function StoryDate({ at }) {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return null;
  const year = date.getFullYear() !== new Date().getFullYear();
  const label = t(
    date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: year ? 'numeric' : undefined }),
    `${year ? date.getFullYear() + ' 年 ' : ''}${date.getMonth() + 1} 月 ${date.getDate()} 日`,
  );
  return html`<time datetime=${date.toISOString()}>${label}</time>`;
}

function StoryImage({ media }) {
  const [failed, setFailed] = useState(false);
  if (!media?.url?.trim() || failed) {
    return html`<span class="story-placeholder">${t('Image unavailable', '图片暂时无法查看')}</span>`;
  }
  return html`<img src=${media.url} loading="lazy" decoding="async" onError=${() => setFailed(true)}
    alt=${media.title || (media.kind === 'drawing' ? t('Drawing', '画作') : t('Image', '图片'))} />`;
}

function StoryPrint({ entry, name, storyTitle, inspect, onOpen }) {
  const cover = storyTitle !== undefined;
  const images = cover ? [entry.media.find(item => item.kind === 'drawing')]
    : entry.media.filter(item => item.kind !== 'voice');
  const author = entry.from === 'me' ? t('You', '你') : name;
  const caption = storyTitle ?? (entry.text.trim() || images[0]?.title);
  return html`<li>
    <button type="button" class="story-print" onClick=${onOpen}
      title=${cover ? t('View the story', '查看来历') : inspect ? t('View source', '查看来历') : t('View in chat', '在聊天中查看')}>
      <span class="story-art">
        ${images.length ? images.map(image => html`<${StoryImage} key=${image?.url} media=${image} />`)
          : caption ? html`<span class="story-excerpt" dir="auto">${caption}</span>`
          : html`<span class="story-placeholder">${entry.media.length ? t('Voice message', '语音消息') : t('Message unavailable', '消息暂时无法查看')}</span>`}
      </span>
      <span class="story-byline"><${StoryDate} at=${entry.at} />${author && html`<bdi>${author}</bdi>`}</span>
      ${images.length > 0 && caption && html`<span class="story-caption" dir="auto">${caption}</span>`}
    </button>
  </li>`;
}

const storyTitle = story => story.title.trim() || t('Untitled', '未命名作品');

export function LifeStories({ name, stories, storyId, openStory, openChat, inspect }) {
  const all = storyId === undefined;
  // A cover and the return link belong to the shared drawing, never to a reference photo.
  const covers = stories.map(story => ({
    story, entry: story.entries.find(entry => entry.id === story.id),
  })).filter(({ entry }) => entry?.id);
  const selected = all ? undefined : covers.find(({ story }) => story.id === storyId)?.story;
  const entries = selected?.entries.filter(entry => entry.id) ?? [];
  const count = all ? covers.length : entries.length;
  const title = all ? t('Shared works', '共同作品')
    : selected ? storyTitle(selected) : t('Story unavailable', '故事已不可用');
  return html`<section class="life-storybook" key=${storyId} aria-label=${title}>
    <div class="story-page">
      ${!all && html`<button type="button" class="story-back" onClick=${() => openStory()}>
        <svg viewBox="0 0 16 20" aria-hidden="true" fill="none" stroke="currentColor"><path d="m11 3-7 7 7 7" /></svg>
        ${t('All shared works', '全部共同作品')}
      </button>`}
      <div class="story-heading">
        <h1 tabindex="-1"><bdi>${title}</bdi><${WindowSketch} /></h1>
        ${count > 0 && html`<span class="story-count">
          <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="7" width="15" height="14" rx="1.5" /><path d="M7 3h13a1 1 0 0 1 1 1v12M3 17l5-5 5 5 3-3 2 2" />
          </svg>
          ${all ? t(count === 1 ? '1 work' : `${count} works`, `${count} 件作品`)
            : t(count === 1 ? '1 moment' : `${count} moments`, `${count} 个片段`)}
        </span>`}
      </div>
      ${count > 0 ? html`<ol class="story-prints" data-count=${count}>
        ${all ? covers.map(({ story, entry }) => html`
          <${StoryPrint} key=${story.id} entry=${entry} name=${name} storyTitle=${storyTitle(story)} onOpen=${() => openStory(story.id)} />`)
          : entries.map(entry => html`
            <${StoryPrint} key=${entry.id} entry=${entry} name=${name} inspect=${inspect} onOpen=${() => inspect ? inspect(entry.id) : openChat(entry.id, selected.id)} />`)}
      </ol>` : html`<p class="story-empty" role="status">${all
        ? t(`Drawings ${name} shares in chat will appear here.`, `${name}在聊天里分享的画，会收在这里。`)
        : t('This story is no longer in the collection.', '这个故事已不在故事集里了。')}</p>`}
      ${selected && html`<div class="story-foot">
        ${inspect ? html`<a class="button" href="#/conversations/local">${t('Open private chat', '打开私聊')}</a>` : html`
        <button type="button" class="story-chat" onClick=${() => openChat(selected.id, selected.id)}>
          ${t('Back to chat', '回到聊天')}
          <svg viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5">
            <path d="M4 16 16 4M4 4h12v12" />
          </svg>
        </button>`}
      </div>`}
    </div>
  </section>`;
}
