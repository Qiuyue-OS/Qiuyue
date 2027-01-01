// Only this distribution's separately reviewed protocols have setup forms.
// Installed manifests can supply names and help but never redirect a token.
import discord from '../../packages/discord/app.json' with { type: 'json' };
import telegram from '../../packages/telegram/app.json' with { type: 'json' };
import qqBot from '../../packages/qq-bot/app.json' with { type: 'json' };
import local from '../../packages/local-chat/app.json' with { type: 'json' };
import bilibili from '../../packages/bilibili/app.json' with { type: 'json' };
import xhs from '../../packages/xiaohongshu/app.json' with { type: 'json' };
import rss from '../../packages/rss/app.json' with { type: 'json' };
import youtube from '../../packages/youtube/app.json' with { type: 'json' };
import music from '../../packages/music/app.json' with { type: 'json' };
import voice from '../../packages/voice-tts/app.json' with { type: 'json' };
import mcp from '../../packages/mcp-bridge/app.json' with { type: 'json' };
import telegramForm from '../../packages/telegram/account-form.json' with { type: 'json' };
import discordForm from '../../packages/discord/account-form.json' with { type: 'json' };
import scanForm from '../../packages/qq-bot/account-form.json' with { type: 'json' };

export const forms = {
  [telegram.id]: telegramForm,
  [discord.id]: discordForm,
  [qqBot.id]: scanForm,
};

// The browser has these labels, so the overview omits an instance's matching map.
const registered = [discord, telegram, qqBot, local, bilibili, xhs, rss, youtube, music, voice, mcp];
export const bundled = Object.fromEntries(registered.map(app => [app.id, {
  ...app.management,
  // Match the SDK's validated label map without loading any App entrypoint.
  ...(app.contributes?.operations?.length && {
    operations: { ...app.management?.operations, ...Object.fromEntries(
      app.contributes.operations.map(({ id, title }) => [id, title]),
    ) },
  }),
}]));

// A disabled or failed App projects no message, so its plain sends are read
// from their arguments. Never infer a new App's message or reveal a custom
// tool's arguments based on a label or untrusted metadata.
export const plainSends = {
  [local.id]: ['send_message'], [discord.id]: ['createMessage'], [telegram.id]: ['sendMessage'],
  [qqBot.id]: ['sendGroupMessage', 'sendC2CMessage', 'sendChannelMessage', 'sendDirectMessage'],
};
export const localId = local.id;
