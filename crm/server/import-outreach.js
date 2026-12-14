// Logs outreach history from a JSON file into a CRM workspace.
// Usage: npm run import-outreach -- <file.json> [--workspace <id>] [--dry-run]
// The file holds { contacts: [...], messages: [...] }; see importOutreach in model.js for the fields.
// --dry-run reads the workspace and reports what would change without saving anything.
import { readFile } from 'node:fs/promises';
import { database } from './db.js';
import { importOutreach, initialState, updateState } from './model.js';

const args = process.argv.slice(2);
const file = args.find(arg => !arg.startsWith('--') && args[args.indexOf(arg) - 1] !== '--workspace');
const dryRun = args.includes('--dry-run');
const workspaceFlag = args.indexOf('--workspace');
if (!file) {
  console.error('Usage: npm run import-outreach -- <file.json> [--workspace <id>] [--dry-run]');
  process.exit(1);
}

const payload = JSON.parse(await readFile(file, 'utf8'));
const db = database();
let workspaceId = workspaceFlag >= 0 ? args[workspaceFlag + 1] : null;
if (!workspaceId) {
  const { rows } = await db.query('SELECT id FROM crm_workspaces ORDER BY id LIMIT 2');
  if (rows.length !== 1) {
    console.error(rows.length ? 'More than one workspace exists. Pass --workspace <id>.' : 'No workspace exists yet.');
    process.exit(1);
  }
  workspaceId = rows[0].id;
}

const user = { name: 'Outreach import' };
let result;
if (dryRun) {
  const { rows } = await db.query('SELECT state FROM crm_workspaces WHERE id=$1', [workspaceId]);
  if (!rows[0]) throw new Error('Workspace not found.');
  result = importOutreach({ ...initialState(), ...structuredClone(rows[0].state) }, payload, user);
} else {
  result = await updateState(db, workspaceId, state => importOutreach(state, payload, user));
}
console.log(JSON.stringify({ dryRun, workspaceId, ...result, errors: result.errors.slice(0, 20), errorCount: result.errors.length }, null, 2));
await db.end();
