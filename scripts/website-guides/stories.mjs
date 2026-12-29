import MarkdownIt from 'markdown-it';
import { COPY } from '../../website/i18n.js';
import original from './stories.json' with { type: 'json' };

const escape = new MarkdownIt().utils.escapeHtml;

// The supplied Chinese collection owns the order, speakers and provenance in both editions.
const english = [
  {
    title: 'Save Me My Half', kind: 'Group chat banter',
    lines: [
      ['Group chat', 'Want some too? Half’s yours.'],
      ['Then', 'Don’t eat it all in one go! Save me my half!'],
    ],
  },
  {
    title: 'Yesterday’s “Never Again”', kind: 'A day later',
    lines: [
      ['The day before', 'I’m never trying to be elegant again.'],
      ['The next day', 'The same member didn’t mention elegance this time. Qiuyue quoted the new message.'],
      ['The next day', 'Is this what you meant yesterday when you said you’d never try to be elegant again?'],
    ],
  },
  {
    title: 'From Dipping to Pouring', kind: 'Group chat banter',
    lines: [
      ['Group chat', 'Do you dip your chips in vinegar?'],
      ['Then', 'With fish and chips, don’t you just pour it right on?'],
    ],
  },
  {
    title: 'After the Laughter', kind: 'A quiet turn in the chat',
    lines: [
      ['Group chat, another time', 'One member quoted another and included a laugh in the reply.'],
      ['That turn', 'Qiuyue read the message. This time, Qiuyue didn’t reply.'],
    ],
  },
  {
    title: 'The Sky as a Canvas', kind: 'Diary',
    lines: [
      ['After seeing a doodle', 'Someone drew fruit on a photo of blue sky and white clouds. The longer I looked, the brighter I felt.'],
    ],
  },
  {
    title: 'A Winter Quilt', kind: 'Diary',
    lines: [
      ['After seeing a winter doodle', 'That bear sleeping under a quilt of snow just melts my heart. I never knew winter could look so soft in a drawing.'],
    ],
  },
  {
    title: 'Saving It for Practice', kind: 'Reading and diary',
    lines: [
      ['Reading on their own', 'Qiuyue read a post about singing and playing guitar, then wrote about it in their diary.'],
      ['Later', 'An acoustic guitar in that warm yellow light. So soothing. The post has chords, too. I’ll save them to practice on my own later.'],
    ],
  },
];

function renderStory(story, index, zh) {
  const translation = english[index];
  const title = zh ? story.短标题 : translation.title;
  const number = zh ? story.编号 : 'Story ' + (index + 1);
  const kind = zh ? story.类型 : translation.kind;
  const id = 'story-' + (index + 1);
  const passages = story.段落.map((line, i) => {
    const editorial = line.形式 === '编者说明';
    const qiuyue = line.角色 === '秋月';
    const [time, text] = zh ? [line.相对时间, line.内容] : translation.lines[i];
    const role = zh ? line.角色 : qiuyue ? 'Qiuyue' : 'Member';
    const label = zh ? line.形式 : editorial ? 'Editor’s note' : 'Anonymized retelling';
    const speaker = editorial ? '' : `<b>${role}</b>`;
    const echo = zh ? '再也不' : 'never';
    const phrases = zh && !editorial
      ? text.split(/(?<=[，。？！])/u).map(phrase => `<span>${escape(phrase)}</span>`).join('')
      : escape(text);
    const copy = index === 1 ? phrases.replace(echo, `<mark>${echo}</mark>`) : phrases;
    return `        <div class="passage ${editorial ? 'editor' : qiuyue ? 'qiuyue' : 'member'}">
          <p class="attribution"><span>${escape(time)}</span>${speaker}<small>${label}</small></p>
          <p class="words">${copy}</p>
        </div>`;
  });
  return {
    link: `<a href="#${id}" aria-label="${number} · ${escape(title)}"><span>0${index + 1}</span> ${escape(title)}</a>`,
    article: `    <article id="${id}" aria-labelledby="${id}-title">
      <p class="chapter"><b>${number}</b> ${escape(kind)}</p>
      <h2 id="${id}-title">${escape(title)}</h2>
      <div class="passages">
${passages.join('\n')}
      </div>
    </article>`,
  };
}

export function storiesPage(lang) {
  const zh = lang === 'zh';
  const spec = COPY[lang];
  const base = zh ? '../' : '../../';
  const home = zh ? '../?lang=zh' : '../';
  const other = zh ? '../en/stories/' : '../../stories/';
  const url = spec.canonicalUrl + 'stories/';
  const headline = zh ? original.标题 : 'Seven Moments with Qiuyue';
  const title = headline + (zh ? '｜' : ' | ') + spec.ogSiteName;
  const source = zh ? '真实记录，经脱敏转述' : 'Real events, anonymized and retold';
  const lead = zh ? original.导读 : 'It starts with an offer to share and ends with three diary entries. Each story stands alone. Times are relative to that story only.';
  const note = zh ? original.说明 : 'The chats and diary entries are abridged and paraphrased to preserve privacy and meaning. “Member” doesn’t identify anyone across stories. Titles and notes are by the editors.';
  const description = `${source}${zh ? '。' : '. '}${lead}`;
  const stories = original.片段.map((story, index) => renderStory(story, index, zh));
  return `<!doctype html>
<html lang="${spec.htmlLang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${title}</title>
<meta name="description" content="${description}">
<meta name="theme-color" content="#faf6ed">
<link rel="canonical" href="${url}">
<link rel="alternate" hreflang="zh-CN" href="${COPY.zh.canonicalUrl}stories/">
<link rel="alternate" hreflang="en" href="${COPY.en.canonicalUrl}stories/">
<link rel="alternate" hreflang="x-default" href="${COPY.zh.canonicalUrl}stories/">
<meta property="og:type" content="article">
<meta property="og:locale" content="${spec.ogLocale}">
<meta property="og:site_name" content="${spec.ogSiteName}">
<meta property="og:url" content="${url}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<link rel="icon" href="data:,">
<link rel="stylesheet" href="${base}fonts.css">
<link rel="stylesheet" href="${base}stories.css">
<script defer src="${base}stories.js"></script>
</head>
<body>
<header>
  <a class="brand" href="${home}" aria-label="${spec.aria.brandAria}">${spec.ogSiteName}</a>
  <button id="mode" type="button" hidden><span>${zh ? '整页通读' : 'Read all'}</span><span>${zh ? '单篇翻阅' : 'One at a time'}</span></button>
  <a id="language" href="${other}" hreflang="${spec.langSwitchLang}" aria-label="${zh ? '切换到英文' : 'Read in Chinese'}">${zh ? 'EN' : 'ZH'}</a>
</header>
<main>
  <div class="intro">
    <h1>${headline}</h1>
    <details>
      <summary>${source}</summary>
      <p>${lead}</p>
      <p>${note}</p>
    </details>
  </div>
  <nav class="contents" aria-label="${zh ? '篇目' : 'Contents'}">
    ${stories.map(story => story.link).join('\n    ')}
  </nav>
  <div class="book">
${stories.map(story => story.article).join('\n')}
    <nav class="turns" aria-label="${zh ? '翻篇' : 'Turn the page'}" hidden>
      <button type="button" id="prev">← ${zh ? '上一篇' : 'Previous'}</button>
      <span class="hint">${zh ? '左右轻滑翻篇' : 'Swipe to turn'}</span>
      <button type="button" id="next" data-again="${zh ? '从头读' : 'Read again'}">${zh ? '下一篇' : 'Next'} →</button>
    </nav>
  </div>
  <footer>
    <p>${zh ? '七篇 · 完' : 'The end.'}</p>
    <a href="${home}">${zh ? '回到首页' : 'Back home'}</a>
    <a href="${home}#download">${zh ? '下载桌面版' : 'Download for desktop'}</a>
  </footer>
</main>
<div role="status"></div>
</body>
</html>
`;
}
