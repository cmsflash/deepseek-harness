/** Views and alternate sends used to exercise the public composer-mode seam. */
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
        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view', id: 'fixture-resident-view', order: 7, label: 'Fixture resident',
        }, () => createElement('div', { 'data-fixture-resident-view': '' })))
        let disposeMode
        let disposeResident
        const register = (version) => {
          disposeMode?.()
          disposeResident?.()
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
          disposeResident = ctx.conversation.composerModes.register({
            id: 'fixture-resident',
            view: 'fixture-resident-view',
            priority: 10,
            reuseInput: true,
            placeholder: () => 'Fixture resident',
            send: async (sessionId, text, _signal) => {
              const outcome = text === 'failed' ? 'failed' : 'sent'
              document.documentElement.dataset.fixtureResidentSend = JSON.stringify({ sessionId, text, outcome })
              return outcome === 'failed' ? { kind: 'error', text: 'Fixture resident failed' } : { kind: 'success' }
            },
          })
        }
        ctx.effect(() => {
          register(1)
          Reflect.set(window, '__fixtureComposerModes', {
            dispose: () => { disposeMode?.(); disposeResident?.() },
            replace: register,
          })
          return () => { disposeMode?.(); disposeResident?.() }
        }, 'fixture composer mode')
      },
    }
  },
})
