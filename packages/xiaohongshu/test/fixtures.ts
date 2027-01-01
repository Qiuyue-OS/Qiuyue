import { json } from '../../online-reading/test/fixtures.js';

export const note = '64f1a2b3c4d5e6f7a8b9c0d1';

// As the service gave them in November 2026: keyed by codec under names it changes, the fragmented files silent.
const xhsVideo = { capa: { duration: 77 }, media: { video: { duration: 77 }, stream: {
  EF4: [{ format: 'mp4', videoCodec: 'EF4', audioCodec: 'aac', size: 21_833_628, duration: 77_368, masterUrl: 'https://sns-video-qc.xhscdn.com/stream/h264.mp4?sign=a&t=1', backupUrls: ['https://sns-bak-v6.xhscdn.com/stream/h264.mp4'] }],
  EF5: [
    { format: 'fmp4', videoCodec: 'EF5', audioCodec: '', size: 5_000_000, duration: 77_366, masterUrl: 'https://sns-video-qc.xhscdn.com/stream/silent.mp4?sign=b&t=1', backupUrls: [] },
    { format: 'mp4', videoCodec: 'EF5', audioCodec: 'aac', size: 8_822_936, duration: 77_368, masterUrl: 'https://sns-video-qc.xhscdn.com/stream/hevc.mp4?sign=c&t=1', backupUrls: ['https://sns-bak-v6.xhscdn.com/stream/hevc.mp4'] },
  ],
} }, subtitles: { 'en-US': [{ url: 'https://sns-subtitle-s1.xhscdn.com/en.srt' }], 'zh-CN': [{ url: 'https://sns-subtitle-s1.xhscdn.com/zh.srt?sign=d' }] } };

export function xhsTransport() {
  const state = { loggedIn: true, failedDetail: false, differentNote: false, favorite: false, loseFavoriteResponse: false, images: ['https://sns-webpic-qc.xhscdn.com/cloud.jpg'],
    liked: false, loseLikeResponse: false, failLikeConfirmation: false, invalidLikeState: false, wrongLikeReceipt: false,
    video: false, subtitleFailure: false,
    shortLinkMode: 'ok' as 'ok' | 'multihop' | 'evil' | 'private' | 'loop' | 'too-many' | 'non-note' | 'no-location' };
  const requests: { url: URL; init?: RequestInit }[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input)); requests.push({ url, init });
    if (url.hostname === 'xhslink.com' || (url.hostname === 'www.xiaohongshu.com' && url.pathname.startsWith('/redirect'))) {
      if (state.shortLinkMode === 'evil') return new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } });
      if (state.shortLinkMode === 'private') return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:18060/api/v1/login/status' } });
      if (state.shortLinkMode === 'loop') return new Response(null, { status: 302, headers: { location: url.href } });
      if (state.shortLinkMode === 'too-many') return new Response(null, { status: 302, headers: { location: `https://xhslink.com/hop/${requests.length}` } });
      if (state.shortLinkMode === 'non-note') return new Response(null, { status: 302, headers: { location: 'https://www.xiaohongshu.com/user/profile/12345' } });
      if (state.shortLinkMode === 'no-location') return new Response('<html>not a redirect</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
      if (state.shortLinkMode === 'multihop' && url.pathname === '/a/abc') {
        return new Response(null, { status: 302, headers: { location: 'https://xhslink.com/o/step2' } });
      }
      return new Response(null, { status: 302, headers: { location: `https://www.xiaohongshu.com/discovery/item/${note}?xsec_token=short-link-token&xsec_source=app_share` } });
    }
    if (url.hostname === 'www.xiaohongshu.com' && url.pathname.startsWith('/user/')) {
      return new Response('<html>profile</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    if (url.hostname === 'sns-subtitle-s1.xhscdn.com') return state.subtitleFailure ? new Response('', { status: 500 }) : new Response('1\r\n00:00:01,000 --> 00:00:03,000\r\n大家好\r\n\r\n2\r\n00:00:03,500 --> 00:00:05,000\r\n<i>今天画云</i>\r\n');
    switch (url.pathname) {
      case '/api/v1/login/status': return json({ success: true, data: { is_logged_in: state.loggedIn } });
      case '/api/v1/feeds/list': case '/api/v1/feeds/search': return json({ success: true, data: { feeds: [
        { modelType: 'hot_query', id: 'non-note' },
        { id: note, xsecToken: 'note-access-token', modelType: 'note', noteCard: { displayTitle: 'Cloud painting', type: 'normal', user: { nickname: 'Artist' }, cover: { urlDefault: 'https://sns-webpic-qc.xhscdn.com/cover.jpg' } } },
      ] } });
      case '/api/v1/feeds/favorite': {
        state.favorite = !JSON.parse(String(init?.body)).unfavorite;
        if (state.loseFavoriteResponse) throw new Error('Lost response after remote state changed');
        return json({ success: true, data: { feed_id: note, success: true, message: 'ok' } });
      }
      case '/api/v1/feeds/like': {
        if (!state.failLikeConfirmation) state.liked = !JSON.parse(String(init?.body)).unlike;
        if (state.loseLikeResponse) throw new Error('Lost response after remote state changed');
        return json({ success: true, data: { feed_id: state.wrongLikeReceipt ? 'another-note' : note, success: true, message: 'ok' } });
      }
      case '/api/v1/feeds/detail': return state.failedDetail ? json({ error: 'private-token private details' }) : json({ success: true, data: { feed_id: note, data: {
        note: { noteId: state.differentNote ? '74f1a2b3c4d5e6f7a8b9c0d1' : note, title: 'Cloud painting', desc: 'My watercolor method', type: state.video ? 'video' : 'normal', user: { nickname: 'Artist' }, imageList: state.images.map(urlDefault => ({ urlDefault })), interactInfo: { liked: state.invalidLikeState ? null : state.liked },
          ...(state.video ? { video: xhsVideo } : {}) },
        comments: { list: [{ id: 'c1', content: 'Nice clouds', userInfo: { nickname: 'Viewer' } }], hasMore: true },
      } } });
      default: throw new Error(`Unexpected ${url.pathname}`);
    }
  }) as typeof fetch;
  return { state, requests, fetcher };
}
