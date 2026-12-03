/** Plain-text excerpts that notification bodies show for thread content. */
import { createAssistantMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { assistantText, graphemes, plainExcerpt, toolSummary, truncate } from '../src/text.ts'

describe('assistantText', () => {
  it('joins the visible text blocks and leaves out reasoning and tool calls', () => {
    const message = createAssistantMessage({
      content: [
        { type: 'reasoning', text: 'Checking the logs first.' },
        { type: 'text', text: '  The build ' },
        { type: 'tool-call', id: ToolCallId('call-1'), name: 'bash', arguments: '{"command":"ls"}' },
        { type: 'text', text: 'passes.\n' },
      ],
      source: { provider: 'test', model: 'test' },
    })
    expect(assistantText(message)).toBe('The build passes.')
  })

  it('reads an empty text from a message without text blocks', () => {
    const message = createAssistantMessage({
      content: [{ type: 'reasoning', text: 'Thinking.' }],
      source: { provider: 'test', model: 'test' },
    })
    expect(assistantText(message)).toBe('')
  })
})

describe('graphemes', () => {
  it('splits text into user-perceived characters', () => {
    expect(graphemes('e\u0301👍🏽a🇯🇵')).toEqual(['e\u0301', '👍🏽', 'a', '🇯🇵'])
    expect(graphemes('')).toEqual([])
  })
})

describe('truncate', () => {
  it.each<[string, string, number, string]>([
    ['keeps text shorter than the maximum', 'done', 10, 'done'],
    ['keeps text of exactly the maximum', 'abcde', 5, 'abcde'],
    ['counts the ellipsis in the maximum', 'abcdef', 5, 'abcd…'],
    ['trims whitespace before the ellipsis', 'ab   cdef', 5, 'ab…'],
    ['counts characters rather than UTF-16 units', '😀😀😀', 2, '😀…'],
    ['keeps an emoji with its modifier whole', '👍🏽👍🏽👍🏽', 2, '👍🏽…'],
    ['keeps a combining mark with its letter', 'cafe\u0301 au lait', 5, 'cafe\u0301…'],
    ['keeps only the ellipsis at a maximum of one', 'abc', 1, '…'],
    ['keeps nothing at a maximum of zero', 'abc', 0, ''],
  ])('%s', (_case, text, maximum, expected) => {
    expect(truncate(text, maximum)).toBe(expected)
  })
})

describe('plainExcerpt', () => {
  it.each<[string, string, string]>([
    ['drops heading markers and blank lines', '## Summary\n\n\nAll good.', 'Summary\nAll good.'],
    ['drops block quote markers', '> Quoted\n>   reply', 'Quoted\nreply'],
    ['drops fenced code of either fence style', 'Before\n```ts\nconst a = 1\n```\nBetween\n~~~\nraw\n~~~\nAfter', 'Before\nBetween\nAfter'],
    ['drops strong emphasis and code spans', 'A **bold** and __strong__ `code` span', 'A bold and strong code span'],
    ['keeps link and image text without their targets', 'See [the docs](https://example.com/docs) and ![chart](chart.png).', 'See the docs and chart.'],
    ['removes Markdown escapes', 'Use \\_init\\_ in step 1\\. \\#2 \\[x\\]', 'Use _init_ in step 1. #2 [x]'],
    ['keeps escaped backticks, pipes and link brackets literally', 'Run \\`npm test\\` | a \\| b \\[x\\](y) end \\`', 'Run `npm test` · a | b [x](y) end `'],
    ['keeps escaped emphasis marks literally', '\\*\\*x\\*\\* and \\_\\_y\\_\\_', '**x** and __y__'],
    ['joins table cells and drops table rules', '| Name | Status |\n| --- | :---: |\n| build | ok |', 'Name · Status\nbuild · ok'],
    ['drops horizontal rules', 'Top\n---\nBottom', 'Top\nBottom'],
    ['collapses runs of whitespace', '  many   spaces\tand tabs  ', 'many spaces and tabs'],
    ['yields nothing for code alone', '```\nnpm test\n```', ''],
  ])('%s', (_case, markdown, expected) => {
    expect(plainExcerpt(markdown, 300)).toBe(expected)
  })

  it('truncates the joined lines', () => {
    expect(plainExcerpt('# One two\nthree four', 10)).toBe('One two\nt…')
  })
})

describe('toolSummary', () => {
  it.each<[string, string, string, string]>([
    ['names the command of a shell call', 'bash', '{"description":"List files","command":"ls -la"}', 'bash: ls -la'],
    ['prefers the earliest descriptive field', 'read', '{"pattern":"*.ts","file_path":"src/index.ts"}', 'read: src/index.ts'],
    ['skips a blank preferred field', 'bash', '{"command":"   ","path":"src"}', 'bash: src'],
    ['collapses whitespace in the argument', 'bash', '{"command":"git status\\n   --short"}', 'bash: git status --short'],
    ['falls back to the first string argument', 'checkout', '{"timeout":30,"branch":"main"}', 'checkout: main'],
    ['names the tool alone without a string argument', 'counter', '{"count":3,"label":" "}', 'counter'],
    ['names the tool alone for arguments that are not JSON', 'bash', '{"command":', 'bash'],
    ['names the tool alone for a JSON string', 'bash', '"ls"', 'bash'],
    ['names the tool alone for JSON null', 'bash', 'null', 'bash'],
    ['names the tool alone for a JSON array', 'bash', '["ls"]', 'bash'],
  ])('%s', (_case, name, args, expected) => {
    expect(toolSummary(name, args, 80)).toBe(expected)
  })

  it('truncates the summary and a lone tool name', () => {
    expect(toolSummary('bash', '{"command":"npm run build"}', 12)).toBe('bash: npm r…')
    expect(toolSummary('very_long_tool_name', '{}', 5)).toBe('very…')
  })
})
