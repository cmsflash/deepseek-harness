/** Notification text in each device's interface language. */
import { describe, expect, it } from 'vitest'
import { copyFor, type CopyKey } from '../src/copy.ts'

const keyTable: Readonly<Record<CopyKey, true>> = {
  'title.finished': true,
  'title.failed': true,
  'title.question': true,
  'title.approval': true,
  'title.progress': true,
  'title.decision': true,
  'title.decisions': true,
  'title.answer': true,
  'title.answers': true,
  'title.decisionsAndAnswers': true,
  'title.test': true,
  'body.test': true,
  'body.finished': true,
  'body.failed': true,
  'body.maxTokens': true,
  'body.progress': true,
  'body.progressActivity': true,
  'body.approval': true,
  'body.options': true,
  'body.recommended': true,
  'action.allow': true,
  'action.reject': true,
  'answerFailure.title': true,
  'answerFailure.body': true,
  'thread.untitled': true,
}

function isCopyKey(key: string): key is CopyKey {
  return Object.hasOwn(keyTable, key)
}

const keys = Object.keys(keyTable).filter(isCopyKey)

function placeholders(template: string): string[] {
  return [...template.matchAll(/\{(\w+)\}/g)].map(match => match[1] ?? '').sort()
}

describe('copyFor', () => {
  it.each<[string, string]>([
    ['en-US', 'Finished · Fix CI'],
    ['zh-CN', '已完成 · Fix CI'],
    ['ZH-Hant-TW', '已完成 · Fix CI'],
    ['zh_TW', '已完成 · Fix CI'],
    ['ja', '完了 · Fix CI'],
    ['es-419', 'Terminado · Fix CI'],
    ['fr-CA', 'Terminé · Fix CI'],
    ['de', 'Fertig · Fix CI'],
    ['ru-RU', 'Готово · Fix CI'],
    ['pt-BR', 'Concluído · Fix CI'],
  ])('picks the language of %j by its primary subtag', (locale, expected) => {
    expect(copyFor(locale)('title.finished', { thread: 'Fix CI' })).toBe(expected)
  })

  it.each(['ko-KR', 'x-klingon', ''])('writes English for %j', (locale) => {
    expect(copyFor(locale)('title.finished', { thread: 'Fix CI' })).toBe('Finished · Fix CI')
  })

  it('fills numeric placeholders and leaves placeholders without a value', () => {
    const copy = copyFor('en')
    expect(copy('body.progressActivity', { step: 3, activity: 'bash: ls' })).toBe('Step 3 · bash: ls')
    expect(copy('body.progressActivity', { step: 3 })).toBe('Step 3 · {activity}')
    expect(copy('title.approval')).toBe('Approval needed · {thread}')
    expect(copy('thread.untitled', { thread: 'ignored' })).toBe('Untitled thread')
  })

  it.each(['zh', 'ja', 'es', 'fr', 'de', 'ru', 'pt'])('keeps every English placeholder in the %s text', (language) => {
    const english = copyFor('en')
    const translated = copyFor(language)
    for (const key of keys) {
      expect(translated(key), key).not.toBe('')
      expect(placeholders(translated(key)), key).toEqual(placeholders(english(key)))
    }
  })
})
