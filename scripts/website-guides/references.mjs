import { COPY } from '../../website/i18n.js';

const site = COPY.zh.canonicalUrl;
const repo = 'https://github.com/Qiuyue-OS/Qiuyue';
const main = repo + '/blob/main/';
const intro = `# Qiuyue OS (秋月 OS)

> Qiuyue OS is an open-source Digital Life Operating System (MIT). One mind across apps. A life of its own. One AI companion brings their personality and experiences to chat, reading, video, drawing and a diary. With autonomous life enabled, they can follow interests even when nobody is chatting.
>
> 秋月 OS 是开源数字生命操作系统，采用 MIT 许可。不同应用里的同一个 TA，有自己的生活。聊天、阅读订阅、看视频、画画和写日记的都是同一位伙伴。开启自主生活后，没人聊天时 TA 也能继续自己的兴趣。`;

const sources = `## Official sources · 官方资料

- [Qiuyue OS](${site}en/) · [秋月 OS](${site})
- [Seven Moments with Qiuyue](${site}en/stories/) · [秋月的七个小片段](${site}stories/) — Real events, anonymized and retold · 真实记录，经脱敏转述
- [Desktop downloads](${site}en/#download) · [桌面版下载](${site}?lang=zh#download)
- [GitHub](${repo}) · [Releases](${repo}/releases/latest) · [Changelog](${main}CHANGELOG.md)
- [Project overview](${main}README.md) · [项目介绍](${main}README.zh.md)
- [Desktop](${main}docs/desktop.md) · [桌面版](${main}docs/desktop.zh.md)
- [Operations](${main}docs/usage.md) · [使用手册](${main}docs/usage.zh.md)
- [Apps and accounts](${main}docs/apps.md) · [应用与账号](${main}docs/apps.zh.md)
- [Online life](${main}docs/online-life.md) · [线上生活](${main}docs/online-life.zh.md)
- [Social benchmark](${main}docs/benchmark.md) · [社交评测](${main}docs/benchmark.zh.md)
- [Glossary](${main}GLOSSARY.md) · [Kernel architecture](${main}docs/adr/0034-digital-life-operating-system-architecture.md) · [App SDK v3](${main}sdk/app-sdk/README.md)
- [Security](${main}SECURITY.md) · [MIT license](${main}LICENSE) · [Discussions](${repo}/discussions)`;

function fullText({ url, headline, body }) {
  const [, ...lines] = body.split('\n');
  const text = lines.join('\n').replace(/^## /gm, '### ').replaceAll('](/', '](' + site);
  return `## [${headline}](${url})\n${text}`;
}

function catalog() {
  const { zh, en } = COPY;
  const personas = en.personas.map(({ id, name, tagline }) => {
    const other = zh.personas.find(p => p.id === id);
    return `- \`${id}\` — ${name} / ${other.name}. ${tagline} · ${other.tagline}`;
  });
  const apps = Object.entries(en.apps).map(([id, [name, description, builtIn]]) => {
    const [localName, localDescription] = zh.apps[id];
    const kind = builtIn ? 'Built-in / 内置' : 'Package / 应用包';
    return `- \`${id}\` (${kind}) — ${name} / ${localName}. ${description} · ${localDescription}`;
  });
  return `## Starter personas · 预置人设

${personas.join('\n')}

## Apps · 应用

${apps.join('\n')}

## Run from source · 源码运行

Use the [repository’s Node.js version](${main}.nvmrc). Configure the model and credentials before starting the daemon. For Chinese defaults add \`--lang zh\` to the init command.

使用仓库指定的 Node.js 版本。初始化时加 \`--lang zh\` 可选用中文默认配置。启动常驻进程前先配置模型和凭据，另开一个终端运行管理页。

\`\`\`sh
${en.sourceCmd}
\`\`\``;
}

export function references(guides) {
  const entries = ['en', 'zh'].map(lang => {
    const articles = guides.filter(g => g.lang === lang);
    const links = articles.map(g => `- [${g.headline}](${g.url}) — ${g.description}`);
    return `## ${lang === 'en' ? 'Guides' : '中文指南'}\n\n${links.join('\n')}`;
  });
  return {
    'llms.txt': [intro, `[Full bilingual reference and FAQ · 双语全文与问答](${site}llms-full.txt)`, ...entries, sources].join('\n\n'),
    'llms-full.txt': [intro, ...guides.map(fullText), catalog(), sources].join('\n\n'),
  };
}
