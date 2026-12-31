import { html, Modal, t, useLayoutEffect, useState } from '../../lib.js';

// Dialogs in one file share the first request and its retry history. Browsers
// cache failed imports by URL, so retry with a fresh URL, never a page reload.
export function dialogModule(load) {
  let loaded;
  let pending;
  let failures = 0;

  function open() {
    pending ??= load(failures ? `?retry=${failures}` : '').then(module => {
      loaded = module;
      return module;
    }).catch(error => {
      pending = null;
      failures++;
      throw error;
    });
    return pending;
  }

  // Create the wrapper once at module scope so updates keep the form mounted.
  function dialog(name, { suspendParent = false } = {}) {
    return function Dialog(props) {
      const [module, setModule] = useState(loaded);
      const [failed, setFailed] = useState(false);
      useLayoutEffect(() => {
        if (module || failed) return;
        let closed = false;
        open().then(
          result => { if (!closed) setModule(result); },
          () => { if (!closed) setFailed(true); },
        );
        return () => { closed = true; };
      }, [module, failed]);

      if (module) return html`<${module[name]} ...${props} />`;
      return html`<${Modal} class="app-dialog-loader" title=${t('Apps & accounts', '应用与账号')}
        onClose=${props.onClose} suspendParent=${suspendParent}>
        ${failed ? html`<p role="alert">${t('Could not open this dialog. Check your connection and try again.', '暂时无法打开，请检查连接后重试。')}</p>
          <button type="button" class="primary" onClick=${() => setFailed(false)}>${t('Retry', '重试')}</button>`
          : html`<p role="status">${t('Loading…', '加载中…')}</p>`}
      <//>`;
    };
  }
  return { dialog };
}

export const PermissionsModal = dialogModule(suffix => import('./permissions.js' + suffix)).dialog('PermissionsModal', { suspendParent: true });
