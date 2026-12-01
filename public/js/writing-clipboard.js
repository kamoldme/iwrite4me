// The writing clipboard lasts for the current tab. Export and guest draft recovery
// are explicit, separate actions.
const WritingClipboard = {
  entry: null,
  owner() { return App.user?.id || (Editor._guestTrial ? 'guest' : null); },
  clear() { this.entry = null; },

  bind(editor) {
    const dialog = document.getElementById('device-paste-dialog');
    const importButton = document.getElementById('tools-device-paste');
    const source = document.getElementById('device-paste-source');
    let insertionRange;
    const selection = () => {
      const sel = window.getSelection();
      if (!sel?.rangeCount) return null;
      const range = sel.getRangeAt(0);
      return editor.contains(range.commonAncestorContainer) ? range : null;
    };

    const capture = (event) => {
      const selected = selection();
      if (!selected || selected.collapsed) return;
      event.preventDefault();
      const fragment = document.createElement('div');
      fragment.appendChild(selected.cloneContents());
      this.entry = { owner: this.owner(), text: window.getSelection().toString(), html: fragment.innerHTML };
      if (event.type === 'cut' && editor.isContentEditable) document.execCommand('delete');
      App.toast('Copied inside iWrite', 'success');
    };
    // Read-only documents can dispatch copy at the document body.
    for (const type of ['copy', 'cut']) document.addEventListener(type, capture);
    editor.addEventListener('dragstart', event => event.preventDefault());
    document.getElementById('editor-copy-btn').addEventListener('click', () => {
      this.entry = { owner: this.owner(), text: editor.innerText, html: editor.innerHTML };
      App.toast('Draft copied inside iWrite', 'success');
    });

    const insert = ({ text, html }) => {
      if (!editor.isContentEditable || (!text && !html)) return;
      const selectedWords = (window.getSelection().toString().match(/\S+/g) || []).length;
      const available = Math.max(0, Editor.getWordLimit() - Editor._totalWordCount() + selectedWords);
      const words = [...text.matchAll(/\S+/g)];
      if (words.length > available) {
        if (available) {
          const last = words[available - 1];
          document.execCommand('insertText', false, text.slice(0, last.index + last[0].length));
        }
        App.toast('Session word limit reached', 'info');
        return;
      }
      const formatted = html && WritingHtml.sanitizeFragment(html);
      document.execCommand(formatted ? 'insertHTML' : 'insertText', false, formatted || text);
    };
    const payload = data => ({ text: data.getData('text/plain'), html: data.getData('text/html') });
    editor.addEventListener('paste', event => {
      if (!editor.isContentEditable) return;
      event.preventDefault();
      const entry = this.entry;
      insert(entry && entry.owner === this.owner() ? entry : payload(event.clipboardData));
    });

    importButton.addEventListener('click', () => {
      if (!editor.isContentEditable) return App.toast('Open the draft for editing to paste', 'info');
      insertionRange = selection()?.cloneRange();
      document.getElementById('editor-tools-menu').style.display = 'none';
      source.value = '';
      dialog.showModal();
      source.focus();
    });
    const importText = value => {
      dialog.close();
      editor.focus();
      if (insertionRange && editor.contains(insertionRange.commonAncestorContainer)) {
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(insertionRange);
      }
      insert(value);
      insertionRange = null;
    };
    source.addEventListener('paste', event => {
      event.preventDefault();
      importText(payload(event.clipboardData));
    });
    document.getElementById('device-paste-cancel').onclick = () => dialog.close();
  }
};
