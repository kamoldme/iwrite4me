// The writing clipboard lasts for the current tab. Export and guest draft recovery
// are explicit, separate actions.
const WritingClipboard = {
  entry: null,
  owner() { return App.user?.id || (Editor._guestTrial ? 'guest' : null); },
  clear() { this.entry = null; },

  bind(editor) {
    const internalType = 'application/x-iwrite-clipboard';
    let copyingDraft = false;
    const selection = () => {
      const sel = window.getSelection();
      if (!sel?.rangeCount) return null;
      const range = sel.getRangeAt(0);
      return editor.contains(range.commonAncestorContainer) ? range : null;
    };

    const capture = (event) => {
      const selected = selection();
      if (!copyingDraft && (!selected || selected.collapsed)) return;
      event.preventDefault();
      const fragment = document.createElement('div');
      if (!copyingDraft) fragment.appendChild(selected.cloneContents());
      const id = crypto.getRandomValues(new Uint32Array(4)).join('-');
      this.entry = {
        id, owner: this.owner(),
        text: copyingDraft ? editor.innerText : selected.toString(),
        html: copyingDraft ? editor.innerHTML : fragment.innerHTML
      };
      // Only a reference leaves the tab. A later copy from another app replaces it.
      event.clipboardData.setData(internalType, id);
      if (event.type === 'cut' && editor.isContentEditable) document.execCommand('delete');
      App.toast('Copied inside iWrite', 'success');
    };
    // Read-only documents can dispatch copy at the document body.
    for (const type of ['copy', 'cut']) document.addEventListener(type, capture);
    editor.addEventListener('dragstart', event => event.preventDefault());
    document.getElementById('editor-copy-btn').addEventListener('click', () => {
      copyingDraft = true;
      try { document.execCommand('copy'); } finally { copyingDraft = false; }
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
      const data = event.clipboardData;
      if (!data) return;
      if (data.types.includes(internalType)) {
        if (entry && entry.owner === this.owner() && entry.id === data.getData(internalType)) insert(entry);
      } else {
        insert(payload(data));
      }
    });
  }
};
