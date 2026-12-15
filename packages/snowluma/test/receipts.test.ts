import test from 'node:test';
import assert from 'node:assert/strict';
import { SnowLumaActionError } from '../client.js';

const failure = { status: 'failed' as const, retcode: 100, data: null };
const download = { file: 'https://example.org/sticker.png' };
const image = { message: [{ type: 'image', data: download }] };
const upload = 'highway upload error_code=921 (cmdId=1003 chunk=1024/1024 offset=0 segRetCode=0)';

test('SnowLuma recognizes explicit rejections only on the operation that issued them', () => {
  const cases: [string, string, Record<string, unknown>?][] = [
    ['set_diy_online_status', 'set status fail'],
    ['add_custom_face', 'HTTP download failed: 400', download],
    ['send_custom_face', 'custom face is not in the saved sticker list'],
    ['send_custom_face', upload],
    ['send_custom_face', upload.replace('1003', '1004')],
    ['send_private_msg', upload, image],
    ['send_private_msg', 'send private message rejected: result=16 err=发送失败，请先添加对方为好友'],
    ['set_group_reaction', 'message not found or not a group message'],
    ['set_group_reaction', 'OIDB error 65018 on 0x9082_1: 群消息不存在'],
    ['set_group_reaction', 'OIDB error 65002 on 0x9082_1: 已经设置过该表情'],
    ['set_group_reaction', 'OIDB error 65003 on 0x9082_2: 未设置过该表情'],
    ['set_qzone_public_like', '空友动态缺少 cell_common.union_id，请使用推荐列表或详情返回的完整动态'],
    ['set_qzone_public_like', '空友点赞目标缺少 like_key'],
  ];
  for (const [op, wording, args] of cases) {
    const receipt = { ...failure, wording };
    const err = new SnowLumaActionError(receipt, op, args);
    assert.equal(err.definitelyFailed('other__send_group_msg'), true, op + ' ' + wording);
    assert.equal(err.response, receipt);
    assert.equal(new SnowLumaActionError(receipt, 'send_group_msg', args).definitelyFailed(op), false);
    assert.equal(new SnowLumaActionError({ ...receipt, retcode: 101 }, op, args).definitelyFailed(), false);
  }
});

test('ambiguous SnowLuma failures and partial sends remain unknown', () => {
  const cases: [string, string, Record<string, unknown>?][] = [
    ['modify_custom_face', 'OIDB error 155 on 0x902e_1: transport sendrcv failed'],
    ['add_custom_face', 'fetch failed', download],
    ['add_custom_face', 'HTTP download failed: 400', { file: 'file:///local.png' }],
    ['add_custom_face', 'fetch failed', { file: 'file:///local.png' }],
    ['add_custom_face', 'fetch failed'],
    ['add_custom_face', 'request timed out', download],
    ['set_group_reaction', 'OIDB error 65018 on 0x9082_1: timeout'],
    ['send_private_msg', upload, { message: [...image.message, { type: 'text' }] }],
    ['send_private_msg', upload.replace('offset=0', 'offset=512'), image],
    ['send_custom_face', upload.replace('921', '922')],
    ['send_custom_face', upload + ' (network timeout)'],
  ];
  for (const [op, wording, args] of cases) {
    assert.equal(new SnowLumaActionError({ ...failure, wording }, op, args).definitelyFailed(), false, op + ' ' + wording);
  }
});
