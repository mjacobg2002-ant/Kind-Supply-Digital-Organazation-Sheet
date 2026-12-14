// Claude assistant for the CRM. The browser sends the chat history; the server calls the Anthropic
// Messages API with tools that read the signed-in workspace and, for editors, create tasks or save
// email/SMS drafts. Nothing is ever sent to a contact from here: drafts wait in the Inbox for review.
import { updateState, upsert } from './model.js';
import { reject } from './security.js';

const editors = ['owner', 'admin', 'member'];
const maxTurns = 8;
const usd = cents => Math.round(Number(cents) || 0) / 100;
const clip = (value, max) => { const s = String(value ?? ''); return s.length > max ? s.slice(0, max) + '…' : s; };
const today = tz => new Intl.DateTimeFormat('sv-SE', { timeZone: tz || 'America/New_York' }).format(new Date());

export const assistantEnabled = () => Boolean(process.env.ANTHROPIC_API_KEY);

const tools = [
  { name: 'workspace_overview', description: 'Totals for the workspace: contacts, open pipeline value and monthly value, opportunities per stage, tasks due today and overdue, drafts waiting.', input_schema: { type: 'object', properties: {} } },
  { name: 'search_contacts', description: 'Find contacts (leads, practices) by any text: practice name, person, email, phone, city, region, tag or source. Empty query lists the most recently updated.', input_schema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 50 } } } },
  { name: 'get_contact', description: 'Full record for one contact: details, notes, opportunities, open tasks and the latest messages (outreach history).', input_schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'list_opportunities', description: 'Opportunities in the pipeline with stage, total value and monthly value in USD. Filter by stage name, or "open" for all open stages.', input_schema: { type: 'object', properties: { stage: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100 } } } },
  { name: 'list_tasks', description: 'Tasks, filtered by status.', input_schema: { type: 'object', properties: { status: { type: 'string', enum: ['open', 'overdue', 'today', 'done', 'all'] }, limit: { type: 'integer', minimum: 1, maximum: 100 } } } },
  { name: 'list_messages', description: 'Recent emails, SMS, calls and notes logged in the CRM, newest first.', input_schema: { type: 'object', properties: { status: { type: 'string', description: 'For example Draft, Sent, Received' }, channel: { type: 'string', enum: ['Email', 'SMS', 'Call', 'LinkedIn', 'Note'] }, contactId: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 50 } } } },
  { name: 'create_task', description: 'Create a follow-up task. Only when the user asks for it.', input_schema: { type: 'object', properties: { title: { type: 'string' }, due: { type: 'string', description: 'YYYY-MM-DD' }, contactId: { type: 'string' }, priority: { type: 'string', enum: ['Normal', 'High', 'Low'] }, notes: { type: 'string' } }, required: ['title', 'due'] } },
  { name: 'save_draft', description: 'Save an email or SMS draft on a contact for the user to review and send from the Inbox. Never sends. Only when the user asks for a draft saved in the CRM.', input_schema: { type: 'object', properties: { contactId: { type: 'string' }, channel: { type: 'string', enum: ['Email', 'SMS'] }, subject: { type: 'string' }, body: { type: 'string' } }, required: ['contactId', 'channel', 'body'] } }
];

function runTool(name, input, state) {
  const stageName = id => state.stages.find(s => s.id === id)?.name || id;
  const open = new Set(state.stages.filter(s => s.outcome === 'open').map(s => s.id));
  const company = id => state.contacts.find(c => c.id === id)?.company || '';
  const day = today(state.settings?.timezone);
  const deal = d => ({ id: d.id, title: d.title, contact: company(d.contactId), contactId: d.contactId, stage: stageName(d.stage), valueUsd: usd(d.value), monthlyUsd: usd(d.mrr), closeDate: d.closeDate || null });
  const contact = c => ({ id: c.id, company: c.company, name: c.name, email: c.email, phone: c.phone, city: c.city, region: c.region, website: c.website, websiteStatus: c.websiteStatus, tags: c.tags, source: c.source, followUp: c.followUp || null });
  const limit = (n, d) => Math.min(Math.max(Number(n) || d, 1), 100);
  switch (name) {
    case 'workspace_overview': {
      const openDeals = state.deals.filter(d => open.has(d.stage));
      return {
        today: day, contacts: state.contacts.length, opportunities: state.deals.length,
        openPipelineUsd: usd(openDeals.reduce((a, d) => a + (d.value || 0), 0)),
        openMonthlyUsd: usd(openDeals.reduce((a, d) => a + (d.mrr || 0), 0)),
        byStage: state.stages.map(s => ({ stage: s.name, count: state.deals.filter(d => d.stage === s.id).length })),
        tasksDueToday: state.tasks.filter(t => !t.done && t.due === day).length,
        tasksOverdue: state.tasks.filter(t => !t.done && t.due < day).length,
        followUpsDue: state.contacts.filter(c => c.followUp && c.followUp <= day).length,
        draftsWaiting: state.messages.filter(m => m.status === 'Draft').length
      };
    }
    case 'search_contacts': {
      const q = String(input.query ?? '').trim().toLowerCase();
      const rows = q ? state.contacts.filter(c => [c.company, c.name, c.email, c.phone, c.city, c.region, c.source, ...(c.tags || [])].some(v => String(v ?? '').toLowerCase().includes(q)))
        : [...state.contacts].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      return { total: rows.length, contacts: rows.slice(0, limit(input.limit, 15)).map(contact) };
    }
    case 'get_contact': {
      const c = state.contacts.find(row => row.id === input.id);
      if (!c) return { error: 'No contact with that id. Search first.' };
      return {
        ...contact(c), notes: clip(c.notes, 2000),
        opportunities: state.deals.filter(d => d.contactId === c.id).map(deal),
        openTasks: state.tasks.filter(t => t.contactId === c.id && !t.done).map(t => ({ title: t.title, due: t.due, priority: t.priority })),
        messages: state.messages.filter(m => m.contactId === c.id).slice(0, 12).map(m => ({ channel: m.channel, status: m.status, touch: m.touch, subject: m.subject, sentAt: m.sentAt || m.createdAt, body: clip(m.body, 600) }))
      };
    }
    case 'list_opportunities': {
      const want = String(input.stage ?? '').toLowerCase();
      const rows = state.deals.filter(d => !want || (want === 'open' ? open.has(d.stage) : stageName(d.stage).toLowerCase() === want));
      return { total: rows.length, totalValueUsd: usd(rows.reduce((a, d) => a + (d.value || 0), 0)), opportunities: rows.slice(0, limit(input.limit, 25)).map(deal) };
    }
    case 'list_tasks': {
      const status = input.status || 'open';
      const rows = state.tasks.filter(t => status === 'all' ? true : status === 'done' ? t.done : !t.done && (status === 'open' || (status === 'today' ? t.due === day : t.due < day)))
        .sort((a, b) => String(a.due).localeCompare(String(b.due)));
      return { total: rows.length, tasks: rows.slice(0, limit(input.limit, 25)).map(t => ({ id: t.id, title: t.title, due: t.due, priority: t.priority, done: t.done, contact: company(t.contactId) })) };
    }
    case 'list_messages': {
      const rows = state.messages.filter(m => (!input.status || m.status === input.status) && (!input.channel || m.channel === input.channel) && (!input.contactId || m.contactId === input.contactId));
      return { total: rows.length, messages: rows.slice(0, limit(input.limit, 15)).map(m => ({ id: m.id, contact: company(m.contactId), contactId: m.contactId, channel: m.channel, status: m.status, subject: m.subject, sentAt: m.sentAt || m.createdAt, body: clip(m.body, 300) })) };
    }
  }
  return { error: 'Unknown tool.' };
}

async function runWrite(db, ws, user, name, input) {
  const record = name === 'create_task'
    ? ['tasks', { title: input.title, due: input.due, contactId: input.contactId || '', priority: input.priority || 'Normal', done: false, notes: input.notes || '' }]
    : ['messages', { contactId: input.contactId, channel: input.channel, status: 'Draft', subject: input.subject || '', body: input.body }];
  try {
    const saved = await updateState(db, ws, (state, tx) => upsert(state, tx, ws, record[0], record[1], user), user.id, editors);
    return { saved: true, id: saved.id, note: name === 'save_draft' ? 'Draft saved in the Inbox. It has not been sent.' : 'Task created.' };
  } catch (error) {
    return { saved: false, error: error.status ? error.message : 'Could not save.' };
  }
}

async function callClaude(body) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', signal: AbortSignal.timeout(45000),
    headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(body)
  });
  const value = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('Claude request failed:', res.status, value?.error?.type);
    reject(502, res.status === 429 ? 'Claude is busy right now. Try again in a moment.' : 'Claude could not answer right now.');
  }
  return value;
}

function cleanHistory(messages) {
  if (!Array.isArray(messages) || !messages.length) reject(400, 'Ask Claude something.');
  const rows = messages.slice(-20).map(m => ({ role: m?.role === 'assistant' ? 'assistant' : 'user', content: String(m?.content ?? '').slice(0, 8000).trim() })).filter(m => m.content);
  while (rows.length && rows[0].role !== 'user') rows.shift();
  if (!rows.length || rows.at(-1).role !== 'user') reject(400, 'Ask Claude something.');
  return rows;
}

export async function askAssistant(db, ws, user, view, input) {
  if (!assistantEnabled()) reject(503, 'Add ANTHROPIC_API_KEY in Vercel to turn on Claude.');
  const canWrite = editors.includes(view.role);
  let state = view.state;
  const history = cleanHistory(input.messages);
  const system = `You are Claude, built into Kind Supply CRM for the workspace "${view.name}". Kind Supply Digital is a boutique agency that wins booked patients and clients for dental, medical, behavioral health, home-service and other local businesses through websites, local SEO, Google Ads, Meta Ads and Google Business Profile work.
You help ${user.name} work their leads: answer questions about contacts, pipeline, tasks and outreach history using the tools, prioritize follow-ups, and write outreach. Always look data up with tools rather than guessing; say when something is not in the CRM. Money from tools is in USD.
Today is ${today(state.settings?.timezone)} (${state.settings?.timezone || 'America/New_York'}).
${canWrite ? 'You can create tasks and save email or SMS drafts, but only when the user asks. Drafts are never sent automatically; say they are waiting in the Inbox.' : 'This user has read-only access, so you cannot create tasks or drafts.'}
Outreach guidance: never call Kind Supply a "marketer" or open with "I work with dental practices"; focus on booked patients, not technical website metrics; keep first-touch emails under 120 words, specific, not salesy, ending with a soft ask; follow-ups say what was sent before; include an opt-out line and the address 8401 Mayland Drive #8125, Richmond, VA 23294.
Be concise. Use short paragraphs or simple lists. Refer to contacts by practice name.`;
  const available = canWrite ? tools : tools.filter(t => !['create_task', 'save_draft'].includes(t.name));
  const convo = [...history];
  const actions = [];
  for (let turn = 0; turn < maxTurns; turn++) {
    const reply = await callClaude({ model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5', max_tokens: 2048, system, tools: available, messages: convo });
    convo.push({ role: 'assistant', content: reply.content });
    const uses = (reply.content || []).filter(block => block.type === 'tool_use');
    if (reply.stop_reason !== 'tool_use' || !uses.length) {
      const text = (reply.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n\n').trim();
      return { reply: text || 'I could not find an answer for that.', actions, changed: actions.length > 0 };
    }
    const results = [];
    for (const use of uses) {
      let output;
      if (use.name === 'create_task' || use.name === 'save_draft') {
        output = await runWrite(db, ws, user, use.name, use.input || {});
        if (output.saved) actions.push(use.name === 'save_draft' ? 'Saved a draft' : 'Created a task');
      } else {
        output = runTool(use.name, use.input || {}, state);
      }
      results.push({ type: 'tool_result', tool_use_id: use.id, content: JSON.stringify(output).slice(0, 60000) });
    }
    if (actions.length) {
      const { rows } = await db.query('SELECT state FROM crm_workspaces WHERE id=$1', [ws]);
      if (rows[0]) state = { ...state, ...rows[0].state };
    }
    convo.push({ role: 'user', content: results });
  }
  return { reply: 'That took more steps than I can run at once. Try a narrower question.', actions, changed: actions.length > 0 };
}
