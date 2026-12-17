import type { DaemonToHub } from '@hub/protocol'
import type { Mirror } from '../src/mirror.js'

type Raw = Extract<DaemonToHub, { t: 'raw' }>

/** What a hub that stored every chunk would answer: one raw_ack per `raw` frame (by its end offset). */
export function ackAll(m: Mirror, sent: DaemonToHub[]) {
  for (const x of sent) {
    if (x.t !== 'raw') continue
    const c = (x as Raw).chunk
    m.onRawAck({ t: 'raw_ack', threadId: c.threadId, file: c.file, endOffset: c.startOffset + Buffer.byteLength(c.data) })
  }
}
