import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [, , api, method, id, text] = process.argv;
if (api !== 'agentapi' || method !== 'send-message' || !id || !text || !process.env.FEEDBACK_TEST_DIR) {
  throw new Error('Unexpected simulated send');
}
const dir = process.env.FEEDBACK_TEST_DIR;
const config = JSON.parse(fs.readFileSync(path.join(dir, 'client.json'), 'utf8'));
fs.appendFileSync(path.join(dir, 'send.log'), JSON.stringify({ id, text }) + '\n');
if (config.pause) await delay(config.pause);
process.stdout.write(JSON.stringify({ ok: config.reply !== 'unknown' }));
