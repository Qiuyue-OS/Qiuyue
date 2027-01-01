import { api, html, t, useOperation, useRef, useState } from './lib.js';

function reason(vault) {
  if (vault.failure === 'database') return t(vault.message.en, vault.message.zh);
  if (vault.failure === 'running') return t(
    'Stop the daemon for this profile before migrating credentials, then retry.',
    '请先停止使用此配置的常驻进程，再重试迁移。');
  if (vault.failure === 'file') return t(
    'Check that Qiuyue OS can read the original key file at startup, then retry.',
    '请确认秋月 OS 启动时可读取原密钥文件，再重试。');
  if (vault.failure === 'system') return t(
    'Unlock the keychain for your system account and retry. Check that the data folder is writable.',
    '请解锁当前系统账号的钥匙串，并确认数据目录可写后重试。');
  if (vault.failure === 'password') return vault.creating
    ? t('Could not create the vault. Check that the data folder is writable.', '无法创建凭据库，请确认数据目录可写。')
    : t('Could not unlock the vault. Check your password. After copying the files to macOS or Linux, set their permissions to 0600.',
      '解锁失败，请检查密码。若将凭据库复制到了 macOS 或 Linux，请将凭据文件权限设为 0600。');
}

export function VaultPanel({ vault, refresh }) {
  const { creating, pending, legacy, repairing } = vault;
  const [alternate, setAlternate] = useState(false);
  const [error, setError] = useState(reason(vault));
  const [busy, run] = useOperation();
  const first = useRef(null);
  const confirm = useRef(null);
  const provider = alternate ? 'password' : vault.provider;
  const password = provider === 'password';
  const action = pending ? t('Resume migration', '继续迁移') : legacy ? t('Encrypt existing credentials', '加密已有凭据')
    : creating ? t('Create vault', '创建凭据库') : t('Unlock', '解锁');
  function submit(event) {
    event.preventDefault();
    void run('open', async () => {
      const value = first.current?.value;
      if (password && (new TextEncoder().encode(value).length > 1024 || (creating && [...value].length < 12))) {
        setError(t('Use at least 12 characters and at most 1024 UTF-8 bytes.', '请输入至少 12 个字符，最多 1024 个 UTF-8 字节。'));
        first.current.focus();
        return;
      }
      if (password && creating && value !== confirm.current.value) {
        setError(t('Passwords do not match.', '两次输入的密码不一致。'));
        confirm.current.focus();
        return;
      }
      if (first.current) first.current.value = '';
      if (confirm.current) confirm.current.value = '';
      setError('');
      try {
        await api('/api/desktop/vault', {
          method: 'POST', sensitive: true, body: { provider, creating, pending, legacy, repairing, password: value },
        });
      } catch (problem) {
        if (![409, 423].includes(problem.status)) {
          setError(t('Could not confirm the result. Reload to check the vault.', '暂时无法确认结果，请重新加载查看凭据库状态。'));
          return;
        }
      }
      await refresh();
    });
  }
  return html`<main class="login-page">
    <link rel="stylesheet" href="/app/login.css" />
    <div class="login-main">
      <section class="login-panel" aria-labelledby="vault-title">
        <div class="brand"><span class="brand-moon" aria-hidden="true"></span>
          <div>${t('Qiuyue OS', '秋月 OS')}<small>DIGITAL LIFE OS</small></div>
        </div>
        <h1 id="vault-title">${pending ? t('Finish encrypting credentials', '完成凭据加密') : creating
          ? t('Protect your credentials', '保护你的凭据') : t('Unlock your credential vault', '解锁凭据库')}</h1>
        ${repairing && html`<p class="login-intro">${t('Unlock the vault beside config.json to repair the configuration.',
          '请先解锁 config.json 同目录的凭据库，再修复运行配置。')}</p>`}
        ${(legacy || pending) && html`<p class="login-intro">${t(
          'Existing API keys and sign-ins will be encrypted in place. Earlier versions cannot open the encrypted files.',
          '现有密钥和登录凭据将原地加密。旧版秋月 OS 无法读取加密后的文件。')}</p>`}
        ${vault.waitingToStart && html`<p class="login-intro">${t(
          'Automatic service startup waits for the vault to unlock.',
          '常驻服务将在凭据库解锁后尝试自动启动。')}</p>`}
        <form class="login-form" method="post" onSubmit=${submit}>
          ${password ? html`
            ${creating && html`<p class="login-hint" id="vault-help">${t(
              'Choose a password of at least 12 characters. You’ll need it each time you launch Qiuyue OS. A forgotten password cannot be recovered.',
              '请设置至少 12 个字符的密码，每次打开秋月 OS 时都要输入。密码遗失后无法找回。')}</p>`}
            <label for="vault-password">${t('Vault password', '凭据库密码')}</label>
            <input type="password" ref=${first} id="vault-password" required autofocus disabled=${!!busy}
              aria-describedby=${creating ? 'vault-help' : undefined} autocomplete=${creating ? 'new-password' : 'current-password'} />
            ${creating && html`<label for="vault-confirm">${t('Repeat password', '确认密码')}</label>
              <input type="password" ref=${confirm} id="vault-confirm" required disabled=${!!busy} autocomplete="new-password" />`}
          ` : html`<p class="login-hint">${provider === 'system'
            ? t('Your system account unlocks this vault on this computer.', '当前系统账号可在本机自动解锁凭据库。')
            : t('This vault uses the configured external key file.', '此凭据库使用已配置的外部密钥文件。')}</p>`}
          ${error && html`<p class="login-error" role="alert">${error}</p>`}
          <button type="submit" class="primary login-submit" disabled=${!!busy}>
            ${busy ? t('Opening…', '正在打开…') : action}<span aria-hidden="true">→</span>
          </button>
          ${creating && vault.provider === 'system' && html`<button type="button" class="ghost" disabled=${!!busy}
            onClick=${() => { setAlternate(!alternate); setError(''); }}>${alternate
              ? t('Use this system account', '使用系统账号') : t('Set a vault password', '设置凭据库密码')}</button>`}
        </form>
      </section>
    </div>
  </main>`;
}
