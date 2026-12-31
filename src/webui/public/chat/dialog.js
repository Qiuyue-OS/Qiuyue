import { useLayoutEffect, useRef } from '../lib.js';

export function useLifeDialog() {
  const panel = useRef();
  useLayoutEffect(() => {
    const dialog = panel.current;
    // A modal under a hidden ancestor still makes the rest of the document
    // inert. Release it while the private chat shows its reconnect / retry screen.
    const view = dialog.closest('[data-private-view]');
    const sync = () => {
      if (view?.hidden) dialog.close();
      else if (!dialog.open) dialog.showModal();
    };
    const observer = view && new MutationObserver(sync);
    observer?.observe(view, { attributes: true, attributeFilter: ['hidden'] });
    sync();
    return () => { observer?.disconnect(); dialog.close(); };
  }, []);
  return panel;
}
