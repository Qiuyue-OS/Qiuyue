import {
  sanitizeToolSchema,
  validateAppCatalog,
  type AppCatalogAction,
  type AppCatalogFile,
  type AppCatalogSource,
  type JsonSchema,
} from '../../src/app-sdk.js';

export const QQ_BOT_API_VERSION = 'qq-bot-openapi-v2';

export const QQ_BOT_CATALOG_SOURCE: AppCatalogSource = {
  name: 'Tencent Official QQ Bot OpenAPI',
  version: QQ_BOT_API_VERSION,
  license: 'MIT',
  url: 'https://bot.q.qq.com/wiki/develop/api-v2/',
};

export interface QqBotOperationSpec {
  readonly name: string;
  readonly category: string;
  readonly method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  readonly path: string;
  readonly readOnly: boolean;
  readonly summary: string;
  readonly pathParams?: readonly string[];
  readonly queryParams?: readonly string[];
  readonly multipartImage?: boolean;
  readonly groupOrC2CMessage?: 'group' | 'c2c';
  readonly guildMessage?: 'channel' | 'dm';
  readonly uploadMedia?: 'group' | 'c2c';
  readonly frequent?: boolean;
  readonly stale?: boolean;
  readonly endsThought?: boolean;
  readonly inputSchema: JsonSchema;
  readonly invariants?: readonly string[];
  readonly returns?: string;
}

const str = (description: string): JsonSchema => ({ type: 'string', description });
const int = (description: string): JsonSchema => ({ type: 'integer', description });
const bool = (description: string): JsonSchema => ({ type: 'boolean', description });
const obj = (description: string): JsonSchema => ({ type: 'object', description });
const arr = (description: string, items: JsonSchema): JsonSchema => ({ type: 'array', description, items });

const MEDIA_REF_DESC = 'Host-resolved media reference (e.g. drawing:<uuid>, voice:<uuid>), inline data:<mime>;base64,... URI, or public HTTP(S) URL.';

const GROUP_C2C_SEND_PROPS: Record<string, JsonSchema> = {
  content: str('Plain text message content (used with msg_type=0 or caption alongside media).'),
  msg_type: int('Message type: 0=text, 2=markdown, 3=ark, 4=embed, 7=rich media (defaults to 7 when media/media_ref is supplied, else 0).'),
  markdown: obj('Markdown message object ({ content? | custom_template_id?, params? }).'),
  keyboard: obj('Optional inline keyboard object ({ id? | content? }).'),
  media: obj('Rich media object ({ file_info }) returned by uploadGroupMedia/uploadC2CMedia (used with msg_type=7).'),
  ark: obj('Ark template message payload (msg_type=3).'),
  embed: obj('Optional embed card payload (msg_type=4).'),
  message_reference: obj('Optional quoted message reference ({ message_id, ignore_get_message_error? }).'),
  event_id: str('Optional platform event_id for event-triggered passive reply.'),
  msg_id: str('Optional incoming message_id for passive reply. Automatically backfilled from the latest unexpired message in the conversation when omitted.'),
  msg_seq: int('Optional reply sequence integer (1..N) for multiple replies referencing the same msg_id. Auto-incremented when omitted.'),
  media_ref: str(`Optional convenience media reference (${MEDIA_REF_DESC}); automatically uploaded to obtain file_info before sending with msg_type=7.`),
  media_file_type: int('Optional file_type when using media_ref: 1=image, 2=video, 3=voice (SILK), 4=file (inferred from MIME type when omitted).'),
};

const GUILD_SEND_PROPS: Record<string, JsonSchema> = {
  content: str('Message text content.'),
  embed: obj('Optional QQ Guild embed object.'),
  ark: obj('Optional QQ Guild ark card object.'),
  message_reference: obj('Optional quoted reply reference ({ message_id, ignore_get_message_error? }).'),
  image: str('Optional public HTTPS image URL.'),
  file_image: str(`Optional image reference (host-resolved media ref such as drawing:<uuid> or inline data:<mime>;base64,... URI) uploaded via multipart/form-data.`),
  msg_id: str('Optional incoming message_id for passive reply. Automatically backfilled from the latest unexpired message when omitted.'),
  event_id: str('Optional platform event_id for passive reply.'),
  markdown: obj('Optional Guild markdown object.'),
};

export const QQ_BOT_OPERATIONS: readonly QqBotOperationSpec[] = [
  // --- QQ Group (API v2) ---
  {
    name: 'sendGroupMessage',
    category: 'group',
    method: 'POST',
    path: '/v2/groups/{group_openid}/messages',
    readOnly: false,
    frequent: true,
    stale: true,
    endsThought: true,
    summary: 'Send a text, markdown, ark, or rich media message to a QQ Group (API v2).',
    pathParams: ['group_openid'],
    groupOrC2CMessage: 'group',
    inputSchema: {
      type: 'object',
      properties: {
        group_openid: str('Target QQ Group openid.'),
        ...GROUP_C2C_SEND_PROPS,
      },
      required: ['group_openid'],
    },
    invariants: ['Side effect: posts a message to the target QQ group. Carry msg_id for passive reply; msg_seq auto-increments per msg_id.'],
    returns: 'Object with id and timestamp of the sent group message.',
  },
  {
    name: 'uploadGroupMedia',
    category: 'group',
    method: 'POST',
    path: '/v2/groups/{group_openid}/files',
    readOnly: false,
    frequent: true,
    summary: 'Upload an image (1), video (2), SILK voice (3), or file (4) to a QQ Group to obtain file_info (or send directly with srv_send_msg=true).',
    pathParams: ['group_openid'],
    uploadMedia: 'group',
    inputSchema: {
      type: 'object',
      properties: {
        group_openid: str('Target QQ Group openid.'),
        file_type: int('Media type: 1=image (png/jpg), 2=video (mp4), 3=voice (silk), 4=file.'),
        url: str('Public HTTP/HTTPS media URL (mutually exclusive with file_data).'),
        file_data: str('Bare base64 file bytes, inline data:<mime>;base64,... URI, or host-resolved media reference (e.g. drawing:<uuid>, voice:<uuid>). Mutually exclusive with url.'),
        file_name: str('Optional file name (used with file_type=4 file uploads).'),
        srv_send_msg: bool('When true, Tencent sends a proactive media message immediately; when false (recommended), returns file_info for sendGroupMessage(msg_type=7).'),
      },
      required: ['group_openid', 'file_type'],
    },
    returns: 'Object containing file_uuid, file_info, ttl, and id (when srv_send_msg=true).',
  },
  {
    name: 'recallGroupMessage',
    category: 'group',
    method: 'DELETE',
    path: '/v2/groups/{group_openid}/messages/{message_id}',
    readOnly: false,
    frequent: true,
    summary: 'Recall (delete) a message previously sent by the bot in a QQ Group.',
    pathParams: ['group_openid', 'message_id'],
    inputSchema: {
      type: 'object',
      properties: {
        group_openid: str('Target QQ Group openid.'),
        message_id: str('Message ID to recall.'),
      },
      required: ['group_openid', 'message_id'],
    },
    returns: 'Empty object or status confirmation.',
  },

  // --- QQ C2C Private Chat (API v2) ---
  {
    name: 'sendC2CMessage',
    category: 'c2c',
    method: 'POST',
    path: '/v2/users/{openid}/messages',
    readOnly: false,
    frequent: true,
    stale: true,
    endsThought: true,
    summary: 'Send a text, markdown, ark, or rich media message to a QQ C2C private chat user (API v2).',
    pathParams: ['openid'],
    groupOrC2CMessage: 'c2c',
    inputSchema: {
      type: 'object',
      properties: {
        openid: str('Target QQ user openid (C2C).'),
        is_wakeup: bool('Optional interactive recall flag for eligible C2C follow-up messages.'),
        ...GROUP_C2C_SEND_PROPS,
      },
      required: ['openid'],
    },
    invariants: ['Side effect: sends a private C2C QQ message. Carry msg_id for passive reply; msg_seq auto-increments per msg_id.'],
    returns: 'Object with id and timestamp of the sent C2C message.',
  },
  {
    name: 'uploadC2CMedia',
    category: 'c2c',
    method: 'POST',
    path: '/v2/users/{openid}/files',
    readOnly: false,
    frequent: true,
    summary: 'Upload an image (1), video (2), SILK voice (3), or file (4) to a QQ C2C chat to obtain file_info.',
    pathParams: ['openid'],
    uploadMedia: 'c2c',
    inputSchema: {
      type: 'object',
      properties: {
        openid: str('Target QQ user openid (C2C).'),
        file_type: int('Media type: 1=image (png/jpg), 2=video (mp4), 3=voice (silk), 4=file.'),
        url: str('Public HTTP/HTTPS media URL (mutually exclusive with file_data).'),
        file_data: str('Bare base64 file bytes, inline data:<mime>;base64,... URI, or host-resolved media reference (e.g. drawing:<uuid>, voice:<uuid>). Mutually exclusive with url.'),
        file_name: str('Optional file name (used with file_type=4 file uploads).'),
        srv_send_msg: bool('When true, Tencent sends a proactive media message immediately; when false (recommended), returns file_info for sendC2CMessage(msg_type=7).'),
      },
      required: ['openid', 'file_type'],
    },
    returns: 'Object containing file_uuid, file_info, ttl, and id (when srv_send_msg=true).',
  },
  {
    name: 'recallC2CMessage',
    category: 'c2c',
    method: 'DELETE',
    path: '/v2/users/{openid}/messages/{message_id}',
    readOnly: false,
    frequent: true,
    summary: 'Recall (delete) a message previously sent by the bot in a QQ C2C private chat.',
    pathParams: ['openid', 'message_id'],
    inputSchema: {
      type: 'object',
      properties: {
        openid: str('Target QQ user openid (C2C).'),
        message_id: str('Message ID to recall.'),
      },
      required: ['openid', 'message_id'],
    },
    returns: 'Empty object or status confirmation.',
  },

  // --- QQ Guild Messages & DMs ---
  {
    name: 'sendChannelMessage',
    category: 'guild-messages',
    method: 'POST',
    path: '/channels/{channel_id}/messages',
    readOnly: false,
    frequent: true,
    stale: true,
    endsThought: true,
    multipartImage: true,
    guildMessage: 'channel',
    summary: 'Send a message (with optional image URL, multipart local file_image, embed, ark, or markdown) to a QQ Guild channel.',
    pathParams: ['channel_id'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('Target QQ Guild sub-channel ID.'),
        ...GUILD_SEND_PROPS,
      },
      required: ['channel_id'],
    },
    invariants: ['Side effect: posts a message to the target QQ Guild channel.'],
    returns: 'Created Guild Message object.',
  },
  {
    name: 'getChannelMessage',
    category: 'guild-messages',
    method: 'GET',
    path: '/channels/{channel_id}/messages/{message_id}',
    readOnly: true,
    frequent: true,
    summary: 'Fetch a single QQ Guild channel message by ID.',
    pathParams: ['channel_id', 'message_id'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('QQ Guild sub-channel ID.'),
        message_id: str('Message ID.'),
      },
      required: ['channel_id', 'message_id'],
    },
    returns: 'Guild Message object.',
  },
  {
    name: 'recallChannelMessage',
    category: 'guild-messages',
    method: 'DELETE',
    path: '/channels/{channel_id}/messages/{message_id}',
    readOnly: false,
    frequent: true,
    summary: 'Recall (delete) a message in a QQ Guild channel.',
    pathParams: ['channel_id', 'message_id'],
    queryParams: ['hidetip'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('QQ Guild sub-channel ID.'),
        message_id: str('Message ID to delete.'),
        hidetip: bool('Optional: hide the small gray recall tip when supported.'),
      },
      required: ['channel_id', 'message_id'],
    },
    returns: 'Status confirmation.',
  },
  {
    name: 'createDirectMessageSession',
    category: 'guild-dms',
    method: 'POST',
    path: '/users/@me/dms',
    readOnly: false,
    summary: 'Create a QQ Guild direct message session (DMS) with a guild member to obtain a DM guild_id.',
    inputSchema: {
      type: 'object',
      properties: {
        recipient_id: str('Target guild user ID.'),
        source_guild_id: str('Source QQ Guild ID shared with the recipient.'),
      },
      required: ['recipient_id', 'source_guild_id'],
    },
    returns: 'DMS object with guild_id, channel_id, and create_time.',
  },
  {
    name: 'sendDirectMessage',
    category: 'guild-dms',
    method: 'POST',
    path: '/dms/{guild_id}/messages',
    readOnly: false,
    frequent: true,
    stale: true,
    endsThought: true,
    multipartImage: true,
    guildMessage: 'dm',
    summary: 'Send a QQ Guild direct message (DMS) using the DM session guild_id.',
    pathParams: ['guild_id'],
    inputSchema: {
      type: 'object',
      properties: {
        guild_id: str('QQ Guild DM session guild_id (from DIRECT_MESSAGE_CREATE or createDirectMessageSession).'),
        ...GUILD_SEND_PROPS,
      },
      required: ['guild_id'],
    },
    invariants: ['Side effect: sends a QQ Guild direct message.'],
    returns: 'Created Guild DM Message object.',
  },
  {
    name: 'recallDirectMessage',
    category: 'guild-dms',
    method: 'DELETE',
    path: '/dms/{guild_id}/messages/{message_id}',
    readOnly: false,
    frequent: true,
    summary: 'Recall (delete) a QQ Guild direct message.',
    pathParams: ['guild_id', 'message_id'],
    queryParams: ['hidetip'],
    inputSchema: {
      type: 'object',
      properties: {
        guild_id: str('QQ Guild DM session guild_id.'),
        message_id: str('Message ID to delete.'),
        hidetip: bool('Optional: hide the recall tip.'),
      },
      required: ['guild_id', 'message_id'],
    },
    returns: 'Status confirmation.',
  },

  // --- Reactions (Guild) ---
  {
    name: 'createReaction',
    category: 'reactions',
    method: 'PUT',
    path: '/channels/{channel_id}/messages/{message_id}/reactions/{type}/{id}',
    readOnly: false,
    frequent: true,
    endsThought: true,
    summary: 'Add an emoji reaction to a QQ Guild channel message (type 1=system emoji, 2=Unicode emoji).',
    pathParams: ['channel_id', 'message_id', 'type', 'id'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('QQ Guild sub-channel ID.'),
        message_id: str('Target message ID.'),
        type: str('Emoji type ("1" for QQ system emoji, "2" for Unicode emoji).'),
        id: str('Emoji ID (e.g. "4" for system emoji or Unicode code point).'),
      },
      required: ['channel_id', 'message_id', 'type', 'id'],
    },
    returns: 'Status confirmation.',
  },
  {
    name: 'deleteReaction',
    category: 'reactions',
    method: 'DELETE',
    path: '/channels/{channel_id}/messages/{message_id}/reactions/{type}/{id}',
    readOnly: false,
    frequent: true,
    summary: 'Remove the bot\'s emoji reaction from a QQ Guild channel message.',
    pathParams: ['channel_id', 'message_id', 'type', 'id'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('QQ Guild sub-channel ID.'),
        message_id: str('Target message ID.'),
        type: str('Emoji type ("1" or "2").'),
        id: str('Emoji ID.'),
      },
      required: ['channel_id', 'message_id', 'type', 'id'],
    },
    returns: 'Status confirmation.',
  },
  {
    name: 'getReactionUsers',
    category: 'reactions',
    method: 'GET',
    path: '/channels/{channel_id}/messages/{message_id}/reactions/{type}/{id}',
    readOnly: true,
    summary: 'List users who reacted to a QQ Guild channel message with a specific emoji.',
    pathParams: ['channel_id', 'message_id', 'type', 'id'],
    queryParams: ['cookie', 'limit'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('QQ Guild sub-channel ID.'),
        message_id: str('Target message ID.'),
        type: str('Emoji type ("1" or "2").'),
        id: str('Emoji ID.'),
        cookie: str('Pagination cookie from previous call.'),
        limit: int('Max users to return (1-50).'),
      },
      required: ['channel_id', 'message_id', 'type', 'id'],
    },
    returns: 'Object containing users array, cookie, and is_end.',
  },

  // --- Bot & Guild Discovery ---
  {
    name: 'getMe',
    category: 'bot',
    method: 'GET',
    path: '/users/@me',
    readOnly: true,
    frequent: true,
    summary: 'Get the authenticated QQ Bot user profile.',
    inputSchema: { type: 'object', properties: {} },
    returns: 'Bot User object (id, username, avatar).',
  },
  {
    name: 'getGuilds',
    category: 'guilds',
    method: 'GET',
    path: '/users/@me/guilds',
    readOnly: true,
    frequent: true,
    summary: 'List QQ Guilds the bot has joined.',
    queryParams: ['before', 'after', 'limit'],
    inputSchema: {
      type: 'object',
      properties: {
        before: str('Get guilds before this guild ID.'),
        after: str('Get guilds after this guild ID.'),
        limit: int('Maximum guilds to return (1-100).'),
      },
    },
    returns: 'Array of Guild objects.',
  },
  {
    name: 'getGuild',
    category: 'guilds',
    method: 'GET',
    path: '/guilds/{guild_id}',
    readOnly: true,
    summary: 'Get details for a specific QQ Guild.',
    pathParams: ['guild_id'],
    inputSchema: {
      type: 'object',
      properties: { guild_id: str('QQ Guild ID.') },
      required: ['guild_id'],
    },
    returns: 'Guild object.',
  },
  {
    name: 'getChannels',
    category: 'channels',
    method: 'GET',
    path: '/guilds/{guild_id}/channels',
    readOnly: true,
    frequent: true,
    summary: 'List sub-channels in a QQ Guild.',
    pathParams: ['guild_id'],
    inputSchema: {
      type: 'object',
      properties: { guild_id: str('QQ Guild ID.') },
      required: ['guild_id'],
    },
    returns: 'Array of Channel objects.',
  },
  {
    name: 'getChannel',
    category: 'channels',
    method: 'GET',
    path: '/channels/{channel_id}',
    readOnly: true,
    summary: 'Get details of a QQ Guild sub-channel.',
    pathParams: ['channel_id'],
    inputSchema: {
      type: 'object',
      properties: { channel_id: str('Sub-channel ID.') },
      required: ['channel_id'],
    },
    returns: 'Channel object.',
  },
  {
    name: 'createChannel',
    category: 'channels',
    method: 'POST',
    path: '/guilds/{guild_id}/channels',
    readOnly: false,
    summary: 'Create a sub-channel in a QQ Guild.',
    pathParams: ['guild_id'],
    inputSchema: {
      type: 'object',
      properties: {
        guild_id: str('QQ Guild ID.'),
        name: str('Sub-channel name.'),
        type: int('Channel type (0=text, 2=voice, 4=category, 10005=live, 10006=app, 10007=forum).'),
        sub_type: int('Sub-type (0=chat, 1=announcement, 2=guide, 3=game).'),
        position: int('Display sort position.'),
        parent_id: str('Parent category channel ID.'),
        private_type: int('Visibility (0=public, 1=admin only, 2=selected members/roles).'),
        speak_permission: int('Speak permission (1=everyone, 2=admin/selected).'),
      },
      required: ['guild_id', 'name', 'type', 'sub_type'],
    },
    returns: 'Created Channel object.',
  },
  {
    name: 'updateChannel',
    category: 'channels',
    method: 'PATCH',
    path: '/channels/{channel_id}',
    readOnly: false,
    summary: 'Update a QQ Guild sub-channel.',
    pathParams: ['channel_id'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('Sub-channel ID.'),
        name: str('New sub-channel name.'),
        position: int('Display sort position.'),
        parent_id: str('Parent category ID.'),
        private_type: int('Visibility setting.'),
        speak_permission: int('Speak permission.'),
      },
      required: ['channel_id'],
    },
    returns: 'Updated Channel object.',
  },
  {
    name: 'deleteChannel',
    category: 'channels',
    method: 'DELETE',
    path: '/channels/{channel_id}',
    readOnly: false,
    summary: 'Delete a QQ Guild sub-channel.',
    pathParams: ['channel_id'],
    inputSchema: {
      type: 'object',
      properties: { channel_id: str('Sub-channel ID.') },
      required: ['channel_id'],
    },
    returns: 'Status confirmation.',
  },

  // --- Members & Roles ---
  {
    name: 'getGuildMembers',
    category: 'members',
    method: 'GET',
    path: '/guilds/{guild_id}/members',
    readOnly: true,
    summary: 'List members of a QQ Guild.',
    pathParams: ['guild_id'],
    queryParams: ['after', 'limit'],
    inputSchema: {
      type: 'object',
      properties: {
        guild_id: str('QQ Guild ID.'),
        after: str('Pagination cursor (user ID).'),
        limit: int('Max members to return (1-400).'),
      },
      required: ['guild_id'],
    },
    returns: 'Array of Guild Member objects.',
  },
  {
    name: 'getGuildMember',
    category: 'members',
    method: 'GET',
    path: '/guilds/{guild_id}/members/{user_id}',
    readOnly: true,
    summary: 'Get a specific member of a QQ Guild.',
    pathParams: ['guild_id', 'user_id'],
    inputSchema: {
      type: 'object',
      properties: {
        guild_id: str('QQ Guild ID.'),
        user_id: str('Guild user ID.'),
      },
      required: ['guild_id', 'user_id'],
    },
    returns: 'Guild Member object.',
  },
  {
    name: 'deleteGuildMember',
    category: 'members',
    method: 'DELETE',
    path: '/guilds/{guild_id}/members/{user_id}',
    readOnly: false,
    summary: 'Remove (kick) a member from a QQ Guild.',
    pathParams: ['guild_id', 'user_id'],
    inputSchema: {
      type: 'object',
      properties: {
        guild_id: str('QQ Guild ID.'),
        user_id: str('Guild user ID.'),
        add_blacklist: bool('Whether to also blocklist the user.'),
        delete_history_msg_days: int('Delete recent message history days (-1, 0, 3, 7, 15, 30).'),
      },
      required: ['guild_id', 'user_id'],
    },
    returns: 'Status confirmation.',
  },
  {
    name: 'getGuildRoles',
    category: 'roles',
    method: 'GET',
    path: '/guilds/{guild_id}/roles',
    readOnly: true,
    summary: 'List identity roles in a QQ Guild.',
    pathParams: ['guild_id'],
    inputSchema: {
      type: 'object',
      properties: { guild_id: str('QQ Guild ID.') },
      required: ['guild_id'],
    },
    returns: 'Object containing guild_id, roles array, and role_num_limit.',
  },
  {
    name: 'createGuildRole',
    category: 'roles',
    method: 'POST',
    path: '/guilds/{guild_id}/roles',
    readOnly: false,
    summary: 'Create a role in a QQ Guild.',
    pathParams: ['guild_id'],
    inputSchema: {
      type: 'object',
      properties: {
        guild_id: str('QQ Guild ID.'),
        name: str('Role name.'),
        color: int('ARGB hex color integer.'),
        hoist: int('Whether to display separately in member list (0 or 1).'),
      },
      required: ['guild_id', 'name'],
    },
    returns: 'Created Role response.',
  },
  {
    name: 'updateGuildRole',
    category: 'roles',
    method: 'PATCH',
    path: '/guilds/{guild_id}/roles/{role_id}',
    readOnly: false,
    summary: 'Update a role in a QQ Guild.',
    pathParams: ['guild_id', 'role_id'],
    inputSchema: {
      type: 'object',
      properties: {
        guild_id: str('QQ Guild ID.'),
        role_id: str('Role ID.'),
        name: str('New role name.'),
        color: int('ARGB color integer.'),
        hoist: int('Display separately (0 or 1).'),
      },
      required: ['guild_id', 'role_id'],
    },
    returns: 'Updated Role response.',
  },
  {
    name: 'deleteGuildRole',
    category: 'roles',
    method: 'DELETE',
    path: '/guilds/{guild_id}/roles/{role_id}',
    readOnly: false,
    summary: 'Delete a role from a QQ Guild.',
    pathParams: ['guild_id', 'role_id'],
    inputSchema: {
      type: 'object',
      properties: {
        guild_id: str('QQ Guild ID.'),
        role_id: str('Role ID.'),
      },
      required: ['guild_id', 'role_id'],
    },
    returns: 'Status confirmation.',
  },
  {
    name: 'addGuildRoleMember',
    category: 'roles',
    method: 'PUT',
    path: '/guilds/{guild_id}/members/{user_id}/roles/{role_id}',
    readOnly: false,
    summary: 'Assign a guild role to a member.',
    pathParams: ['guild_id', 'user_id', 'role_id'],
    inputSchema: {
      type: 'object',
      properties: {
        guild_id: str('QQ Guild ID.'),
        user_id: str('Guild user ID.'),
        role_id: str('Role ID.'),
        channel: obj('Optional { id } when assigning sub-channel admin role (role_id="5").'),
      },
      required: ['guild_id', 'user_id', 'role_id'],
    },
    returns: 'Status confirmation.',
  },
  {
    name: 'removeGuildRoleMember',
    category: 'roles',
    method: 'DELETE',
    path: '/guilds/{guild_id}/members/{user_id}/roles/{role_id}',
    readOnly: false,
    summary: 'Remove a guild role from a member.',
    pathParams: ['guild_id', 'user_id', 'role_id'],
    inputSchema: {
      type: 'object',
      properties: {
        guild_id: str('QQ Guild ID.'),
        user_id: str('Guild user ID.'),
        role_id: str('Role ID.'),
        channel: obj('Optional { id } when removing sub-channel admin role.'),
      },
      required: ['guild_id', 'user_id', 'role_id'],
    },
    returns: 'Status confirmation.',
  },
  {
    name: 'getGuildRoleMembers',
    category: 'roles',
    method: 'GET',
    path: '/guilds/{guild_id}/roles/{role_id}/members',
    readOnly: true,
    summary: 'List members holding a specific role in a QQ Guild.',
    pathParams: ['guild_id', 'role_id'],
    queryParams: ['start_index', 'limit'],
    inputSchema: {
      type: 'object',
      properties: {
        guild_id: str('QQ Guild ID.'),
        role_id: str('Role ID.'),
        start_index: str('Pagination cursor.'),
        limit: int('Max results (1-400).'),
      },
      required: ['guild_id', 'role_id'],
    },
    returns: 'Object with data array and next cursor.',
  },

  // --- Moderation, Pins, Announcements, Schedules, Threads, Permissions, Audio ---
  {
    name: 'muteGuild',
    category: 'moderation',
    method: 'PATCH',
    path: '/guilds/{guild_id}/mute',
    readOnly: false,
    summary: 'Mute or unmute all members in a QQ Guild.',
    pathParams: ['guild_id'],
    inputSchema: {
      type: 'object',
      properties: {
        guild_id: str('QQ Guild ID.'),
        mute_end_timestamp: str('Unix timestamp in seconds until mute ends ("0" to unmute).'),
        mute_seconds: str('Mute duration in seconds ("0" to unmute).'),
      },
      required: ['guild_id'],
    },
    returns: 'Status confirmation.',
  },
  {
    name: 'muteGuildMember',
    category: 'moderation',
    method: 'PATCH',
    path: '/guilds/{guild_id}/members/{user_id}/mute',
    readOnly: false,
    summary: 'Mute or unmute a specific member in a QQ Guild.',
    pathParams: ['guild_id', 'user_id'],
    inputSchema: {
      type: 'object',
      properties: {
        guild_id: str('QQ Guild ID.'),
        user_id: str('Guild user ID.'),
        mute_end_timestamp: str('Unix timestamp in seconds ("0" to unmute).'),
        mute_seconds: str('Mute duration in seconds ("0" to unmute).'),
      },
      required: ['guild_id', 'user_id'],
    },
    returns: 'Status confirmation.',
  },
  {
    name: 'getPins',
    category: 'pins',
    method: 'GET',
    path: '/channels/{channel_id}/pins',
    readOnly: true,
    summary: 'Get pinned message IDs in a QQ Guild sub-channel.',
    pathParams: ['channel_id'],
    inputSchema: {
      type: 'object',
      properties: { channel_id: str('Sub-channel ID.') },
      required: ['channel_id'],
    },
    returns: 'PinsMessage object with guild_id, channel_id, message_ids.',
  },
  {
    name: 'pinMessage',
    category: 'pins',
    method: 'PUT',
    path: '/channels/{channel_id}/pins/{message_id}',
    readOnly: false,
    summary: 'Pin a message in a QQ Guild sub-channel.',
    pathParams: ['channel_id', 'message_id'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('Sub-channel ID.'),
        message_id: str('Message ID.'),
      },
      required: ['channel_id', 'message_id'],
    },
    returns: 'Updated PinsMessage object.',
  },
  {
    name: 'unpinMessage',
    category: 'pins',
    method: 'DELETE',
    path: '/channels/{channel_id}/pins/{message_id}',
    readOnly: false,
    summary: 'Unpin a message (or pass message_id="all" to clear all pins) in a QQ Guild sub-channel.',
    pathParams: ['channel_id', 'message_id'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('Sub-channel ID.'),
        message_id: str('Message ID or "all".'),
      },
      required: ['channel_id', 'message_id'],
    },
    returns: 'Status confirmation.',
  },
  {
    name: 'createGuildAnnounce',
    category: 'announcements',
    method: 'POST',
    path: '/guilds/{guild_id}/announces',
    readOnly: false,
    summary: 'Create a QQ Guild announcement or recommended channel banner.',
    pathParams: ['guild_id'],
    inputSchema: {
      type: 'object',
      properties: {
        guild_id: str('QQ Guild ID.'),
        message_id: str('Message ID to announce.'),
        channel_id: str('Source sub-channel ID.'),
        announces_type: int('Announcement type (0=member announce, 1=welcome).'),
        recommend_channels: arr('Recommended channels ({ channel_id, introduce }).', obj('RecommendChannel item.')),
      },
      required: ['guild_id'],
    },
    returns: 'Announces object.',
  },
  {
    name: 'deleteGuildAnnounce',
    category: 'announcements',
    method: 'DELETE',
    path: '/guilds/{guild_id}/announces/{message_id}',
    readOnly: false,
    summary: 'Delete a QQ Guild announcement.',
    pathParams: ['guild_id', 'message_id'],
    inputSchema: {
      type: 'object',
      properties: {
        guild_id: str('QQ Guild ID.'),
        message_id: str('Announced message ID or "all".'),
      },
      required: ['guild_id', 'message_id'],
    },
    returns: 'Status confirmation.',
  },
  {
    name: 'getSchedules',
    category: 'schedules',
    method: 'GET',
    path: '/channels/{channel_id}/schedules',
    readOnly: true,
    summary: 'List schedules in a QQ Guild schedule sub-channel.',
    pathParams: ['channel_id'],
    queryParams: ['since'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('Schedule sub-channel ID.'),
        since: str('Optional millisecond timestamp filter.'),
      },
      required: ['channel_id'],
    },
    returns: 'Array of Schedule objects.',
  },
  {
    name: 'getSchedule',
    category: 'schedules',
    method: 'GET',
    path: '/channels/{channel_id}/schedules/{schedule_id}',
    readOnly: true,
    summary: 'Get a single schedule entry in a QQ Guild sub-channel.',
    pathParams: ['channel_id', 'schedule_id'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('Schedule sub-channel ID.'),
        schedule_id: str('Schedule ID.'),
      },
      required: ['channel_id', 'schedule_id'],
    },
    returns: 'Schedule object.',
  },
  {
    name: 'createSchedule',
    category: 'schedules',
    method: 'POST',
    path: '/channels/{channel_id}/schedules',
    readOnly: false,
    summary: 'Create a schedule in a QQ Guild schedule sub-channel.',
    pathParams: ['channel_id'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('Schedule sub-channel ID.'),
        schedule: obj('Schedule payload ({ name, description?, start_timestamp, end_timestamp, jump_channel_id?, remind_type }).'),
      },
      required: ['channel_id', 'schedule'],
    },
    returns: 'Created Schedule object.',
  },
  {
    name: 'updateSchedule',
    category: 'schedules',
    method: 'PATCH',
    path: '/channels/{channel_id}/schedules/{schedule_id}',
    readOnly: false,
    summary: 'Update an existing QQ Guild schedule.',
    pathParams: ['channel_id', 'schedule_id'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('Schedule sub-channel ID.'),
        schedule_id: str('Schedule ID.'),
        schedule: obj('Updated schedule payload.'),
      },
      required: ['channel_id', 'schedule_id', 'schedule'],
    },
    returns: 'Updated Schedule object.',
  },
  {
    name: 'deleteSchedule',
    category: 'schedules',
    method: 'DELETE',
    path: '/channels/{channel_id}/schedules/{schedule_id}',
    readOnly: false,
    summary: 'Delete a schedule in a QQ Guild sub-channel.',
    pathParams: ['channel_id', 'schedule_id'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('Schedule sub-channel ID.'),
        schedule_id: str('Schedule ID.'),
      },
      required: ['channel_id', 'schedule_id'],
    },
    returns: 'Status confirmation.',
  },
  {
    name: 'getThreads',
    category: 'forum',
    method: 'GET',
    path: '/channels/{channel_id}/threads',
    readOnly: true,
    summary: 'List forum threads in a QQ Guild forum sub-channel.',
    pathParams: ['channel_id'],
    inputSchema: {
      type: 'object',
      properties: { channel_id: str('Forum sub-channel ID.') },
      required: ['channel_id'],
    },
    returns: 'Object with threads array and is_finish flag.',
  },
  {
    name: 'getThread',
    category: 'forum',
    method: 'GET',
    path: '/channels/{channel_id}/threads/{thread_id}',
    readOnly: true,
    summary: 'Get details of a forum thread in a QQ Guild forum sub-channel.',
    pathParams: ['channel_id', 'thread_id'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('Forum sub-channel ID.'),
        thread_id: str('Thread ID.'),
      },
      required: ['channel_id', 'thread_id'],
    },
    returns: 'Thread detail object.',
  },
  {
    name: 'createThread',
    category: 'forum',
    method: 'PUT',
    path: '/channels/{channel_id}/threads',
    readOnly: false,
    summary: 'Publish a new thread in a QQ Guild forum sub-channel.',
    pathParams: ['channel_id'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('Forum sub-channel ID.'),
        title: str('Thread title.'),
        content: str('Thread body content.'),
        format: int('Content format: 1=plain text, 2=HTML, 3=Markdown, 4=JSON.'),
      },
      required: ['channel_id', 'title', 'content', 'format'],
    },
    returns: 'Object with task_id and create_time.',
  },
  {
    name: 'deleteThread',
    category: 'forum',
    method: 'DELETE',
    path: '/channels/{channel_id}/threads/{thread_id}',
    readOnly: false,
    summary: 'Delete a forum thread in a QQ Guild forum sub-channel.',
    pathParams: ['channel_id', 'thread_id'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('Forum sub-channel ID.'),
        thread_id: str('Thread ID.'),
      },
      required: ['channel_id', 'thread_id'],
    },
    returns: 'Status confirmation.',
  },
  {
    name: 'getChannelPermissions',
    category: 'permissions',
    method: 'GET',
    path: '/channels/{channel_id}/members/{user_id}/permissions',
    readOnly: true,
    summary: 'Get a member\'s permission bitmask for a QQ Guild sub-channel.',
    pathParams: ['channel_id', 'user_id'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('Sub-channel ID.'),
        user_id: str('Guild user ID.'),
      },
      required: ['channel_id', 'user_id'],
    },
    returns: 'ChannelPermissions object.',
  },
  {
    name: 'updateChannelPermissions',
    category: 'permissions',
    method: 'PUT',
    path: '/channels/{channel_id}/members/{user_id}/permissions',
    readOnly: false,
    summary: 'Update a member\'s permissions in a QQ Guild sub-channel.',
    pathParams: ['channel_id', 'user_id'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('Sub-channel ID.'),
        user_id: str('Guild user ID.'),
        add: str('Hex/decimal permission bits to grant.'),
        remove: str('Hex/decimal permission bits to revoke.'),
      },
      required: ['channel_id', 'user_id'],
    },
    returns: 'Status confirmation.',
  },
  {
    name: 'getChannelRolePermissions',
    category: 'permissions',
    method: 'GET',
    path: '/channels/{channel_id}/roles/{role_id}/permissions',
    readOnly: true,
    summary: 'Get a role\'s permission bitmask for a QQ Guild sub-channel.',
    pathParams: ['channel_id', 'role_id'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('Sub-channel ID.'),
        role_id: str('Role ID.'),
      },
      required: ['channel_id', 'role_id'],
    },
    returns: 'ChannelPermissions object.',
  },
  {
    name: 'updateChannelRolePermissions',
    category: 'permissions',
    method: 'PUT',
    path: '/channels/{channel_id}/roles/{role_id}/permissions',
    readOnly: false,
    summary: 'Update a role\'s permissions in a QQ Guild sub-channel.',
    pathParams: ['channel_id', 'role_id'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('Sub-channel ID.'),
        role_id: str('Role ID.'),
        add: str('Permission bits to grant.'),
        remove: str('Permission bits to revoke.'),
      },
      required: ['channel_id', 'role_id'],
    },
    returns: 'Status confirmation.',
  },
  {
    name: 'controlAudio',
    category: 'audio',
    method: 'POST',
    path: '/channels/{channel_id}/audio',
    readOnly: false,
    summary: 'Control audio playback in a QQ Guild voice sub-channel.',
    pathParams: ['channel_id'],
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: str('Voice sub-channel ID.'),
        audio_url: str('Audio resource URL.'),
        text: str('Status text.'),
        status: int('Playback status: 0=START, 1=PAUSE, 2=RESUME, 3=STOP.'),
      },
      required: ['channel_id', 'status'],
    },
    returns: 'Status confirmation.',
  },
  {
    name: 'joinMic',
    category: 'audio',
    method: 'PUT',
    path: '/channels/{channel_id}/mic',
    readOnly: false,
    summary: 'Put the bot on-mic in a QQ Guild voice sub-channel.',
    pathParams: ['channel_id'],
    inputSchema: {
      type: 'object',
      properties: { channel_id: str('Voice sub-channel ID.') },
      required: ['channel_id'],
    },
    returns: 'Status confirmation.',
  },
  {
    name: 'leaveMic',
    category: 'audio',
    method: 'DELETE',
    path: '/channels/{channel_id}/mic',
    readOnly: false,
    summary: 'Take the bot off-mic in a QQ Guild voice sub-channel.',
    pathParams: ['channel_id'],
    inputSchema: {
      type: 'object',
      properties: { channel_id: str('Voice sub-channel ID.') },
      required: ['channel_id'],
    },
    returns: 'Status confirmation.',
  },
  {
    name: 'getOnlineNums',
    category: 'audio',
    method: 'GET',
    path: '/channels/{channel_id}/online_nums',
    readOnly: true,
    summary: 'Get online member count in a QQ Guild voice/live sub-channel.',
    pathParams: ['channel_id'],
    inputSchema: {
      type: 'object',
      properties: { channel_id: str('Voice/live sub-channel ID.') },
      required: ['channel_id'],
    },
    returns: 'Object with online_nums count.',
  },
  {
    name: 'ackInteraction',
    category: 'interactions',
    method: 'PUT',
    path: '/interactions/{interaction_id}',
    readOnly: false,
    summary: 'Acknowledge a QQ Bot button/interaction callback event.',
    pathParams: ['interaction_id'],
    inputSchema: {
      type: 'object',
      properties: {
        interaction_id: str('Interaction event ID.'),
        code: int('Result code (0=success, 1=failed, 2=frequent, 3=duplicate, 4=not admin, 5=unsupported).'),
      },
      required: ['interaction_id', 'code'],
    },
    returns: 'Status confirmation.',
  },
  {
    name: 'getGateway',
    category: 'gateway',
    method: 'GET',
    path: '/gateway',
    readOnly: true,
    summary: 'Retrieve the official QQ Bot WebSocket Gateway URL.',
    inputSchema: { type: 'object', properties: {} },
    returns: 'Object with url.',
  },
  {
    name: 'getGatewayBot',
    category: 'gateway',
    method: 'GET',
    path: '/gateway/bot',
    readOnly: true,
    summary: 'Retrieve the sharded QQ Bot WebSocket Gateway URL and session start limits.',
    inputSchema: { type: 'object', properties: {} },
    returns: 'Object with url, shards, and session_start_limit.',
  },
];

export const QQ_BOT_OPERATION_MAP: ReadonlyMap<string, QqBotOperationSpec> = new Map(
  QQ_BOT_OPERATIONS.map(spec => [spec.name, spec]),
);

export const QQ_BOT_FREQUENT_OPERATIONS: readonly string[] = QQ_BOT_OPERATIONS
  .filter(spec => spec.frequent)
  .map(spec => spec.name);

export const QQ_BOT_STALE_ACTIONS: readonly string[] = QQ_BOT_OPERATIONS
  .filter(spec => spec.stale)
  .map(spec => spec.name);

export const QQ_BOT_ENDS_THOUGHT_ACTIONS: readonly string[] = QQ_BOT_OPERATIONS
  .filter(spec => spec.endsThought)
  .map(spec => spec.name);

export function qqBotCatalogActions(): AppCatalogAction[] {
  return QQ_BOT_OPERATIONS.map(spec => ({
    name: spec.name,
    category: spec.category,
    summary: spec.summary,
    readOnly: spec.readOnly,
    inputSchema: sanitizeToolSchema(spec.inputSchema),
    ...(spec.invariants?.length ? { invariants: [...spec.invariants] } : {}),
    ...(spec.returns ? { returns: spec.returns } : {}),
  }));
}

let cachedCatalog: AppCatalogFile | undefined;

/** The static catalog (ADR-0020). `packages/build.mjs` writes the default export into the built App as `catalog.json`. */
export function loadQqBotStaticCatalog(): AppCatalogFile {
  // The JSON round trip gives what `catalog.json` holds: no `undefined` members and no schema object shared by operations.
  cachedCatalog ??= validateAppCatalog(JSON.parse(JSON.stringify({
    source: QQ_BOT_CATALOG_SOURCE,
    frequent: QQ_BOT_FREQUENT_OPERATIONS,
    actions: qqBotCatalogActions(),
  })), 'qq-bot/catalog.json');
  return cachedCatalog;
}

export default loadQqBotStaticCatalog;
