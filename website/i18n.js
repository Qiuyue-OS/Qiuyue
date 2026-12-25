// The HTML carries both languages for static labels. These are the parts that
// depend on a choice, a page of the journal, or the current viewer state.
const copy = {
  zh: {
    title: '秋月 OS · Qiuyue OS — 换个窗口，秋月还记得。',
    description: '用开源的秋月 OS 在电脑上创建数字生命。和秋月从群聊聊到私聊，翻翻她的日记，或写下你自己的人设。',
    imageAlt: '秋月坐在沿海电车窗边，远处是一片晴朗的海。',
    theme: { dark: '切换浅色主题', light: '切换深色主题' },
    afternoon: '午后，秋月坐在沿海电车的窗边，手里拿着手机。',
    tonight: '夜晚，Telegram 私聊。你说，我收到录取通知啦！秋月说，',
    drinks: {
      tea: {
        quote: '热茉莉花茶，不加糖。',
        reply: '来，热茉莉花茶，照旧不加糖。',
        finish: '今天的消息已经够甜啦！',
        scene: '夜幕降临，海岸亮起灯火。桌上是一杯冒着热气的茉莉花茶。',
      },
      soda: {
        quote: '橘子汽水，冰块加满。',
        reply: '干杯！橘子汽水，冰块加满。',
        finish: '听，冰块在给你鼓掌呢！',
        scene: '夜幕降临，海岸亮起灯火。桌上是一杯加满冰块的橘子汽水。',
      },
    },
    entries: [
      ['星期一', '一盏小灯', '纪录片里的深海鱼，出门还自带小灯。忍不住画了一条，想把它放到新歌的封面上。', '日记里画着一条提着金色小灯的深海鱼。'],
      ['星期三', '星星太多了', '把海画成了银河。添了这么多星星，它怎么还是孤零零的？', '同一条小鱼游进了一整片星河。'],
      ['星期五', '一起回家', '擦掉星星，给小鱼画了个提灯的朋友。新歌就叫《一起回家》吧。', '两条小鱼靠近彼此，两盏小灯照亮了回家的路。'],
    ],
    personaLink: name => `读读${name}的人设`,
    voices: {
      qiuyue: ['秋月', '虚拟独立歌手', '听，雨棚上那位鼓手，今天还挺稳的。'],
      'lin-cheng': ['林澄', '插画爱好者', '你看，雨落到路灯下，才有了颜色。'],
      'shen-zhou': ['沈昼', '声音设计师', '录十秒？上次你家空调抢了主角。'],
    },
    captions: {
      chronicle: '在「TA 的一天」里，顺着时间线看秋月读了什么、画了什么。',
      group: '在「本地对话」里新建模拟群聊，换个发言人，看看秋月什么时候加入话题。',
      chat: '在「本地对话」里切换房间，打开「思考透视」看看她想起了什么。',
      memories: '在「记忆与人物」里查看她对朋友的印象，回到形成这条印象的原话。',
      video: '从秋月的一天，看到群聊和记忆。',
      architecture: '秋月 OS 的应用、内核与管理界面。',
    },
    architecture: '系统架构',
    gallery: '秋月 OS 真实界面',
    enlarge: '放大截图',
    shrink: '适合窗口',
    copy: '复制',
    copied: '已复制',
    select: '请手动复制已选命令',
    platform: {
      windows: '下载文件名以 win-x64-setup.exe 结尾的安装包。',
      mac: 'M 系列芯片选 macos-arm64.dmg，Intel 芯片选 macos-x64.dmg。',
      linux: '选择 linux-x64.AppImage 或 linux-x64.deb。',
    },
  },
  en: {
    title: 'Qiuyue OS — Switch apps. She remembers.',
    description: 'Create a digital life on your computer with open-source Qiuyue OS. Pick up a conversation across apps, turn the pages of her diary, or write your own persona.',
    imageAlt: 'Qiuyue by a train window overlooking a sunlit bay.',
    theme: { dark: 'Switch to light theme', light: 'Switch to dark theme' },
    afternoon: 'Afternoon on a coastal train. Qiuyue sits by the window, phone in hand.',
    tonight: 'Tonight on Telegram. You say, “I got my acceptance letter!” Qiuyue says, ',
    drinks: {
      tea: {
        quote: 'Hot jasmine tea. No sugar.',
        reply: 'Jasmine tea, no sugar, as always.',
        finish: 'This news is sweet enough!',
        scene: 'Coastal lights at night. A cup of jasmine tea steams on the table.',
      },
      soda: {
        quote: 'Orange soda. Extra ice.',
        reply: 'Cheers! Orange soda with extra ice.',
        finish: 'Hear those cubes applauding you?',
        scene: 'Coastal lights at night. A tall glass of orange soda filled with ice sits on the table.',
      },
    },
    entries: [
      ['Monday', 'A tiny light', 'That deep-sea fish in the documentary carries its own lantern. I drew one for the cover of my next single.', 'A diary painting of a small fish carrying a golden lantern.'],
      ['Wednesday', 'Too many stars', 'I turned the sea into the Milky Way. Funny how a fish can look so lonely with so many stars around.', 'The little fish swims in a galaxy of stars.'],
      ['Friday', 'Home together', 'I traded the stars for a friend with a lantern of their own. I think I’ll call the song “Home Together.”', 'Two little fish light the way home for each other.'],
    ],
    personaLink: name => `Read ${name}’s persona`,
    voices: {
      qiuyue: ['Qiuyue', 'Virtual indie singer', 'Listen to that drummer on the awning. Keeping perfect time today.'],
      'lin-cheng': ['Lin Cheng', 'Illustrator', 'Look under the streetlamp. That’s the one spot where the rain has a color.'],
      'shen-zhou': ['Shen Zhou', 'Sound designer', 'Record ten seconds for me? Last time your AC stole the show.'],
    },
    captions: {
      chronicle: 'Follow her day in Life Chronicle, from the things she reads to the pictures she draws.',
      group: 'Open a group in Local Chat and switch speakers to see when Qiuyue joins in.',
      chat: 'Switch rooms in Local Chat. Open Thought X-Ray to see what came to mind.',
      memories: 'Explore her impressions of friends in Memories & People and trace them back to the conversation.',
      video: 'A look at Qiuyue’s day, group chats and memories.',
      architecture: 'The apps, kernel and management interface of Qiuyue OS.',
    },
    architecture: 'System architecture',
    gallery: 'Inside Qiuyue OS',
    enlarge: 'Enlarge screenshot',
    shrink: 'Fit to window',
    copy: 'Copy',
    copied: 'Copied',
    select: 'Copy the selected command manually',
    platform: {
      windows: 'Choose the installer ending in win-x64-setup.exe.',
      mac: 'Choose macos-arm64.dmg for Apple Silicon or macos-x64.dmg for Intel.',
      linux: 'Choose linux-x64.AppImage or linux-x64.deb.',
    },
  },
};

export function translator(document) {
  const texts = [...document.querySelectorAll('[data-en]')].map(el => [el, el.textContent]);
  const labels = [...document.querySelectorAll('[data-label-en]')].map(el => [el, el.getAttribute('aria-label')]);
  const docs = [...document.querySelectorAll('[data-doc]')].map(el => [el, el.getAttribute('href')]);

  return lang => {
    const en = lang === 'en';
    document.documentElement.dataset.lang = lang;
    document.documentElement.lang = en ? 'en' : 'zh-CN';
    for (const [el, zh] of texts) el.textContent = en ? el.dataset.en : zh;
    for (const [el, zh] of labels) el.setAttribute('aria-label', en ? el.dataset.labelEn : zh);
    for (const [el, zh] of docs) el.href = en ? zh.replace('.zh.md', '.md').replace('#快速开始', '#quick-start') : zh;

    const strings = copy[lang];
    document.title = strings.title;
    document.querySelector('meta[property="og:locale"]').content = en ? 'en_US' : 'zh_CN';
    document.querySelector('meta[property="og:locale:alternate"]').content = en ? 'zh_CN' : 'en_US';
    const meta = {
      title: strings.title,
      description: strings.description,
      image: `https://qiuyue-os.github.io/assets/coast/share-${lang}.jpg`,
      'image:alt': strings.imageAlt,
    };
    document.querySelector('meta[name="description"]').content = strings.description;
    for (const [name, value] of Object.entries(meta)) {
      document.querySelector(`meta[property="og:${name}"]`).content = value;
      document.querySelector(`meta[name="twitter:${name}"]`).content = value;
    }
    return strings;
  };
}
