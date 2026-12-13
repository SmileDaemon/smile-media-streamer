// Show password: adds an eye button to every password box (including ones added later)
// so people can check what they typed. The text is hidden again when the form is sent
// or the box loses focus to somewhere other than its button.
(() => {
  const EYE = '👁', HIDE = '🙈';

  // While shown the box is type=text, so phone keyboards would offer (and learn) what's typed: turn that off,
  // and put the box's own settings back when it's hidden again.
  const NO_LEARN = { autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false' };
  function setShown(input, btn, shown) {
    if (shown && !input._pwSaved) {
      input._pwSaved = Object.fromEntries(Object.keys(NO_LEARN).map(k => [k, input.getAttribute(k)]));
      for (const [k, v] of Object.entries(NO_LEARN)) input.setAttribute(k, v);
    } else if (!shown && input._pwSaved) {
      for (const [k, v] of Object.entries(input._pwSaved)) v == null ? input.removeAttribute(k) : input.setAttribute(k, v);
      input._pwSaved = null;
    }
    input.type = shown ? 'text' : 'password';
    btn.textContent = shown ? HIDE : EYE;
    btn.setAttribute('aria-pressed', String(shown));
    btn.title = btn.ariaLabel = shown ? 'Hide password' : 'Show password';
  }

  function enhance(input) {
    if (input.dataset.pwToggle) return;
    input.dataset.pwToggle = '1';
    const hadFocus = document.activeElement === input;
    const wrap = document.createElement('span');
    wrap.className = 'pw-wrap' + (input.classList.contains('small-input') ? ' small' : '');
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'pw-toggle'; btn.tabIndex = 0;
    input.replaceWith(wrap);
    wrap.append(input, btn);
    setShown(input, btn, false);
    if (hadFocus) input.focus();

    // Keep the box focused (so a phone keyboard stays up) and the caret where it was. pointerdown covers touch,
    // pen and mouse; mousedown is kept for browsers that still move focus on it.
    let sel = null;
    const keep = e => {
      if (document.activeElement === input) sel = [input.selectionStart, input.selectionEnd];
      e.preventDefault();
    };
    btn.addEventListener('pointerdown', keep);
    btn.addEventListener('mousedown', keep);
    btn.addEventListener('click', () => {
      const [start, end] = sel || [input.value.length, input.value.length];
      sel = null;
      setShown(input, btn, input.type === 'password');
      if (document.activeElement !== input) input.focus({ preventScroll: true });
      try { input.setSelectionRange(start, end); } catch {}
    });
    input.addEventListener('blur', e => { if (e.relatedTarget !== btn) setShown(input, btn, false); });
    input.form?.addEventListener('submit', () => setShown(input, btn, false), true);
  }

  const scan = root => {
    if (root.matches?.('input[type=password]')) enhance(root);
    root.querySelectorAll?.('input[type=password]').forEach(enhance);
  };
  scan(document);
  new MutationObserver(list => { for (const m of list) m.addedNodes.forEach(n => n.nodeType === 1 && scan(n)); })
    .observe(document.documentElement, { childList: true, subtree: true });
})();
