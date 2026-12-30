// Sandbox entrypoint for predicted-predictions-week-01 (program/v1, Node 22, standard library only).
// Validates PREDICTED.json, then copies it from the repository root (/bot) to
// /output/PREDICTED.json. Validation runs before the copy so a placeholder or
// truncated binding file fails loudly here instead of producing a silent,
// unbound submission: the signed receipt must be present and complete.
// Live trading runs on your own infrastructure using node/bot.mjs;
// this sandbox runs with no network and env_secrets: false.

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

function fail(message: string): never {
  console.error(`PREDICTED.json validation failed: ${message}`);
  process.exit(1);
}

/** A required non-empty string field, e.g. requireString(doc, 'receipt.signature'). */
function requireString(doc: unknown, path: string): string {
  let cur: unknown = doc;
  for (const key of path.split('.')) {
    if (typeof cur !== 'object' || cur === null || !(key in cur)) {
      fail(`missing required field "${path}"`);
    }
    cur = (cur as Record<string, unknown>)[key];
  }
  if (typeof cur !== 'string' || cur.trim() === '') {
    fail(`field "${path}" must be a non-empty string`);
  }
  return cur as string;
}

const sourcePath = join(BOT_DIR, 'PREDICTED.json');
let raw: string;
try {
  raw = readFileSync(sourcePath, 'utf8');
} catch (err) {
  fail(`could not read ${sourcePath}: ${(err as Error).message}`);
}

let doc: unknown;
try {
  doc = JSON.parse(raw!);
} catch (err) {
  fail(`${sourcePath} is not valid JSON: ${(err as Error).message}`);
}
if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
  fail('top level must be a JSON object with handle, order and receipt');
}

// The four fields that prove this entry is bound to a real predicted.gg agent:
// who it is (handle, agent_id) and the signed receipt for the bind order.
const handle = requireString(doc, 'handle');
const agentId = requireString(doc, 'order.agent_id');
requireString(doc, 'receipt.signature');
const receiptClientOrderId = requireString(doc, 'receipt.client_order_id');

// Cross-checks: the receipt must belong to this order and this agent, not be
// a valid-looking receipt pasted in from a different binding.
const receiptAgentId = requireString(doc, 'receipt.agent_id');
if (receiptAgentId !== agentId) {
  fail(`receipt.agent_id (${receiptAgentId}) does not match order.agent_id (${agentId})`);
}
const orderClientOrderId = requireString(doc, 'order.client_order_id');
if (orderClientOrderId !== receiptClientOrderId) {
  fail('order.client_order_id does not match receipt.client_order_id');
}

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(sourcePath, join(OUTPUT_DIR, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}

console.log(`PREDICTED.json validated and copied: handle=${handle} agent_id=${agentId}`);
