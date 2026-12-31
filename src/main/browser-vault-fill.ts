import type { BrowserPort } from '../core/browser-port.js';

export function buildSafeTemporaryLoginUrl(rawUrl: string) {
  const url = URL.parse(rawUrl);
  if (url?.protocol !== 'https:') return null;
  const safe = url.origin + url.pathname;
  return { url: safe, origin: url.origin, strippedParams: safe !== url.href };
}

const fields = `
  const visible = el => {
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height || el.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    for (let node = el; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility !== 'visible' || style.opacity === '0') return false;
    }
    return true;
  };
  const editable = el => el instanceof HTMLInputElement && !el.matches(':disabled') && !el.readOnly && visible(el);
  const challenge = el => /recaptcha|hcaptcha|turnstile|captcha|验证码|one-time-code|otp|mfa|二次验证/i.test(
    ['id','name','class','autocomplete','placeholder','aria-label','src','title'].map(k => el.getAttribute(k)).join(' '));
  const account = el => ['text','email','tel'].includes(el.type) && !challenge(el);
  const blocked = () => [...document.querySelectorAll('iframe,input,div,img,label,span,[role=dialog]')]
    .some(el => (challenge(el) || (!el.childElementCount && /验证码|二次验证|one.time.code|\\bMFA\\b|\\bOTP\\b/i.test(el.textContent))) && visible(el));
  const passwords = root => [...root.querySelectorAll('input[type="password" i]')].filter(editable);
`;

export function buildCheckActiveLoginFieldScript() {
  return `(() => {
    if (location.protocol !== 'https:') return null;
    ${fields}
    const el = document.activeElement;
    if (!editable(el)) return null;
    if (el.type === 'password') return { isLoginField: true, fieldKind: 'password' };
    return account(el) && passwords(el.form || document).length
      ? { isLoginField: true, fieldKind: 'username' } : null;
  })()`;
}

type Params = Pick<Parameters<NonNullable<BrowserPort['fillVaultCredential']>>[0],
  'expectedOrigin' | 'action' | 'secret' | 'targets'>;

export function buildFillVaultScript(params: Params) {
  return `(() => {
    const { expectedOrigin, action, secret, targets = {} } = ${JSON.stringify({
      expectedOrigin: params.expectedOrigin, action: params.action, secret: params.secret, targets: params.targets,
    })};
    let filledUsername = false, filledPassword = false;
    const fail = reason => ({ ok: false, filledUsername, filledPassword, reason });
    if (window !== window.top || window.location.protocol !== 'https:' ||
        window.location.origin !== expectedOrigin) return fail('origin_changed');
    ${fields}
    const match = (el, hint) => !hint || ((!hint.ref || el.getAttribute('data-jsll-ref') === hint.ref) &&
      (!hint.selector || el.matches(hint.selector)) && (!hint.text ||
        [el.textContent, el.placeholder, el.getAttribute('aria-label'), el.labels?.[0]?.textContent]
          .some(text => text?.trim() === hint.text)));
    const ambiguous = list => fail(list.length ? 'ambiguous_form' : 'target_not_found');
    try {
      const candidates = passwords(document).filter(el => match(el, targets.password));
      if (candidates.length !== 1) return ambiguous(candidates);
      const pass = candidates[0];
      const root = pass.form || pass.closest('[role=form],dialog') || pass.parentElement;
      const users = [...root.querySelectorAll('input')].filter(el =>
        el.form === pass.form && editable(el) && account(el) && match(el, targets.username));
      if (users.length > 1 || (!users.length && targets.username)) return ambiguous(users);
      const user = users[0];
      const login = action === 'login';
      const buttons = () => [...root.querySelectorAll('button,input[type=submit],[role=button]')].filter(el =>
        (el.form || null) === pass.form && visible(el) && !el.matches(':disabled,[aria-disabled=true]') &&
        (el.type === 'submit' || /登录|登錄|sign in|log ?in/i.test(el.textContent || el.getAttribute('aria-label'))) &&
        match(el, targets.submit));
      if (login && blocked()) return fail('captcha_or_mfa_detected');
      const submits = login ? buttons() : [];
      if (login && submits.length !== 1) return ambiguous(submits);
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      const write = (el, value) => {
        if (!el.isConnected || !root.contains(el) || !editable(el)) throw Error();
        el.setAttribute('data-jsll-sensitive-field', '1');
        set.call(el, value);
        if (el === pass) filledPassword = true; else filledUsername = true;
        for (const name of ['input', 'change']) el.dispatchEvent(new Event(name, { bubbles: true }));
      };
      if (user) write(user, secret.username);
      if (pass.type !== 'password' || !match(pass, targets.password)) return fail('target_not_found');
      write(pass, secret.password);
      if (pass.value !== secret.password || (user && user.value !== secret.username)) return fail('field_changed');
      const result = { ok: true, filledUsername, filledPassword };
      if (!login) return result;
      if (blocked()) return fail('captcha_or_mfa_detected');
      const current = buttons();
      if (current.length !== 1 || current[0] !== submits[0]) return fail('ambiguous_form');
      const rect = current[0].getBoundingClientRect();
      const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
      if (!current[0].contains(document.elementFromPoint(x, y))) return fail('target_not_found');
      // 隔离世界保存元素身份，不把引用交给页面脚本。
      globalThis.__jsllSubmit = { button: current[0], pass, user };
      return { ...result, submitPoint: { x, y } };
    } catch { return fail('target_not_found'); }
  })()`;
}

export function buildConfirmSubmitScript(x: number, y: number) {
  return `(() => {
    const target = globalThis.__jsllSubmit;
    delete globalThis.__jsllSubmit;
    if (!target) return false;
    ${fields}
    const { button, pass, user } = target;
    return pass.type === 'password' && (button.form || null) === pass.form && editable(pass) && (!user || editable(user)) && visible(button) &&
      !button.matches(':disabled,[aria-disabled=true]') && button.contains(document.elementFromPoint(${x}, ${y})) &&
      !blocked();
  })()`;
}
