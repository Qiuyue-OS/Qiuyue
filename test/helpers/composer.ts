export function composerManifest() {
  return {
    apiVersion: 3, id: 'letters', version: '1.0.0', category: 'chat',
    traits: { multiInstance: true, account: { platform: 'letters', required: true, tokenOptional: true } },
    configSchema: { type: 'object', properties: {
      destination: { type: 'string' }, sender: { type: 'string' }, alias: { type: 'string' },
      keyName: { type: 'string', credential: true },
    } },
    defaults: { destination: 'home', sender: 'author', alias: 'Robin', keyName: 'TEST_KEY' },
    contributes: {
      views: [{ id: 'mail', title: 'Mail', layout: 'list', manageCommand: 'view' }],
      composer: { protocol: 'social-chat-v1', view: 'mail', groups: true, imageUploads: false, xray: false,
        bindings: { room: 'destination', senderId: 'sender', senderName: 'alias' } },
    },
  };
}
