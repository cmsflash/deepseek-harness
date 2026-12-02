/** View and alternate send used to exercise the public composer-mode seam. */
window.__ModuleLoader__.load({
  id: '@fixture/composer-modes',
  factory(require) {
    const { createElement } = require('react')
    return {
      inject: ['slots', 'conversation'],
      apply(ctx) {
        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view', id: 'fixture-view', order: 6, label: 'Fixture view',
        }, () => createElement('div', { 'data-fixture-view': '' })))
        let disposeMode
        const register = (version) => {
          disposeMode?.()
          disposeMode = ctx.conversation.composerModes.register({
            id: 'fixture-composer',
            view: 'fixture-view',
            priority: 10,
            placeholder: () => 'Fixture composer',
            send: async (sessionId, text, _signal) => {
              const outcome = text === 'failed' ? 'failed' : 'sent'
              document.documentElement.dataset.fixtureComposerSend = JSON.stringify({ sessionId, text, outcome, version })
              return outcome === 'failed' ? { kind: 'error', text: 'Fixture send failed' } : { kind: 'success' }
            },
          })
        }
        ctx.effect(() => {
          register(1)
          Reflect.set(window, '__fixtureComposerModes', { dispose: () => { disposeMode?.() }, replace: register })
          return () => { disposeMode?.() }
        }, 'fixture composer mode')
      },
    }
  },
})
