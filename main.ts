// Entrypoint for agent-fun/bars-replay/v1: `node main.ts` (Node 22.18+ runs the TypeScript as it is).
// One JSON line in (hello, then a batch per bar, then done), exactly one reply line out per batch,
// echoing its seq. stdout carries replies only; diagnostics would go to stderr.

import { createInterface } from 'node:readline';
import { Strategy, type WireBatch, type WireHello } from './strategy.ts';

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
let strategy: Strategy | null = null;

for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as { type?: string };
  if (msg.type === 'hello') {
    strategy = new Strategy(msg as unknown as WireHello);
  } else if (msg.type === 'batch') {
    if (strategy === null) throw new Error('batch before hello');
    const batch = msg as unknown as WireBatch;
    const orders = strategy.onBatch(batch);
    const reply = JSON.stringify({ type: 'reply', seq: batch.seq, orders });
    if (process.stdout.write(`${reply}\n`) === false) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  } else if (msg.type === 'done') {
    break;
  }
}
lines.close();
process.stdin.destroy();
