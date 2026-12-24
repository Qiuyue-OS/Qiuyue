import { ui } from '../ui-language.js';

/** No credential values are embedded here; tokenEnv is a validated variable name. */
export function loginPage(failed: boolean, tokenEnv: string) {
  const name = /^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv) ? tokenEnv : 'WEBUI_TOKEN';
  return `<!doctype html>
<html lang="${ui('en', 'zh')}">
<head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${ui('Sign in · Qiuyue OS', '登录 · 秋月 OS')}</title>
  <link rel="icon" type="image/svg+xml" href="/app/favicon.svg">
  <link rel="stylesheet" href="/app/style.css">
  <script type="module" src="/app/login.js"></script>
</head>
<body class="login-page">
  <header class="login-header">
    <div class="login-brand"><span class="login-brand-mark" aria-hidden="true">☾</span><div>${ui('Qiuyue OS', '秋月 OS')}<small>DIGITAL LIFE OS</small></div></div>
    <span class="login-header-label">${ui('Management', '管理入口')}</span>
  </header>
  <main class="login-main">
    <div class="login-layout">
      <section class="login-scene" aria-labelledby="login-scene-title">
        <div class="eyebrow">A SPACE FOR EVERYDAY LIFE</div>
        <div class="login-illustration" aria-hidden="true"><div class="login-orbit"></div><div class="login-orbit inner"></div><div class="login-moon"></div><span class="login-star star-one">✦</span><span class="login-star star-two">✧</span><i class="login-satellite"></i></div>
        <div class="login-scene-copy"><h2 id="login-scene-title">${ui('A familiar place.<br>A continuing life.', '与数字生命的日常，<br>从这里继续。')}</h2>
          <p>${ui('Follow a continuing life, shape its world,<br>and make room for what comes next.', '看看近况，调整生活的细节，<br>也为新的故事留一点空间。')}</p>
        </div>
        <div class="login-scene-foot">${ui('Live · Memories · Analytics · Workbench · Models', '动态 · 记忆 · 分析 · 工作台 · 模型')}</div>
      </section>
      <section class="login-panel" aria-labelledby="login-title">
        <div class="eyebrow">WELCOME BACK</div>
        <h1 id="login-title">${ui('Sign in to Qiuyue OS', '登录秋月 OS')}</h1>
        <p class="login-intro">${ui('Enter your access token to continue.', '使用访问令牌，进入数字生命管理空间。')}</p>
        <form action="/login" method="post" class="login-form">
          <label for="login-token">${ui('Access token', '访问令牌')}</label>
          <div class="login-token-wrap"><input id="login-token" name="token" type="password" autocomplete="current-password" required maxlength="4096" spellcheck="false" autocapitalize="none" placeholder="${ui('Paste your access token', '粘贴你的访问令牌')}" aria-invalid="${failed}" aria-describedby="login-token-hint${failed ? ' login-error' : ''}">
            <button id="login-reveal" class="login-reveal" type="button" aria-controls="login-token" aria-pressed="false" data-show="${ui('Show', '显示')}" data-hide="${ui('Hide', '隐藏')}" hidden>${ui('Show', '显示')}</button>
          </div>
          <p id="login-token-hint" class="login-hint">${ui(`Paste the value of ${name}.`, `输入 ${name} 对应的令牌值。`)}</p>
          ${failed ? `<p id="login-error" class="login-error" role="alert">${ui('That token was not accepted. Copy its value again; the variable name itself is not a token.', '令牌不正确。请重新复制凭据的值，不要填写凭据名称。')}</p>` : ''}
          <button class="primary login-submit" type="submit">${ui('Open management', '进入管理台')}<span aria-hidden="true">↗</span></button>
        </form>
        <details class="login-help"${failed ? ' open' : ''}>
          <summary>${ui('Where do I find my token?', '访问令牌在哪里？')}<span aria-hidden="true">＋</span></summary>
          <div class="login-help-content"><ul>
            <li>${ui(`Check <code>${name}</code> in <code>credentials.json</code>.`, `查看 <code>credentials.json</code> 中的 <code>${name}</code> 字段。`)}</li>
            <li>${ui('Or copy the temporary token printed in your terminal.', '若未设置，复制启动终端里打印的临时令牌。')}</li>
          </ul></div>
        </details>
      </section>
    </div>
  </main>
  <footer class="login-footer">QIUYUE OS <span aria-hidden="true">/</span> ${ui('A digital life, day by day.', '日常有续，故事未完。')}</footer>
</body></html>`;
}
