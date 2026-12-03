/** A conversation view with a text field between tall blocks, the way a view's own follow-up boxes sit in its content. */
window.__ModuleLoader__.load({
  id: '@fixture/keyboard-field',
  factory(require) {
    const { createElement } = require('react')
    const block = height => createElement('div', { style: { height } })
    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view', id: 'fixture-keyboard-field', order: 6, label: 'Keyboard field',
        }, () => createElement('div', { 'data-fixture-keyboard-field': '' },
          block('1200px'),
          createElement('textarea', { 'aria-label': 'Fixture field', rows: 1, style: { display: 'block', width: '100%', fontSize: '16px' } }),
          block('400px'))))
      },
    }
  },
})
