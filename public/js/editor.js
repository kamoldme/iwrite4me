const Editor = {
  active: false,
  mode: 'normal',
  duration: 15,
  startTime: null,
  documentId: null,
  autoSaveInterval: null,
  timerInterval: null,
  dangerInterval: null,
  sessionSaveInterval: null,
  _heartbeatInterval: null,
  lastKeystroke: null,
  dangerThreshold: 6000,
  dangerVariant: 'classic',
  heartsTotal: 3,
  heartsLeft: 3,
  _chillExpiring: false,
  tabLeftTime: null,
  tabGracePeriod: 10,
  abandoned: false,
  wordMilestones: [50, 100, 250, 500, 1000, 2500],
  lastWordMilestone: 0,
  isEditing: false,
  isDirty: false,
  originalContent: '',
  originalTitle: '',
  _editChangeHandler: null,
  _fullscreenActive: false,   // tracks whether we requested fullscreen
  _blurCooldown: false,       // prevents blur firing on harmless clicks
  tabCountdown: null,         // timeout for leaving the tab
  targetWords: 0,             // target word count (0 = no target)
  sessionTopic: '',           // essay question / topic
  _lastMotivateAt: 0,         // last word count when motivate was shown
  _currentFont: 'sans',       // current font family
  _audioPlaying: false,       // whether audio is playing
  _ytPlayer: null,            // YouTube iframe

  get textarea() { return document.getElementById('editor-textarea'); },
  get container() { return document.getElementById('editor-container'); },
  get timerEl() { return document.getElementById('editor-timer'); },
  get wordCountEl() { return document.getElementById('editor-word-count'); },
  get titleInput() { return document.getElementById('editor-title'); },
  get modeBadge() { return document.getElementById('editor-mode-badge'); },
  get dangerProgress() { return document.getElementById('danger-progress'); },
  get dangerProgressBar() { return document.getElementById('danger-progress-bar'); },
  get vignette() { return document.getElementById('screen-vignette'); },
  get tabWarning() { return document.getElementById('tab-warning'); },
  get tabWarningTimer() { return document.getElementById('tab-warning-timer'); },

  _saveSessionState() {
    if (this._guestTrial && this.active) {
      try {
        const trial = JSON.parse(localStorage.getItem('iwrite_guest_trial') || '{}');
        if (!trial.token) return;
        Object.assign(trial, { title: this.titleInput.value, content: this._serializeTabs(), tabFonts: this._serializeTabFonts(), activeTabIdx: this._activeTabIdx });
        localStorage.setItem('iwrite_guest_trial', JSON.stringify(trial));
        this._lastSavedAt = Date.now();
        return true;
      } catch { App.toast('Could not save the draft on this device. Copy your writing before leaving.', 'error'); return false; }
    }
    if (!this.active || !this.documentId) return;
    try {
      localStorage.setItem('editor_session', JSON.stringify({
        active: true,
        documentId: this.documentId,
        startTime: this.startTime,
        duration: this.duration,
        mode: this.mode,
        lastKeystroke: this.lastKeystroke,
        title: this.titleInput.value,
        content: this._serializeTabs(),
        tabFonts: this._serializeTabFonts(),
        activeTabIdx: this._activeTabIdx
      }));
    } catch {}
  },

  _clearSessionState() {
    try {
      localStorage.removeItem('editor_session');
    } catch {}
  },

  async _sendHeartbeat() {
    if (!this.active) return;
    try {
      await API.request('/documents/heartbeat', { method: 'POST' });
    } catch {}
  },

  _getSessionState() {
    try {
      const data = localStorage.getItem('editor_session');
      return data ? JSON.parse(data) : null;
    } catch {
      return null;
    }
  },

  // ===== Tabs — multiple drafts/notes living inside the one session doc.
  // Persisted in the single `content` field via an invisible HTML-comment
  // marker between tabs, so no server schema change is needed and older
  // single-tab documents load back in unchanged (no marker = one tab).
  _tabMarkerRe: /<!--iwrite-tab:([^>]*?)-->/g,

  _initTabs(html, tabFonts, activeTabIdx = 0) {
    const re = new RegExp(this._tabMarkerRe.source, 'g');
    const parts = (html || '').split(re);
    if (parts.length <= 1) {
      this._tabs = [{ name: 'Draft', html: html || '' }];
    } else {
      this._tabs = [];
      // parts[0] is whatever preceded the first marker (should be empty for
      // documents we wrote ourselves, but keep it if a legacy doc has it).
      if (parts[0]) this._tabs.push({ name: 'Draft', html: parts[0] });
      for (let i = 1; i < parts.length; i += 2) {
        this._tabs.push({ name: parts[i] || 'Draft', html: parts[i + 1] || '' });
      }
    }
    const fallback = this._defaultFont();
    this._tabs.forEach((tab, i) => { tab.font = this._validFont(tabFonts?.[i]) ? tabFonts[i] : fallback; });
    this._activeTabIdx = Number.isInteger(activeTabIdx) && this._tabs[activeTabIdx] ? activeTabIdx : 0;
    this.textarea.innerHTML = this._tabs[this._activeTabIdx].html;
    this.setFont(this._tabs[this._activeTabIdx].font, { persistDefault: false, markDirty: false });
    this._renderTabsList();
  },

  _serializeTabs() {
    if (this._tabs && this._tabs[this._activeTabIdx]) this._tabs[this._activeTabIdx].html = this.textarea.innerHTML;
    if (!this._tabs || this._tabs.length <= 1) return (this._tabs && this._tabs[0] && this._tabs[0].html) || this.textarea.innerHTML;
    return this._tabs.map(t => `<!--iwrite-tab:${t.name}-->${t.html}`).join('');
  },

  _serializeTabFonts() {
    return (this._tabs || []).map(tab => this._validFont(tab.font) ? tab.font : this._defaultFont());
  },

  _tabWordCount(html) {
    const text = (html || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ');
    return text.trim().split(/\s+/).filter(Boolean).length;
  },

  _renderTabsList() {
    const list = document.getElementById('editor-tabs-list');
    if (!list || !this._tabs) return;
    const canDelete = this._tabs.length > 1;
    list.innerHTML = this._tabs.map((t, i) => {
      const words = i === this._activeTabIdx ? this.getWordCount() : this._tabWordCount(t.html);
      return `<button class="editor-tab-row${i === this._activeTabIdx ? ' active' : ''}" data-tab-idx="${i}">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14,2 14,8 20,8"/></svg>
        <span class="editor-tab-name">${App.escapeHtml(t.name)}</span>
        <span class="editor-tab-words">${words}</span>
        ${canDelete ? `<span class="editor-tab-delete" role="button" data-tab-delete-idx="${i}" title="Delete tab"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></span>` : ''}
      </button>`;
    }).join('');
  },

  async _deleteTab(idx) {
    if (!this._tabs || this._tabs.length <= 1 || !this._tabs[idx]) return;
    const ok = await App.showConfirm(`Delete "${this._tabs[idx].name}"? This can't be undone.`);
    if (!ok) return;
    if (idx !== this._activeTabIdx) this._tabs[this._activeTabIdx].html = this.textarea.innerHTML;
    this._tabs.splice(idx, 1);
    if (this._activeTabIdx >= this._tabs.length) this._activeTabIdx = this._tabs.length - 1;
    else if (this._activeTabIdx > idx) this._activeTabIdx -= 1;
    this.textarea.innerHTML = this._tabs[this._activeTabIdx].html;
    this.setFont(this._tabs[this._activeTabIdx].font, { persistDefault: false, markDirty: false });
    if (this.isEditing) this.isDirty = true;
    if (this.active) this._saveSessionState();
    this._renderTabsList();
    this.updateWordCount();
  },

  _switchTab(idx) {
    if (!this._tabs || idx === this._activeTabIdx || !this._tabs[idx]) return;
    this._tabs[this._activeTabIdx].html = this.textarea.innerHTML;
    this._activeTabIdx = idx;
    this.textarea.innerHTML = this._tabs[idx].html;
    this.setFont(this._tabs[idx].font, { persistDefault: false, markDirty: false });
    if (this.active) this._saveSessionState();
    this._renderTabsList();
    this.updateWordCount();
    this.textarea.focus();
  },

  _addTab() {
    if (!this._tabs) return;
    this._tabs[this._activeTabIdx].html = this.textarea.innerHTML;
    this._tabs.push({ name: `Draft ${this._tabs.length + 1}`, html: '', font: this._defaultFont() });
    this._activeTabIdx = this._tabs.length - 1;
    this.textarea.innerHTML = '';
    this.setFont(this._tabs[this._activeTabIdx].font, { persistDefault: false, markDirty: false });
    if (this.isEditing) this.isDirty = true;
    if (this.active) this._saveSessionState();
    this._renderTabsList();
    this.updateWordCount();
    this.textarea.focus();
  },

  _syncTabName() {
    if (!this._tabs || !this._tabs[this._activeTabIdx]) return;
    if (this._tabs.length === 1) this._tabs[0].name = (this.titleInput.value || '').trim() || 'Draft';
    this._renderTabsList();
  },

  _renameTab(idx) {
    if (!this._tabs || !this._tabs[idx]) return;
    const row = document.querySelector(`.editor-tab-row[data-tab-idx="${idx}"]`);
    const nameEl = row && row.querySelector('.editor-tab-name');
    if (!nameEl || row.querySelector('.editor-tab-rename-input')) return;
    const current = this._tabs[idx].name;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'editor-tab-rename-input';
    input.value = current;
    input.maxLength = 40;
    nameEl.replaceWith(input);
    input.focus();
    input.select();
    const commit = () => {
      this._tabs[idx].name = input.value.trim() || current;
      if (this._tabs[idx].name !== current) {
        if (this.isEditing) this.isDirty = true;
        if (this.active) this._saveSessionState();
      }
      this._renderTabsList();
    };
    input.addEventListener('blur', commit, { once: true });
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') input.blur();
      else if (e.key === 'Escape') { input.value = current; input.blur(); }
    });
  },

  async start(duration, mode, opts = {}) {
    this._guestTrial = !!opts.guestTrial;
    if (mode !== 'zen') this._primeTabAlarm();
    this.duration = duration;
    this.mode = mode;
    this.abandoned = false;
    this.lastWordMilestone = 0;
    this._lastMotivateAt = 0;
    this.isEditing = false;
    this.isDirty = false;
    this.targetWords = opts.targetWords || 0;
    const targetWordsInput = document.getElementById('editor-target-words');
    if (targetWordsInput) targetWordsInput.value = this.targetWords || '';
    this.sessionTopic = opts.topic || '';
    // Custom danger threshold (Pro feature)
    if (opts.dangerThreshold) this.dangerThreshold = opts.dangerThreshold;
    if (opts.tabGracePeriod) this.tabGracePeriod = opts.tabGracePeriod;
    this.dangerVariant = (mode === 'dangerous' && opts.dangerVariant === 'chill') ? 'chill' : 'classic';
    this.heartsTotal = 3;
    this.heartsLeft = 3;
    this._chillExpiring = false;
    if (typeof CommentSystem !== 'undefined') CommentSystem.destroy();

    if (this._guestTrial) {
      this.documentId = null;
    } else try {
      this._createRequestId = this._createRequestId || (window.crypto?.randomUUID?.() || null);
      const doc = await API.createDocument(this.titleInput.value || 'Untitled', '', mode, this.sessionTopic, this.dangerVariant, this._createRequestId);
      this.documentId = doc.id;
      this._createRequestId = null;
      App._pendingDocumentTitle = '';
      App.refreshSessionQuota();
    } catch (error) {
      if (error.code === 'SESSION_DAILY_LIMIT') {
        this._createRequestId = null;
        App.showSessionQuotaLimit(error.quota);
        return;
      }
      App.toast('Failed to create document', 'error');
      return;
    }

    // Enter fullscreen for Time + Dangerous (Zen has no tab-lock)
    this._fullscreenActive = false;
    if (mode !== 'zen' && !this._guestTrial && !document.hidden) {
      try {
        const el = document.documentElement;
        const req = el.requestFullscreen || el.webkitRequestFullscreen || el.mozRequestFullScreen || el.msRequestFullscreen;
        if (req) {
          await req.call(el).then(() => { this._fullscreenActive = true; }).catch(() => {});
        }
      } catch(e) {}
    }

    if (mode === 'dangerous') {
      await this.runCountdown();
    }

    this.startTime = this._guestTrial ? new Date(opts.guestTrial.startedAt).getTime() : Date.now();
    this.lastKeystroke = Date.now();
    this._pausedMs = 0;
    this._pauseStart = null;
    this._activeWritingSeconds = 0;

    this.container.classList.add('active');
    document.body.classList.add('editor-active');
    this.textarea.innerHTML = '';
    this.textarea.contentEditable = 'true';
    this.textarea.focus();
    this._baseWordCount = 0;
    this._lastSavedAt = null;
    this._tabs = [{ name: 'Draft', html: '', font: this._defaultFont() }];
    this._activeTabIdx = 0;
    if (this._guestTrial && opts.guestTrial.content) this._initTabs(opts.guestTrial.content, opts.guestTrial.tabFonts, opts.guestTrial.activeTabIdx);
    this.setFont(this._tabs[this._activeTabIdx].font, { persistDefault: false, markDirty: false });
    this._renderTabsList();
    this._lastMove = Date.now();
    this.container.classList.remove('chrome-hidden');
    document.getElementById('status-bar').classList.remove('chrome-hidden');
    this.active = true;
    if (this._originalTabTitle == null) this._originalTabTitle = document.title;
    document.title = 'Writing in progress…';

    // Show correct buttons for active session
    // In dangerous mode or duel mode, hide the Complete button — session ends only when time runs out
    const isDuel = !!sessionStorage.getItem('activeDuel');
    const saveBtn = document.getElementById('editor-save-btn');
    saveBtn.style.display = (mode === 'dangerous' || isDuel) ? 'none' : 'inline-flex';
    // Gray out Complete button if early complete limit reached (skip during maintenance and word limit)
    const currentMonth = new Date().toISOString().slice(0, 7);
    const maintenanceActive = App._maintActive;
    const earlyUsed = (App.user.earlyCompletesMonth === currentMonth) ? (App.user.earlyCompletes || 0) : 0;
    const earlyLimit = App.user.plan === 'premium' ? 15 : 3;
    const atWordLimit = this.getWordCount() >= this.getWordLimit();
    const isUnlimited = this.duration === 0;
    if (earlyUsed >= earlyLimit && !maintenanceActive && !atWordLimit && !isUnlimited) {
      saveBtn.classList.add('btn-disabled');
      saveBtn.style.opacity = '0.4';
    } else {
      saveBtn.classList.remove('btn-disabled');
      saveBtn.style.opacity = '';
    }
    // Disable Copy button during sessions (allowed only during maintenance)
    const copyBtn = document.getElementById('editor-copy-btn');
    if (!maintenanceActive) {
      copyBtn.classList.add('btn-disabled');
      copyBtn.style.opacity = '0.4';
      copyBtn.style.cursor = 'not-allowed';
    } else {
      copyBtn.classList.remove('btn-disabled');
      copyBtn.style.opacity = '';
      copyBtn.style.cursor = '';
    }
    document.getElementById('editor-edit-btn').style.display = 'none';
    document.getElementById('editor-save-edit-btn').style.display = 'none';
    document.getElementById('editor-comment-history-btn').style.display = 'none';
    // Only show formatting bar in normal mode
    document.getElementById('formatting-toolbar').style.display = mode === 'dangerous' ? 'none' : 'flex';
    document.getElementById('status-bar').style.display = 'flex';
    this.titleInput.readOnly = false;

    this.modeBadge.textContent = mode === 'dangerous' ? 'Dangerous Mode' : mode === 'zen' ? 'Zen Mode' : mode === 'research' ? 'Research Mode' : mode === 'duel' ? 'Duel Mode' : 'Time Mode';
    this.modeBadge.className = `editor-mode-badge ${mode}`;
    // Show session controls (swap add-time buttons for duel mode)
    document.getElementById('editor-timer').style.display = '';
    document.getElementById('editor-timer-toggle').style.display = '';
    // Hide +1m/+5m for duels (fixed window) and Zen (no timer pressure / no XP — pointless)
    document.querySelector('.editor-add-time').style.display = (isDuel || mode === 'zen' || this._guestTrial) ? 'none' : '';
    document.getElementById('duel-add-time-btn').style.display = isDuel ? '' : 'none';
    this._timerHidden = false;
    this._timerMasked = false;
    document.getElementById('timer-eye-open').style.display = '';
    document.getElementById('timer-eye-closed').style.display = 'none';

    if (mode === 'dangerous') {
      this.container.classList.add('dangerous-active');
      this.dangerProgress.style.display = '';
      this._renderHearts();
      this.startDangerMode();
    } else {
      this.dangerProgress.style.display = 'none';
      const h = document.getElementById('editor-hearts');
      if (h) h.style.display = 'none';
    }

    if (mode === 'research') {
      // Auto-open and dock the research sidebar
      setTimeout(() => {
        if (typeof App !== 'undefined' && App._openResearch) {
          App._openResearch();
          const drawer = document.getElementById('research-drawer');
          const editorEl = document.getElementById('editor-container');
          if (drawer && !drawer.classList.contains('docked')) {
            drawer.classList.add('docked');
            if (editorEl) editorEl.classList.add('has-docked-research');
            try { localStorage.setItem('iwrite_research_docked', '1'); } catch {}
          }
        }
      }, 100);
    }

    this.timerInterval = setInterval(() => this.updateTimer(), 100);
    this.autoSaveInterval = setInterval(() => this.autoSave(), 10000);

    this.textarea.addEventListener('input', this.onInput);
    if (this._guestTrial) this.titleInput.addEventListener('input', this._guestTitleSave = () => this._saveSessionState());
    this.textarea.addEventListener('keydown', this.onKeydown);
    this.textarea.addEventListener('paste', this.onPaste);
    this.loadWritingPrefs();
    if (!this._guestTrial) {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
      document.addEventListener('fullscreenchange', this.onFullscreenChange);
      window.addEventListener('blur', this.onWindowBlur);
      window.addEventListener('focus', this.onWindowFocus);
      this._startFocusCheck();
      // The writer may have left while the session document was being created.
      if (document.hidden || !document.hasFocus()) this.onTabLeave();
    }
    if (mode !== 'dangerous') this.bindFormatting();
    this.updateWordCount();

    // Block all copying during active session
    if (!this._guestTrial) this._blockCopy();

    // Save session state periodically so it survives page refresh
    this.sessionSaveInterval = setInterval(() => this._saveSessionState(), 5000);
    this._saveSessionState();

    // Heartbeat: tell server this user is actively writing (for "Writing Now" counter)
    if (!this._guestTrial) {
      this._heartbeatInterval = setInterval(() => this._sendHeartbeat(), 5000);
      this._sendHeartbeat();
    }

    // Show target word count in status bar
    this._updateWordsRemaining();
    this._syncTabName();
    this.updateWordCount();

    // Duel mode: start polling opponent word count, sync timer from server
    this._duelInfo = null;
    this._duelEndAt = null;
    try {
      const duelData = sessionStorage.getItem('activeDuel');
      if (duelData) {
        this._duelInfo = JSON.parse(duelData);
        this._duelEndAt = this._duelInfo.endAt ? new Date(this._duelInfo.endAt).getTime() : null;
        this._startDuelPolling();
      }
    } catch {}

    // Fullscreen already requested before countdown; just init blur cooldown
    this._blurCooldown = false;
  },

  bindFormatting() {
    document.querySelectorAll('.fmt-btn[data-command]').forEach(btn => {
      btn.onmousedown = (e) => {
        e.preventDefault();
        document.execCommand(btn.dataset.command, false, null);
        this.updateFormatButtons();
      };
    });

    document.querySelectorAll('.fmt-color-btn').forEach(btn => {
      btn.onmousedown = (e) => {
        e.preventDefault();
        document.execCommand('foreColor', false, btn.dataset.color);
      };
    });

    // Font size +/- in format bar
    const sizeDown = document.getElementById('fmt-size-down');
    const sizeUp = document.getElementById('fmt-size-up');
    if (sizeDown) sizeDown.onmousedown = (e) => { e.preventDefault(); this._changeFontSize(-1, 'fmt-size-label'); };
    if (sizeUp) sizeUp.onmousedown = (e) => { e.preventDefault(); this._changeFontSize(1, 'fmt-size-label'); };

    const size = document.getElementById('fmt-size-label');
    const styles = document.getElementById('fmt-paragraph');
    const layout = document.getElementById('fmt-layout');
    const restore = () => {
      this.textarea.focus();
      const range = this._formatRange;
      if (range && this.textarea.contains(range.commonAncestorContainer)) {
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
    };
    for (const control of [size, styles, layout]) {
      control.onpointerdown = () => this._rememberFormatRange();
    }
    size.onchange = () => {
      const value = size.valueAsNumber;
      restore();
      if (Number.isFinite(value)) this._setPointSize(value);
    };
    size.onkeydown = event => {
      if (event.key === 'Enter') { event.preventDefault(); size.blur(); restore(); }
    };
    styles.onchange = () => {
      const tag = styles.value;
      restore();
      document.execCommand('formatBlock', false, tag);
      this.updateFormatButtons();
    };
    layout.onchange = () => {
      const [name, value] = layout.value.split(':');
      restore();
      if (value) this._spaceParagraphs(name, value);
      else if (name) document.execCommand(name);
      layout.value = '';
      this.updateFormatButtons();
    };
    this.textarea.addEventListener('input', this._finishPointSize, true);
    document.addEventListener('selectionchange', this._onSelectionChange);
  },

  _rememberFormatRange() {
    const sel = window.getSelection();
    if (sel?.rangeCount && this.textarea.contains(sel.getRangeAt(0).commonAncestorContainer)) {
      this._formatRange = sel.getRangeAt(0).cloneRange();
    }
  },

  _selectionElement() {
    const node = window.getSelection()?.focusNode;
    if (!node || !this.textarea.contains(node)) return null;
    return node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  },

  _changeFontSize(direction) {
    const element = this._selectionElement();
    if (element) this._setPointSize(Math.round(parseFloat(getComputedStyle(element).fontSize) * .75) + direction);
  },

  _setPointSize(points) {
    const element = this._selectionElement();
    if (!element || !this.textarea.isContentEditable) return;
    this._pendingPointSize = Math.min(96, Math.max(6, points));
    // Reserve one native size as a transient marker. A collapsed selection
    // produces the marker on the next keystroke. Preserve legacy size-7 text.
    this.textarea.querySelectorAll('font[size="7"]').forEach(font => {
      font.style.fontSize = getComputedStyle(font).fontSize;
      font.removeAttribute('size');
    });
    document.execCommand('styleWithCSS', false, false);
    document.execCommand('fontSize', false, '7');
    this._finishPointSize();
  },

  _finishPointSize() {
    if (!Editor._pendingPointSize) return;
    const fonts = Editor.textarea.querySelectorAll('font[size="7"]');
    for (const font of fonts) {
      font.removeAttribute('size');
      font.style.fontSize = Editor._pendingPointSize + 'pt';
    }
    if (fonts.length) Editor._pendingPointSize = null;
  },

  _spaceParagraphs(property, value) {
    if (!this._selectionElement()) return;
    const blocks = 'p, div, li, blockquote, h1, h2, h3, h4, h5, h6';
    const sel = window.getSelection();
    if (this._selectionElement().closest(blocks) === this.textarea) document.execCommand('formatBlock', false, 'p');
    const range = sel.getRangeAt(0);
    const selected = Array.from(this.textarea.querySelectorAll(blocks)).filter(block =>
      range.intersectsNode(block) && !block.querySelector(blocks));
    selected.forEach(block => { block.style[property] = value; });
    if (selected.length) this.textarea.dispatchEvent(new Event('input', { bubbles: true }));
  },

  _onSelectionChange() {
    Editor._rememberFormatRange();
    Editor.updateFormatButtons();
  },

  updateFormatButtons() {
    const element = this._selectionElement();
    if (!element) return;
    const points = Math.round(parseFloat(getComputedStyle(element).fontSize) * .75 * 10) / 10;
    const size = document.getElementById('fmt-size-label');
    if (document.activeElement !== size) size.value = this._pendingPointSize || points;
    document.getElementById('sel-size-label').textContent = this._pendingPointSize || points;
    document.getElementById('fmt-paragraph').value = element.closest('h1,h2,h3,h4,blockquote')?.localName || 'p';
    document.querySelectorAll('.fmt-btn[data-command]').forEach(btn => {
      try { btn.classList.toggle('active', document.queryCommandState(btn.dataset.command)); } catch {}
    });
  },

  runCountdown() {
    return new Promise(resolve => {
      const overlay = document.getElementById('danger-countdown');
      const numEl = document.getElementById('danger-countdown-num');
      overlay.classList.add('active');
      let count = 5;
      numEl.textContent = count;
      const interval = setInterval(() => {
        count--;
        if (count <= 0) {
          clearInterval(interval);
          overlay.classList.remove('active');
          resolve();
        } else {
          numEl.textContent = count;
        }
      }, 1000);
    });
  },

  onPaste: (e) => {
    // Block paste if it would exceed word limit
    if ((Editor.active || Editor.isEditing) && App.user) {
      const limit = Editor.getWordLimit();
      const currentWords = Editor.getWordCount();
      if (currentWords >= limit) {
        e.preventDefault();
        return;
      }
      const pasteText = (e.clipboardData || window.clipboardData).getData('text');
      const pasteWords = pasteText.trim().split(/\s+/).filter(Boolean).length;
      if (currentWords + pasteWords > limit) {
        e.preventDefault();
        const remaining = limit - currentWords;
        const trimmed = pasteText.trim().split(/\s+/).slice(0, remaining).join(' ');
        document.execCommand('insertText', false, trimmed);
        Editor.updateWordCount();
      }
    }
  },

  onInput: () => {
    const _now = Date.now();
    // Accumulate real typing time — only count gaps < 30s between inputs
    if (Editor.lastKeystroke && (_now - Editor.lastKeystroke) < 30000) {
      Editor._activeWritingSeconds += (_now - Editor.lastKeystroke) / 1000;
    }
    Editor.lastKeystroke = _now;

    // Auto-replace shortcuts (-- → em dash, * → bullet)
    Editor._handleAutoReplace();

    // Hard enforce word limit (catches dictation, drag-drop, extensions, IME)
    if ((Editor.active || Editor.isEditing) && App.user) {
      const limit = Editor.getWordLimit();
      const words = Editor.getWordCount();
      if (words > limit) {
        const sel = window.getSelection();
        const text = Editor.textarea.innerText || '';
        const wordArr = text.trim().split(/\s+/);
        const trimmed = wordArr.slice(0, limit).join(' ');
        Editor.textarea.innerText = trimmed;
        // Move cursor to end
        const range = document.createRange();
        range.selectNodeContents(Editor.textarea);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }

    Editor.updateWordCount();
    if (Editor._guestTrial) Editor._saveSessionState();
    Editor._updateWordsRemaining();
    Editor._checkMotivation();
    Editor.textarea.style.color = '';
    Editor.textarea.style.opacity = '1';
    Editor.textarea.classList.remove('fading');
    Editor.vignette.classList.remove('active');
    Editor.vignette.style.opacity = 0;

    if (Editor._focusMode) Editor._updateFocusLine();
  },

  onKeydown: (e) => {
    if (Editor.active && Editor.mode !== 'zen' && (!Editor._tabAlarmContext || Editor._tabAlarmContext.state === 'suspended')) Editor._primeTabAlarm();
    // Typewriter sound — fire on character keys, space, enter, backspace
    if (Editor._typewriterSound && e.key && (e.key.length === 1 || e.key === 'Enter' || e.key === 'Backspace')) {
      Editor._playTypeClick(e.key);
    }
    // Block new words at word limit (allow delete, backspace, arrows, shortcuts)
    if ((Editor.active || Editor.isEditing) && App.user) {
      const limit = Editor.getWordLimit();
      const words = Editor.getWordCount();
      if (words >= limit) {
        const allowed = ['Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
          'Home', 'End', 'PageUp', 'PageDown', 'Escape', 'Tab', 'Shift', 'Control', 'Alt', 'Meta',
          'CapsLock', 'F1','F2','F3','F4','F5','F6','F7','F8','F9','F10','F11','F12'];
        if (!allowed.includes(e.key) && !e.ctrlKey && !e.metaKey) {
          e.preventDefault();
          return;
        }
      }
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      document.execCommand('insertText', false, '  ');
      return;
    }
    // ArrowDown: if at the last line of a blockquote → exit the quote into a new line.
    // If at the last line of the editor (nothing below) → append a new empty line.
    if (e.key === 'ArrowDown' && !e.shiftKey) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount && sel.isCollapsed) {
        const range = sel.getRangeAt(0);

        // Helper: is caret effectively at the end of `container` (only whitespace/empty after)?
        const isAtEndOf = (container) => {
          if (!container) return false;
          try {
            const after = document.createRange();
            after.setStart(range.endContainer, range.endOffset);
            after.setEnd(container, container.childNodes.length);
            const remaining = after.toString().replace(/\u200B/g, '');
            return remaining.replace(/\s+/g, '') === '';
          } catch {
            return false;
          }
        };

        // Find enclosing blockquote, if any
        let node = sel.anchorNode;
        let bq = null;
        while (node && node !== Editor.textarea) {
          if (node.nodeName === 'BLOCKQUOTE') { bq = node; break; }
          node = node.parentNode;
        }

        if (bq && isAtEndOf(bq)) {
          e.preventDefault();
          const newDiv = document.createElement('div');
          newDiv.innerHTML = '<br>';
          bq.parentNode.insertBefore(newDiv, bq.nextSibling);
          const r = document.createRange();
          r.setStart(newDiv, 0);
          r.collapse(true);
          sel.removeAllRanges();
          sel.addRange(r);
          Editor.updateFormatButtons && Editor.updateFormatButtons();
          return;
        }

        if (isAtEndOf(Editor.textarea)) {
          e.preventDefault();
          const newDiv = document.createElement('div');
          newDiv.innerHTML = '<br>';
          Editor.textarea.appendChild(newDiv);
          const r = document.createRange();
          r.setStart(newDiv, 0);
          r.collapse(true);
          sel.removeAllRanges();
          sel.addRange(r);
          Editor.updateFormatButtons && Editor.updateFormatButtons();
          return;
        }
      }
    }
    // Keyboard shortcuts for formatting
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey) {
      switch (e.key.toLowerCase()) {
        case 'b':
          e.preventDefault();
          document.execCommand('bold', false, null);
          Editor.updateFormatButtons();
          break;
        case 'i':
          e.preventDefault();
          document.execCommand('italic', false, null);
          Editor.updateFormatButtons();
          break;
        case 'u':
          e.preventDefault();
          document.execCommand('underline', false, null);
          Editor.updateFormatButtons();
          break;
      }
    }
  },

  _handleAutoReplace() {
    const sel = window.getSelection();
    if (!sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    if (!range.collapsed) return;

    const node = range.startContainer;
    if (node.nodeType !== Node.TEXT_NODE) return;
    const text = node.textContent;
    const offset = range.startOffset;

    // Smart punctuation: curly quotes + ellipsis (toggle: iwrite_smart_punct)
    if (Editor._smartPunct) {
      const setCaret = (n, pos) => {
        const r = document.createRange();
        r.setStart(n, pos); r.collapse(true);
        sel.removeAllRanges(); sel.addRange(r);
      };
      // "..." → "…"
      if (offset >= 3 && text.slice(offset - 3, offset) === '...') {
        node.textContent = text.slice(0, offset - 3) + '…' + text.slice(offset);
        setCaret(node, offset - 2);
        return;
      }
      // straight quote just typed → curly (opening vs closing by preceding char)
      const ch = text[offset - 1];
      if (ch === '"' || ch === "'") {
        const prev = offset >= 2 ? text[offset - 2] : '';
        const opensContext = offset < 2 || prev === '' || /[\s(\[{—–>-]/.test(prev);
        const repl = ch === '"'
          ? (opensContext ? '“' : '”')
          : (opensContext ? '‘' : '’');
        node.textContent = text.slice(0, offset - 1) + repl + text.slice(offset);
        setCaret(node, offset);
        return;
      }
    }

    // "-- " → "— " (em dash)
    if (offset >= 3 && text.slice(offset - 3, offset) === '-- ') {
      node.textContent = text.slice(0, offset - 3) + '\u2014 ' + text.slice(offset);
      const newRange = document.createRange();
      newRange.setStart(node, offset - 3 + 2); // after "— "
      newRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(newRange);
      return;
    }

    // "* " at start of line → bullet list item
    if (offset >= 2 && text.slice(offset - 2, offset) === '* ') {
      // Only trigger at the start of a line (nothing before, or newline before)
      const before = text.slice(0, offset - 2);
      if (before === '' || before.endsWith('\n')) {
        // Remove the "* " text
        node.textContent = text.slice(0, offset - 2) + text.slice(offset);
        // Place cursor
        const newRange = document.createRange();
        newRange.setStart(node, offset - 2);
        newRange.collapse(true);
        sel.removeAllRanges();
        sel.addRange(newRange);
        // Insert an unordered list
        document.execCommand('insertUnorderedList', false, null);
        return;
      }
    }
  },

  onVisibilityChange: () => {
    if (document.hidden && Editor.active) {
      Editor.onTabLeave();
    } else if (!document.hidden && Editor.active) {
      Editor.onTabReturn();
    }
  },

  // Fired when the user exits fullscreen (ESC, browser UI, etc.)
  onFullscreenChange: () => {
    if (!Editor.active || Editor.abandoned) return;
    const inFS = !!(document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement);
    if (!inFS && Editor._fullscreenActive) {
      // User left fullscreen — this is OK as long as they're still on the tab
      Editor._fullscreenActive = false;
      // If tab is still visible, don't fail
      if (!document.hidden) {
        return;
      }
    } else if (inFS) {
      Editor._fullscreenActive = true;
    }
  },

  // Focus can move into the embedded player without leaving the browser tab.
  onWindowBlur: () => {
    if (!Editor.active || Editor.abandoned) return;
    // Wait for the browser to settle focus: iframe clicks also emit window blur.
    setTimeout(() => {
      if (Editor.active && !Editor.abandoned && (document.hidden || !document.hasFocus())) {
        Editor.onTabLeave();
      }
    }, 0);
  },

  // Fired when the browser window regains focus
  onWindowFocus: () => {
    if (!Editor.active || Editor.abandoned) return;
    if (Editor.tabCountdown || Editor._pauseStart) Editor.onTabReturn();
  },

  // Periodic focus check — catches iframe focus stealing that bypasses blur/visibilitychange
  _focusCheckInterval: null,
  _startFocusCheck() {
    clearInterval(this._focusCheckInterval);
    this._focusCheckInterval = setInterval(() => {
      if (!Editor.active || Editor.abandoned) return;
      // Debounce: ignore transient !hasFocus right after a real return (Chrome tab-switch animation)
      const justReturned = Editor._lastTabReturn && (Date.now() - Editor._lastTabReturn < 1500);
      if (document.hidden || (!document.hasFocus() && !justReturned)) {
        if (!Editor.tabCountdown) Editor.onTabLeave();
      } else {
        // Tab is visible and focused — clear any countdown
        if (Editor.tabCountdown) Editor.onTabReturn();
      }
    }, 500);
  },

  // Total ms the session has been paused (tab hidden); subtract from all elapsed calculations
  _effectivePaused() {
    return (this._pausedMs || 0) + (this._pauseStart ? Date.now() - this._pauseStart : 0);
  },

  _primeTabAlarm() {
    try {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (!AudioContext) return;
      const ctx = this._tabAlarmContext ||= new AudioContext();
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    } catch {}
  },

  _startTabAlarm() {
    if (this._tabAlarmNodes) return;
    try {
      const ctx = this._tabAlarmContext;
      if (!ctx || ctx.state !== 'running') return;
      const siren = ctx.createOscillator();
      const sweep = ctx.createOscillator();
      const depth = ctx.createGain();
      const volume = ctx.createGain();
      const now = ctx.currentTime;
      siren.type = 'sawtooth';
      siren.frequency.value = 520;
      sweep.frequency.value = 0.8;
      depth.gain.value = 210;
      volume.gain.setValueAtTime(0, now);
      volume.gain.linearRampToValueAtTime(0.045, now + 0.1);
      sweep.connect(depth); depth.connect(siren.frequency);
      siren.connect(volume); volume.connect(ctx.destination);
      siren.start(); sweep.start();
      this._tabAlarmNodes = { siren, sweep, volume };
    } catch {}
  },

  _stopTabAlarm() {
    const nodes = this._tabAlarmNodes;
    if (!nodes) return;
    this._tabAlarmNodes = null;
    try {
      const now = this._tabAlarmContext.currentTime;
      nodes.volume.gain.cancelScheduledValues(now);
      nodes.volume.gain.setTargetAtTime(0, now, 0.02);
      nodes.siren.stop(now + 0.1);
      nodes.sweep.stop(now + 0.1);
    } catch {}
  },

  onTabLeave() {
    if (this.abandoned || !this.active) return;
    if (this.mode === 'zen') {
      // In zen mode, pause the session timer instead of threatening deletion
      if (!this._pauseStart) this._pauseStart = Date.now();
      return;
    }
    if (this.tabCountdown) return;
    this._startTabAlarm();
    this.tabLeftTime = Date.now();
    this.tabWarning.classList.add('active');
    this.tabWarningTimer.textContent = this.tabGracePeriod;
    document.title = `${this.tabGracePeriod}s left. Come back!`;
    this.tabCountdown = setInterval(() => {
      const elapsed = Math.floor((Date.now() - this.tabLeftTime) / 1000);
      const remaining = Math.max(0, this.tabGracePeriod - elapsed);
      this.tabWarningTimer.textContent = remaining;
      document.title = `${remaining}s left. Come back!`;
      if (remaining <= 0) {
        this.abandonSession();
      }
    }, 200);
  },

  onTabReturn() {
    this._stopTabAlarm();
    // Accumulate paused time (zen mode)
    if (this._pauseStart) {
      this._pausedMs = (this._pausedMs || 0) + (Date.now() - this._pauseStart);
      this._pauseStart = null;
    }
    if (this.tabCountdown && this.tabLeftTime) {
      const awaySeconds = Math.floor((Date.now() - this.tabLeftTime) / 1000);
      const remaining = this.tabGracePeriod - awaySeconds;
      // Background tabs can suspend the interval until after the writer returns.
      if (this.active && !this.abandoned && remaining <= 0) {
        this.abandonSession();
        return;
      }
      if (this.active && !this.abandoned && remaining > 0 && remaining <= this.tabGracePeriod) {
        App.toast('You’re back. Your writing is safe. Keep this tab open to continue.', 'success');
      }
    }
    if (this.tabCountdown) {
      clearInterval(this.tabCountdown);
      this.tabCountdown = null;
    }
    // Mark return time so _startFocusCheck can debounce transient !hasFocus during tab-switch
    this._lastTabReturn = Date.now();
    // Tab countdown ended but session is still active — restore the session title
    if (this.active && !this.abandoned) {
      document.title = 'Writing in progress…';
    }
    this.tabWarning.classList.remove('active');
    this.tabLeftTime = null;
    // Immediately update session timer so it shows correct remaining time
    if (!this.abandoned && this.active) {
      this.updateTimer();
    }
    if (!this.abandoned) {
      this.textarea.focus();
      // Re-enter fullscreen if they return in time
      const inFS = !!(document.fullscreenElement || document.webkitFullscreenElement);
      if (this._fullscreenActive && !inFS) {
        try {
          const el = document.documentElement;
          const req = el.requestFullscreen || el.webkitRequestFullscreen;
          if (req) req.call(el).catch(() => {});
        } catch(e) {}
      }
    }
  },

  async abandonSession() {
    this.abandoned = true;
    clearInterval(this.tabCountdown);
    this.cleanup();

    // Save to cache regardless of mode
    const cacheKey = `iwrite_abandon_${Date.now()}`;
    try {
      localStorage.setItem(cacheKey, JSON.stringify({
        documentId: this.documentId,
        title: this.titleInput.value,
        content: this._serializeTabs(),
        reason: 'tab_left',
        failedAt: new Date().toISOString()
      }));
    } catch {}

    if (this.documentId) {
      try {
        await API.abandonDocument(this.documentId, 'tab_left');
      } catch {}
    }

    // Forfeit active duel — but check if opponent already forfeited first
    if (this._duelInfo) {
      try {
        const duelStatus = await API.getDuelStatus(this._duelInfo.duelId);
        const oppId = this._duelInfo.isChallenger ? duelStatus.opponentId : duelStatus.challengerId;

        if (duelStatus.status === 'completed') {
          // Duel already ended — show results
          this._stopDuelPolling();
          this.tabWarning.classList.remove('active');
          document.getElementById('status-bar').style.display = 'none';
          this.container.classList.remove('active'); document.body.classList.remove('editor-active');
          App._showDuelResults(duelStatus);
          return;
        }

        if (duelStatus.forfeitedBy === oppId) {
          // Opponent already forfeited — we win even if we leave now
          // Forfeit call will be a no-op (server ignores if forfeitedBy already set)
          // Complete the duel via one more status poll (server cleanup will handle it)
          await API.forfeitDuel(this._duelInfo.duelId);
          this._stopDuelPolling();
          this.tabWarning.classList.remove('active');
          document.getElementById('status-bar').style.display = 'none';
          this.container.classList.remove('active'); document.body.classList.remove('editor-active');
          // Show win result
          const finalDuel = await API.getDuelStatus(this._duelInfo.duelId);
          App._showDuelResults(finalDuel.status === 'completed' ? finalDuel : { ...finalDuel, status: 'completed', winnerId: this._duelInfo.isChallenger ? finalDuel.challengerId : finalDuel.opponentId });
          return;
        }

        // Duel still active, no one forfeited yet — we're the first to leave
        await API.forfeitDuel(this._duelInfo.duelId);
      } catch {}
      this._stopDuelPolling();
    }

    this.tabWarning.classList.remove('active');
    document.getElementById('status-bar').style.display = 'none';
    this.container.classList.remove('active'); document.body.classList.remove('editor-active');
    App.showSessionFailed('You left the tab. Your writing is gone.');
  },

  startDangerMode() {
    this.dangerInterval = setInterval(() => {
      if (!this.active || this._completing || this._isTimerExpired()) return;
      const elapsed = Date.now() - this.lastKeystroke;
      const total = this.dangerThreshold;
      const remaining = total - elapsed;

      // 3-phase red vignette based on time remaining:
      // Phase 1: nothing (remaining > 5000ms, or first chunk of short timers)
      // Phase 2: gentle glow (remaining 3000-5000ms)
      // Phase 3: intense red (remaining < 3000ms, last ~3 seconds)
      let opacity = 0;
      if (total <= 5000) {
        // Short timer (5s or less): start red immediately after 30% passes
        const ratio = Math.min(elapsed / total, 1);
        if (ratio > 0.3) opacity = (ratio - 0.3) / 0.7;
      } else {
        // Longer timer: phase based on remaining time
        const safeZone = Math.max(total - 5000, total * 0.4); // nothing happens in safe zone
        if (elapsed <= safeZone) {
          opacity = 0;
        } else if (remaining > 3000) {
          // Gentle phase: 5s to 3s remaining
          opacity = 0.15 + ((elapsed - safeZone) / (total - safeZone - 3000)) * 0.2;
        } else {
          // Intense phase: last 3 seconds
          opacity = 0.35 + ((3000 - remaining) / 3000) * 0.65;
        }
      }

      if (opacity > 0.01) {
        this.vignette.classList.add('active');
        this.vignette.style.opacity = Math.min(opacity, 1);
      } else {
        this.vignette.classList.remove('active');
        this.vignette.style.opacity = 0;
      }

      const idleRatio = Math.min(elapsed / total, 1);
      if (this.dangerProgressBar) this.dangerProgressBar.style.width = (idleRatio * 100) + '%';

      if (elapsed >= total) {
        this.handleDangerExpire();
      }
    }, 50);
  },

  _renderHearts() {
    const wrap = document.getElementById('editor-hearts');
    if (!wrap) return;
    wrap.style.display = '';
    const hearts = wrap.querySelectorAll('.heart');
    hearts.forEach((h, i) => {
      h.classList.remove('broken', 'shattering');
      if (i >= this.heartsLeft) h.classList.add('broken');
    });
  },

  handleDangerExpire() {
    if (this._chillExpiring || this._completing || this._isTimerExpired()) return;
    this._chillExpiring = true;

    // Out of hearts → classic fail
    if (this.heartsLeft <= 1) {
      // Shatter last heart visually, then fail
      const wrap = document.getElementById('editor-hearts');
      if (wrap) {
        const hearts = wrap.querySelectorAll('.heart');
        const idx = this.heartsLeft - 1;
        if (hearts[idx]) hearts[idx].classList.add('shattering');
      }
      this.heartsLeft = 0;
      setTimeout(() => this.failDangerMode(), 380);
      return;
    }

    // Otherwise: shatter one heart + delete last sentence, keep going
    const wrap = document.getElementById('editor-hearts');
    const idx = this.heartsLeft - 1;
    if (wrap) {
      const hearts = wrap.querySelectorAll('.heart');
      if (hearts[idx]) {
        hearts[idx].classList.add('shattering');
        setTimeout(() => {
          hearts[idx].classList.remove('shattering');
          hearts[idx].classList.add('broken');
        }, 400);
      }
    }
    this.heartsLeft -= 1;

    this._deleteLastChunk();

    // Reset keystroke + vignette so timer restarts
    this.lastKeystroke = Date.now();
    this.vignette.classList.remove('active');
    this.vignette.style.opacity = 0;
    this.updateWordCount();
    this._chillExpiring = false;

    if (typeof App !== 'undefined' && App.toast) {
      App.toast(`💔 40% of your writing lost. ${this.heartsLeft} heart${this.heartsLeft === 1 ? '' : 's'} left.`, 'warning');
    }
  },

  _deleteLastChunk() {
    const ta = this.textarea;
    if (!ta) return;
    const text = ta.innerText || '';
    if (!text.trim()) return;
    // Find all word positions in the original text so paragraph breaks and
    // multi-space formatting survive when we drop the last 40% of words.
    const matches = [];
    const re = /\S+/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      matches.push({ start: m.index, end: m.index + m[0].length });
    }
    if (matches.length === 0) return;
    const dropCount = Math.max(1, Math.ceil(matches.length * 0.4));
    const keepCount = Math.max(0, matches.length - dropCount);
    const sliced = keepCount === 0 ? '' : text.slice(0, matches[keepCount - 1].end);
    ta.innerText = sliced;
    // Move cursor to end
    try {
      const range = document.createRange();
      range.selectNodeContents(ta);
      range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch {}
  },

  async failDangerMode() {
    if (!this.active || this._completing || this._isTimerExpired()) return;
    this.cleanup();
    this.abandoned = true;

    // Save content to localStorage cache (admin-accessible, user-invisible)
    const cacheKey = `iwrite_danger_fail_${Date.now()}`;
    try {
      localStorage.setItem(cacheKey, JSON.stringify({
        documentId: this.documentId,
        title: this.titleInput.value,
        content: this._serializeTabs(),
        reason: 'typing_stopped',
        failedAt: new Date().toISOString()
      }));
    } catch {}

    if (this.documentId) {
      try {
        await API.abandonDocument(this.documentId, 'typing_stopped');
      } catch {}
    }

    document.getElementById('status-bar').style.display = 'none';
    this.container.classList.remove('active'); document.body.classList.remove('editor-active');
    App.showSessionFailed('You stopped typing. Your writing is gone.');
  },

  _timerHidden: false,

  toggleTimerVisibility() {
    this._timerHidden = !this._timerHidden;
    document.getElementById('timer-eye-open').style.display = this._timerHidden ? 'none' : '';
    document.getElementById('timer-eye-closed').style.display = this._timerHidden ? '' : 'none';
    // Don't hide if last 3 minutes
    this._applyTimerVisibility();
  },

  _applyTimerVisibility() {
    if (!this._timerHidden) {
      this._timerMasked = false;
      return;
    }
    // Auto-show in last 3 minutes
    if (this.duration > 0) {
      const totalSeconds = this.duration * 60;
      const elapsed = Math.floor((Date.now() - this.startTime - this._effectivePaused()) / 1000);
      const remaining = totalSeconds - elapsed;
      if (remaining <= 180) {
        this._timerMasked = false;
        return;
      }
    }
    this._timerMasked = true;
  },

  addTime(minutes) {
    this.duration += minutes;
    // Show a brief toast
    App.showToast(`+${minutes} min added`, 'info');
  },

  _timerMasked: false,

  // Session-elapsed hairline at the very top of the viewport — one tone per
  // mode, matching the mode picker/detail-panel colors.
  _elapsedTone() {
    return this.mode === 'dangerous' ? 'tone-danger' : this.mode === 'zen' ? 'tone-info' : this.mode === 'duel' ? 'tone-warning' : '';
  },
  _updateElapsedBar(pct) {
    const fill = document.getElementById('editor-elapsed-fill');
    if (!fill) return;
    fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    fill.className = `editor-elapsed-fill ${this._elapsedTone()}`;
  },

  _updatePaceAndSaved() {
    const paceEl = document.getElementById('editor-pace');
    if (paceEl) {
      if (this.mode === 'zen') {
        paceEl.textContent = 'nothing measured';
      } else {
        const elapsedSec = (Date.now() - this.startTime - this._effectivePaused()) / 1000;
        paceEl.textContent = elapsedSec < 45 ? '— wpm' : `${Math.round(((this.getWordCount() - (this._baseWordCount || 0)) / elapsedSec) * 60)} wpm`;
      }
    }
    const savedEl = document.getElementById('editor-saved-line');
    if (savedEl) {
      if (this.mode === 'zen') {
        savedEl.textContent = 'not saved to stats';
      } else if (!this._lastSavedAt) {
        savedEl.textContent = 'not saved yet';
      } else {
        const secsAgo = Math.floor((Date.now() - this._lastSavedAt) / 1000);
        savedEl.textContent = secsAgo < 15 ? 'saved just now' : `saved ${secsAgo}s ago`;
      }
    }
  },

  updateTimer() {
    this._updatePaceAndSaved();
    if (this.duration === 0) {
      const elapsed = Math.floor((Date.now() - this.startTime - this._effectivePaused()) / 1000);
      const min = Math.floor(elapsed / 60);
      const sec = elapsed % 60;
      this.timerEl.textContent = this._timerMasked ? '**:**' : `${min}:${String(sec).padStart(2, '0')}`;
      this.timerEl.className = 'editor-timer';
      this._applyTimerVisibility();
      this._updateElapsedBar(0);
      return;
    }

    // In duel mode, use server-synced endAt for timer (both sides see same clock)
    let remaining, totalSeconds;
    if (this._duelEndAt) {
      remaining = Math.max(0, Math.ceil((this._duelEndAt - Date.now()) / 1000));
      totalSeconds = this.duration * 60;
    } else {
      totalSeconds = this.duration * 60;
      const elapsed = Math.floor((Date.now() - this.startTime - this._effectivePaused()) / 1000);
      remaining = Math.max(0, totalSeconds - elapsed);
    }
    const min = Math.floor(remaining / 60);
    const sec = remaining % 60;

    // Auto-show timer when entering last 3 minutes
    this._applyTimerVisibility();

    this.timerEl.textContent = this._timerMasked ? '**:**' : `${min}:${String(sec).padStart(2, '0')}`;
    this._updateElapsedBar(((totalSeconds - remaining) / totalSeconds) * 100);

    if (remaining <= 60) {
      this.timerEl.className = 'editor-timer danger';
    } else if (remaining <= 180) {
      this.timerEl.className = 'editor-timer warning';
    } else {
      this.timerEl.className = 'editor-timer';
    }

    if (remaining <= 0) {
      this.completeSession(true);
    }
  },

  FREE_WORD_LIMIT: 1500,
  PRO_WORD_LIMIT: 10000,
  FREE_EDIT_LIMIT: 3000,
  PRO_EDIT_LIMIT: 20000,

  getWordLimit() {
    const isPro = App.user && App.user.plan === 'premium';
    if (this.isEditing) return isPro ? this.PRO_EDIT_LIMIT : this.FREE_EDIT_LIMIT;
    return isPro ? this.PRO_WORD_LIMIT : this.FREE_WORD_LIMIT;
  },

  updateWordCount() {
    const words = this.getWordCount();
    const el = document.getElementById('editor-word-count');
    if (el) el.textContent = `${words} word${words !== 1 ? 's' : ''}`;
    this._renderTabsList();

    // Word limit for all users
    if ((this.active || this.isEditing) && App.user) {
      const limit = this.getWordLimit();
      const isPro = App.user.plan === 'premium';
      const limitIndicator = document.getElementById('word-limit-indicator');
      if (words >= limit) {
        if (limitIndicator) {
          if (isPro) {
            limitIndicator.textContent = `bro, chill. take a rest for a while (${words.toLocaleString()}/${limit.toLocaleString()})`;
          } else {
            limitIndicator.textContent = `Word limit reached (${words}/${limit}) — upgrade to Pro for a larger limit`;
          }
          limitIndicator.className = 'word-limit-indicator limit-reached';
          limitIndicator.style.display = 'block';
        }
        // Un-gray Complete button — word limit reached = free complete
        const saveBtn = document.getElementById('editor-save-btn');
        if (saveBtn && saveBtn.classList.contains('btn-disabled')) {
          saveBtn.classList.remove('btn-disabled');
          saveBtn.style.opacity = '';
        }
      } else if (words >= limit - 100) {
        if (limitIndicator) {
          limitIndicator.textContent = `${words.toLocaleString()}/${limit.toLocaleString()} words`;
          limitIndicator.className = 'word-limit-indicator limit-warning';
          limitIndicator.style.display = 'block';
        }
      } else {
        if (limitIndicator) limitIndicator.style.display = 'none';
      }
    }

    if (this.active) {
      const milestone = this.wordMilestones.find(m => words >= m && m > this.lastWordMilestone);
      if (milestone) {
        this.lastWordMilestone = milestone;
        this.showXPFloat(milestone >= 500 ? '+25 XP' : milestone >= 100 ? '+10 XP' : '+5 XP');
      }
    }
  },

  getWordCount() {
    return (this.textarea.innerText || '').trim().split(/\s+/).filter(Boolean).length;
  },

  // Words across every tab, not just the one currently open — used wherever
  // the whole session's output matters (XP, word limit, completion checks).
  _totalWordCount() {
    if (!this._tabs || this._tabs.length <= 1) return this.getWordCount();
    this._tabs[this._activeTabIdx].html = this.textarea.innerHTML;
    return this._tabs.reduce((sum, t, i) => sum + (i === this._activeTabIdx ? this.getWordCount() : this._tabWordCount(t.html)), 0);
  },

  // Ensure forfeit is sent even if user closes tab/browser
  _onBeforeUnload() {
    if (Editor._duelInfo && Editor.active && !Editor.abandoned) {
      const token = API.getToken();
      if (token) {
        navigator.sendBeacon(
          `/api/duels/${Editor._duelInfo.duelId}/beacon-forfeit`,
          new Blob([JSON.stringify({ token })], { type: 'application/json' })
        );
      }
    }
  },

  _startDuelPolling() {
    if (!this._duelInfo) return;
    // Register beforeunload for reliable forfeit on tab close
    window.addEventListener('beforeunload', this._onBeforeUnload);
    // Show duel bar
    const bar = document.getElementById('duel-bar');
    if (bar) {
      bar.classList.add('active');
      // Same layout for both sides: challenger on left, opponent on right
      const challengerName = this._duelInfo.isChallenger ? (App.user?.name || 'You') : this._duelInfo.opponentName;
      const opponentName = this._duelInfo.isChallenger ? this._duelInfo.opponentName : (App.user?.name || 'You');
      document.getElementById('duel-bar-left-name').textContent = challengerName;
      document.getElementById('duel-bar-right-name').textContent = opponentName;
      document.getElementById('duel-bar-forfeit').style.display = 'none';
    }
    // Associate document with duel
    if (this.documentId && this._duelInfo.duelId) {
      try { API.setDuelDoc(this._duelInfo.duelId, this.documentId); } catch {}
    }
    // Reset forfeit notification flag + hide opponent-left notice from any prior duel
    this._duelForfeitNotified = false;
    const oppLeftNotice = document.getElementById('duel-opponent-left-notice');
    if (oppLeftNotice) oppLeftNotice.style.display = 'none';
    // Poll every 3 seconds with backoff on failure
    this._duelPollDelay = 3000;
    this._duelPollTimer = setTimeout(() => this._pollDuel(), this._duelPollDelay);
    this._pollDuel();
  },

  async _pollDuel() {
    if (!this._duelInfo) return;
    try {
      // Send our current word count
      const myWords = this.getWordCount();
      await API.updateDuelWords(this._duelInfo.duelId, myWords);

      // Get duel status
      const duel = await API.getDuelStatus(this._duelInfo.duelId);

      // Sync timer from server endAt (both sides see same clock)
      if (duel.endAt) {
        this._duelEndAt = new Date(duel.endAt).getTime();
      }

      // Update word counts — same layout for both sides: challenger left, opponent right.
      // If a player has forfeited, show "left" instead of their stale word count
      // (which would otherwise sit at 0 and look like they just hadn't typed yet).
      const leftWords = document.getElementById('duel-bar-left-words');
      const rightWords = document.getElementById('duel-bar-right-words');
      const challengerLeft = duel.forfeitedBy === duel.challengerId;
      const opponentLeft = duel.forfeitedBy === duel.opponentId;
      if (this._duelInfo.isChallenger) {
        if (leftWords) leftWords.textContent = myWords;
        if (rightWords) rightWords.textContent = opponentLeft ? 'left' : (duel.opponentWords || 0);
      } else {
        if (leftWords) leftWords.textContent = challengerLeft ? 'left' : (duel.challengerWords || 0);
        if (rightWords) rightWords.textContent = myWords;
      }

      // Check for incoming extra time request from opponent
      const myId = this._duelInfo.isChallenger ? duel.challengerId : duel.opponentId;
      if (duel.extraTimeRequest && duel.extraTimeRequest.requestedBy !== myId) {
        // Opponent wants extra time — show accept/reject toast
        const reqEl = document.getElementById('duel-extra-time-req');
        if (reqEl && reqEl.style.display === 'none') {
          document.getElementById('duel-extra-time-text').textContent = `+${duel.extraTimeRequest.minutes} min?`;
          reqEl.style.display = 'flex';
        }
      } else {
        // No pending request or it's mine — hide toast
        const reqEl = document.getElementById('duel-extra-time-req');
        if (reqEl) reqEl.style.display = 'none';
      }

      // Detect extra time added (endAt extended since last poll)
      if (this._lastKnownEndAt && duel.endAt && duel.endAt !== this._lastKnownEndAt && new Date(duel.endAt) > new Date(this._lastKnownEndAt)) {
        App.toast('Extra time added! ⏰', 'success');
      }
      this._lastKnownEndAt = duel.endAt;

      // Check if opponent forfeited (forfeitedBy = single user ID string)
      const oppId = this._duelInfo.isChallenger ? duel.opponentId : duel.challengerId;
      if (duel.forfeitedBy && duel.forfeitedBy === oppId) {
        if (!this._duelForfeitNotified) {
          this._duelForfeitNotified = true;
          // Compact info notice — matches the extra-time request style.
          // Persistent until user dismisses or duel ends. Stays in the
          // corner so it doesn't crowd the writing area.
          const notice = document.getElementById('duel-opponent-left-notice');
          const sub = document.getElementById('duel-opp-left-sub');
          if (sub) {
            sub.textContent = `${this._duelInfo.opponentName} left. Keep writing or finish anytime.`;
          }
          if (notice) notice.style.display = 'flex';
        }
      }

      // Check if duel completed
      if (duel.status === 'completed') {
        this._stopDuelPolling();
        App._showDuelResults(duel);
        return;
      }
      // Success — reset to normal poll rate
      this._duelPollDelay = 3000;
    } catch {
      // Backoff on failure: double delay, cap at 60s
      this._duelPollDelay = Math.min((this._duelPollDelay || 5000) * 2, 60000);
    }
    // Schedule next poll
    this._duelPollTimer = setTimeout(() => this._pollDuel(), this._duelPollDelay);
  },

  // Request +5 min — if opponent left, adds directly; otherwise sends request
  async addExtraTime() {
    if (!this._duelInfo) return;
    try {
      const result = await API.requestDuelTime(this._duelInfo.duelId, 5);
      // If opponent already left, server adds time directly (no extraTimeRequest in response)
      if (this._duelForfeitNotified || !result.extraTimeRequest) {
        App.toast('+5 min added! ⏰', 'success');
      } else {
        App.toast('Requested +5 min — waiting for opponent', 'info');
      }
    } catch (e) {
      App.toast(e.message || 'Failed to request extra time', 'error');
    }
  },

  // Hide the opponent-left notification (info-only — user dismisses manually)
  dismissOpponentLeftNotice() {
    const notice = document.getElementById('duel-opponent-left-notice');
    if (notice) notice.style.display = 'none';
  },

  // Manually finish the duel after opponent has forfeited. Server respects
  // endurance scoring (forfeiter loses; survivor wins). The Finish button
  // is only shown via the opponent-left notice, which only appears after a
  // detected forfeit, so the result is already determined.
  async finishDuelEarly() {
    if (!this._duelInfo) return;
    const ok = await App.showConfirm('Finish the duel now? You\'ll keep your win.');
    if (!ok) return;
    try {
      const wordCount = this.getWordCount();
      await API.completeDuel(this._duelInfo.duelId, wordCount);
      // Hide the notice — the duel-completed status from the next poll will
      // trigger _showDuelResults which shows the final modal.
      const notice = document.getElementById('duel-opponent-left-notice');
      if (notice) notice.style.display = 'none';
      // Trigger one more poll right away to pick up the completed state
      if (this._duelPollTimer) {
        clearTimeout(this._duelPollTimer);
        this._duelPollTimer = setTimeout(() => this._pollDuel(), 100);
      }
    } catch (e) {
      App.toast(e.message || 'Failed to finish duel', 'error');
    }
  },

  async acceptExtraTime() {
    if (!this._duelInfo) return;
    try {
      await API.respondDuelTime(this._duelInfo.duelId, true);
      App.toast('+5 min added! ⏰', 'success');
    } catch (e) {
      App.toast(e.message || 'Failed to accept', 'error');
    }
    this._hideExtraTimeToast();
  },

  async declineExtraTime() {
    if (!this._duelInfo) return;
    try {
      await API.respondDuelTime(this._duelInfo.duelId, false);
      App.toast('Extra time declined', '');
    } catch (e) {
      App.toast(e.message || 'Failed to decline', 'error');
    }
    this._hideExtraTimeToast();
  },

  _hideExtraTimeToast() {
    const el = document.getElementById('duel-extra-time-req');
    if (el) el.style.display = 'none';
  },

  _stopDuelPolling() {
    if (this._duelPollTimer) {
      clearTimeout(this._duelPollTimer);
      this._duelPollTimer = null;
    }
    const bar = document.getElementById('duel-bar');
    if (bar) bar.classList.remove('active');
    this._duelInfo = null;
    sessionStorage.removeItem('activeDuel');
  },

  showXPFloat(text) {
    const el = document.createElement('div');
    el.className = 'editor-xp-float';
    el.textContent = text;
    el.style.left = '50%';
    el.style.top = '80px';
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 1500);
  },

  async autoSave() {
    if (this._guestTrial) { this._saveSessionState(); return; }
    if (!this.active || !this.documentId || this.abandoned) return;
    try {
      await API.updateDocument(this.documentId, {
        title: this.titleInput.value,
        content: this._serializeTabs(),
        tabFonts: this._serializeTabFonts()
      });
      this._lastSavedAt = Date.now();
      // Also save session state on each auto-save
      this._saveSessionState();
    } catch {}
  },

  async resumeSession() {
    const state = this._getSessionState();
    if (!state || !state.active) return false;

    try {
      // Try to update the document to verify it still exists
      await API.updateDocument(state.documentId, {
        title: state.title,
        content: state.content,
        ...(Array.isArray(state.tabFonts) ? { tabFonts: state.tabFonts } : {})
      });

      // Restore session state
      this.documentId = state.documentId;
      this.duration = state.duration;
      this.mode = state.mode;
      this.startTime = state.startTime;
      this.lastKeystroke = state.lastKeystroke;
      this.abandoned = false;
      this.lastWordMilestone = 0;
      this.isEditing = false;
      this.isDirty = false;

      // Show editor
      this.container.classList.add('active');
      this.titleInput.value = state.title;
      this._initTabs(state.content, state.tabFonts, state.activeTabIdx);
      this.textarea.contentEditable = 'true';
      this.textarea.focus();
      this.active = true;
      this._baseWordCount = 0;
      this._lastMove = Date.now();
      this.container.classList.remove('chrome-hidden');
    document.getElementById('status-bar').classList.remove('chrome-hidden');

      // Show correct buttons and badges
      document.getElementById('editor-save-btn').style.display = this.mode === 'dangerous' ? 'none' : 'inline-flex';
      document.getElementById('editor-edit-btn').style.display = 'none';
      document.getElementById('editor-save-edit-btn').style.display = 'none';
      document.getElementById('editor-comment-history-btn').style.display = 'none';
      document.getElementById('formatting-toolbar').style.display = this.mode === 'dangerous' ? 'none' : 'flex';
      document.getElementById('status-bar').style.display = 'flex';
      const addTimeEl = document.querySelector('.editor-add-time');
      if (addTimeEl) addTimeEl.style.display = this.mode === 'zen' ? 'none' : '';
      this.titleInput.readOnly = false;

      this.modeBadge.textContent = this.mode === 'dangerous' ? 'Dangerous Mode' : this.mode === 'zen' ? 'Zen Mode' : this.mode === 'research' ? 'Research Mode' : this.mode === 'duel' ? 'Duel Mode' : 'Time Mode';
      this.modeBadge.className = `editor-mode-badge ${this.mode}`;

      // Setup mode-specific UI
      if (this.mode === 'dangerous') {
        this.container.classList.add('dangerous-active');
        this.dangerProgress.style.display = '';
        this._renderHearts();
        this.startDangerMode();
      }

      // Rebind event listeners
      this.timerInterval = setInterval(() => this.updateTimer(), 100);
      this.autoSaveInterval = setInterval(() => this.autoSave(), 10000);
      this.sessionSaveInterval = setInterval(() => this._saveSessionState(), 5000);
      this._heartbeatInterval = setInterval(() => this._sendHeartbeat(), 5000);
      this._sendHeartbeat();

      this.textarea.addEventListener('input', this.onInput);
      this.textarea.addEventListener('keydown', this.onKeydown);
      this.loadWritingPrefs();
      document.addEventListener('visibilitychange', this.onVisibilityChange);
      document.addEventListener('fullscreenchange', this.onFullscreenChange);
      window.addEventListener('blur', this.onWindowBlur);
      window.addEventListener('focus', this.onWindowFocus);
      this._startFocusCheck();
      if (this.mode !== 'dangerous') this.bindFormatting();
      this.updateWordCount();
      this._syncTabName();

      this._fullscreenActive = false;
      this._blurCooldown = false;

      // Request fullscreen again (user was in fullscreen before refresh)
      try {
        const el = document.documentElement;
        const req = el.requestFullscreen || el.webkitRequestFullscreen || el.mozRequestFullScreen || el.msRequestFullscreen;
        if (req) {
          req.call(el).then(() => { this._fullscreenActive = true; }).catch(() => {});
        }
      } catch(e) {}

      return true;
    } catch {
      this._clearSessionState();
      return false;
    }
  },

  _isTimerExpired() {
    if (this.duration === 0) return false; // unlimited sessions can always complete
    const totalSeconds = this.duration * 60;
    const elapsed = Math.floor((Date.now() - this.startTime - this._effectivePaused()) / 1000);
    return elapsed >= totalSeconds;
  },

  async completeSession(timerExpired) {
    if (!this.active || this.abandoned) return;
    if (this._guestTrial) {
      if (!this._finishGuestTrial() && timerExpired) clearInterval(this.timerInterval);
      return;
    }
    // Guard re-entrancy: the 100ms timer keeps firing updateTimer (which calls
    // completeSession) while we await the title prompt — without this, an expired
    // session resumed on page load awards XP many times over.
    if (this._completing) return;
    this._completing = true;
    const sessionExpired = timerExpired || this._isTimerExpired();
    if (sessionExpired) {
      // Naming the finished document must never spend hearts or erase text.
      this.active = false;
      clearInterval(this.timerInterval);
      clearInterval(this.dangerInterval);
      clearInterval(this.tabCountdown);
      this.vignette.classList.remove('active');
      this.vignette.style.opacity = 0;
    }
    // An expired session is over: drop its saved state now so a refresh mid-prompt
    // can't resume-and-complete it again (the "every refresh gives XP" bug).
    if (sessionExpired) this._clearSessionState();

    // Check early complete limit (only when user clicks Complete, not when timer expires)
    // Bypass during maintenance — unlimited saves/copies
    // Bypass when word limit is reached — user can't write more, don't punish them
    const maintenanceActive = App._maintActive;
    const atWordLimit = this._totalWordCount() >= this.getWordLimit();
    const isUnlimited = this.duration === 0;
    const isEarly = !timerExpired && !this._isTimerExpired() && !atWordLimit && !isUnlimited;
    if (isEarly && !maintenanceActive && this.mode !== 'zen') {
      const user = App.user;
      const currentMonth = new Date().toISOString().slice(0, 7); // "2026-03"
      const usedThisMonth = (user.earlyCompletesMonth === currentMonth) ? (user.earlyCompletes || 0) : 0;
      const earlyLim = user.plan === 'premium' ? 15 : 3;
      if (usedThisMonth >= earlyLim) {
        App.toast(`Early complete limit reached (${earlyLim}/month). Wait for the timer to finish.`, 'warning');
        this._completing = false;
        return;
      }
      const remaining = earlyLim - usedThisMonth;
      const ok = await App.showConfirm(`Are you sure you want to end this session early? You will use 1 of your ${remaining} early finishes left this month.`);
      if (!ok) {
        this.active = true;
        this._completing = false;
        return;
      }
    }

    // Task 10: If title is empty, prompt user to name it or keep as Untitled
    if (this._totalWordCount() > 0) {
      const currentTitle = (this.titleInput.value || '').trim();
      if (!currentTitle) {
        const chosen = await App.promptTitle();
        if (chosen === null && !sessionExpired) {
          // User cancelled the prompt — don't complete
          this._completing = false;
          return;
        }
        this.titleInput.value = chosen || 'Untitled';
      }
    }

    this.active = false;
    this._earlyComplete = (this.mode === 'zen' || isUnlimited) ? false : isEarly;
    this.cleanup();

    const wordCount = this._totalWordCount();
    const duration = sessionExpired && this.duration > 0
      ? this.duration * 60
      : Math.floor((Date.now() - this.startTime - this._effectivePaused()) / 1000);

    // If no words were written, silently discard — no XP, no streak, no stats
    if (wordCount === 0) {
      if (this.documentId) {
        try { await API.abandonDocument(this.documentId, 'empty_session'); } catch {}
      }
      document.getElementById('status-bar').style.display = 'none';
      this.container.classList.remove('active'); document.body.classList.remove('editor-active');
      App.toast('Session discarded — no words written', 'info');
      App._docsCacheDirty = true;
      try { await App.loadDocuments(true); } catch {}
      return;
    }

    const baseXP = Math.floor(wordCount * 0.5);
    const timeBonus = Math.floor(duration / 60) * 2;
    const modeBonus = this.mode === 'dangerous' ? Math.floor(baseXP * 0.5) : 0;
    const xpEarned = this.mode === 'zen' ? 0 : baseXP + timeBonus + modeBonus;

    let result;
    try {
      result = await API.completeSession(this.documentId, {
        wordCount, duration, xpEarned,
        earlyComplete: !!this._earlyComplete,
        title: this.titleInput.value,
        content: this._serializeTabs(),
        tabFonts: this._serializeTabFonts(),
        activeWritingSeconds: Math.round(this._activeWritingSeconds)
      });
    } catch {
      this.container.classList.remove('active'); document.body.classList.remove('editor-active');
      App.loadDashboard();
      return;
    }

    document.getElementById('status-bar').style.display = 'none';
    this.container.classList.remove('active'); document.body.classList.remove('editor-active');

    // If in duel mode, submit final word count. Don't forfeit — timer expired naturally.
    // The server auto-completes the duel when status is polled after endAt.
    if (this._duelInfo) {
      try {
        await API.updateDuelWords(this._duelInfo.duelId, wordCount);
        // Poll one last time to trigger server-side completion
        const finalDuel = await API.getDuelStatus(this._duelInfo.duelId);
        if (finalDuel.status === 'completed') {
          App._showDuelResults(finalDuel);
        }
      } catch {}
      this._stopDuelPolling();
    }

    // Auto-refresh sessions tab so new doc appears immediately
    // Sync user data (includes earlyCompletes count)
    if (result.user) App.user = { ...App.user, ...result.user };

    // Toast early complete usage
    if (this._earlyComplete && result.user) {
      if (App._maintActive) {
        App.toast('Unlimited early finish', 'info');
      } else {
        const currentMonth = new Date().toISOString().slice(0, 7);
        const used = (result.user.earlyCompletesMonth === currentMonth) ? (result.user.earlyCompletes || 0) : 0;
        const elim = (result.user.plan === 'premium') ? 15 : 3;
        App.toast(`Early finish used (${used}/${elim} this month)`, 'info');
      }
    }

    App._docsCacheDirty = true;
    App.refreshSessionQuota();
    try { await App.loadDocuments(true); } catch {}
    this.showComplete(wordCount, duration, xpEarned, result.user);
    SessionFeedback.show(result.document?.id);
    // Show admin-awarded PRO congrats after session wraps up
    setTimeout(() => App.checkPendingProCongrats(), 1200);
  },

  _finishGuestTrial() {
    if (this._guestCompleting) return false;
    this._guestCompleting = true;
    try {
      if (!this._saveSessionState()) return false;
      const trial = JSON.parse(localStorage.getItem('iwrite_guest_trial') || '{}');
      trial.readyToClaim = true;
      localStorage.setItem('iwrite_guest_trial', JSON.stringify(trial));
      this.cleanup();
      window.location.href = '/register?guest=save';
      return true;
    } catch {
      App.toast('Could not save the draft on this device. Copy your writing before leaving.', 'error');
      return false;
    } finally {
      this._guestCompleting = false;
    }
  },

  showComplete(words, duration, xp, user) {
    document.getElementById('sc-words').textContent = words.toLocaleString();
    const min = Math.floor(duration / 60);
    const sec = duration % 60;
    document.getElementById('sc-time').textContent = `${min}:${String(sec).padStart(2, '0')}`;
    document.getElementById('sc-xp').textContent = `+${xp} XP`;

    if (user.streak > 0) {
      document.getElementById('sc-streak').style.display = 'flex';
      document.getElementById('sc-streak-count').textContent = `${user.streak} day streak!`;
    }

    document.getElementById('session-complete').classList.add('active');
    this.showConfetti();
  },

  // ===== EDIT MODE FOR COMPLETED DOCS =====

  showBanner(message) {
    const banner = document.getElementById('in-app-banner');
    if (!banner) return;
    banner.textContent = message;
    banner.classList.add('active');
    setTimeout(() => banner.classList.remove('active'), 2800);
  },

  showConfetti() {
    const colors = ['#6c5ce7', '#a78bfa', '#22c55e', '#f59e0b', '#ef4444', '#00cec9', '#fd6db5'];
    // Confetti bursts from top-center
    const ox = window.innerWidth / 2;
    const oy = 0;

    for (let i = 0; i < 48; i++) {
      const el = document.createElement('div');
      const size = 5 + Math.random() * 7;
      el.style.cssText = `position:fixed;width:${size}px;height:${size}px;background:${colors[i % colors.length]};border-radius:${Math.random() > 0.5 ? '50%' : '3px'};left:${ox}px;top:${oy}px;pointer-events:none;z-index:99999`;
      document.body.appendChild(el);
      // Start at top-center, shoot downward with spread
      const vx = (Math.random() - 0.5) * 18;
      let vy = 2 + Math.random() * 8; // positive = downward
      let x = ox + (Math.random() - 0.5) * 80, y = oy, opacity = 1;
      const step = () => {
        vy += 0.3; // gravity accelerates downward
        x += vx;
        y += vy;
        opacity -= 0.018;
        el.style.left = x + 'px';
        el.style.top = y + 'px';
        el.style.opacity = opacity;
        if (opacity > 0 && y < window.innerHeight) requestAnimationFrame(step);
        else el.remove();
      };
      setTimeout(() => requestAnimationFrame(step), i * 10);
    }
  },

  enterEditMode() {
    this.isEditing = true;
    this.isDirty = false;

    this.titleInput.readOnly = false;
    this.textarea.contentEditable = 'true';
    this.textarea.focus();

    document.getElementById('editor-edit-btn').style.display = 'none';
    document.getElementById('editor-save-edit-btn').style.display = 'inline-flex';
    document.getElementById('formatting-toolbar').style.display = 'flex';
    document.getElementById('status-bar').style.display = 'flex';
    this.modeBadge.textContent = '● Editing';
    this.modeBadge.className = 'editor-mode-badge editing';

    this.bindFormatting();
    this.updateWordCount();

    const trackChanges = () => {
      Editor.isDirty = true;
      Editor.updateWordCount();
    };
    this.textarea.addEventListener('input', trackChanges);
    this.titleInput.addEventListener('input', trackChanges);
    this._editChangeHandler = trackChanges;
  },

  async saveEdits() {
    if (!this.documentId) return;
    try {
      const content = this._serializeTabs();
      const tabFonts = this._serializeTabFonts();
      await API.updateDocument(this.documentId, {
        title: this.titleInput.value,
        content,
        tabFonts
      });
      this.isDirty = false;
      this.originalContent = content;
      this.originalTabFonts = tabFonts.slice();
      this.originalTitle = this.titleInput.value;
      this.exitEditMode();
      App.toast('Document saved', 'success');
      this.showConfetti();
      // Mark docs cache dirty so next tab switch refetches
      App._docsCacheDirty = true;
      if (App.currentView === 'documents') App.loadDocuments(true);
      else if (App.currentView === 'dashboard') App.loadDashboard();
      // Also update local cache entry
      const idx = App.documents.findIndex(d => d.id === this.documentId);
      if (idx !== -1) {
        App.documents[idx].title = this.titleInput.value;
        App.documents[idx].wordCount = this._totalWordCount();
        App.documents[idx].updatedAt = new Date().toISOString();
      }
    } catch {
      App.toast('Failed to save changes', 'error');
    }
  },

  exitEditMode() {
    document.removeEventListener('selectionchange', this._onSelectionChange);
    this.textarea.removeEventListener('input', this._finishPointSize, true);
    this._formatRange = null;
    this._pendingPointSize = null;
    this.isEditing = false;
    this.titleInput.readOnly = true;
    this.textarea.contentEditable = 'false';
    document.getElementById('editor-edit-btn').style.display = 'inline-flex';
    document.getElementById('editor-save-edit-btn').style.display = 'none';
    document.getElementById('formatting-toolbar').style.display = 'none';
    document.getElementById('status-bar').style.display = 'none';
    this.modeBadge.textContent = 'Viewing';
    this.modeBadge.className = 'editor-mode-badge normal';

    if (this._editChangeHandler) {
      this.textarea.removeEventListener('input', this._editChangeHandler);
      this.titleInput.removeEventListener('input', this._editChangeHandler);
      this._editChangeHandler = null;
    }
  },

  // --- Words remaining / target ---
  _updateWordsRemaining() {
    const el = document.getElementById('editor-words-remaining');
    const sep = document.getElementById('editor-words-remaining-sep');
    if (!el) return;
    if (!this.targetWords) {
      el.style.display = 'none';
      if (sep) sep.style.display = 'none';
      return;
    }
    const words = this.getWordCount();
    const remaining = Math.max(0, this.targetWords - words);
    if (remaining > 0) {
      el.textContent = `${remaining} words to go`;
      el.style.color = '';
    } else {
      el.textContent = 'Target reached!';
      el.style.color = 'var(--success)';
    }
    el.style.display = '';
    if (sep) sep.style.display = '';
  },

  // --- Motivating notifications ---
  _motivateMessages: [
    "You're on fire! Keep going!",
    "Great flow! Don't stop now!",
    "Words are coming alive!",
    "You're crushing it!",
    "Incredible progress!",
    "The words are flowing!",
    "Keep that momentum!",
    "Amazing writing streak!",
    "You've got this!",
    "Pure writing magic!",
  ],

  _checkMotivation() {
    if (!this.targetWords || !this.active) return;
    const words = this.getWordCount();
    const pct = words / this.targetWords;
    const milestones = [0.25, 0.5, 0.75, 1.0];
    for (const m of milestones) {
      const threshold = Math.floor(this.targetWords * m);
      if (words >= threshold && this._lastMotivateAt < threshold) {
        this._lastMotivateAt = threshold;
        const label = m === 1 ? 'Target reached!' : `${Math.round(m * 100)}% done!`;
        const msg = this._motivateMessages[Math.floor(Math.random() * this._motivateMessages.length)];
        this._showMotivateToast(`${label} ${msg}`);
        break;
      }
    }
  },

  _showMotivateToast(text) {
    const el = document.createElement('div');
    el.className = 'motivate-toast';
    el.textContent = text;
    document.body.appendChild(el);
    setTimeout(() => { el.classList.add('out'); }, 2500);
    setTimeout(() => el.remove(), 3000);
  },

  // --- Selection popup ---
  _selPopupTimer: null,
  initSelectionPopup() {
    const popup = document.getElementById('selection-popup');
    if (!popup) return;

    // Handle selection popup buttons
    popup.querySelectorAll('.sel-btn').forEach(btn => {
      btn.onmousedown = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const cmd = btn.dataset.cmd;
        if (cmd === 'formatBlock') {
          // Toggle blockquote: if already inside one, remove it
          const sel = window.getSelection();
          if (sel && sel.rangeCount) {
            let node = sel.anchorNode;
            while (node && node !== Editor.textarea) {
              if (node.nodeName === 'BLOCKQUOTE') {
                document.execCommand('formatBlock', false, 'DIV');
                Editor.updateFormatButtons();
                return;
              }
              node = node.parentNode;
            }
          }
          document.execCommand('formatBlock', false, btn.dataset.value);
        } else if (cmd === 'fontSize') {
          Editor._changeFontSize(parseInt(btn.dataset.value), 'sel-size-label');
        } else {
          document.execCommand(cmd, false, null);
        }
        Editor.updateFormatButtons();
      };
    });

    const showPopup = () => {
      if (!Editor.active && !Editor.isEditing) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) {
        popup.style.display = 'none';
        Editor._selPopupAnchor = null;
        return;
      }
      const text = sel.toString().trim();
      if (!text) { popup.style.display = 'none'; Editor._selPopupAnchor = null; return; }
      const range = sel.getRangeAt(0);
      if (!Editor.textarea.contains(range.commonAncestorContainer)) {
        popup.style.display = 'none';
        Editor._selPopupAnchor = null;
        return;
      }
      const rect = range.getBoundingClientRect();
      popup.style.display = 'flex';
      // Center horizontally, clamped to viewport
      const popupW = popup.offsetWidth;
      const popupH = popup.offsetHeight;
      const left = Math.max(8, Math.min(window.innerWidth - popupW - 8, rect.left + rect.width / 2 - popupW / 2));
      popup.style.left = left + 'px';
      // Prefer above the selection. If not enough room (would overlap toolbar
      // or go off-screen), place below instead so it doesn't cover text.
      const gap = 10;
      const aboveTop = rect.top - popupH - gap;
      if (aboveTop >= 60) {
        popup.style.top = aboveTop + 'px';
      } else {
        popup.style.top = (rect.bottom + gap) + 'px';
      }
      // Remember the anchor — used to hide when cursor moves away from this selection
      Editor._selPopupAnchor = { node: sel.anchorNode, offset: sel.anchorOffset };
    };

    // Show popup on mouseup (after selection is final) instead of selectionchange
    document.addEventListener('mouseup', () => {
      clearTimeout(Editor._selPopupTimer);
      Editor._selPopupTimer = setTimeout(showPopup, 50);
    });

    // Also show on keyboard selection (shift+arrow)
    document.addEventListener('keyup', (e) => {
      if (e.shiftKey) {
        clearTimeout(Editor._selPopupTimer);
        Editor._selPopupTimer = setTimeout(showPopup, 50);
      }
    });

    // Hide when clicking outside the popup and editor
    document.addEventListener('mousedown', (e) => {
      if (!popup.contains(e.target) && e.target !== Editor.textarea && !Editor.textarea.contains(e.target)) {
        popup.style.display = 'none';
        Editor._selPopupAnchor = null;
      }
    });

    // Hide when the selection collapses or moves to a different anchor.
    // Covers: cursor moved with arrow keys (no shift), clicked elsewhere
    // in editor, selection cleared by typing, etc.
    document.addEventListener('selectionchange', () => {
      if (popup.style.display === 'none' || !Editor._selPopupAnchor) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) {
        popup.style.display = 'none';
        Editor._selPopupAnchor = null;
        return;
      }
      const a = Editor._selPopupAnchor;
      // Anchor moved → user clicked or arrow-keyed somewhere else.
      // (We deliberately don't compare focus — shift+arrow extends the
      // selection, focus moves but anchor stays, popup should remain.)
      if (sel.anchorNode !== a.node || sel.anchorOffset !== a.offset) {
        popup.style.display = 'none';
        Editor._selPopupAnchor = null;
      }
    });
  },

  // --- Font switcher ---
  _fontClasses: ['font-serif', 'font-mono', 'font-georgia', 'font-garamond', 'font-courier', 'font-dyslexic', 'font-fraunces', 'font-palatino', 'font-nunito', 'font-instrument', 'font-grotesk'],
  _validFont(font) { return font === 'sans' || this._fontClasses.includes('font-' + font); },
  _defaultFont() {
    const saved = localStorage.getItem('iwrite_editor_font') || 'sans';
    return this._validFont(saved) ? saved : 'sans';
  },
  setFont(font, { persistDefault = true, markDirty = true } = {}) {
    if (!this._validFont(font)) font = 'sans';
    this._currentFont = font;
    this._fontClasses.forEach(c => this.textarea.classList.remove(c));
    if (font !== 'sans') this.textarea.classList.add('font-' + font);
    const sel = document.getElementById('fmt-font-select');
    if (sel) sel.value = font;
    if (this._tabs?.[this._activeTabIdx]) this._tabs[this._activeTabIdx].font = font;
    if (persistDefault) localStorage.setItem('iwrite_editor_font', font);
    if (markDirty && this.isEditing) this.isDirty = true;
    if (markDirty && this.active) this._saveSessionState();
  },

  // --- Writing preferences: focus mode, typewriter sounds, smart punctuation ---
  _focusMode: false,
  _typewriterSound: false,
  _typewriterPack: 'synth',
  _smartPunct: true, // on by default — curly quotes/ellipsis are nice for prose
  _typeAudioCtx: null,
  _typePackBuffers: {},
  _typeSpriteElement: null,
  _typeSpriteStopTimer: null,
  _typePackDefs: {
    'nk-cream': {
      type: 'multi',
      base: '/media/typewriter/nk-cream/',
      files: {
        Backspace: 'backspace.wav',
        Enter: 'enter.wav',
        ' ': 'space.wav',
        default: ['a.wav', 'e.wav', 'i.wav', 'o.wav', 's.wav', 't.wav', 'n.wav', 'r.wav']
      }
    },
    'cherrymx-black-pbt': {
      type: 'sprite',
      src: '/media/typewriter/cherrymx-black-pbt/sound.ogg',
      slices: [[2078, 176], [9291, 164], [16515, 150], [22850, 160], [30598, 140], [33678, 163]]
    },
    'eg-oreo': {
      type: 'sprite',
      src: '/media/typewriter/eg-oreo/oreo.ogg',
      slices: [[971, 142], [1276, 115], [6515, 120], [11171, 109], [14603, 116], [20804, 118]]
    },
    'cherrymx-black-abs': {
      type: 'sprite',
      src: '/media/typewriter/cherrymx-black-abs/sound.ogg',
      slices: [[2894, 226], [12946, 191], [22245, 190], [31542, 170], [36902, 234], [45327, 165]]
    }
  },

  // Read persisted prefs and apply them. Called whenever the editor opens.
  loadWritingPrefs() {
    let focus = false, typer = false, punct = true, typePack = 'synth';
    try {
      focus = localStorage.getItem('iwrite_focus_mode') === '1';
      typer = localStorage.getItem('iwrite_typewriter_sound') === '1';
      typePack = localStorage.getItem('iwrite_typewriter_pack') || 'synth';
      const sp = localStorage.getItem('iwrite_smart_punct');
      punct = sp === null ? true : sp === '1';
    } catch {}
    this.setTypewriterPack(typePack);
    this.setFocusMode(focus);
    this.setTypewriterSound(typer);
    this.setSmartPunct(punct);
    // Bind the caret tracker for focus mode once
    if (!this._focusListenerBound) {
      this._focusListenerBound = true;
      document.addEventListener('selectionchange', () => {
        if (this._focusMode && this.textarea && document.activeElement === this.textarea) {
          this._updateFocusLine();
        }
      });
    }
  },

  toggleFocusMode() { this.setFocusMode(!this._focusMode); },
  setFocusMode(on) {
    this._focusMode = on;
    const ta = this.textarea;
    if (ta) {
      if (on) this._normalizeFocusFirstLine();
      ta.classList.toggle('focus-mode', on);
    }
    // Toolbar button active state
    const btn = document.getElementById('editor-focus-btn');
    if (btn) btn.classList.toggle('is-active', on);
    // Big toggle button in the dropdown
    const toggleBtn = document.getElementById('focus-big-toggle-btn');
    if (toggleBtn) toggleBtn.setAttribute('aria-checked', String(on));
    try { localStorage.setItem('iwrite_focus_mode', on ? '1' : '0'); } catch {}
    App._syncToolsToggles?.();
    if (on) { this._playFocusActivateAnim(); this._updateFocusLine(); }
    else this._clearFocusLine();
  },
  // Wrap a leading bare text node in <p> so CSS `> *` can dim it like any other line.
  _normalizeFocusFirstLine() {
    const ta = this.textarea; if (!ta) return;
    const child = ta.firstChild;
    if (child && child.nodeType === Node.TEXT_NODE) {
      const p = document.createElement('p');
      ta.insertBefore(p, child);
      p.appendChild(child);
    }
  },
  _playFocusActivateAnim() {
    // Brief camera-flash: dark overlay snaps in then fades out
    const flash = document.createElement('div');
    flash.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:99998;background:rgba(0,0,0,0);transition:background 0.1s ease';
    document.body.appendChild(flash);
    requestAnimationFrame(() => {
      flash.style.background = 'rgba(0,0,0,0.18)';
      setTimeout(() => {
        flash.style.background = 'rgba(0,0,0,0)';
        setTimeout(() => flash.remove(), 180);
      }, 110);
    });
    // Glow pulse on the focused line
    const ta = this.textarea; if (!ta) return;
    ta.classList.add('focus-mode-entering');
    setTimeout(() => ta.classList.remove('focus-mode-entering'), 700);
  },
  _lastFocusLineNode: null,
  _clearFocusLine() {
    const ta = this.textarea; if (!ta) return;
    this._lastFocusLineNode = null;
    ta.querySelectorAll('.is-focus-line').forEach(el => el.classList.remove('is-focus-line'));
  },
  _updateFocusLine() {
    const ta = this.textarea;
    if (!ta || !this._focusMode) return;
    // Wrap any leading bare text node so CSS `> *` can dim it
    const fc = ta.firstChild;
    if (fc && fc.nodeType === Node.TEXT_NODE) this._normalizeFocusFirstLine();
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;
    let node = sel.anchorNode;
    if (!node || !ta.contains(node)) return;
    while (node && node.parentNode !== ta) node = node.parentNode;
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return;
    if (node === this._lastFocusLineNode) return; // same line — skip to avoid flicker
    this._clearFocusLine();
    this._lastFocusLineNode = node;
    node.classList.add('is-focus-line');
  },

  setTypewriterSound(on) {
    this._typewriterSound = on;
    const cb = document.getElementById('pref-typewriter');
    if (cb) cb.checked = on;
    try { localStorage.setItem('iwrite_typewriter_sound', on ? '1' : '0'); } catch {}
    this._syncTypewriterSwitchUI();
  },

  setTypewriterPack(pack) {
    this._typewriterPack = this._typePackDefs[pack] ? pack : 'synth';
    try { localStorage.setItem('iwrite_typewriter_pack', this._typewriterPack); } catch {}
    this._syncTypewriterSwitchUI();
  },

  setTypewriterSwitch(pack) {
    if (pack === 'off') {
      this.setTypewriterSound(false);
      return;
    }
    this.setTypewriterPack(pack);
    this.setTypewriterSound(true);
  },

  _syncTypewriterSwitchUI() {
    const activePack = this._typewriterSound ? this._typewriterPack : 'off';
    const select = document.getElementById('typewriter-pack-select');
    if (select) select.value = activePack;
    document.querySelectorAll('.typewriter-pack').forEach(btn => {
      const active = btn.dataset.typePack === activePack;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
    });
  },

  _typeKeyFile(key) {
    const pack = this._typePackDefs[this._typewriterPack];
    if (!pack || pack.type !== 'multi') return null;
    if (pack.files[key]) return pack.base + pack.files[key];
    const normalized = (key || '').toLowerCase();
    if (/^[a-z]$/.test(normalized)) return pack.base + normalized + '.wav';
    const fallback = pack.files.default[Math.floor(Math.random() * pack.files.default.length)];
    return pack.base + fallback;
  },

  _playTypeAsset(key) {
    const pack = this._typePackDefs[this._typewriterPack];
    if (!pack) return false;
    try {
      if (pack.type === 'multi') {
        const src = this._typeKeyFile(key);
        if (!src) return false;
        const audio = this._typePackBuffers[src] || new Audio(src);
        this._typePackBuffers[src] = audio;
        audio.currentTime = 0;
        audio.volume = 0.46;
        audio.play().catch(() => {});
        return true;
      }
      if (pack.type === 'sprite') {
        const expectedSrc = new URL(pack.src, window.location.href).href;
        const audio = this._typeSpriteElement?.src === expectedSrc ? this._typeSpriteElement : new Audio(pack.src);
        this._typeSpriteElement = audio;
        const slice = pack.slices[Math.floor(Math.random() * pack.slices.length)];
        audio.pause();
        audio.currentTime = slice[0] / 1000;
        audio.volume = 0.45;
        audio.play().catch(() => {});
        clearTimeout(this._typeSpriteStopTimer);
        this._typeSpriteStopTimer = setTimeout(() => {
          try { audio.pause(); } catch {}
        }, Math.max(45, slice[1] - 8));
        return true;
      }
    } catch {}
    return false;
  },

  // Synthesize a short typewriter-ish click when no switch pack is selected.
  _playTypeClick(key) {
    if (!this._typewriterSound) return;
    if (this._typewriterPack !== 'synth' && this._playTypeAsset(key)) return;
    try {
      let ctx = this._typeAudioCtx;
      if (!ctx) { ctx = this._typeAudioCtx = new (window.AudioContext || window.webkitAudioContext)(); }
      if (ctx.state === 'suspended') ctx.resume();
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'square';
      osc.frequency.setValueAtTime(820 + Math.random() * 260, now);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.05, now + 0.002);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.045);
      osc.connect(gain); gain.connect(ctx.destination);
      osc.start(now); osc.stop(now + 0.05);
    } catch {}
  },

  setSmartPunct(on) {
    this._smartPunct = on;
    const cb = document.getElementById('pref-smartpunct');
    if (cb) cb.checked = on;
    try { localStorage.setItem('iwrite_smart_punct', on ? '1' : '0'); } catch {}
  },

  // --- Theme toggle (in editor) ---
  toggleEditorTheme() {
    App._cycleTheme();
  },

  // --- Fullscreen toggle ---
  toggleFullscreen() {
    const inFS = !!(document.fullscreenElement || document.webkitFullscreenElement);
    if (inFS) {
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      if (exit) exit.call(document).catch(() => {});
      this._fullscreenActive = false;
    } else {
      const el = document.documentElement;
      const req = el.requestFullscreen || el.webkitRequestFullscreen;
      if (req) req.call(el).then(() => { this._fullscreenActive = true; }).catch(() => {});
    }
  },

  // --- Audio system ---
  // Original recordings are retained; reuse and warm media elements to avoid
  // restarting remote redirects and buffering on each selection.
  _audioSources: {
    lofi1: 'https://archive.org/download/chill-lofi-music-relax-study/Leavv%20-%20Cloud%20Shapes.mp3',
    lofi2: 'https://archive.org/download/chill-lofi-music-relax-study/Tom%20Doolie%20-%20Land%20of%20Calm.mp3',
    brown: 'https://archive.org/download/brownnoise_202103/Smoothed%20Brown%20Noise.mp3',
    pink: '/media/ambient/pink-noise.wav',
    hz40: 'https://archive.org/download/heightened-awareness-pure-gamma-waves-40-hz-mp-3-160-k/Heightened%20Awareness%20Pure%20Gamma%20Waves%20-%2040%20Hz%28MP3_160K%29.mp3',
    rain: 'https://archive.org/download/relaxingsounds/Rain%207%20%28Lightest%29%208h%20DripsOnTrees-no%20thunder.mp3',
    wind: 'https://archive.org/download/relaxingsounds/Wind%201%208h%20%28or%20Rapids%29%20Gentle%2CLowPitch%2CBrownNoise.mp3',
  },
  _audioElement: null,
  _activeAudioKey: null,
  _ytPlayer: null,
  _ytPaused: false,
  _ytAPIReady: false,
  _ytSeekInterval: null,

  _audioPool: null,
  _audioRequest: 0,
  _audioLoading: false,

  warmAudio(key) {
    this._audioPool ||= new Map();
    const keys = key ? [key] : Object.keys(this._audioSources);
    keys.forEach(trackKey => {
      if (!this._audioSources[trackKey]) return;
      let audio = this._audioPool.get(trackKey);
      if (!audio) {
        audio = new Audio();
        audio.preload = 'metadata';
        audio.loop = trackKey !== 'hz40';
        audio.src = this._audioSources[trackKey];
        if (trackKey === 'hz40') {
          audio.onended = () => {
            if (this._audioElement !== audio || this._activeAudioKey !== 'hz40') return;
            audio.currentTime = 35;
            audio.play().catch(() => {});
          };
        }
        this._audioPool.set(trackKey, audio);
      }
      // Fetch ahead only for the hovered/focused track, not every long recording.
      if (key) audio.preload = 'auto';
    });
  },

  playAudio(key) {
    this.warmAudio(key);
    const next = this._audioPool.get(key);
    if (!next) return;
    if (this._activeAudioKey === key && (this._audioLoading || !next.paused)) {
      ++this._audioRequest;
      next.pause();
      this._audioLoading = false;
      this._audioPlaying = false;
      this._updateTrackUI();
      return;
    }
    if (this._activeAudioKey !== key) this.stopAudio();
    if (key === 'hz40' && next.currentTime < 35) next.currentTime = 35;
    const request = ++this._audioRequest;
    const track = document.querySelector(`.audio-track[data-audio="${key}"]`);
    next.volume = Number(track?.querySelector('.audio-track-vol')?.value ?? 50) / 100;
    this._audioElement = next;
    this._activeAudioKey = key;
    this._audioLoading = true;
    this._audioPlaying = false;
    this._updateTrackUI();
    next.play().then(() => {
      if (request !== this._audioRequest) return;
      this._audioLoading = false;
      this._audioPlaying = true;
      this._updateTrackUI();
    }).catch(error => {
      if (request !== this._audioRequest) return;
      this._audioLoading = false;
      this._audioPlaying = false;
      this._updateTrackUI();
      if (error.name !== 'AbortError') App.toast('Audio could not start. Please try again.', 'error');
    });
  },

  // --- YouTube (custom links only) ---
  _parseYouTubeId(url) {
    try {
      const parsed = new URL(url);
      if (!['https:', 'http:'].includes(parsed.protocol)) return null;
      const host = parsed.hostname.replace(/^www\./, '');
      let id;
      if (host === 'youtu.be') id = parsed.pathname.split('/')[1];
      else if (['youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com'].includes(host)) {
        const parts = parsed.pathname.split('/');
        id = ['embed', 'shorts', 'live'].includes(parts[1]) ? parts[2] : parsed.searchParams.get('v');
      }
      return /^[a-zA-Z0-9_-]{11}$/.test(id || '') ? id : null;
    } catch { return null; }
  },

  _loadYTAPI() {
    if (window.YT?.Player) { this._ytAPIReady = true; return Promise.resolve(); }
    if (this._ytAPIPromise) return this._ytAPIPromise;
    this._ytAPIPromise = new Promise((resolve, reject) => {
      document.getElementById('yt-api-script')?.remove();
      const tag = document.createElement('script');
      const previous = window.onYouTubeIframeAPIReady;
      const cleanup = () => {
        clearTimeout(timeout);
        tag.onerror = null;
        if (window.onYouTubeIframeAPIReady === ready) window.onYouTubeIframeAPIReady = previous;
      };
      const fail = () => { cleanup(); tag.remove(); reject(new Error('YouTube could not load. Please try again.')); };
      const ready = () => {
        cleanup();
        if (!window.YT?.Player) { tag.remove(); reject(new Error('YouTube could not load. Please try again.')); return; }
        this._ytAPIReady = true;
        if (typeof previous === 'function') { try { previous(); } catch {} }
        resolve();
      };
      const timeout = setTimeout(fail, 15000);
      window.onYouTubeIframeAPIReady = ready;
      tag.id = 'yt-api-script';
      tag.src = 'https://www.youtube.com/iframe_api';
      tag.onerror = fail;
      document.head.appendChild(tag);
    }).catch(error => { this._ytAPIPromise = null; throw error; });
    return this._ytAPIPromise;
  },

  _updateYTUI() {
    const loading = this._activeAudioKey === 'youtube' && this._audioLoading;
    const button = document.getElementById('audio-yt-play');
    if (button) {
      button.setAttribute('aria-busy', String(loading));
      button.title = loading ? 'Cancel loading' : 'Play YouTube link';
      button.setAttribute('aria-label', button.title);
      button.innerHTML = loading
        ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>'
        : '<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><polygon points="5,3 19,12 5,21"/></svg>';
    }
    const status = document.getElementById('audio-yt-status');
    if (status) { status.textContent = this._ytStatus || ''; status.hidden = !this._ytStatus; }
  },

  async playYouTube(url) {
    const videoId = this._parseYouTubeId(url);
    if (!videoId) {
      this._ytStatus = 'Paste a valid YouTube video link.';
      this._updateYTUI();
      return;
    }
    if (this._activeAudioKey === 'youtube' && this._audioLoading && this._ytVideoId === videoId) { this.stopAudio(); return; }
    this.stopAudio();
    const request = ++this._audioRequest;
    this._ytVideoId = videoId;
    this._activeAudioKey = 'youtube';
    this._audioLoading = true;
    this._ytStatus = 'Loading YouTube…';
    this._updateTrackUI();
    const current = () => request === this._audioRequest && this._activeAudioKey === 'youtube';
    const fail = message => {
      if (!current()) return;
      this.stopAudio();
      this._ytStatus = message;
      this._updateYTUI();
    };
    try {
      await this._loadYTAPI();
      if (!current()) return;
      const container = document.getElementById('yt-player-container');
      container.hidden = false;
      container.innerHTML = '<div id="yt-player-div"></div>';
      container.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      this._ytStartTimeout = setTimeout(() => fail('YouTube is taking too long to respond. Please try again.'), 15000);
      this._ytPlayer = new window.YT.Player('yt-player-div', {
        height: '200', width: '100%', videoId,
        playerVars: { autoplay: 1, loop: 1, playlist: videoId, playsinline: 1, origin: location.origin },
        events: {
          onReady: e => {
            if (!current()) return;
            clearTimeout(this._ytStartTimeout);
            e.target.setVolume(Number(document.getElementById('audio-yt-vol')?.value ?? 50));
            this._audioLoading = false;
            this._ytStatus = 'Press play in the video if it does not start.';
            const controls = document.getElementById('audio-yt-controls');
            if (controls) controls.style.display = 'flex';
            this._startSeekSync();
            this._updateTrackUI();
            e.target.playVideo();
          },
          onStateChange: e => {
            if (!current()) return;
            this._audioLoading = e.data === 3;
            this._audioPlaying = e.data === 1;
            this._ytPaused = e.data === 2;
            this._ytStatus = e.data === 1 ? 'Playing' : e.data === 3 ? 'Buffering…' : e.data === 2 ? 'Paused' : 'Press play in the video to start.';
            this._updateTrackUI(); this._updateYTPauseIcon();
          },
          onAutoplayBlocked: () => {
            if (!current()) return;
            this._audioLoading = false; this._audioPlaying = false; this._ytPaused = true;
            this._ytStatus = 'Press play in the video to start audio.';
            this._updateTrackUI(); this._updateYTPauseIcon();
          },
          onError: e => fail([101, 150].includes(e.data)
            ? 'This video cannot play here. Try another YouTube link.'
            : e.data === 100 ? 'This video is unavailable. Try another link.'
            : 'YouTube could not play this video. Please try again.')
        }
      });
    } catch (error) { fail(error.message || 'YouTube could not start. Please try again.'); }
  },

  _startSeekSync() {
    clearInterval(this._ytSeekInterval);
    this._ytSeekInterval = setInterval(() => {
      if (!this._ytPlayer || !this._ytPlayer.getDuration) return;
      const dur = this._ytPlayer.getDuration();
      const cur = this._ytPlayer.getCurrentTime();
      if (dur > 0) {
        const seek = document.getElementById('audio-yt-seek');
        if (seek && !seek._dragging) seek.value = (cur / dur) * 100;
      }
    }, 500);
  },

  _toggleYTPause() {
    if (!this._ytPlayer) return;
    if (this._ytPaused || !this._audioPlaying) this._ytPlayer.playVideo?.();
    else this._ytPlayer.pauseVideo?.();
  },

  _updateYTPauseIcon() {
    const pauseBtn = document.getElementById('audio-yt-pause');
    if (!pauseBtn) return;
    if (this._ytPaused) {
      pauseBtn.innerHTML = '<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><polygon points="5,3 19,12 5,21"/></svg>';
      pauseBtn.title = 'Resume';
    } else {
      pauseBtn.innerHTML = '<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>';
      pauseBtn.title = 'Pause';
    }
  },

  stopAudio() {
    // Keep buffered recordings for instant replay and invalidate pending starts.
    ++this._audioRequest;
    this._audioLoading = false;
    if (this._audioElement) {
      this._audioElement.pause();
      this._audioElement.preload = 'metadata';
      try { this._audioElement.currentTime = 0; } catch {}
      this._audioElement = null;
    }
    // Stop YouTube, including any pending player startup.
    clearTimeout(this._ytStartTimeout);
    clearInterval(this._ytSeekInterval);
    this._ytStatus = '';
    this._ytVideoId = null;
    if (this._ytPlayer) {
      if (this._ytPlayer.destroy) this._ytPlayer.destroy();
      this._ytPlayer = null;
    }
    const container = document.getElementById('yt-player-container');
    if (container) { container.innerHTML = ''; container.hidden = true; }
    this._audioPlaying = false;
    this._ytPaused = false;
    this._activeAudioKey = null;
    const ctrl = document.getElementById('audio-yt-controls');
    if (ctrl) ctrl.style.display = 'none';
    this._updateTrackUI();
  },

  _updateTrackUI() {
    this._updateYTUI();
    const shortcut = document.getElementById('editor-playing-sound');
    if (shortcut) shortcut.hidden = !this._audioPlaying;
    document.querySelectorAll('.audio-track').forEach(track => {
      const key = track.dataset.audio;
      const btn = track.querySelector('.audio-play-btn');
      const loading = key === this._activeAudioKey && this._audioLoading;
      track.classList.toggle('loading', loading);
      track.setAttribute('aria-busy', String(loading));
      btn.title = loading ? 'Loading — click to cancel' : key === this._activeAudioKey && this._audioPlaying ? 'Pause' : 'Play';
      btn.setAttribute('aria-label', `${btn.title} ${track.querySelector('.audio-track-name').textContent.trim()}`);
      if (loading) {
        track.classList.add('active');
        btn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3a9 9 0 1 1-9 9"/></svg>';
      } else if (key === this._activeAudioKey && this._audioPlaying) {
        track.classList.add('active');
        btn.innerHTML = '<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>';
      } else if (key === this._activeAudioKey && !this._audioPlaying) {
        track.classList.add('active');
        btn.innerHTML = '<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><polygon points="5,3 19,12 5,21"/></svg>';
      } else {
        track.classList.remove('active');
        btn.innerHTML = '<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><polygon points="5,3 19,12 5,21"/></svg>';
      }
    });
  },

  initAudio() {
    // Resolve headers/redirects while the app is idle, before a writer opens sound.
    const prepareAudio = () => this.warmAudio();
    if ('requestIdleCallback' in window) requestIdleCallback(prepareAudio, { timeout: 2000 });
    else setTimeout(prepareAudio, 1000);
    document.querySelectorAll('.audio-track').forEach(track => {
      const key = track.dataset.audio;
      const playBtn = track.querySelector('.audio-play-btn');
      const volSlider = track.querySelector('.audio-track-vol');
      playBtn.addEventListener('click', () => Editor.playAudio(key));
      track.addEventListener('pointerenter', () => Editor.warmAudio(key));
      track.addEventListener('focusin', () => Editor.warmAudio(key));
      volSlider.addEventListener('input', () => {
        if (Editor._activeAudioKey === key && Editor._audioElement) {
          Editor._audioElement.volume = volSlider.value / 100;
        }
      });
    });
    const ytPlayBtn = document.getElementById('audio-yt-play');
    if (ytPlayBtn) {
      const prepareYouTube = () => this._loadYTAPI().catch(() => {});
      ytPlayBtn.addEventListener('pointerenter', prepareYouTube);
      ytPlayBtn.addEventListener('focus', prepareYouTube);
    }
    if (ytPlayBtn) ytPlayBtn.addEventListener('click', () => {
      const isPro = App.user && App.user.plan === 'premium';
      if (!isPro) {
        App.toast('YouTube music is a Pro feature.', 'info');
        App.openPricing();
        return;
      }
      const url = document.getElementById('audio-yt-input').value.trim();
      if (url) Editor.playYouTube(url);
    });
    const ytPauseBtn = document.getElementById('audio-yt-pause');
    if (ytPauseBtn) ytPauseBtn.addEventListener('click', () => Editor._toggleYTPause());
    const ytVol = document.getElementById('audio-yt-vol');
    if (ytVol) ytVol.addEventListener('input', () => {
      if (Editor._ytPlayer && Editor._ytPlayer.setVolume) {
        Editor._ytPlayer.setVolume(Math.round(ytVol.value));
      }
    });
    const ytSeek = document.getElementById('audio-yt-seek');
    if (ytSeek) {
      ytSeek.addEventListener('mousedown', () => { ytSeek._dragging = true; });
      ytSeek.addEventListener('mouseup', () => { ytSeek._dragging = false; });
      ytSeek.addEventListener('input', () => {
        if (Editor._ytPlayer && Editor._ytPlayer.getDuration) {
          const dur = Editor._ytPlayer.getDuration();
          Editor._ytPlayer.seekTo(dur * (ytSeek.value / 100), true);
        }
      });
    }
  },

  cleanup() {
    this._stopTabAlarm();
    App._closeSessionPopovers?.();
    this.active = false;
    this._completing = false;
    if (this._originalTabTitle != null) {
      document.title = this._originalTabTitle;
      this._originalTabTitle = null;
    }
    clearInterval(this.timerInterval);
    clearInterval(this.autoSaveInterval);
    clearInterval(this.dangerInterval);
    clearInterval(this.tabCountdown);
    clearInterval(this.sessionSaveInterval);
    clearInterval(this._heartbeatInterval);
    if (this._duelPollInterval) clearInterval(this._duelPollInterval);
    if (!this._guestTrial) this._clearSessionState();
    if (typeof App !== 'undefined' && typeof App._closeResearch === 'function') {
      try { App._closeResearch(); } catch {}
    }
    this.container.classList.remove('dangerous-active');
    this.dangerProgress.style.display = 'none';
    const heartsEl = document.getElementById('editor-hearts');
    if (heartsEl) heartsEl.style.display = 'none';
    this.vignette.classList.remove('active');
    this.vignette.style.opacity = 0;
    this.textarea.classList.remove('fading');
    this.textarea.style.color = '';
    this.textarea.style.opacity = '1';
    this.textarea.removeEventListener('input', this.onInput);
    if (this._guestTitleSave) { this.titleInput.removeEventListener('input', this._guestTitleSave); this._guestTitleSave = null; }
    this.textarea.removeEventListener('keydown', this.onKeydown);
    this.textarea.removeEventListener('paste', this.onPaste);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    window.removeEventListener('blur', this.onWindowBlur);
    window.removeEventListener('focus', this.onWindowFocus);
    window.removeEventListener('beforeunload', this._onBeforeUnload);
    clearInterval(this._focusCheckInterval);
    document.removeEventListener('selectionchange', this._onSelectionChange);
    document.getElementById('formatting-toolbar').style.display = 'none';
    document.getElementById('selection-popup').style.display = 'none';
    this.container.classList.remove('chrome-hidden');
    document.getElementById('status-bar').classList.remove('chrome-hidden');
    const limitEl = document.getElementById('word-limit-indicator');
    if (limitEl) limitEl.style.display = 'none';
    this.stopAudio();
    this._formatRange = null;
    this._pendingPointSize = null;
    this.textarea.removeEventListener('input', this._finishPointSize, true);
    // Unblock copying when session ends
    this._unblockCopy();
    // Reset copy button state (un-gray)
    const copyBtn = document.getElementById('editor-copy-btn');
    if (copyBtn) {
      copyBtn.classList.remove('btn-disabled');
      copyBtn.style.opacity = '';
      copyBtn.style.cursor = '';
    }
    // Exit fullscreen when session ends
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      try {
        const exit = document.exitFullscreen || document.webkitExitFullscreen || document.mozCancelFullScreen;
        if (exit) exit.call(document).catch(() => {});
      } catch(e) {}
    }
    this._fullscreenActive = false;
  },

  async abort() {
    if (this._guestTrial) {
      this._finishGuestTrial();
      return;
    }
    // Active writing session — back arrow always abandons without saving
    if (this.active) {
      const ok = await App.showConfirm('Are you sure? Leaving will discard your writing — it won\'t be saved.');
      if (!ok) return;
      this.active = false;
      this.cleanup();
      if (this.documentId) {
        try { await API.abandonDocument(this.documentId, 'user_left_no_saves'); } catch {}
      }
      document.getElementById('status-bar').style.display = 'none';
      const wordLimitEl = document.getElementById('word-limit-indicator');
      if (wordLimitEl) wordLimitEl.style.display = 'none';
      this.container.classList.remove('active');
      document.body.classList.remove('editor-active');
      App.switchView('documents');
      App.toast('Session abandoned — writing was not saved', 'warning');
      return;
    }

    // Editing a completed document with unsaved changes
    if (this.isEditing && this.isDirty) {
      const ok = await App.showConfirm('Are you sure? New edits will not be saved.');
      if (ok) {
        this._initTabs(this.originalContent, this.originalTabFonts);
        this.titleInput.value = this.originalTitle;
        this.exitEditMode();
        this.container.classList.remove('active'); document.body.classList.remove('editor-active');
        document.getElementById('editor-comment-history-btn').style.display = 'none';
        document.getElementById('status-bar').style.display = 'none';
      }
      return;
    }

    // Just viewing — close
    if (this.isEditing) this.exitEditMode();
    this.container.classList.remove('active'); document.body.classList.remove('editor-active');
    document.getElementById('formatting-toolbar').style.display = 'none';
    document.getElementById('editor-comment-history-btn').style.display = 'none';
    document.getElementById('status-bar').style.display = 'none';
  },

  // ── Copy blocking during active sessions ── copying is fully disabled
  // during a live session, no Pro exception; only maintenance mode (an
  // operational, not a plan-tier, concern) bypasses it.
  _copyAllowed() {
    return App._maintActive;
  },

  _onCopyBlock(e) {
    if (!Editor.active) return;
    if (Editor._copyAllowed()) return; // Pro users (and maintenance) may copy during sessions
    // Allow copy from the research drawer (AI chat + Wiki results)
    const drawer = document.getElementById('research-drawer');
    if (drawer) {
      const sel = window.getSelection && window.getSelection();
      const anchor = sel && sel.anchorNode;
      if (anchor && drawer.contains(anchor.nodeType === 1 ? anchor : anchor.parentNode)) return;
      if (e.target && drawer.contains(e.target)) return;
    }
    e.preventDefault();
    e.stopPropagation();
    App.toast('Copying is disabled during sessions', 'error');
  },

  _onContextMenuBlock(e) {
    if (!Editor.active) return;
    if (Editor._copyAllowed()) return; // Pro users (and maintenance) may right-click during sessions
    const drawer = document.getElementById('research-drawer');
    if (drawer && e.target && drawer.contains(e.target)) return;
    e.preventDefault();
  },

  _blockCopy() {
    document.addEventListener('copy', this._onCopyBlock, true);
    document.addEventListener('cut', this._onCopyBlock, true);
    document.addEventListener('contextmenu', this._onContextMenuBlock, true);
    // Still allow typing in contentEditable
    this.textarea.style.caretColor = 'var(--text-primary)';
  },

  _unblockCopy() {
    document.removeEventListener('copy', this._onCopyBlock, true);
    document.removeEventListener('cut', this._onCopyBlock, true);
    document.removeEventListener('contextmenu', this._onContextMenuBlock, true);
    this.textarea.style.userSelect = '';
    this.textarea.style.webkitUserSelect = '';
    this.textarea.style.caretColor = '';
  }
};
