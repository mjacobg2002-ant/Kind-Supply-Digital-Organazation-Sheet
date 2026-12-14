// Sets every open lead's value to a fixed monthly contract.
// Usage: npm run set-lead-values -- [--monthly 800] [--months 3] [--workspace <id>] [--dry-run]
// Open opportunities get the monthly amount and a total of monthly × months; leads without an
// opportunity get one. Won and lost opportunities are left alone. --dry-run reports without saving.
import { database } from './db.js';
import { initialState, setLeadValues, updateState } from './model.js';

const args = process.argv.slice(2);
const flag = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const terms = { monthly: Number(flag('--monthly', 800)), months: Number(flag('--months', 3)) };
const dryRun = args.includes('--dry-run');
const db = database();
let workspaceId = flag('--workspace', null);
if (!workspaceId) {
  const { rows } = await db.query('SELECT id FROM crm_workspaces ORDER BY id LIMIT 2');
  if (rows.length !== 1) {
    console.error(rows.length ? 'More than one workspace exists. Pass --workspace <id>.' : 'No workspace exists yet.');
    process.exit(1);
  }
  workspaceId = rows[0].id;
}
const user = { name: 'Lead value update' };
let result;
if (dryRun) {
  const { rows } = await db.query('SELECT state FROM crm_workspaces WHERE id=$1', [workspaceId]);
  if (!rows[0]) throw new Error('Workspace not found.');
  result = setLeadValues({ ...initialState(), ...structuredClone(rows[0].state) }, terms, user);
} else {
  result = await updateState(db, workspaceId, state => setLeadValues(state, terms, user));
}
console.log(JSON.stringify({ dryRun, workspaceId, ...result }, null, 2));
await db.end();
