// Terminal runtime states must deny late ACP permission requests.
// Run: node test/manager-permission-smoke.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentHostManager } from '../lib/manager.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(here, '..', '.scratch', 'manager-permission-data');
fs.rmSync(dataDir, { recursive: true, force: true });

const manager = new AgentHostManager({ dataDir });
const thread = { permission: 'full' };
const params = { options: [{ kind: 'allow_once', optionId: 'allow' }] };
try {
  for (const flag of ['cancelled', 'timedOut', 'disposed', 'settled']) {
    const result = await manager.handlePermission(thread, { [flag]: true }, params);
    assert.deepEqual(result, { outcome: { outcome: 'cancelled' } }, `${flag} runtime must cancel permission`);
  }
  assert.deepEqual(await manager.handlePermission(thread, {}, params), {
    outcome: { outcome: 'selected', optionId: 'allow' },
  });
  console.log('PASS terminal runtime states deny late permission requests');
} finally {
  manager.dispose();
}
