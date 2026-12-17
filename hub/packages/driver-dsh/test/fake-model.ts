// A fake OpenAI-compatible chat-completions server (the wire dsh-llm-deepseek speaks), for keyless e2e runs of
// the real DSH child. Each request pops the next scripted reply.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

export type Reply =
  | { text: string; reasoning?: string }
  | { tool: { name: string; args: unknown; id?: string } }
  | { hang: true }

export interface FakeModel {
  url: string
  requests: any[]
  script: Reply[]
  close(): Promise<void>
}

export async function startFakeModel(script: Reply[] = []): Promise<FakeModel> {
  const requests: any[] = []
  const hanging: ServerResponse[] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (c: string) => { body += c })
    req.on('end', () => {
      try { requests.push(JSON.parse(body)) } catch { requests.push(body) }
      const reply = fake.script.shift() ?? { text: 'ok' }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const w = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`)
      if ('hang' in reply) { hanging.push(res); w({ choices: [{ delta: { role: 'assistant', content: 'thinking about it' } }] }); return }
      if ('tool' in reply) {
        w({ choices: [{ delta: { role: 'assistant', content: null } }] })
        w({ choices: [{ delta: { tool_calls: [{ index: 0, id: reply.tool.id ?? `call_${requests.length}`, type: 'function', function: { name: reply.tool.name, arguments: JSON.stringify(reply.tool.args) } }] } }] })
        w({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 11, completion_tokens: 7 } })
      } else {
        if (reply.reasoning) w({ choices: [{ delta: { role: 'assistant', reasoning_content: reply.reasoning } }] })
        w({ choices: [{ delta: { role: 'assistant', content: reply.text } }] })
        w({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 13, completion_tokens: 2 } })
      }
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('fake model did not bind')
  const fake: FakeModel = {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    script,
    close: () => new Promise<void>((r) => { for (const h of hanging) h.destroy(); server.closeAllConnections?.(); server.close(() => r()) }),
  }
  return fake
}
