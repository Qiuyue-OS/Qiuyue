import { json } from '../../online-reading/test/fixtures.js';

export const video = 'BV1xx411c7mD';

export function biliTransport(options: { noSubtitles?: boolean; subtitleFailure?: boolean; commentFailure?: boolean; externalSubtitle?: boolean } = {}) {
  const state = { loggedIn: true, favorite: false, loseFavoriteResponse: false, failFavoriteConfirmation: false, defaultFolder: true,
    liked: false, loseLikeResponse: false, failLikeConfirmation: false, invalidLikeState: false, likeCode: 0,
    videoUrl: 'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/clouds.mp4?deadline=1' };
  const requests: { url: URL; init?: RequestInit }[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input)); requests.push({ url, init });
    if (url.hostname === 'b23.tv') return new Response(null, { status: 302, headers: { location: `https://www.bilibili.com/video/${video}?p=2` } });
    if (url.hostname === 'i0.hdslb.com') return json({ body: Array.from({ length: 85 }, (_, i) => ({ from: i * 2, to: i * 2 + 2, content: `Cloud drawing step ${i}` })) });
    switch (url.pathname) {
      case '/x/frontend/finger/spi': return json({ code: 0, data: { b_3: 'guest-buvid' } });
      case '/x/web-interface/nav': return json({ code: state.loggedIn ? 0 : -101, data: { isLogin: state.loggedIn, mid: 900, wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png' } } });
      case '/x/v3/fav/folder/created/list-all': return json({ code: 0, data: { list: [{ id: 123, mid: 900, title: state.defaultFolder ? '默认收藏夹' : '云朵', fav_state: state.favorite ? 1 : 0 }, { id: 456, mid: 900, title: 'Other collection', fav_state: 1 }] } });
      case '/x/v3/fav/resource/deal': {
        const form = new URLSearchParams(String(init?.body));
        if (!state.failFavoriteConfirmation) state.favorite = Boolean(form.get('add_media_ids'));
        if (state.loseFavoriteResponse) throw new Error('Disconnected after changing remote state');
        return json({ code: 0, data: { prompt: false } });
      }
      case '/x/web-interface/archive/relation': return json({ code: 0, data: { like: state.invalidLikeState ? 0 : state.liked } });
      case '/x/web-interface/archive/like': {
        if (state.likeCode !== 0) return json({ code: state.likeCode });
        if (!state.failLikeConfirmation) state.liked = new URLSearchParams(String(init?.body)).get('like') === '1';
        if (state.loseLikeResponse) throw new Error('Disconnected after changing remote state');
        return json({ code: 0 });
      }
      case '/x/web-interface/popular': return json({ code: 0, data: { list: [{ bvid: video, title: 'Clouds', owner: { name: 'Painter' }, tname: '绘画', duration: 435 }], no_more: true } });
      case '/x/web-interface/wbi/search/type': return json({ code: 0, data: { result: [{ type: 'video', bvid: video, title: '<em>Clouds</em>', author: 'Painter', typename: '绘画', duration: '07:15' }, { type: 'ketang', bvid: '', title: 'Paid course' }], numPages: 2 } });
      case '/x/web-interface/wbi/view': return json({ code: 0, data: { bvid: video, aid: 42, title: 'Clouds', desc: 'Draw clouds', owner: { name: 'Painter' }, pic: 'https://i0.hdslb.com/cover.jpg', pages: [1, 2].map(page => ({ page, cid: 100 + page, part: `Part ${page}`, duration: 200 })) } });
      case '/x/player/wbi/v2': return options.subtitleFailure ? json({ code: -101 }) : json({ code: 0, data: { subtitle: { subtitles: options.noSubtitles ? [] : [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: options.externalSubtitle ? 'https://evil.example/steal' : '//i0.hdslb.com/subtitle.json' }] } } });
      case '/x/player/wbi/playurl': return json({ code: 0, data: { quality: 16, format: 'mp4', durl: [{ url: state.videoUrl, size: 9_000_000, length: 200_000 }] } });
      case '/x/v2/reply/wbi/main': return options.commentFailure ? json({ code: -352 }) : json({ code: 0, data: { replies: [{ rpid: 12, member: { uname: 'A viewer' }, content: { message: 'Useful!' } }] } });
      case '/x/polymer/web-dynamic/v1/feed/all': {
        if (!state.loggedIn) return json({ code: -101, message: '账号未登录' });
        const offset = url.searchParams.get('offset');
        if (offset === '999001') {
          return json({ code: 0, data: { has_more: false, offset: '', items: [{
            id_str: '999002',
            type: 'DYNAMIC_TYPE_AV',
            modules: {
              module_author: { mid: 88, name: 'Sketcher', pub_ts: 1730000100, pub_time: '昨天' },
              module_dynamic: {
                desc: { text: 'Second page dynamic' },
                major: { type: 'MAJOR_TYPE_ARCHIVE', archive: { aid: '43', bvid: 'BV1yy411c7mE', title: 'Sunset study', desc: 'Warm clouds', cover: '//i0.hdslb.com/sunset.jpg', duration_text: '05:10' } },
              },
            },
          }] } });
        }
        return json({ code: 0, data: { has_more: true, offset: '999001', items: [
          { id_str: '999000', type: 'DYNAMIC_TYPE_WORD', modules: { module_author: { name: 'Text only' }, module_dynamic: { desc: { text: 'No video here' } } } },
          {
            id_str: '999001',
            type: 'DYNAMIC_TYPE_AV',
            modules: {
              module_author: { mid: 77, name: 'Painter', pub_ts: 1730000200, pub_time: '2小时前' },
              module_dynamic: {
                desc: { text: 'Uploaded new cloud video' },
                major: { type: 'MAJOR_TYPE_ARCHIVE', archive: { aid: '42', bvid: video, title: 'Clouds', desc: 'Draw clouds', cover: '//i0.hdslb.com/cover.jpg', duration_text: '07:15' } },
              },
            },
          },
        ] } });
      }
      default: throw new Error(`Unexpected request ${url.pathname}`);
    }
  }) as typeof fetch;
  return { requests, fetcher, state };
}
