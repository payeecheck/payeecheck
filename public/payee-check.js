import { reasonMessage } from './messages.js';

const DEFAULT_API = new URL(import.meta.url).origin;
const DEBOUNCE_MS = 300;

const STYLE = `
  :host { display: block; font: inherit; }
  [role=status] { border: 2px solid #888; border-radius: 6px; padding: .6em .8em; }
  [role=status]:empty { display: none; }
  .verified { border-color: #1a7f37; }
  .warning { border-color: #b35900; border-style: dashed; }
  .error, .loading { border-color: #888; border-style: dotted; }
  p { margin: 0; font-weight: 600; }
  ul { margin: .4em 0 0; padding-left: 1.2em; }
`;

class PayeeCheck extends HTMLElement {
  static observedAttributes = ['recipient', 'sender', 'expected-domain', 'api'];

  #result = null;
  #timer;
  #controller;
  #box;

  constructor() {
    super();
    const root = this.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = STYLE;
    this.#box = document.createElement('div');
    this.#box.setAttribute('role', 'status');
    this.#box.setAttribute('aria-live', 'polite');
    this.#box.setAttribute('part', 'status');
    root.append(style, this.#box);
  }

  get result() {
    return this.#result;
  }

  connectedCallback() {
    this.#schedule();
  }

  disconnectedCallback() {
    clearTimeout(this.#timer);
    this.#controller?.abort();
  }

  attributeChangedCallback(_name, oldValue, newValue) {
    if (oldValue !== newValue && this.isConnected) this.#schedule();
  }

  #schedule() {
    clearTimeout(this.#timer);
    this.#controller?.abort();
    this.#result = null;
    const recipient = this.getAttribute('recipient')?.trim();
    if (!recipient) return this.#render('', '', []);
    this.#render('loading', 'Checking address…', []);
    this.#timer = setTimeout(() => this.#check(recipient), DEBOUNCE_MS);
  }

  async #check(recipient) {
    const controller = (this.#controller = new AbortController());
    const url = new URL('/v1/check', this.getAttribute('api') || DEFAULT_API);
    url.searchParams.set('recipient', recipient);
    for (const name of ['sender', 'expected-domain']) {
      const value = this.getAttribute(name)?.trim();
      if (value) url.searchParams.set(name.replace('-', '_'), value);
    }

    let detail;
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      if (!['verified', 'warning'].includes(body?.status) || !Array.isArray(body.reasons)) {
        throw new Error('Unexpected response');
      }
      detail = body;
    } catch (err) {
      if (controller.signal.aborted) return;
      detail = { error: err instanceof Error ? err.message : String(err) };
    }

    this.#result = detail;
    if (detail.error) {
      this.#render('error', '❔ Could not check this address right now. Verify it another way before sending.', []);
    } else if (detail.status === 'verified') {
      const who = [detail.org_name, detail.domain].filter(Boolean).join(', ');
      this.#render('verified', who ? `✅ Verified: ${who}` : '✅ Verified', []);
    } else {
      this.#render('warning', '⚠️ Warning: check before you send', detail.reasons.map((r) => reasonMessage(r, detail)));
    }
    this.dispatchEvent(new CustomEvent('payeecheck:result', { detail, bubbles: true, composed: true }));
  }

  #render(state, heading, messages) {
    this.#box.className = state;
    this.#box.replaceChildren();
    if (!heading) return;
    const p = document.createElement('p');
    p.textContent = heading;
    this.#box.append(p);
    if (!messages.length) return;
    const ul = document.createElement('ul');
    for (const text of messages) {
      const li = document.createElement('li');
      li.textContent = text;
      ul.append(li);
    }
    this.#box.append(ul);
  }
}

if (!customElements.get('payee-check')) customElements.define('payee-check', PayeeCheck);
