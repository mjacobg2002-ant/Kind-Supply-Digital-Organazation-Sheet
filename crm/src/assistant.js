// "Ask Claude" chat box: a floating button that opens a side panel on every CRM page.
// The chat lives only in this browser tab; the server keeps no transcript.
import { h, icon } from './ui.js';

const starters = ['Who should I follow up with today?', 'Summarize my open pipeline', 'Which leads have no reply after the first email?', 'Draft a follow-up for my most recent lead'];

function format(text) {
  const inline = line => h(line).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>');
  const blocks = [];
  let list = null;
  for (const raw of String(text).split('\n')) {
    const line = raw.trimEnd();
    const item = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.*)$/);
    if (item) { (list ??= []).push(`<li>${inline(item[1])}</li>`); continue; }
    if (list) { blocks.push(`<ul>${list.join('')}</ul>`); list = null; }
    if (/^#{1,4}\s+/.test(line)) blocks.push(`<p><strong>${inline(line.replace(/^#+\s+/, ''))}</strong></p>`);
    else if (line.trim()) blocks.push(`<p>${inline(line)}</p>`);
  }
  if (list) blocks.push(`<ul>${list.join('')}</ul>`);
  return blocks.join('');
}

export function mountAssistant({ api, workspace, refresh }) {
  const chat = { open: false, busy: false, messages: [], workspaceId: null };
  const box = document.createElement('div');
  box.id = 'assistant';
  document.body.append(box);

  function draw() {
    const ws = workspace();
    if (!ws) { box.innerHTML = ''; return; }
    if (chat.workspaceId !== ws.id) { chat.workspaceId = ws.id; chat.messages = []; }
    const enabled = !ws.demo && ws.integrations?.assistant;
    const launcher = `<button type="button" class="assistant-launcher" data-chat="toggle" aria-expanded="${chat.open}" aria-label="${chat.open ? 'Close Claude' : 'Ask Claude'}">${icon(chat.open ? 'x' : 'sparkles')}<span>${chat.open ? 'Close' : 'Ask Claude'}</span></button>`;
    if (!chat.open) { box.innerHTML = launcher; return; }
    const body = !enabled
      ? `<div class="assistant-empty"><p>${ws.demo ? 'Claude works in your live workspace, not the demo.' : 'Claude is not switched on yet. Add <code>ANTHROPIC_API_KEY</code> to the CRM’s Vercel environment variables and redeploy.'}</p></div>`
      : chat.messages.length
        ? chat.messages.map(m => `<div class="assistant-msg ${m.role}">${m.role === 'assistant' ? format(m.content) : `<p>${h(m.content)}</p>`}${m.actions?.length ? `<small>${h(m.actions.join(' · '))}</small>` : ''}</div>`).join('')
          + (chat.busy ? '<div class="assistant-msg assistant typing"><span></span><span></span><span></span></div>' : '')
        : `<div class="assistant-empty"><p>Ask about your leads, pipeline, tasks or outreach. Claude can also create tasks and save email drafts for you to review.</p>${starters.map(s => `<button type="button" class="assistant-starter" data-chat="starter">${h(s)}</button>`).join('')}</div>`;
    box.innerHTML = `<section class="assistant-panel" aria-label="Claude assistant">
        <header><span class="assistant-title">${icon('sparkles')}<strong>Claude</strong></span>
          ${chat.messages.length ? '<button type="button" class="assistant-clear" data-chat="clear">New chat</button>' : ''}
          <button type="button" class="assistant-close" data-chat="toggle" aria-label="Close Claude">${icon('x')}</button></header>
        <div class="assistant-log" aria-live="polite">${body}</div>
        ${enabled ? `<form class="assistant-form"><textarea name="q" rows="2" maxlength="8000" placeholder="Ask Claude about your CRM…" aria-label="Message Claude" ${chat.busy ? 'disabled' : ''}></textarea>
          <button type="submit" class="assistant-send" aria-label="Send" ${chat.busy ? 'disabled' : ''}>${icon('send')}</button></form>` : ''}
      </section>${launcher}`;
    const log = box.querySelector('.assistant-log');
    if (log) log.scrollTop = log.scrollHeight;
    if (!chat.busy) box.querySelector('textarea')?.focus();
  }

  async function ask(text) {
    const question = text.trim();
    const ws = workspace();
    if (!question || chat.busy || !ws) return;
    chat.messages.push({ role: 'user', content: question });
    chat.busy = true;
    draw();
    try {
      const result = await api('workspaces/' + ws.id + '/assistant', { messages: chat.messages.map(({ role, content }) => ({ role, content })) });
      chat.messages.push({ role: 'assistant', content: result.reply, actions: result.actions });
      if (result.changed) await refresh();
    } catch (error) {
      chat.messages.push({ role: 'assistant', content: error.message || 'Claude could not answer right now.' });
    } finally {
      chat.busy = false;
      draw();
    }
  }

  box.addEventListener('click', event => {
    const target = event.target.closest('[data-chat]');
    if (!target) return;
    const kind = target.dataset.chat;
    if (kind === 'toggle') { chat.open = !chat.open; draw(); }
    if (kind === 'clear') { chat.messages = []; draw(); }
    if (kind === 'starter') ask(target.textContent);
  });
  box.addEventListener('submit', event => {
    event.preventDefault();
    const field = box.querySelector('textarea');
    const value = field.value;
    field.value = '';
    ask(value);
  });
  box.addEventListener('keydown', event => {
    if (event.target.matches('textarea') && event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      box.querySelector('form').requestSubmit();
    }
    if (event.key === 'Escape' && chat.open) { chat.open = false; draw(); }
  });
  return { draw };
}
