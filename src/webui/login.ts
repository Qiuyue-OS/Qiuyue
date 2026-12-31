import { ui } from '../ui-language.js';

/** No credential values are embedded here; tokenEnv is a validated variable name. */
export function loginPage(failed: boolean, tokenEnv: string) {
  const name = /^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv) ? tokenEnv : 'WEBUI_TOKEN';
  return `<!doctype html>
<html lang="${ui('en', 'zh-CN')}">
<head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${ui('Sign in · Qiuyue OS', '登录 · 秋月 OS')}</title>
  <link rel="icon" type="image/svg+xml" href="/app/favicon.svg">
  <link rel="stylesheet" href="/app/tokens.css">
  <link rel="stylesheet" href="/app/style.css">
  <link rel="stylesheet" href="/app/login.css">
  <script type="module" src="/app/login.js"></script>
</head>
<body class="login-page">
  <main class="login-main">
    <section class="login-panel" aria-labelledby="login-title">
      <div class="brand"><span class="brand-moon" aria-hidden="true"></span>
        <div>${ui('Qiuyue OS', '秋月 OS')}<small>DIGITAL LIFE OS</small></div>
      </div>
      <h1 id="login-title">${ui('Open the control panel', '进入控制面板')}</h1>
      <div id="desktop-signin" hidden>
        <p class="login-intro" role="status" id="desktop-status"></p>
        <button type="button" id="desktop-retry" class="primary" hidden>${ui('Retry sign-in', '重试登录')}</button>
      </div>
      <div id="manual-signin">
        <form action="/login" method="post" class="login-form">
          <label for="login-token">${ui('Access token', '访问令牌')}</label>
          <div class="login-token-wrap"><input id="login-token" name="token" type="password" autocomplete="current-password" required maxlength="4096" spellcheck="false" autocapitalize="none" aria-invalid="${failed}" aria-describedby="login-token-hint${failed ? ' login-error' : ''}">
            <button id="login-reveal" class="login-reveal" type="button" aria-controls="login-token" aria-pressed="false" data-show="${ui('Show', '显示')}" data-hide="${ui('Hide', '隐藏')}" hidden>${ui('Show', '显示')}</button>
          </div>
          <p id="login-token-hint" class="login-hint">${ui(`Paste the value of ${name} for this installation.`, `粘贴当前服务的 ${name} 值。`)}</p>
          ${failed ? `<p id="login-error" class="login-error" role="alert">${ui('Invalid token. Copy the value again.', '令牌不正确，请重新复制令牌值。')}</p>` : ''}
          <button class="primary login-submit" type="submit">${ui('Sign in', '登录')}<span aria-hidden="true">→</span></button>
        </form>
        <details class="login-help"${failed ? ' open' : ''}>
          <summary>${ui('Where do I find my token?', '访问令牌在哪里？')}<span aria-hidden="true">＋</span></summary>
          <div class="login-help-content"><ul>
            <li>${ui(`Use the token saved as <code>${name}</code>. If you use an unencrypted file, check <code>credentials.json</code>.`, `使用你为 <code>${name}</code> 设置的令牌。若凭据文件未加密，可在 <code>credentials.json</code> 中查看。`)}</li>
            <li>${ui('Or copy the temporary token printed in your terminal.', '若未设置，复制启动终端里打印的临时令牌。')}</li>
          </ul></div>
        </details>
      </div>
    </section>
  </main>
</body></html>`;
}
