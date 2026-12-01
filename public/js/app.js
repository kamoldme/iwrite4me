// Get CSS variable value from current theme
function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

// Single source of truth for URL → view resolution.
// Used by: init(), handleNav (popstate/hashchange), and click interceptor.
const APP_ROUTES = [
  {
    pattern: /^\/(?:app\/)?profile\/([^/]+)/,
    view: 'user-profile',
    extract: (m) => ({ username: decodeURIComponent(m[1]) })
  }
];

function resolveRoute(pathname, hash) {
  // 1. Check path-based routes first
  for (const route of APP_ROUTES) {
    const match = pathname.match(route.pattern);
    if (match) {
      const result = { view: route.view, ...(route.extract ? route.extract(match) : {}) };
      // Guard: user-profile without username falls back to dashboard
      if (result.view === 'user-profile' && !result.username) return { view: 'dashboard' };
      return result;
    }
  }
  // 2. Fall back to hash-based routing (backward compat)
  if (hash) {
    const cleanHash = hash.replace('#', '');
    const [hashBase, hashParam] = cleanHash.split('/', 2);
    if (hashBase === 'user-profile' && hashParam) {
      return { view: 'user-profile', username: decodeURIComponent(hashParam) };
    }
    if (hashBase && document.getElementById('view-' + hashBase)) {
      return { view: hashBase };
    }
  }
  // 3. Fall back to saved view or dashboard
  const saved = localStorage.getItem('iwrite_view') || 'dashboard';
  if (saved === 'user-profile') return { view: 'dashboard' }; // stale value guard
  return { view: saved };
}

const App = {
  user: null,
  documents: [],
  friends: [],
  folders: [],
  currentFolder: null, // null = root
  currentView: 'dashboard',
  _docsCacheLoaded: false,
  _foldersCacheLoaded: false,
  _docsCacheDirty: true,
  _docsPage: 1,
  _docsPerPage: 9,
  _searchQuery: '',
  sessionDuration: 15,
  sessionMode: 'normal',
  toastTimer: null,
  notifInterval: null,

  // Generate consistent profile link HTML — single source of truth for username links
  // extraClass: optional additional CSS class(es) to add alongside 'username-link'
  profileLink(username, displayText, extraClass) {
    if (!username) return displayText || '';
    const esc = this.escapeHtml ? this.escapeHtml.bind(this) : (s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
    const base = displayText ? 'username-link' : 'username-link is-username';
    const cls = extraClass ? `${base} ${extraClass}` : base;
    return `<a href="/app/profile/${encodeURIComponent(username)}" class="${cls}" data-username="${esc(username)}">${displayText || ('@' + esc(username))}</a>`;
  },

  calcXPLevel(xp) {
    let level = 0;
    let xpUsed = 0;
    let threshold = 300; // Level 1 = 300 XP
    while (xp >= xpUsed + threshold) {
      xpUsed += threshold;
      level++;
      threshold = Math.round(threshold * 1.25); // 25% harder each level
    }
    return { level, xpInLevel: xp - xpUsed, xpForNextLevel: threshold };
  },

  async init() {
    // Check for token in URL (from Google OAuth redirect)
    const params = new URLSearchParams(window.location.search);
    if (params.get('guest') === '1') {
      await this.startGuestTrial();
      return;
    }
    const urlToken = params.get('token');
    if (urlToken) {
      API.setToken(urlToken);
      window.history.replaceState({}, document.title, '/app');
    }

    // Persist invite param across login flow
    const inviteUser = params.get('invite');
    if (inviteUser) {
      localStorage.setItem('iwrite_pending_invite', inviteUser);
    }

    const pendingStory = params.get('story');
    if (pendingStory) {
      localStorage.setItem('iwrite_pending_story', pendingStory);
    }

    // Persist referral code across login flow
    const refCode = params.get('ref');
    if (refCode) {
      localStorage.setItem('iwrite_ref', refCode);
      window.history.replaceState({}, document.title, '/app');
    }

    // Check for Stripe session_id (returning from checkout)
    const stripeSessionId = params.get('session_id');
    if (stripeSessionId) {
      localStorage.setItem('iwrite_stripe_session', stripeSessionId);
    }

    const token = API.getToken();
    const authPath = location.pathname === '/login' || location.pathname === '/register';

    // Resolve current URL to a view using the route table
    const initialRoute = resolveRoute(location.pathname, location.hash);
    const profileUsername = initialRoute.view === 'user-profile' ? initialRoute.username : null;

    if (!token) {
      // Allow public profile viewing without login
      if (profileUsername) {
        document.getElementById('auth-view').style.display = 'none';
        document.getElementById('app-view').style.display = 'block';
        document.documentElement.classList.remove('app-loading');
        document.querySelectorAll('.sidebar').forEach(s => s.style.display = 'none');
        document.querySelector('.main-content').style.marginLeft = '0';
        document.body.classList.add('public-profile');
        const backBtn = document.getElementById('up-back-btn');
        if (backBtn) backBtn.style.display = 'none';
        this.switchView('user-profile', { username: profileUsername });
        return;
      }
      this.showAuth();
      return;
    }

    try {
      this.user = await API.getMe();
      if (this.user.role === 'admin') {
        localStorage.setItem('iwrite_admin_token', token);
        localStorage.removeItem('iwrite_token');
        window.location.href = '/admin';
        return;
      }
      if (authPath) {
        window.history.replaceState({}, document.title, '/app');
      }
      this.showApp();
      if (this.user.needsProfile) {
        this.showProfileCompleteModal();
      }

      // Handle Stripe return — verify payment and celebrate
      const pendingSession = localStorage.getItem('iwrite_stripe_session');
      if (pendingSession) {
        localStorage.removeItem('iwrite_stripe_session');
        this._verifyStripeSession(pendingSession);
      }
    } catch (err) {
      // Only clear token on 401 (expired/invalid) — NOT on network errors
      // so users stay logged in during deploys/restarts
      if (err && err.status === 401) {
        API.clearToken();
        this.showAuth();
      } else {
        // Network error or server down — retry after 3s, keep token
        console.warn('Server unreachable, retrying...', err);
        const status = document.getElementById('app-load-status');
        if (status) status.textContent = 'Reconnecting to iWrite…';
        setTimeout(() => this.init(), 3000);
        return;
      }
    }

    // Analytics pageview
    fetch('/api/analytics/pageview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ page: window.location.pathname })
    }).catch(() => {});
  },

  async startGuestTrial() {
    // The existing app is desktop-only. Do not consume the weekly preview on
    // a screen where the app's mobile gate prevents the writer from using it.
    if (window.matchMedia('(max-width: 768px)').matches) return;
    let trial;
    try {
      trial = JSON.parse(localStorage.getItem('iwrite_guest_trial') || 'null');
      if (!trial) {
        // Verify storage before consuming the visitor's weekly allowance.
        localStorage.setItem('iwrite_guest_storage_check', '1');
        localStorage.removeItem('iwrite_guest_storage_check');
        trial = await API.request('/guest-trial/start', { method: 'POST', body: '{}' });
        localStorage.setItem('iwrite_guest_trial', JSON.stringify(trial));
      }
    } catch (error) {
      alert(error.message || 'The preview could not start. Please enable browser storage and try again.');
      window.location.href = '/';
      return;
    }
    this.user = { name: 'Guest', plan: 'premium', earlyCompletes: 0 };
    document.getElementById('auth-view').style.display = 'none';
    document.getElementById('app-view').style.display = 'block';
    document.documentElement.classList.remove('app-loading');
    this.bindAppEvents();
    document.getElementById('tools-research-row').style.display = 'none';
    document.getElementById('editor-research-btn').style.display = 'none';
    const focusBadge = document.querySelector('#tools-focus-row .menu-row-badge');
    if (focusBadge) focusBadge.style.display = 'none';
    document.getElementById('editor-title').value = trial.title || '';
    document.getElementById('editor-save-btn').textContent = 'Save your writing';
    await Editor.start(30, 'normal', { guestTrial: trial });
  },

  async claimGuestTrial() {
    let trial;
    try { trial = JSON.parse(localStorage.getItem('iwrite_guest_trial') || 'null'); } catch { return; }
    if (!trial?.token || !trial.readyToClaim) return;
    try {
      await API.request('/guest-trial/claim', {
        method: 'POST',
        body: JSON.stringify({ token: trial.token, title: trial.title || '', content: trial.content || '', tabFonts: trial.tabFonts || [] })
      });
      localStorage.removeItem('iwrite_guest_trial');
      this._docsCacheDirty = true;
      this.toast('Your writing was saved to your account.', 'success');
      try {
        this.user = await API.getMe();
        this.updateUserUI();
        await this.loadDocuments(true);
        await this.loadDashboard();
      } catch { console.warn('Draft saved; dashboard refresh will retry later.'); }
    } catch (error) {
      // Keep the only local copy and offer an explicit retry on the next visit.
      this.toast('Your draft is still on this device; we could not save it yet. Refresh to retry.', 'error');
      const backup = document.createElement('button');
      backup.className = 'btn btn-ghost btn-small';
      backup.textContent = 'Copy your unsaved draft';
      backup.addEventListener('click', () => this.copyGuestDraft());
      document.querySelector('#view-dashboard')?.prepend(backup);
    }
  },

  async copyGuestDraft() {
    try {
      const trial = JSON.parse(localStorage.getItem('iwrite_guest_trial') || '{}');
      const text = new DOMParser().parseFromString(trial.content || '', 'text/html').body.textContent;
      await navigator.clipboard.writeText(text);
      alert('Your draft was copied.');
    } catch { alert('Could not copy the draft. Please enable clipboard access and try again.'); }
  },

  showAuth() {
    document.getElementById('auth-view').style.display = 'flex';
    document.documentElement.classList.remove('app-loading');
    document.getElementById('app-view').style.display = 'none';
    this.bindAuthEvents();
    this.initGoogleSignIn();
    if (localStorage.getItem('iwrite_guest_trial')) {
      const notice = document.createElement('p');
      notice.className = 'auth-sub';
      notice.textContent = 'Your writing is kept on this device. Register or sign in to save it to your account.';
      document.querySelector('.auth-card')?.prepend(notice);
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'btn btn-ghost btn-small';
      copy.textContent = 'Copy draft';
      copy.addEventListener('click', () => this.copyGuestDraft());
      notice.after(copy);
    }
  },

  async initGoogleSignIn() {
    try {
      if (!window.google?.accounts?.id) {
        this._googleInitAttempts = (this._googleInitAttempts || 0) + 1;
        if (this._googleInitAttempts <= 20) {
          setTimeout(() => this.initGoogleSignIn(), 250);
        }
        return;
      }

      if (this._googleClientReady) return;
      const res = await fetch('/api/auth/google-client-id');
      const { clientId } = await res.json();
      if (!clientId) return;

      // Initialize Google Sign-In with auto-select for returning users
      window.google.accounts.id.initialize({
        client_id: clientId,
        callback: this.handleGoogleCredential.bind(this),
        auto_select: true
      });
      this._googleClientReady = true;

      // Try One Tap auto-sign-in first (silent for returning users)
      window.google.accounts.id.prompt();

      const googleButtonWidth = Math.min(360, Math.max(200, Math.floor(document.querySelector('.auth-card')?.getBoundingClientRect().width || 320)));
      document.querySelectorAll('.google-signin-btn').forEach(button => {
        button.innerHTML = '';
        window.google.accounts.id.renderButton(button, {
          type: 'standard',
          theme: 'outline',
          size: 'large',
          shape: 'pill',
          text: 'continue_with',
          width: googleButtonWidth
        });
      });
    } catch (err) {
      console.error('Failed to initialize Google Sign-In:', err);
    }
  },

  triggerGoogleSignIn() {
    const visibleForm = document.querySelector('.auth-form-stack:not([hidden])');
    const errorEl = visibleForm?.querySelector('.auth-error') || document.getElementById('login-error');
    const showError = (message) => {
      if (!errorEl) return;
      errorEl.textContent = message;
      errorEl.classList.add('visible');
    };

    if (!window.google?.accounts?.id) {
      showError('Google sign-in is still loading. Try again in a moment.');
      return;
    }

    try {
      window.google.accounts.id.prompt((notification) => {
        if (notification?.isNotDisplayed?.() || notification?.isSkippedMoment?.()) {
          showError('Google sign-in could not open. Use email for now, or try again.');
        }
      });
    } catch (err) {
      console.error('Google prompt error:', err);
      showError('Google sign-in failed to start.');
    }
  },

  async handleGoogleCredential(response) {
    const registerForm = document.getElementById('register-form');
    const errorEl = registerForm && !registerForm.hidden
      ? document.getElementById('register-error')
      : document.getElementById('login-error');
    try {
      const privacyConsent = document.getElementById('register-privacy-consent');
      const acceptedTerms = Boolean(registerForm && !registerForm.hidden && privacyConsent?.checked);
      const res = await fetch('/api/auth/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ credential: response.credential, ref: localStorage.getItem('iwrite_ref') || undefined, acceptedTerms })
      });

      if (!res.ok) {
        const error = await res.json();
        if (errorEl) errorEl.textContent = error.error || 'Google sign-in failed';
        if (errorEl) errorEl.classList.add('visible');
        return;
      }

      const data = await res.json();
      API.setToken(data.token);
      localStorage.removeItem('iwrite_ref');
      this.user = data.user;
      if (this.user.role === 'admin') {
        localStorage.setItem('iwrite_admin_token', data.token);
        localStorage.removeItem('iwrite_token');
        window.location.href = '/admin';
        return;
      }
      if (location.pathname === '/login' || location.pathname === '/register') {
        history.replaceState(null, '', '/app');
      }
      this.showApp();
      // Show profile completion modal for new Google users
      if (data.isNewUser || this.user.needsProfile) {
        this.showProfileCompleteModal();
      }
    } catch (err) {
      console.error('Google sign-in error:', err);
      if (errorEl) errorEl.textContent = 'Google sign-in failed';
      if (errorEl) errorEl.classList.add('visible');
    }
  },

  showApp() {
    if (this._authCarouselTimer) {
      clearInterval(this._authCarouselTimer);
      this._authCarouselTimer = null;
    }
    Monsters.destroy();
    document.getElementById('auth-view').style.display = 'none';
    document.getElementById('app-view').style.display = 'block';
    document.documentElement.classList.remove('app-loading');
    this.updateUserUI();
    // Check for pending admin-awarded PRO congrats (show confetti + message)
    setTimeout(() => this.checkPendingProCongrats(), 800);
    setTimeout(() => this._checkTrialEnding(), 1200);
    // Start reporting tab focus state to admin (Online vs On Tab distinction)
    this._setupTabFocusTracking();

    // Initialize level tracking if not set (prevents false level-up on first visit)
    if (!localStorage.getItem('iwrite_last_level')) {
      const { level } = this.calcXPLevel(this.user.xp || 0);
      localStorage.setItem('iwrite_last_level', level.toString());
    }

    let savedTheme = localStorage.getItem('iwrite_theme') || 'light';
    if (savedTheme === 'test' || savedTheme === 'sepia') savedTheme = 'light';
    if (savedTheme === 'dark') document.documentElement.classList.add('dark');

    // Resolve current URL to determine which view to show
    const initialRoute = resolveRoute(location.pathname, location.hash);
    const profileUsername = initialRoute.view === 'user-profile' ? initialRoute.username : null;

    // Try to resume session in background (non-blocking)
    // Profile URL always takes priority, even over an active writing session
    const _navigateToRoute = (route) => {
      if (route.view === 'user-profile' && route.username) {
        this.switchView('user-profile', { username: route.username });
      } else {
        if (!this._openPendingStory()) this.switchView(route.view, route);
      }
    };
    Editor.resumeSession().then(sessionResumed => {
      if (profileUsername) {
        this.switchView('user-profile', { username: profileUsername });
      } else if (!sessionResumed) {
        _navigateToRoute(initialRoute);
      }
    }).catch(() => {
      if (profileUsername) {
        this.switchView('user-profile', { username: profileUsername });
      } else {
        _navigateToRoute(initialRoute);
      }
    });

    this.bindAppEvents();
    this.startNotifPolling();
    this._applyProLocks();
    this.claimGuestTrial();
  },

  // Tab focus reporting — server tracks "On Tab" separately from "Online".
  // Online = lastSeen within window (any auth'd request). On Tab = the
  // tab is currently visible/focused (document.visibilityState === 'visible').
  _setupTabFocusTracking() {
    if (this._tabFocusBound) return;
    this._tabFocusBound = true;
    const ping = (focused) => {
      if (!API.getToken || !API.getToken()) return;
      try {
        fetch('/api/tab-state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${API.getToken()}` },
          body: JSON.stringify({ focused }),
          keepalive: true
        }).catch(() => {});
      } catch {}
    };
    // Initial state
    ping(document.visibilityState === 'visible');
    // Each visibility change
    document.addEventListener('visibilitychange', () => {
      ping(document.visibilityState === 'visible');
    });
    // Heartbeat: while focused, refresh server state every 45s so it doesn't
    // expire mid-session (server window is 60s) AND so a server restart
    // re-establishes the focused state quickly.
    this._tabFocusInterval = setInterval(() => {
      if (document.visibilityState === 'visible') ping(true);
    }, 45000);
    // On unload, best-effort tell the server we're gone
    window.addEventListener('pagehide', () => ping(false));
    this._startMaintenancePolling();
    this._initHoverCards();
    this._initFollowListModal();
    this._checkInviteParam();
    this._updatePaymentFailedBanner();
  },

  _openPendingStory() {
    const params = new URLSearchParams(window.location.search);
    const storyId = params.get('story') || localStorage.getItem('iwrite_pending_story');
    if (!storyId || typeof this.selectStory !== 'function') return false;
    localStorage.removeItem('iwrite_pending_story');
    if (params.get('story')) {
      window.history.replaceState({}, document.title, '/app');
    }
    this.storyTab = 'feed';
    this.storyMineFilter = 'drafts';
    this.switchView('stories');
    setTimeout(() => {
      this.selectStory(storyId).catch(() => {});
    }, 150);
    return true;
  },

  _updatePaymentFailedBanner() {
    // Remove existing banner if any
    const existing = document.getElementById('payment-failed-banner');
    if (existing) existing.remove();

    if (!this.user || !this.user.planPaymentFailed) return;

    const banner = document.createElement('div');
    banner.id = 'payment-failed-banner';
    banner.className = 'payment-failed-banner';
    banner.innerHTML = '&#x26A0;&#xFE0F; Payment failed. <a href="#" id="update-payment-link">Update your payment method &rarr;</a>';

    // Insert at top of app content
    const appView = document.getElementById('app-view');
    if (appView) {
      appView.insertBefore(banner, appView.firstChild);
    }

    const link = document.getElementById('update-payment-link');
    if (link) {
      link.addEventListener('click', (e) => {
        e.preventDefault();
        this._openBillingPortal();
      });
    }
  },

  _checkInviteParam() {
    const params = new URLSearchParams(window.location.search);
    let inviteUser = params.get('invite') || localStorage.getItem('iwrite_pending_invite');
    if (!inviteUser) return;
    // Clean URL and stored invite
    localStorage.removeItem('iwrite_pending_invite');
    window.history.replaceState({}, '', '/app');
    // Switch to friends view
    this.switchView('friends');
    // Don't send to yourself
    const myUsername = this.user && (this.user.username || this.user.name);
    if (myUsername && myUsername.toLowerCase() === inviteUser.toLowerCase()) return;
    // Show invite popup after a tick so friends view finishes rendering
    setTimeout(() => this._showInvitePopup(inviteUser), 300);
  },

  async _showInvitePopup(inviteUser) {
    // Look up the target user's display name
    let displayName = inviteUser;
    try {
      const res = await fetch(`/api/users/lookup/${encodeURIComponent(inviteUser)}`);
      if (res.ok) {
        const data = await res.json();
        displayName = data.name || inviteUser;
      }
    } catch {}

    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.innerHTML = `
      <div class="modal" style="max-width:380px;text-align:center;padding:32px">
        <div style="font-size:48px;margin-bottom:12px">\u{1F91D}</div>
        <h2 style="font-size:18px;margin-bottom:8px;color:var(--text-primary)">Send Friend Request</h2>
        <p style="font-size:14px;color:var(--text-muted);margin-bottom:20px">Do you want to send a friend request to <strong>${this._esc(displayName)}</strong> (<span style="color:var(--text-secondary)">@${this._esc(inviteUser)}</span>)?</p>
        <div style="display:flex;gap:8px;justify-content:center">
          <button id="invite-accept" style="padding:10px 24px;background:var(--accent);color:#000;font-weight:700;border:none;border-radius:var(--radius-pill);cursor:pointer;font-size:14px">Yes</button>
          <button id="invite-dismiss" style="padding:10px 24px;background:var(--bg-elevated);color:var(--text-primary);font-weight:600;border:1px solid var(--border);border-radius:var(--radius-pill);cursor:pointer;font-size:14px">Maybe Later</button>
        </div>
        <div id="invite-status" style="margin-top:12px;font-size:13px;color:var(--text-muted)"></div>
      </div>`;
    document.body.appendChild(overlay);
    // Click on dark backdrop dismisses
    overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
    overlay.querySelector('#invite-dismiss').onclick = () => overlay.remove();
    overlay.querySelector('#invite-accept').onclick = async () => {
      const status = overlay.querySelector('#invite-status');
      const btn = overlay.querySelector('#invite-accept');
      btn.disabled = true; btn.textContent = 'Sending...';
      try {
        const result = await API.sendFriendRequestByUsername(inviteUser);
        status.style.color = 'var(--success)';
        status.textContent = result.autoAccepted ? 'You are now friends!' : 'Friend request sent!';
        setTimeout(() => { overlay.remove(); this._renderFriends(); }, 2000);
      } catch (err) {
        status.style.color = '#f87171';
        status.textContent = err.message || 'Failed to send request';
        btn.disabled = false; btn.textContent = 'Try Again';
      }
    };
  },

  bindAuthEvents() {
    if (this._authEventsBound) return;
    this._authEventsBound = true;

    const loginForm = document.getElementById('login-form');
    const registerForm = document.getElementById('register-form');
    const forgotPasswordForm = document.getElementById('forgot-password-form');
    const modeButtons = document.querySelectorAll('[data-auth-mode]');
    const loginError = document.getElementById('login-error');
    const registerError = document.getElementById('register-error');
    const forgotPasswordError = document.getElementById('forgot-password-error');
    const registerAccountFields = registerForm?.querySelector('.register-account-fields');
    const registerVerification = registerForm?.querySelector('.register-verification');
    const registerVerificationEmail = document.getElementById('register-verification-email');
    const verificationCodeInput = document.getElementById('register-verification-code');
    const verificationDigitInputs = Array.from(document.querySelectorAll('[data-verification-digit]'));
    const privacyConsent = document.getElementById('register-privacy-consent');
    const resendVerificationBtn = document.getElementById('resend-verification-code');
    const forgotRequestStep = forgotPasswordForm?.querySelector('.forgot-request-step');
    const forgotResetStep = forgotPasswordForm?.querySelector('.forgot-reset-step');
    const forgotResetEmail = document.getElementById('forgot-password-reset-email');
    const passwordResetCodeInput = document.getElementById('password-reset-code');
    const passwordResetDigitInputs = Array.from(document.querySelectorAll('[data-password-reset-digit]'));
    const resendPasswordResetBtn = document.getElementById('resend-password-reset-code');
    let pendingVerificationEmail = '';
    let pendingPasswordResetEmail = '';

    const setError = (el, message) => {
      if (!el) return;
      el.textContent = message || '';
      el.classList.toggle('visible', Boolean(message));
    };

    const syncVerificationCode = () => {
      if (!verificationCodeInput) return '';
      const code = verificationDigitInputs.map(input => input.value).join('');
      verificationCodeInput.value = code;
      return code;
    };

    const setVerificationDigits = (value = '', startIndex = 0) => {
      const digits = String(value).replace(/\D/g, '').slice(0, 6).split('');
      const offset = digits.length === 6 ? 0 : startIndex;
      if (digits.length === 6) {
        verificationDigitInputs.forEach(input => { input.value = ''; });
      }
      digits.forEach((digit, index) => {
        const target = verificationDigitInputs[offset + index];
        if (target) target.value = digit;
      });
      const nextIndex = Math.min(offset + digits.length, verificationDigitInputs.length - 1);
      syncVerificationCode();
      verificationDigitInputs[nextIndex]?.focus();
      verificationDigitInputs[nextIndex]?.select();
    };

    const clearVerificationDigits = () => {
      verificationDigitInputs.forEach(input => { input.value = ''; });
      syncVerificationCode();
    };

    const syncPasswordResetCode = () => {
      if (!passwordResetCodeInput) return '';
      const code = passwordResetDigitInputs.map(input => input.value).join('');
      passwordResetCodeInput.value = code;
      return code;
    };

    const setPasswordResetDigits = (value = '', startIndex = 0) => {
      const digits = String(value).replace(/\D/g, '').slice(0, 6).split('');
      const offset = digits.length === 6 ? 0 : startIndex;
      if (digits.length === 6) {
        passwordResetDigitInputs.forEach(input => { input.value = ''; });
      }
      digits.forEach((digit, index) => {
        const target = passwordResetDigitInputs[offset + index];
        if (target) target.value = digit;
      });
      const nextIndex = Math.min(offset + digits.length, passwordResetDigitInputs.length - 1);
      syncPasswordResetCode();
      passwordResetDigitInputs[nextIndex]?.focus();
      passwordResetDigitInputs[nextIndex]?.select();
    };

    const clearPasswordResetDigits = () => {
      passwordResetDigitInputs.forEach(input => { input.value = ''; });
      syncPasswordResetCode();
    };

    verificationDigitInputs.forEach((input, index) => {
      input.addEventListener('input', () => {
        const digits = input.value.replace(/\D/g, '');
        if (digits.length > 1) {
          setVerificationDigits(digits, index);
          return;
        }
        input.value = digits;
        syncVerificationCode();
        if (digits && index < verificationDigitInputs.length - 1) {
          verificationDigitInputs[index + 1].focus();
          verificationDigitInputs[index + 1].select();
        }
      });

      input.addEventListener('keydown', (e) => {
        if (e.key === 'Backspace' && !input.value && index > 0) {
          e.preventDefault();
          verificationDigitInputs[index - 1].value = '';
          verificationDigitInputs[index - 1].focus();
          syncVerificationCode();
        } else if (e.key === 'ArrowLeft' && index > 0) {
          e.preventDefault();
          verificationDigitInputs[index - 1].focus();
        } else if (e.key === 'ArrowRight' && index < verificationDigitInputs.length - 1) {
          e.preventDefault();
          verificationDigitInputs[index + 1].focus();
        }
      });

      input.addEventListener('paste', (e) => {
        e.preventDefault();
        setVerificationDigits(e.clipboardData?.getData('text') || '', index);
      });

      input.addEventListener('focus', () => input.select());
    });

    passwordResetDigitInputs.forEach((input, index) => {
      input.addEventListener('input', () => {
        const digits = input.value.replace(/\D/g, '');
        if (digits.length > 1) {
          setPasswordResetDigits(digits, index);
          return;
        }
        input.value = digits;
        syncPasswordResetCode();
        if (digits && index < passwordResetDigitInputs.length - 1) {
          passwordResetDigitInputs[index + 1].focus();
          passwordResetDigitInputs[index + 1].select();
        }
      });

      input.addEventListener('keydown', (e) => {
        if (e.key === 'Backspace' && !input.value && index > 0) {
          e.preventDefault();
          passwordResetDigitInputs[index - 1].value = '';
          passwordResetDigitInputs[index - 1].focus();
          syncPasswordResetCode();
        } else if (e.key === 'ArrowLeft' && index > 0) {
          e.preventDefault();
          passwordResetDigitInputs[index - 1].focus();
        } else if (e.key === 'ArrowRight' && index < passwordResetDigitInputs.length - 1) {
          e.preventDefault();
          passwordResetDigitInputs[index + 1].focus();
        }
      });

      input.addEventListener('paste', (e) => {
        e.preventDefault();
        setPasswordResetDigits(e.clipboardData?.getData('text') || '', index);
      });

      input.addEventListener('focus', () => input.select());
    });

    const setMode = (mode, updateUrl = true) => {
      const isRegister = mode === 'register';
      const isForgot = mode === 'forgot';
      if (loginForm) loginForm.hidden = isRegister || isForgot;
      if (registerForm) registerForm.hidden = !isRegister;
      if (forgotPasswordForm) forgotPasswordForm.hidden = !isForgot;
      modeButtons.forEach(btn => btn.classList.toggle('active', btn.dataset.authMode === mode));
      setError(loginError, '');
      setError(registerError, '');
      setError(forgotPasswordError, '');
      if (isRegister && !pendingVerificationEmail) {
        registerForm?.classList.remove('awaiting-verification');
        if (registerAccountFields) registerAccountFields.hidden = false;
        if (registerVerification) registerVerification.hidden = true;
      }
      if (isForgot && !pendingPasswordResetEmail) {
        if (forgotRequestStep) forgotRequestStep.hidden = false;
        if (forgotResetStep) forgotResetStep.hidden = true;
      }
      const targetPath = isForgot ? '/forgot-password' : (isRegister ? '/register' : '/login');
      if (updateUrl && location.pathname !== targetPath) {
        history.pushState(null, '', targetPath);
      }
    };

    const showVerificationStep = (email) => {
      pendingVerificationEmail = email;
      registerForm?.classList.add('awaiting-verification');
      if (registerAccountFields) registerAccountFields.hidden = true;
      if (registerVerification) registerVerification.hidden = false;
      if (registerVerificationEmail) registerVerificationEmail.textContent = email;
      if (verificationCodeInput) {
        clearVerificationDigits();
        verificationDigitInputs[0]?.focus();
      }
    };

    const showPasswordResetStep = (email) => {
      pendingPasswordResetEmail = email;
      if (forgotRequestStep) forgotRequestStep.hidden = true;
      if (forgotResetStep) forgotResetStep.hidden = false;
      if (forgotResetEmail) forgotResetEmail.textContent = email;
      clearPasswordResetDigits();
      passwordResetDigitInputs[0]?.focus();
    };

    const finishAuth = (data) => {
      this.user = data.user;
      if (this.user.role === 'admin') {
        localStorage.setItem('iwrite_admin_token', data.token || API.getToken());
        localStorage.removeItem('iwrite_token');
        window.location.href = '/admin';
        return;
      }
      if (location.pathname === '/login' || location.pathname === '/register') {
        history.replaceState(null, '', '/app');
      }
      this.showApp();
      if (data.isNewUser || this.user.needsProfile) {
        this.showProfileCompleteModal();
      }
    };

    modeButtons.forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        if (btn.hasAttribute('data-reset-register')) {
          pendingVerificationEmail = '';
          registerForm?.classList.remove('awaiting-verification');
          if (registerAccountFields) registerAccountFields.hidden = false;
          if (registerVerification) registerVerification.hidden = true;
        }
        if (btn.hasAttribute('data-reset-password-request')) {
          pendingPasswordResetEmail = '';
          if (forgotRequestStep) forgotRequestStep.hidden = false;
          if (forgotResetStep) forgotResetStep.hidden = true;
        }
        setMode(btn.dataset.authMode);
      });
    });

    document.querySelectorAll('.auth-password-row a').forEach(link => {
      link.addEventListener('click', (e) => e.preventDefault());
    });

    document.querySelectorAll('[data-google-signin]').forEach(btn => {
      btn.addEventListener('click', () => {
        this.triggerGoogleSignIn();
      });
    });

    resendVerificationBtn?.addEventListener('click', async () => {
      if (!pendingVerificationEmail) return;
      setError(registerError, '');
      resendVerificationBtn.disabled = true;
      const originalText = resendVerificationBtn.textContent;
      resendVerificationBtn.textContent = 'Sending...';
      try {
        await API.resendVerification(pendingVerificationEmail);
        setError(registerError, 'A new code was sent. Check your email.');
      } catch (err) {
        setError(registerError, err.message || 'Could not resend the code.');
      } finally {
        resendVerificationBtn.disabled = false;
        resendVerificationBtn.textContent = originalText;
      }
    });

    resendPasswordResetBtn?.addEventListener('click', async () => {
      if (!pendingPasswordResetEmail) return;
      setError(forgotPasswordError, '');
      resendPasswordResetBtn.disabled = true;
      const originalText = resendPasswordResetBtn.textContent;
      resendPasswordResetBtn.textContent = 'Sending...';
      try {
        await API.requestPasswordReset(pendingPasswordResetEmail);
        setError(forgotPasswordError, 'A new reset code was sent. Check your email.');
      } catch (err) {
        setError(forgotPasswordError, err.message || 'Could not resend the code.');
      } finally {
        resendPasswordResetBtn.disabled = false;
        resendPasswordResetBtn.textContent = originalText;
      }
    });

    forgotPasswordForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      setError(forgotPasswordError, '');
      const button = pendingPasswordResetEmail
        ? forgotResetStep?.querySelector('button[type="submit"]')
        : forgotRequestStep?.querySelector('button[type="submit"]');

      if (pendingPasswordResetEmail) {
        const code = syncPasswordResetCode();
        const newPassword = document.getElementById('forgot-new-password')?.value;
        const confirmPassword = document.getElementById('forgot-confirm-password')?.value;
        if (!code || code.replace(/\D/g, '').length !== 6) {
          setError(forgotPasswordError, 'Enter the 6-digit reset code.');
          return;
        }
        if (!newPassword || !confirmPassword) {
          setError(forgotPasswordError, 'Enter and confirm your new password.');
          return;
        }
        if (newPassword.length < 8) {
          setError(forgotPasswordError, 'New password must be at least 8 characters.');
          return;
        }
        if (newPassword !== confirmPassword) {
          setError(forgotPasswordError, 'New passwords do not match.');
          return;
        }
        if (button) {
          button.disabled = true;
          button.textContent = 'Resetting...';
        }
        try {
          const data = await API.resetPassword(pendingPasswordResetEmail, code, newPassword, confirmPassword);
          pendingPasswordResetEmail = '';
          finishAuth(data);
        } catch (err) {
          setError(forgotPasswordError, err.message || 'Password reset failed.');
        } finally {
          if (button) {
            button.disabled = false;
            button.textContent = 'Reset password';
          }
        }
        return;
      }

      const email = document.getElementById('forgot-password-email')?.value.trim();
      if (!email) {
        setError(forgotPasswordError, 'Enter your email.');
        return;
      }
      if (button) {
        button.disabled = true;
        button.textContent = 'Sending...';
      }
      try {
        await API.requestPasswordReset(email);
        showPasswordResetStep(email);
      } catch (err) {
        setError(forgotPasswordError, err.message || 'Could not send password reset code.');
      } finally {
        if (button) {
          button.disabled = false;
          button.textContent = 'Send reset code';
        }
      }
    });

    loginForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      setError(loginError, '');
      const button = loginForm.querySelector('button[type="submit"]');
      const email = document.getElementById('login-email')?.value.trim();
      const password = document.getElementById('login-password')?.value;
      if (!email || !password) {
        setError(loginError, 'Enter your email and password.');
        return;
      }
      if (button) {
        button.disabled = true;
        button.textContent = 'Logging in...';
      }
      try {
        const data = await API.login(email, password);
        finishAuth(data);
      } catch (err) {
        setError(loginError, err.message || 'Login failed.');
      } finally {
        if (button) {
          button.disabled = false;
          button.textContent = 'Login';
        }
      }
    });

    registerForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      setError(registerError, '');
      const button = pendingVerificationEmail
        ? registerVerification?.querySelector('button[type="submit"]')
        : registerAccountFields?.querySelector('button[type="submit"]');
      if (pendingVerificationEmail) {
        const code = syncVerificationCode();
        if (!code || code.replace(/\D/g, '').length !== 6) {
          setError(registerError, 'Enter the 6-digit verification code.');
          return;
        }
        if (button) {
          button.disabled = true;
          button.textContent = 'Verifying...';
        }
        try {
          const data = await API.verifyEmail(pendingVerificationEmail, code);
          localStorage.removeItem('iwrite_ref');
          finishAuth({ ...data, isNewUser: true });
        } catch (err) {
          setError(registerError, err.message || 'Verification failed.');
        } finally {
          if (button) {
            button.disabled = false;
            button.textContent = 'Verify and enter';
          }
        }
        return;
      }
      const name = document.getElementById('register-name')?.value.trim();
      const email = document.getElementById('register-email')?.value.trim();
      const password = document.getElementById('register-password')?.value;
      if (!name || !email || !password) {
        setError(registerError, 'Enter your name, email, and password.');
        return;
      }
      if (password.length < 8) {
        setError(registerError, 'Password must be at least 8 characters.');
        return;
      }
      if (!privacyConsent?.checked) {
        setError(registerError, 'Agree to the Privacy Policy and Terms of Service to create an account.');
        return;
      }
      if (button) {
        button.disabled = true;
        button.textContent = 'Creating...';
      }
      try {
        const data = await API.register(name, email, password, true);
        if (data.requiresVerification) {
          showVerificationStep(data.email || email);
          if (data.emailSent === false) {
            setError(registerError, 'Account created, but the first code could not be sent. Use resend code in a moment.');
          }
        } else {
          localStorage.removeItem('iwrite_ref');
          finishAuth({ ...data, isNewUser: true });
        }
      } catch (err) {
        setError(registerError, err.message || 'Registration failed.');
      } finally {
        if (button) {
          button.disabled = false;
          button.textContent = 'Create account';
        }
      }
    });

    setMode(location.pathname === '/forgot-password' ? 'forgot' : (location.pathname === '/register' ? 'register' : 'login'), false);
  },

  bindAppEvents() {
    document.querySelectorAll('.sidebar-nav-item[data-view]').forEach(btn => {
      btn.addEventListener('click', () => {
        this.switchView(btn.dataset.view);
      });
    });

    document.getElementById('logout-btn').addEventListener('click', () => API.logout());

    // Navigation (hash changes, back/forward, clean /profile/ URLs)
    // All routing goes through resolveRoute() — single source of truth
    const handleNav = () => {
      const resolved = resolveRoute(location.pathname, location.hash);
      if (resolved.view && (resolved.view !== this.currentView || resolved.username)) {
        this.switchView(resolved.view, { fromHash: true, ...resolved });
      }
    };
    window.addEventListener('popstate', handleNav);
    window.addEventListener('hashchange', handleNav);

    // Intercept /app/profile/ and /profile/ link clicks for SPA navigation
    document.addEventListener('click', (e) => {
      const a = e.target.closest('a[href*="/profile/"]');
      if (!a) return;
      e.preventDefault();
      const resolved = resolveRoute(new URL(a.href, location.origin).pathname, '');
      if (resolved.view) this.switchView(resolved.view, resolved);
    });

    // Pricing modal
    document.getElementById('user-info-btn').addEventListener('click', () => this.switchView('settings'));
    document.getElementById('pricing-close').addEventListener('click', () => this.closePricing());
    document.getElementById('pricing-overlay').addEventListener('click', (e) => {
      if (e.target === e.currentTarget) this.closePricing();
    });

    // Sidebar toggle — mobile off-canvas + desktop collapse
    const mobileSidebarToggle = document.getElementById('mobile-sidebar-toggle');
    const mobileSidebarOverlay = document.getElementById('mobile-sidebar-overlay');
    const sidebar = document.getElementById('sidebar');
    const isDesktop = () => window.innerWidth > 768;

    const openMobileSidebar = () => {
      sidebar.classList.add('open');
      mobileSidebarToggle.classList.add('open');
      mobileSidebarOverlay.style.display = 'block';
    };
    const closeMobileSidebar = () => {
      sidebar.classList.remove('open');
      mobileSidebarToggle.classList.remove('open');
      mobileSidebarOverlay.style.display = 'none';
    };
    const collapseSidebar = () => { this._applySidebarCollapsed(true); localStorage.setItem('iwrite_sidebar_rail_collapsed', '1'); };
    const expandSidebar = () => { this._applySidebarCollapsed(false); localStorage.setItem('iwrite_sidebar_rail_collapsed', '0'); };

    // The desktop rail owns collapse state; remove the obsolete full-hide state.
    document.body.classList.remove('sidebar-collapsed');

    mobileSidebarToggle.addEventListener('click', () => {
      // When in story-back-mode, the stories.js handler takes over via onclick
      if (mobileSidebarToggle.classList.contains('story-back-mode')) return;
      if (isDesktop()) {
        document.querySelector('.app-container').classList.contains('sidebar-collapsed') ? expandSidebar() : collapseSidebar();
        return;
      }
      sidebar.classList.contains('open') ? closeMobileSidebar() : openMobileSidebar();
    });
    mobileSidebarOverlay.addEventListener('click', closeMobileSidebar);
    const sidebarCloseBtn = document.getElementById('sidebar-close-btn');
    if (sidebarCloseBtn) sidebarCloseBtn.addEventListener('click', () => {
      isDesktop() ? collapseSidebar() : closeMobileSidebar();
    });

    // Close sidebar on mobile when a nav item is clicked
    sidebar.querySelectorAll('.sidebar-nav-item[data-view]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (window.innerWidth <= 768) closeMobileSidebar();
      });
    });

    // Theme toggle — restore the saved theme (default: light)
    this._applyTheme(localStorage.getItem('iwrite_theme') || 'light');
    document.getElementById('theme-toggle-btn').addEventListener('click', event => {
      this._cycleTheme(event.currentTarget);
    });

    // Sidebar collapse (desktop rail, 248px <-> 68px) — logo click or chevron toggles.
    // Every desktop collapse control shares the same rail state and preference.
    this._applySidebarCollapsed(localStorage.getItem('iwrite_sidebar_rail_collapsed') === '1');
    const collapseToggle = () => {
      const collapsed = !document.querySelector('.app-container').classList.contains('sidebar-collapsed');
      this._applySidebarCollapsed(collapsed);
      localStorage.setItem('iwrite_sidebar_rail_collapsed', collapsed ? '1' : '0');
    };
    document.getElementById('sidebar-logo-btn').addEventListener('click', collapseToggle);
    document.getElementById('sidebar-collapse-chevron').addEventListener('click', collapseToggle);

    // Sessions: filter pills
    const filterPillsEl = document.getElementById('docs-filter-pills');
    if (filterPillsEl) {
      filterPillsEl.addEventListener('click', (e) => {
        const pill = e.target.closest('.docs-filter-pill');
        if (!pill) return;
        filterPillsEl.querySelectorAll('.docs-filter-pill').forEach(p => p.classList.toggle('active', p === pill));
        this._docsFilter = pill.dataset.docsFilter;
        if (this._docsFilter === 'all') this.currentFolder = null;
        this._docsPage = 1;
        if (this._docsFilter === 'folders' && !this._foldersCacheLoaded) this.loadDocuments(true);
        else this._renderDocumentsView();
      });
    }

    // Settings: Appearance section — mirrors the sidebar footer theme toggle
    // and the logo/chevron rail-collapse, just exposed as explicit controls too.
    const syncAppearanceUI = () => {
      const theme = localStorage.getItem('iwrite_theme') === 'dark' ? 'dark' : 'light';
      const lightBtn = document.getElementById('appearance-light-btn');
      const darkBtn = document.getElementById('appearance-dark-btn');
      if (lightBtn) lightBtn.classList.toggle('active', theme === 'light');
      if (darkBtn) darkBtn.classList.toggle('active', theme === 'dark');
      const collapseToggleBtn = document.getElementById('appearance-collapse-toggle');
      if (collapseToggleBtn) collapseToggleBtn.classList.toggle('on', localStorage.getItem('iwrite_sidebar_rail_collapsed') === '1');
    };
    document.getElementById('appearance-light-btn')?.addEventListener('click', event => this._animateTheme('light', event.currentTarget));
    document.getElementById('appearance-dark-btn')?.addEventListener('click', event => this._animateTheme('dark', event.currentTarget));
    document.getElementById('appearance-collapse-toggle')?.addEventListener('click', () => {
      const collapsed = !document.querySelector('.app-container').classList.contains('sidebar-collapsed');
      this._applySidebarCollapsed(collapsed);
      localStorage.setItem('iwrite_sidebar_rail_collapsed', collapsed ? '1' : '0');
      syncAppearanceUI();
    });
    syncAppearanceUI();
    this._syncAppearanceUI = syncAppearanceUI;

    // Friends: single "Add a friend" button reveals the email/username input row
    document.getElementById('friends-add-toggle-btn')?.addEventListener('click', () => {
      const row = document.getElementById('friends-add-row');
      if (!row) return;
      const showing = row.style.display !== 'none';
      row.style.display = showing ? 'none' : 'flex';
      if (!showing) document.getElementById('friend-email-input')?.focus();
    });

    // Community hero — delegate to the existing New Story control
    const communityPublishBtn = document.getElementById('community-hero-publish-btn');
    if (communityPublishBtn) communityPublishBtn.addEventListener('click', () => this.openSessionStoryPicker());
    const dashboardNotifBtn = document.getElementById('dashboard-notif-btn');
    if (dashboardNotifBtn) dashboardNotifBtn.addEventListener('click', (e) => this.toggleDashboardNotifications(e));

    // Support submit
    const supportBtn = document.getElementById('support-submit-btn');
    if (supportBtn) supportBtn.addEventListener('click', () => this.submitSupportTicket());

    // Help popup close
    document.getElementById('help-popup-close').addEventListener('click', () => this.closeHelpPopup());
    document.getElementById('help-popup-overlay').addEventListener('click', () => this.closeHelpPopup());

    document.getElementById('new-doc-btn').addEventListener('click', () => this.openSessionModal());
    document.getElementById('new-doc-btn-3').addEventListener('click', () => this.openSessionModal());

    document.getElementById('modal-cancel').addEventListener('click', () => this.closeSessionModal());
    document.getElementById('modal-start').addEventListener('click', () => this.startSession());
    document.getElementById('daily-limit-upgrade').addEventListener('click', () => {
      this.closeDailyLimitModal();
      this.openPricing();
    });
    document.getElementById('daily-limit-dashboard').addEventListener('click', () => {
      this.closeDailyLimitModal();
      this.switchView('dashboard');
    });



    document.querySelectorAll('#time-presets .time-preset[data-minutes]').forEach(btn => {
      btn.addEventListener('click', () => {
        const mins = parseInt(btn.dataset.minutes);
        const isPro = this.user && this.user.plan === 'premium';
        const freeMinutes = [30, 45, 60];
        if (!isPro && !freeMinutes.includes(mins)) {
          this.toast('This timer option is a Pro feature.', 'info');
          this.openPricing();
          return;
        }
        document.querySelectorAll('#time-presets .time-preset').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        this.sessionDuration = mins;
        document.getElementById('time-custom-row').style.display = 'none';
        this._renderModePickerBottom(this.sessionMode);
      });
    });

    document.getElementById('time-preset-add-btn').addEventListener('click', () => {
      const isPro = this.user && this.user.plan === 'premium';
      if (!isPro) {
        this.toast('Custom timer is a Pro feature.', 'info');
        this.openPricing();
        return;
      }
      const row = document.getElementById('time-custom-row');
      row.style.display = row.style.display === 'none' ? 'flex' : 'none';
      if (row.style.display === 'flex') document.getElementById('custom-time-input').focus();
    });

    const setCustomTime = () => {
      const val = parseInt(document.getElementById('custom-time-input').value);
      if (!val || val < 1) return;
      document.querySelectorAll('#time-presets .time-preset').forEach(b => b.classList.remove('active'));
      document.getElementById('time-preset-add-btn').textContent = `${val} min`;
      document.getElementById('time-preset-add-btn').classList.add('active');
      this.sessionDuration = val;
      document.getElementById('time-custom-row').style.display = 'none';
      document.getElementById('custom-time-input').value = '';
      this._renderModePickerBottom(this.sessionMode);
    };
    document.getElementById('custom-time-set').addEventListener('click', setCustomTime);
    document.getElementById('custom-time-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') setCustomTime();
    });


    document.querySelectorAll('.mode-option').forEach(opt => {
      opt.addEventListener('click', () => {
        document.querySelectorAll('.mode-option').forEach(o => o.classList.remove('active'));
        opt.classList.add('active');
        document.getElementById('mode-selector')?.classList.add('has-chosen');
        this.sessionMode = opt.dataset.mode;

        // Expand modal to show config panel
        const shell = document.getElementById('session-modal-wrapper');
        const body = document.querySelector('.mp-body');
        if (shell) shell.classList.add('mp-expanded');
        if (body) body.classList.add('mp-body-expanded');

        this._applyModeConfigPanel(this.sessionMode);
        const isDanger = this.sessionMode === 'dangerous';
        const isZen = this.sessionMode === 'zen';
        const isDuel = this.sessionMode === 'duel';
        document.getElementById('time-custom-row').style.display = 'none';
        if (isZen) {
          this.sessionDuration = 0;
        } else if (isDanger) {
          const dangerActive = document.querySelector('#danger-time-presets .time-preset.active');
          this.sessionDuration = parseInt(dangerActive?.dataset.minutes || 5);
        } else if (isDuel) {
          const duelActive = document.querySelector('#duel-duration-presets .time-preset.active');
          this.sessionDuration = parseInt(duelActive?.dataset.minutes || 10);
        } else {
          const normalActive = document.querySelector('#time-presets .time-preset.active');
          this.sessionDuration = parseInt(normalActive?.dataset.minutes || 30);
        }
        this._applyTimerRestrictions();
        this._renderModePickerBottom(this.sessionMode);
      });
    });

    // Duel duration chips (10/30/45 min) — real matchmaking buckets.
    document.querySelectorAll('#duel-duration-presets .time-preset[data-minutes]').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#duel-duration-presets .time-preset').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        if (this.sessionMode === 'duel') {
          this.sessionDuration = parseInt(btn.dataset.minutes);
          this._renderModePickerBottom('duel');
        }
      });
    });

    // Dangerous mode only has the classic variant now (Chill Danger removed).
    this.sessionDangerVariant = 'classic';

    // Bind danger mode time presets
    document.querySelectorAll('#danger-time-presets .time-preset[data-minutes]').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#danger-time-presets .time-preset').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        this.sessionDuration = parseInt(btn.dataset.minutes);
        document.getElementById('time-custom-row').style.display = 'none';
        this._renderModePickerBottom(this.sessionMode);
      });
    });
    // Danger mode custom time "+" button (Pro only)
    const dangerCustomBtn = document.getElementById('danger-custom-time-btn');
    if (dangerCustomBtn) {
      dangerCustomBtn.addEventListener('click', () => {
        const isPro = this.user && this.user.plan === 'premium';
        if (!isPro) {
          this.toast('Custom danger timer is a Pro feature.', 'info');
          this.openPricing();
          return;
        }
        const row = document.getElementById('time-custom-row');
        row.style.display = row.style.display === 'none' ? 'flex' : 'none';
        if (row.style.display === 'flex') document.getElementById('custom-time-input').focus();
      });
    }

    // Death Timer presets (inactivity threshold for dangerous mode)
    document.querySelectorAll('#death-timer-presets .time-preset[data-seconds]').forEach(btn => {
      btn.addEventListener('click', () => {
        const secs = parseInt(btn.dataset.seconds);
        const isPro = this.user && this.user.plan === 'premium';
        // 5s is free (displayed), 7s and 10s are Pro
        if (!isPro && secs !== 5) {
          this.toast('This death timer option is a Pro feature.', 'info');
          this.openPricing();
          return;
        }
        document.querySelectorAll('#death-timer-presets .time-preset').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        document.getElementById('danger-threshold-input').value = secs;
        document.getElementById('death-timer-custom-row').style.display = 'none';
        if (this.sessionMode === 'dangerous') this._renderModeDetailPanel('dangerous');
      });
    });
    // Death Timer custom "+" (Pro only)
    const deathCustomBtn = document.getElementById('death-timer-custom-btn');
    if (deathCustomBtn) {
      deathCustomBtn.addEventListener('click', () => {
        const isPro = this.user && this.user.plan === 'premium';
        if (!isPro) {
          this.toast('Custom death timer is a Pro feature.', 'info');
          this.openPricing();
          return;
        }
        const row = document.getElementById('death-timer-custom-row');
        row.style.display = row.style.display === 'none' ? 'flex' : 'none';
        if (row.style.display === 'flex') document.getElementById('death-timer-custom-input').focus();
      });
    }
    const setDeathCustom = () => {
      const val = parseInt(document.getElementById('death-timer-custom-input').value);
      if (!val || val < 2) return;
      document.querySelectorAll('#death-timer-presets .time-preset').forEach(b => b.classList.remove('active'));
      const customBtn = document.getElementById('death-timer-custom-btn');
      customBtn.textContent = `${val}s`;
      customBtn.classList.add('active');
      document.getElementById('danger-threshold-input').value = val;
      document.getElementById('death-timer-custom-row').style.display = 'none';
      document.getElementById('death-timer-custom-input').value = '';
      if (this.sessionMode === 'dangerous') this._renderModeDetailPanel('dangerous');
    };
    document.getElementById('death-timer-custom-set').addEventListener('click', setDeathCustom);
    document.getElementById('death-timer-custom-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') setDeathCustom();
    });

    // Tab Timer presets (grace period when user leaves tab)
    document.querySelectorAll('#tab-timer-presets .time-preset[data-seconds]').forEach(btn => {
      btn.addEventListener('click', () => {
        const secs = parseInt(btn.dataset.seconds);
        const isPro = this.user && this.user.plan === 'premium';
        if (!isPro && secs !== 10) {
          this.toast('This tab timer option is a Pro feature.', 'info');
          this.openPricing();
          return;
        }
        document.querySelectorAll('#tab-timer-presets .time-preset').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        document.getElementById('tab-grace-input').value = secs;
        document.getElementById('tab-timer-custom-row').style.display = 'none';
      });
    });
    const tabCustomBtn = document.getElementById('tab-timer-custom-btn');
    if (tabCustomBtn) {
      tabCustomBtn.addEventListener('click', () => {
        const isPro = this.user && this.user.plan === 'premium';
        if (!isPro) {
          this.toast('Custom tab timer is a Pro feature.', 'info');
          this.openPricing();
          return;
        }
        const row = document.getElementById('tab-timer-custom-row');
        row.style.display = row.style.display === 'none' ? 'flex' : 'none';
        if (row.style.display === 'flex') document.getElementById('tab-timer-custom-input').focus();
      });
    }
    const setTabCustom = () => {
      const val = parseInt(document.getElementById('tab-timer-custom-input').value);
      if (!val || val < 5) return;
      document.querySelectorAll('#tab-timer-presets .time-preset').forEach(b => b.classList.remove('active'));
      const customBtn = document.getElementById('tab-timer-custom-btn');
      customBtn.textContent = `${val}s`;
      customBtn.classList.add('active');
      document.getElementById('tab-grace-input').value = val;
      document.getElementById('tab-timer-custom-row').style.display = 'none';
      document.getElementById('tab-timer-custom-input').value = '';
    };
    document.getElementById('tab-timer-custom-set').addEventListener('click', setTabCustom);
    document.getElementById('tab-timer-custom-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') setTabCustom();
    });

    document.getElementById('editor-back').addEventListener('click', () => Editor.abort());
    document.getElementById('editor-save-btn').addEventListener('click', () => Editor.completeSession());
    document.getElementById('editor-edit-btn').addEventListener('click', () => Editor.enterEditMode());
    document.getElementById('editor-save-edit-btn').addEventListener('click', () => Editor.saveEdits());

    // Editor toolbar: page zoom +/-
    const ZOOM_MIN = 0.5, ZOOM_MAX = 1.25, ZOOM_STEP = 0.1;
    const applyPageZoom = (z) => {
      document.body.style.zoom = z;
      try { localStorage.setItem('iwrite_page_zoom', String(z)); } catch {}
    };
    const getPageZoom = () => {
      const stored = parseFloat(localStorage.getItem('iwrite_page_zoom'));
      return (stored && stored >= ZOOM_MIN && stored <= ZOOM_MAX) ? stored : 1.0;
    };
    applyPageZoom(getPageZoom());
    const incBtn = document.getElementById('editor-font-inc');
    const decBtn = document.getElementById('editor-font-dec');
    if (incBtn) incBtn.addEventListener('click', () => {
      applyPageZoom(Math.min(ZOOM_MAX, Math.round((getPageZoom() + ZOOM_STEP) * 10) / 10));
    });
    if (decBtn) decBtn.addEventListener('click', () => {
      applyPageZoom(Math.max(ZOOM_MIN, Math.round((getPageZoom() - ZOOM_STEP) * 10) / 10));
    });

    // Editor toolbar: theme toggle
    document.getElementById('editor-theme-btn').addEventListener('click', () => Editor.toggleEditorTheme());

    // Editor toolbar: fullscreen toggle
    document.getElementById('editor-fullscreen-btn').addEventListener('click', () => Editor.toggleFullscreen());

    // Editor toolbar: focus mode — button opens a dropdown with a big toggle
    const focusBtn = document.getElementById('editor-focus-btn');
    const focusDropdown = document.getElementById('editor-focus-dropdown');
    if (focusBtn && focusDropdown) {
      // Escape .editor-container stacking context same as audio dropdown
      if (focusDropdown.parentElement !== document.body) document.body.appendChild(focusDropdown);
      focusBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        // Pro gate
        if (!App.user || App.user.plan !== 'premium') { App.openPricing(); return; }
        const open = focusDropdown.style.display === 'none';
        const audioDD = document.getElementById('editor-audio-dropdown');
        if (audioDD) audioDD.style.display = 'none';
        if (open) {
          const rect = document.getElementById('editor-tools-btn').getBoundingClientRect();
          const W = 224;
          // Right-align dropdown to button, but clamp so it stays inside viewport
          let left = rect.right - W;
          if (left < 8) left = 8;
          focusDropdown.style.top = (rect.bottom + 4) + 'px';
          focusDropdown.style.left = left + 'px';
          focusDropdown.style.right = 'auto';
        }
        focusDropdown.style.display = open ? 'block' : 'none';
      });
      focusDropdown.addEventListener('click', (e) => e.stopPropagation());
      document.getElementById('focus-big-toggle-btn').addEventListener('click', () => {
        Editor.toggleFocusMode();
      });
    }

    // Writing-feel preferences (typewriter switch sounds), in the audio dropdown
    const typewriterSelect = document.getElementById('typewriter-pack-select');
    if (typewriterSelect) {
      typewriterSelect.addEventListener('change', () => {
        Editor.setTypewriterSwitch(typewriterSelect.value || 'off');
      });
    }

    // Timer toggle + add time
    document.getElementById('editor-timer-toggle').addEventListener('click', () => Editor.toggleTimerVisibility());
    const addTimeConfirm = document.getElementById('add-time-confirm');
    document.getElementById('add-time-5').addEventListener('click', () => {
      if (!this.user || this.user.plan !== 'premium') {
        this.toast('Adding time is a Pro feature.', 'info');
        this.openPricing();
        return;
      }
      addTimeConfirm.style.display = 'flex';
    });
    document.getElementById('add-time-confirm-yes').addEventListener('click', () => {
      addTimeConfirm.style.display = 'none';
      Editor.addTime(5);
    });
    document.getElementById('add-time-confirm-no').addEventListener('click', () => {
      addTimeConfirm.style.display = 'none';
    });

    // Format bar: font selector
    const fmtFontSelect = document.getElementById('fmt-font-select');
    if (fmtFontSelect) {
      fmtFontSelect.addEventListener('change', () => {
        Editor.setFont(fmtFontSelect.value);
      });
    }

    // Editor toolbar: Research drawer
    const researchBtn = document.getElementById('editor-research-btn');
    if (researchBtn) {
      researchBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const drawer = document.getElementById('research-drawer');
        if (drawer && drawer.classList.contains('open')) {
          this._closeResearch();
        } else {
          this._openResearch();
        }
      });
    }
    const researchClose = document.getElementById('research-drawer-close');
    if (researchClose) researchClose.addEventListener('click', () => { this._closeResearch(); document.getElementById('editor-tools-btn').focus(); });
    document.querySelectorAll('.research-tab').forEach(t => {
      t.addEventListener('click', () => this._switchResearchTab(t.dataset.rtab));
    });
    const wikiBtn = document.getElementById('research-wiki-btn');
    const wikiInput = document.getElementById('research-wiki-input');
    if (wikiBtn) wikiBtn.addEventListener('click', () => this._doWikiLookup());
    if (wikiInput) wikiInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); this._doWikiLookup(); }
    });
    const aiBtn = document.getElementById('gem-send');
    const aiInput = document.getElementById('gem-input');
    if (aiBtn) aiBtn.addEventListener('click', () => this._doAIAsk());
    if (aiInput) {
      aiInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this._doAIAsk(); }
      });
      aiInput.addEventListener('input', () => {
        aiInput.style.height = 'auto';
        aiInput.style.height = Math.min(aiInput.scrollHeight, 120) + 'px';
      });
    }

    // Editor toolbar: audio dropdown — stop propagation inside so it stays open
    const audioBtn = document.getElementById('editor-audio-btn');
    const playingSoundBtn = document.getElementById('editor-playing-sound');
    const audioDrop = document.getElementById('editor-audio-dropdown');
    // Move dropdown to <body> so it escapes .editor-container's stacking context
    // (.editor-container is position:fixed z-index:2000, which caps everything inside
    // regardless of inner z-index — drawer at 2500 would cover the dropdown otherwise)
    if (audioDrop.parentElement !== document.body) {
      document.body.appendChild(audioDrop);
    }
    const toggleAudioDropdown = (e) => {
      e.stopPropagation();
      const willOpen = audioDrop.style.display === 'none';
      if (willOpen) {
        Editor.warmAudio();
        const focusDD = document.getElementById('editor-focus-dropdown');
        if (focusDD) focusDD.style.display = 'none';
        const anchor = e.currentTarget === playingSoundBtn ? playingSoundBtn : document.getElementById('editor-tools-btn');
        const r = anchor.getBoundingClientRect();
        audioDrop.style.top = (r.bottom + 6) + 'px';
        audioDrop.style.right = (window.innerWidth - r.right) + 'px';
      }
      audioDrop.style.display = willOpen ? 'block' : 'none';
      playingSoundBtn?.setAttribute('aria-expanded', String(willOpen));
    };
    audioBtn.addEventListener('click', toggleAudioDropdown);
    playingSoundBtn?.addEventListener('click', toggleAudioDropdown);
    audioDrop.addEventListener('click', (e) => {
      e.stopPropagation(); // Don't close when clicking inside the dropdown
    });

    // Close audio + focus dropdowns when clicking elsewhere
    document.addEventListener('click', () => {
      audioDrop.style.display = 'none';
      playingSoundBtn?.setAttribute('aria-expanded', 'false');
      const fd = document.getElementById('editor-focus-dropdown');
      if (fd) fd.style.display = 'none';
    });

    // Session tools kebab menu — consolidates the toolbar icon buttons into
    // one dropdown per the Writing Session design. Each row forwards to the
    // real (now visually hidden) button so existing feature logic — Pro
    // gates, dropdown positioning, conditional visibility — stays untouched.
    const toolsBtn = document.getElementById('editor-tools-btn');
    const toolsMenu = document.getElementById('editor-tools-menu');
    if (toolsBtn && toolsMenu) {
      // Escape .editor-container's stacking context (fixed + z-index:2000
      // caps descendants there regardless of their own z-index) same as the
      // audio/focus dropdowns — otherwise the research drawer (z-index:2500)
      // renders on top of this menu and it's invisible while open.
      if (toolsMenu.parentElement !== document.body) document.body.appendChild(toolsMenu);
      const syncToolsMenu = () => {
        const isDark = document.documentElement.classList.contains('dark');
        const themeLabel = document.getElementById('tools-theme-label');
        if (themeLabel) themeLabel.textContent = isDark ? 'Light mode' : 'Dark mode';
        const commentBtn = document.getElementById('editor-comment-history-btn');
        const commentRow = document.getElementById('tools-comment-history-row');
        if (commentBtn && commentRow) commentRow.style.display = commentBtn.style.display === 'none' ? 'none' : 'flex';
        const replayRow = document.getElementById('tools-replay-tour-row');
        replayRow.style.display = SessionTour.canReplay() ? 'flex' : 'none';
        this._syncToolsToggles();
      };
      toolsBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const willOpen = toolsMenu.style.display === 'none';
        audioDrop.style.display = 'none';
        document.getElementById('editor-focus-dropdown').style.display = 'none';
        if (willOpen) syncToolsMenu();
        toolsMenu.style.display = willOpen ? 'block' : 'none';
        toolsBtn.setAttribute('aria-expanded', String(willOpen));
      });
      toolsMenu.addEventListener('click', (e) => e.stopPropagation());
      document.addEventListener('click', () => { toolsMenu.style.display = 'none'; });

      const forward = (rowId, btnId, keepOpen) => {
        const row = document.getElementById(rowId);
        if (!row) return;
        row.addEventListener('click', (e) => {
          e.stopPropagation();
          document.getElementById(btnId).click();
          if (!keepOpen) toolsMenu.style.display = 'none';
          syncToolsMenu();
        });
      };
      // Focus/Audio open their own dropdown — keep the tools menu open behind them off,
      // closing it immediately reads cleanest since those dropdowns render above it.
      forward('tools-theme-row', 'editor-theme-btn');
      forward('tools-focus-row', 'editor-focus-btn');
      forward('tools-research-row', 'editor-research-btn');
      forward('tools-audio-row', 'editor-audio-btn');
      forward('tools-fullscreen-row', 'editor-fullscreen-btn');
      forward('tools-comment-history-row', 'editor-comment-history-btn');
      document.getElementById('tools-replay-tour-row').addEventListener('click', event => {
        event.stopPropagation();
        if (!SessionTour.canReplay()) return;
        toolsMenu.style.display = 'none';
        SessionTour.show();
      });

      // Theme/Focus/Formatting rows carry an on/off toggle switch — synced
      // whenever the menu opens (syncToolsMenu) and whenever their state
      // changes elsewhere (theme cycled via sidebar, formatting bar closed
      // via its own × button).
      const setToggle = (id, on) => document.getElementById(id)?.classList.toggle('on', !!on);
      this._syncToolsToggles = () => {
        setToggle('tools-theme-toggle', document.documentElement.classList.contains('dark'));
        setToggle('tools-formatting-toggle', document.getElementById('formatting-toolbar').style.display !== 'none');
      };

      // Formatting: toggle the persistent format bar directly
      const formattingRow = document.getElementById('tools-formatting-row');
      if (formattingRow) {
        formattingRow.addEventListener('click', (e) => {
          e.stopPropagation();
          const bar = document.getElementById('formatting-toolbar');
          bar.style.display = bar.style.display === 'none' ? 'flex' : 'none';
          toolsMenu.style.display = 'none';
          this._syncToolsToggles();
        });
      }
      document.getElementById('formatting-toolbar-close').addEventListener('click', () => {
        document.getElementById('formatting-toolbar').style.display = 'none';
        this._syncToolsToggles();
      });

      // Target words — moved here from the mode picker so it's adjustable
      // mid-session instead of only being set up front.
      const targetWordsInput = document.getElementById('editor-target-words');
      if (targetWordsInput) {
        targetWordsInput.addEventListener('click', (e) => e.stopPropagation());
        targetWordsInput.addEventListener('input', () => {
          Editor.targetWords = parseInt(targetWordsInput.value) || 0;
          Editor._updateWordsRemaining();
        });
      }
    }

    // Tabs rail — title syncs the sole tab's label until a second tab
    // exists; New Tab opens a real blank space inside the same document
    // (persisted via an invisible marker in the saved content), gated Pro.
    document.getElementById('editor-title').addEventListener('input', () => Editor._syncTabName());
    document.getElementById('editor-tabs-list').addEventListener('click', (e) => {
      if (e.target.closest('.editor-tab-rename-input')) return;
      const del = e.target.closest('.editor-tab-delete[data-tab-delete-idx]');
      if (del) { e.stopPropagation(); Editor._deleteTab(parseInt(del.dataset.tabDeleteIdx)); return; }
      const row = e.target.closest('.editor-tab-row[data-tab-idx]');
      if (row) Editor._switchTab(parseInt(row.dataset.tabIdx));
    });
    document.getElementById('editor-tabs-list').addEventListener('dblclick', (e) => {
      const row = e.target.closest('.editor-tab-row[data-tab-idx]');
      if (row) Editor._renameTab(parseInt(row.dataset.tabIdx));
    });
    document.getElementById('editor-tab-new').addEventListener('click', () => {
      if (!this.user || this.user.plan !== 'premium') {
        this.toast('Multiple tabs per session is a Pro feature.', 'info');
        this.openPricing();
        return;
      }
      Editor._addTab();
    });
    this._initTabsRailResize();

    // Idle chrome-hide — back/title, +5m/kebab, Tabs rail and the bottom
    // bar fade out after ~2.6s of no mouse movement, wake instantly on move.
    const editorContainer = document.getElementById('editor-container');
    const editorStatusBar = document.getElementById('status-bar');
    const setChromeHidden = (hidden) => {
      editorContainer.classList.toggle('chrome-hidden', hidden);
      editorStatusBar.classList.toggle('chrome-hidden', hidden);
    };
    editorContainer.addEventListener('mousemove', () => {
      Editor._lastMove = Date.now();
      if (Editor.active) setChromeHidden(false);
    });
    setInterval(() => {
      if (!Editor.active || document.body.classList.contains('aristotle-tour-open')) return;
      const menuOpen = document.getElementById('editor-tools-menu').style.display !== 'none';
      const addTimeOpen = document.getElementById('add-time-confirm').style.display !== 'none';
      const focusOpen = document.getElementById('editor-focus-dropdown').style.display !== 'none';
      const audioOpen = document.getElementById('editor-audio-dropdown').style.display !== 'none';
      if (menuOpen || addTimeOpen || focusOpen || audioOpen || editorContainer.contains(document.activeElement) && document.activeElement.closest('button,input,select,textarea')) return;
      if (Date.now() - (Editor._lastMove || 0) > 2600) setChromeHidden(true);
    }, 600);

    audioDrop.querySelectorAll('.audio-track').forEach(track => {
      const name = track.querySelector('.audio-track-name').textContent.trim();
      track.querySelector('input[type=range]')?.setAttribute('aria-label', `${name} volume`);
      track.querySelector('.audio-play-btn')?.setAttribute('aria-label', `Play or pause ${name}`);
    });
    this._closeSessionPopovers = () => {
      this._dismissConfirm?.();
      ['editor-tools-menu', 'editor-audio-dropdown', 'editor-focus-dropdown', 'add-time-confirm', 'selection-popup'].forEach(id => {
        const panel = document.getElementById(id);
        if (panel) panel.style.display = 'none';
      });
      toolsBtn.setAttribute('aria-expanded', 'false');
    };
    new MutationObserver(() => {
      if (!editorContainer.classList.contains('active')) this._closeSessionPopovers();
    }).observe(editorContainer, { attributes: true, attributeFilter: ['class'] });
    const sessionPopovers = [toolsMenu, audioDrop, document.getElementById('editor-focus-dropdown')].filter(Boolean);
    const positionSessionPopovers = () => {
      const rect = toolsBtn.getBoundingClientRect();
      sessionPopovers.forEach(panel => {
        const placement = { left: 'auto', top: `${rect.bottom + 8}px`, right: `${Math.max(12, window.innerWidth - rect.right)}px`, maxHeight: `${Math.max(160, window.innerHeight - rect.bottom - 24)}px` };
        Object.entries(placement).forEach(([key, value]) => { if (panel.style[key] !== value) panel.style[key] = value; });
      });
      toolsBtn.setAttribute('aria-expanded', String(toolsMenu.style.display !== 'none'));
    };
    sessionPopovers.forEach(panel => {
      new MutationObserver(positionSessionPopovers).observe(panel, { attributes: true, attributeFilter: ['style'] });
      panel.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
          event.preventDefault(); event.stopPropagation();
          panel.style.display = 'none'; toolsBtn.focus();
        }
        if (panel === toolsMenu && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && !event.target.matches('input')) {
          event.preventDefault();
          const items = [...panel.querySelectorAll('button')].filter(el => el.getClientRects().length);
          const index = items.indexOf(document.activeElement);
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
          items[next]?.focus();
        }
      });
    });
    toolsBtn.addEventListener('keydown', event => {
      if (event.key === 'ArrowDown') { event.preventDefault(); if (toolsMenu.style.display === 'none') toolsBtn.click(); toolsMenu.querySelector('button')?.focus(); }
    });
    window.addEventListener('resize', positionSessionPopovers);
    document.getElementById('research-drawer').addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.stopPropagation(); this._closeResearch(); toolsBtn.focus(); }
    });

    // Restore saved font preference
    const savedFont = localStorage.getItem('iwrite_editor_font') || 'sans';
    if (savedFont !== 'sans') Editor.setFont(savedFont);
    if (fmtFontSelect) fmtFontSelect.value = savedFont;

    // Init selection popup + audio
    Editor.initSelectionPopup();
    Editor.initAudio();
    document.getElementById('editor-copy-btn').addEventListener('click', async () => {
      const textarea = document.getElementById('editor-textarea');

      // The navbar button copies the WHOLE document — disabled mid-session for everyone
      // (except maintenance). Pro users instead select the bit they want and copy that
      // (selection copy is allowed for Pro in the editor), so the button stays off.
      if (Editor.active) {
        if (!this._maintActive) {
          const isPro = this.user && this.user.plan === 'premium';
          this.toast(isPro
            ? 'Select the text you want, then copy it — the full-document copy is off during sessions'
            : 'Copying is disabled during sessions', 'error');
          return;
        }
        await this._doCopy(textarea);
        this.toast('Copied! Unlimited during maintenance', 'success');
        return;
      }

      // Not in active session (viewing/editing) — copy freely
      await this._doCopy(textarea);
      this.toast('Copied to clipboard!', 'success');
    });

    // Copy helper — copies content as HTML + plain text
    this._doCopy = async (textarea) => {
      try {
        const html = textarea.innerHTML;
        const text = textarea.innerText;
        if (navigator.clipboard && ClipboardItem) {
          await navigator.clipboard.write([
            new ClipboardItem({
              'text/html': new Blob([html], { type: 'text/html' }),
              'text/plain': new Blob([text], { type: 'text/plain' })
            })
          ]);
        } else {
          await navigator.clipboard.writeText(text);
        }
      } catch {
        await navigator.clipboard.writeText(textarea.innerText);
      }
    };

    document.getElementById('sc-dashboard').addEventListener('click', () => {
      document.getElementById('session-complete').classList.remove('active');
      this.switchView('dashboard');
    });

    document.getElementById('sc-new-session').addEventListener('click', () => {
      document.getElementById('session-complete').classList.remove('active');
      this.openSessionModal();
    });

    document.getElementById('sf-dashboard').addEventListener('click', () => {
      document.getElementById('session-failed').classList.remove('active');
      this.switchView('documents');
    });

    document.getElementById('sf-retry').addEventListener('click', () => {
      document.getElementById('session-failed').classList.remove('active');
      this.openSessionModal();
    });

    document.getElementById('new-duel-btn').addEventListener('click', () => this.openDuelModal());
    document.getElementById('duel-cancel').addEventListener('click', () => this.closeDuelModal());
    document.getElementById('duel-start').addEventListener('click', () => this.createDuel());

    // Matchmaking — duration pills
    document.querySelectorAll('.duel-mm-dur-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const isCustom = btn.dataset.duration === 'custom';
        if (isCustom) {
          // PRO gate — free users sent straight to Upgrade
          if (!this.user || this.user.plan !== 'premium') {
            this.toast('Custom durations require PRO.', 'info', 2000);
            this.switchView('upgrade');
            return;
          }
        }
        document.querySelectorAll('.duel-mm-dur-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        const customInput = document.getElementById('duel-mm-custom-input');
        if (isCustom) {
          customInput.style.display = 'inline-block';
          customInput.focus();
          // Use whatever's currently in the input (default 15)
          const v = parseInt(customInput.value) || 15;
          customInput.value = v;
          this._mmDuration = v;
        } else {
          customInput.style.display = 'none';
          this._mmDuration = parseInt(btn.dataset.duration);
        }
      });
    });
    // Hide PRO badge on the "+" pill for PRO users
    if (this.user?.plan === 'premium') {
      document.querySelectorAll('.duel-mm-pro-badge').forEach(b => b.style.display = 'none');
    }
    document.getElementById('duel-mm-custom-input')?.addEventListener('input', (e) => {
      const v = Math.min(Math.max(parseInt(e.target.value) || 0, 5), 180);
      this._mmDuration = v;
    });

    document.getElementById('duel-mm-find-btn')?.addEventListener('click', () => this.matchmakingFind());
    document.getElementById('duel-mm-cancel-btn')?.addEventListener('click', () => this.matchmakingCancel());

    // Lobby popover (▾ chip click)
    document.getElementById('duel-mm-pulse')?.addEventListener('click', () => this.toggleLobbyPopover());

    // Start lobby polling globally — every 30s while logged in
    this.refreshDuelLobbyPulse();
    this._duelsLobbyInterval = setInterval(() => this.refreshDuelLobbyPulse(), 30000);

    document.querySelectorAll('#duel-time-presets .time-preset[data-minutes]').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#duel-time-presets .time-preset').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        document.getElementById('duel-custom-time-input').style.display = 'none';
      });
    });

    // Custom "+" button for duel duration
    document.getElementById('duel-custom-time-btn').addEventListener('click', () => {
      document.querySelectorAll('#duel-time-presets .time-preset').forEach(b => b.classList.remove('active'));
      document.getElementById('duel-custom-time-btn').classList.add('active');
      const input = document.getElementById('duel-custom-time-input');
      input.style.display = 'block';
      input.focus();
    });

    document.getElementById('add-friend-btn').addEventListener('click', () => this.addFriend());
    document.getElementById('save-profile-btn').addEventListener('click', () => this.saveProfile());
    document.getElementById('change-password-btn').addEventListener('click', () => this.changePassword());

    document.getElementById('delete-account-btn').addEventListener('click', () => this._openDeleteModal());
    document.getElementById('delete-account-cancel-btn').addEventListener('click', () => this._closeDeleteModal());
    document.getElementById('delete-account-submit-btn').addEventListener('click', () => this._submitDeleteAccount());
    document.getElementById('delete-account-modal').addEventListener('click', (e) => {
      if (e.target === e.currentTarget) this._closeDeleteModal();
    });

    document.getElementById('create-folder-btn').addEventListener('click', () => {
      if (this.user && this.user.plan !== 'premium') {
        this._showFolderProPrompt();
        return;
      }
      this.createFolder();
    });
    document.getElementById('history-btn').addEventListener('click', () => this.openHistoryModal());
    document.getElementById('session-search').addEventListener('input', (e) => {
      this._searchQuery = e.target.value.trim().toLowerCase();
      this._docsPage = 1;
      this._renderDocumentsView();
    });
    document.getElementById('history-close').addEventListener('click', () => this.closeHistorySidebar());
    document.getElementById('history-sidebar-overlay').addEventListener('click', () => this.closeHistorySidebar());
    document.getElementById('comment-history-close').addEventListener('click', () => this.closeCommentHistorySidebar());
    document.getElementById('comment-history-sidebar-overlay').addEventListener('click', () => this.closeCommentHistorySidebar());
    document.getElementById('editor-comment-history-btn').addEventListener('click', () => this.openCommentHistory());

    // Back-to-top button on community tab — visible after 320px scroll, hidden by parent display when off-tab
    const backToTopBtn = document.getElementById('stories-back-to-top');
    if (backToTopBtn) {
      backToTopBtn.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
      let ticking = false;
      window.addEventListener('scroll', () => {
        if (ticking) return;
        ticking = true;
        requestAnimationFrame(() => {
          backToTopBtn.classList.toggle('visible', window.scrollY > 320);
          ticking = false;
        });
      }, { passive: true });
    }
  },

  switchView(view, opts = {}) {
    const { fromHash, username } = typeof opts === 'string' ? { username: opts } : opts;
    // Remember where we came from when navigating to a user profile
    if (view === 'user-profile' && this.currentView && this.currentView !== 'user-profile') {
      this._profileReturnView = this.currentView;
    }
    this.currentView = view;
    // Don't persist user-profile or my-profile as default view (they require data loading)
    if (view !== 'user-profile') localStorage.setItem('iwrite_view', view);

    // Update URL for browser back/forward navigation
    if (!fromHash) {
      if (view === 'user-profile' && username) {
        const cleanUrl = `/app/profile/${encodeURIComponent(username)}`;
        if (location.pathname !== cleanUrl) history.pushState(null, '', cleanUrl);
      } else {
        const hashValue = view;
        const currentHash = location.hash.replace('#', '');
        // If we're on a /profile/ path, go back to /app with hash
        if (location.pathname.includes('/profile/')) {
          history.pushState(null, '', `/app#${hashValue}`);
        } else if (currentHash !== hashValue) {
          history.pushState(null, '', '#' + hashValue);
        }
      }
    }
    document.querySelectorAll('.view').forEach(v => v.style.display = 'none');
    document.getElementById(`view-${view}`).style.display = 'block';
    document.querySelectorAll('.sidebar-nav-item[data-view]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.view === view);
    });

    // Reset scroll so each view starts at the top instead of inheriting the previous view's position
    window.scrollTo(0, 0);
    const mainContent = document.querySelector('.main-content');
    if (mainContent) mainContent.scrollTop = 0;

    // Restore hamburger if leaving stories while in story-back-mode
    if (view !== 'stories') {
      const toggle = document.getElementById('mobile-sidebar-toggle');
      if (toggle && toggle.classList.contains('story-back-mode')) {
        toggle.classList.remove('story-back-mode');
        toggle.innerHTML = '<span></span><span></span><span></span>';
        toggle.onclick = null;
        toggle._storyBackHandler = null;
      }
    }

    if (view === 'dashboard') this.loadDashboard();
    if (view === 'documents') this.loadDocuments();
    if (view === 'leaderboard') this.loadLeaderboard();
    if (view === 'settings') this.loadProfile();
    if (view === 'my-profile') this.loadMyProfile();
    // Friends / Analytics: load once, then only re-fetch when there's something new
    // (a new friend request, or the user's stats changed). See updateNotifBadge + loadDashboard.
    if (view === 'friends' && (!this._friendsLoaded || this._friendsDirty)) this.loadFriends();
    if (view === 'support') { this.loadSupport(); this.initSupportImageUpload(); }
    if (view === 'analytics' && (!this._analyticsLoaded || this._analyticsDirty)) this.loadAnalytics();
    if (view === 'friends' && !this._analyticsLoaded) this.loadAnalytics();
    if (view === 'upgrade') this.loadUpgrade();
    if (view === 'user-profile' && username) this.loadUserProfile(username);
    if (view === 'duels') {
      this.loadDuelsView();
      // Auto-refresh duels tab every 10 seconds while viewing
      this._duelsRefreshInterval = setInterval(() => this.loadDuelsView(), 10000);
    } else {
      if (this._duelsRefreshInterval) {
        clearInterval(this._duelsRefreshInterval);
        this._duelsRefreshInterval = null;
      }
    }
  },

  updateUserUI() {
    if (!this.user) return;
    const userNameEl = document.getElementById('user-name');
    if (userNameEl) userNameEl.textContent = (this.user.name || '').split(' ')[0];
    const { level } = this.calcXPLevel(this.user.xp || 0);
    const userLevelEl = document.getElementById('user-level');
    if (userLevelEl) userLevelEl.textContent = `Level ${level}`;
    const avatarEl = document.getElementById('user-avatar');
    if (avatarEl) {
      if (this.user.avatar) {
        const t = this.user.avatarUpdatedAt || 0;
        const newSrc = `${this.user.avatar}?t=${t}`;
        const existing = avatarEl.querySelector('img');
        if (!existing || !existing.src.endsWith(newSrc)) {
          avatarEl.innerHTML = `<img src="${newSrc}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:50%">`;
        }
      } else {
        avatarEl.innerHTML = '';
        avatarEl.textContent = this.user.name.charAt(0).toUpperCase();
      }
    }

    // Update sidebar profile nav label
    const profileNavLabel = document.getElementById('my-profile-nav-label');
    if (profileNavLabel) {
      const uname = this.user.username || '';
      profileNavLabel.textContent = uname ? (uname.length > 14 ? uname.slice(0, 14) + '...' : uname) : 'Profile';
      if (uname.length > 14) profileNavLabel.title = uname;
    }

    const badge = document.getElementById('plan-badge');
    if (badge) {
      const isPro = this.user.plan === 'premium';
      const pill = (txt, cls = '') => `<span class="plan-badge-pill${cls ? ' ' + cls : ''}">${txt}</span>`;
      const daysPill = (n, label = 'left') => `<button type="button" class="plan-badge-pill plan-badge-sub plan-badge-days" title="Manage Subscription"><span class="plan-badge-days-num">${n}</span><span class="plan-badge-days-label">d ${label}</span></button>`;
      if (isPro && this.user.planExpiresAt && this.user.planExpiresAt !== 'infinite') {
        const expiresAt = new Date(this.user.planExpiresAt);
        const daysLeft = Math.ceil((expiresAt - new Date()) / (1000 * 60 * 60 * 24));
        if (daysLeft <= 7 && daysLeft > 0) {
          badge.innerHTML = pill('PRO') + daysPill(daysLeft);
        } else if (daysLeft <= 0) {
          badge.innerHTML = pill('PRO') + `<button type="button" class="plan-badge-pill plan-badge-sub plan-badge-days" title="Manage Subscription">Expired</button>`;
        } else {
          badge.innerHTML = pill('PRO');
        }
      } else if (isPro && this.user.planExpiresAt === 'infinite') {
        badge.innerHTML = pill('PRO');
      } else {
        badge.innerHTML = pill(isPro ? 'PRO' : 'Free');
      }
      const daysBtn = badge.querySelector('.plan-badge-days');
      if (daysBtn) daysBtn.addEventListener('click', (e) => { e.stopPropagation(); this.openPricing(); });
      badge.className = 'plan-badge' + (isPro ? ' pro' : '');
    }

    // Update Upgrade nav label for Pro users
    const upgradeNav = document.getElementById('upgrade-nav-btn');
    const upgradeDivTop = document.getElementById('upgrade-divider-top');
    const upgradeDivBottom = document.getElementById('upgrade-divider-bottom');
    const proProfileDiv = document.getElementById('pro-profile-divider');
    const isPremium = this.user.plan === 'premium';
    if (upgradeNav) {
      const label = upgradeNav.childNodes;
      // Update text content (last text node after the SVG)
      const textSpan = upgradeNav.querySelector('.upgrade-nav-label');
      if (textSpan) {
        textSpan.textContent = isPremium ? 'Manage Subscription' : 'Upgrade to Pro';
      }
    }
    if (proProfileDiv) proProfileDiv.style.display = isPremium ? '' : 'none';
    if (upgradeDivTop) upgradeDivTop.style.display = isPremium ? 'none' : '';

    const streakBadge = document.getElementById('streak-badge');
    const streakCount = document.getElementById('streak-count');
    if (streakBadge) {
      if (this.user.streak > 0) {
        streakBadge.style.display = 'flex';
        if (streakCount) streakCount.textContent = this.user.streak;
      } else {
        streakBadge.style.display = 'none';
      }
    }

    const greetingEl = document.getElementById('greeting-text');
    if (greetingEl) {
      const hour = new Date().getHours();
      const part = hour < 5 ? 'Still up' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
      const firstName = String(this.user.name || '').trim().split(/\s+/)[0];
      greetingEl.textContent = firstName ? `${part}, ${firstName}.` : `${part}.`;
    }

    const kickerEl = document.getElementById('hero-kicker');
    if (kickerEl) {
      const todayKey = new Date().toDateString();
      let wordsToday = 0;
      (this.documents || []).forEach(d => {
        if (!d.updatedAt || !d.wordCount || d.deletedBySystem) return;
        if (new Date(d.updatedAt).toDateString() === todayKey) wordsToday += d.wordCount;
      });
      kickerEl.textContent = `${wordsToday.toLocaleString()} words today.`;
    }
  },

  async loadDashboard() {
    this.refreshSessionQuota();
    // 1) Instant paint from the last-known cached user — avoids the "everything
    //    is 0 / blank visuals" flash while the network requests are in flight.
    try {
      if (!this.user) {
        const cached = JSON.parse(localStorage.getItem('iwrite_user_cache') || 'null');
        if (cached) this.user = cached;
      }
    } catch {}
    if (this.user) { this.updateUserUI(); this._paintDashboard(); }

    // 2) Fetch the user and documents IN PARALLEL (was sequential = two round-trips).
    const docsPromise = API.getDocuments().catch(() => null);

    try {
      this.user = await API.getMe();
      try { localStorage.setItem('iwrite_user_cache', JSON.stringify(this.user)); } catch {}
      this.updateUserUI();
      // If the user's writing stats changed since Analytics was last loaded, mark it stale
      if (this._analyticsSig !== undefined && this._statsSig() !== this._analyticsSig) this._analyticsDirty = true;
      if (this.user.subscriptionJustExpired) {
        this.toast('Your Pro subscription has expired. You\'ve been moved to the Free plan.', 'warning');
      }
    } catch {}

    // One-time side effects
    if (this._onlineInterval) clearInterval(this._onlineInterval);
    this.loadOnlineCount();
    this._onlineInterval = setInterval(() => this.loadOnlineCount(), 60000);
    this.loadAnnouncements();

    // Queue level-up celebrations (once, against the fresh level)
    const { level } = this.calcXPLevel((this.user && this.user.xp) || 0);
    const prevLevel = parseInt(localStorage.getItem('iwrite_last_level') || '0');
    if (level > prevLevel && prevLevel > 0) {
      const pendingLevels = [];
      for (let l = prevLevel + 1; l <= level; l++) pendingLevels.push(l);
      localStorage.setItem('iwrite_last_level', level.toString());
      this._showLevelUpQueue(pendingLevels);
    } else {
      localStorage.setItem('iwrite_last_level', level.toString());
    }

    // 3) Paint everything driven by user data right away (stats, level bar, tree, achievements)
    this._paintDashboard();

    // 4) Documents arrive (in parallel) → refresh heatmap, recent list, today's-progress ring
    try {
      const docs = await docsPromise;
      if (!docs) throw new Error('no docs');
      this.documents = docs;
      this._docsCacheDirty = false;
      this._docsCacheLoaded = true;
    } catch {
      if (!this.documents) this.documents = [];
    }
    this._paintDashboard();
  },

  // Render all data-driven dashboard visuals from this.user / this.documents.
  // Null-safe + idempotent so it can run from cache and again after each fetch.
  _paintDashboard() {
    const u = this.user || {};
    const setText = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };

    const ur = document.getElementById('username-reminder');
    if (ur) ur.style.display = (this.user && !u.username) ? 'flex' : 'none';

    setText('total-words', (u.totalWords || 0).toLocaleString());
    setText('total-sessions', u.totalSessions || 0);
    setText('current-streak', u.streak || 0);
    setText('longest-streak-text', `Best: ${u.longestStreak || 0}`);
    setText('total-xp', (u.xp || 0).toLocaleString());

    const { level, xpInLevel, xpForNextLevel } = this.calcXPLevel(u.xp || 0);
    const xlt = document.getElementById('xp-level-text'); if (xlt) xlt.innerHTML = `Level ${level}`;
    setText('xp-progress-text', `${xpInLevel.toLocaleString()} / ${xpForNextLevel.toLocaleString()} XP`);
    const xbf = document.getElementById('xp-bar-fill'); if (xbf) xbf.style.width = `${Math.min(100, (xpInLevel / xpForNextLevel) * 100)}%`;

    const canvas = document.getElementById('tree-canvas');
    if (canvas && typeof TreeRenderer !== 'undefined') {
      const stage = u.treeStage || 0;
      TreeRenderer.draw(canvas, stage, u.streak || 0);
      setText('tree-stage-text', TreeRenderer.stages[stage] || 'Seed');
      const seedNote = document.getElementById('tree-seed-note');
      if (seedNote) seedNote.style.display = stage === 0 ? '' : 'none';
    }

    this._renderHeatmap();
    this._renderTestDashboard();
  },

  // Test Mode ("Writer's Desk") dashboard extras: inline level bar, Today's
  // Progress ring, achievements panel, reflection prompt. All driven by real
  // user data; the elements are display:none unless the .test theme is active.
  _renderTestDashboard() {
    const u = this.user || {};
    const setT = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };

    // Inline level segment (mirrors the standard XP bar)
    const { level, xpInLevel, xpForNextLevel } = this.calcXPLevel(u.xp || 0);
    setT('td-level', level);
    setT('td-level-xp', `${xpInLevel.toLocaleString()} / ${xpForNextLevel.toLocaleString()} XP`);
    const lf = document.getElementById('td-level-fill');
    if (lf) lf.style.width = `${Math.min(100, (xpInLevel / xpForNextLevel) * 100)}%`;

    // Today's Progress ring — words written today vs daily goal
    const todayKey = new Date().toISOString().slice(0, 10);
    let wordsToday = 0;
    (this.documents || []).forEach(d => {
      if (!d.updatedAt || !d.wordCount || d.deletedBySystem) return;
      if (new Date(d.updatedAt).toISOString().slice(0, 10) === todayKey) wordsToday += d.wordCount;
    });
    const goal = parseInt(localStorage.getItem('iwrite_daily_goal') || '1000', 10) || 1000;
    setT('td-words-today', wordsToday.toLocaleString());
    setT('td-words-goal', goal.toLocaleString());
    const pct = Math.min(1, wordsToday / goal);
    const ring = document.getElementById('td-ring-fill');
    if (ring) {
      const C = 2 * Math.PI * 52;
      ring.style.strokeDasharray = C;
      ring.style.strokeDashoffset = C * (1 - pct);
    }
    setT('td-progress-head', wordsToday >= goal ? 'Goal reached!' : wordsToday > 0 ? 'Keep going!' : 'Start your day');

    // Polaroid photo emoji — rotates once per day
    const polaroidEmojis = ['&#x2615;', '&#x1F4D6;', '&#x1F58B;&#xFE0F;', '&#x1F56F;&#xFE0F;', '&#x1F33F;', '&#x1F4D3;', '&#x1F375;', '&#x1F319;', '&#x270D;&#xFE0F;', '&#x1FAB4;'];
    const dayIndex = Math.floor(Date.now() / 86400000) % polaroidEmojis.length;
    const photoEl = document.getElementById('td-polaroid-photo');
    if (photoEl) photoEl.innerHTML = polaroidEmojis[dayIndex];

    // Achievements — derived from real stats; in-progress first, done last
    const totalWords = u.totalWords || 0;
    const totalSessions = u.totalSessions || 0;
    const bestStreak = Math.max(u.streak || 0, u.longestStreak || 0);
    const achievementIcon = (paths) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
    const defs = [
      { icon: achievementIcon('<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/>'), name: 'Consistent', desc: 'Write a 7-day streak', cur: bestStreak, max: 7 },
      { icon: achievementIcon('<path d="m13 3-8 10h6l-1 8 9-12h-7z"/>'), name: 'Speed Writer', desc: 'Write 500 total words', cur: totalWords, max: 500 },
      { icon: achievementIcon('<path d="M12 6c-3-2-6-2-9-1v15c3-1 6-1 9 1 3-2 6-2 9-1V5c-3-1-6-1-9 1v15"/>'), name: 'Storyteller', desc: 'Write 2,500 total words', cur: totalWords, max: 2500 },
      { icon: achievementIcon('<path d="M4 3h5v18H4zM9 5h5v16H9zM16 4l4-1 4 17-4 1z"/>'), name: 'Novelist', desc: 'Write 10,000 total words', cur: totalWords, max: 10000 },
      { icon: achievementIcon('<path d="M13 3c1 5-4 6-4 10-2-1-3-3-3-3-4 7 0 11 6 11s9-5 6-10c-1-2-3-4-5-8z"/>'), name: 'On Fire', desc: 'Reach a 30-day streak', cur: bestStreak, max: 30 },
      { icon: achievementIcon('<rect x="4" y="5" width="16" height="16" rx="2"/><path d="M8 3v4m8-4v4M4 10h16m-12 5 3 3 5-5"/>'), name: 'Marathoner', desc: 'Complete 50 sessions', cur: totalSessions, max: 50 },
      { icon: achievementIcon('<path d="m12 3 3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1z"/>'), name: 'Rising Star', desc: 'Reach Level 5', cur: level, max: 5 },
    ];
    // group: 0 = in progress, 1 = not started, 2 = done; then by progress ratio
    const groupOf = (a) => (a.cur >= a.max ? 2 : a.cur > 0 ? 0 : 1);
    const sorted = defs.slice().sort((a, b) =>
      groupOf(a) - groupOf(b) || (b.cur / b.max) - (a.cur / a.max));
    this._achList = sorted;

    // Group into pages (two columns × two rows per page)
    const PER_PAGE = 4;
    const pages = [];
    for (let i = 0; i < sorted.length; i += PER_PAGE) pages.push(sorted.slice(i, i + PER_PAGE));
    this._achPages = pages.length;

    // Progress rings retain the measured fraction; a line icon identifies each milestone.
    const ringHTML = (a) => {
      const r = 18, C = 2 * Math.PI * r;
      const off = C * (1 - Math.min(1, a.cur / a.max));
      const done = a.cur >= a.max;
      const inner = done
        ? `<span class="td-ach-ring-icon done">${achievementIcon('<path d="m5 12 4 4L19 6"/>')}</span>`
        : `<span class="td-ach-ring-icon pending">${a.icon}</span>`;
      return `<div class="td-ach-ring" aria-hidden="true"><svg viewBox="0 0 44 44" width="44" height="44">
        <circle class="td-ach-ring-track" cx="22" cy="22" r="${r}"></circle>
        <circle class="td-ach-ring-fill" cx="22" cy="22" r="${r}" style="stroke-dasharray:${C.toFixed(1)};stroke-dashoffset:${off.toFixed(1)}"></circle>
      </svg>${inner}</div>`;
    };

    const track = document.getElementById('td-ach-track');
    if (track) {
      track.innerHTML = pages.map(page => `<div class="td-ach-slide">${
        page.map(a => {
          const cur = Math.min(a.cur, a.max);
          return `<div class="td-ach-item">
            <div class="td-ach-icon" aria-hidden="true">${a.icon}</div>
            <div class="td-ach-meta">
              <div class="td-ach-name">${a.name}</div>
              <div class="td-ach-desc">${a.desc}</div>
              <div class="td-ach-count">${cur.toLocaleString()} / ${a.max.toLocaleString()}</div>
            </div>
            ${ringHTML(a)}
          </div>`;
        }).join('')
      }</div>`).join('');
    }
    const dotsEl = document.getElementById('td-ach-dots');
    if (dotsEl) dotsEl.innerHTML = pages.map((_, i) => `<button class="td-ach-dot" data-idx="${i}" aria-label="Page ${i + 1}"></button>`).join('');
    this._updateAchSwiper();

    // Bind interactive controls once
    if (!this._tdBound) {
      this._tdBound = true;
      const prompts = [
        "What's one small truth you discovered while writing recently?",
        "Which sentence today surprised you the most?",
        "What were you avoiding saying — and what if you said it?",
        "Describe today in a single, honest image.",
        "What would you write if no one would ever read it?",
        "What's a feeling you can't quite name yet?",
      ];
      const promptEl = document.getElementById('td-prompt-text');
      const newPromptBtn = document.getElementById('td-new-prompt-btn');
      if (newPromptBtn && promptEl) {
        newPromptBtn.onclick = () => {
          this._tdPromptIdx = ((this._tdPromptIdx ?? 0) + 1) % prompts.length;
          promptEl.textContent = `“${prompts[this._tdPromptIdx]}”`;
        };
      }

      // Achievements swiper navigation
      const achPrev = document.getElementById('td-ach-prev');
      const achNext = document.getElementById('td-ach-next');
      if (achPrev) achPrev.onclick = () => { this._achIdx = (this._achIdx || 0) - 1; this._updateAchSwiper(); };
      if (achNext) achNext.onclick = () => { this._achIdx = (this._achIdx || 0) + 1; this._updateAchSwiper(); };
      if (dotsEl) dotsEl.onclick = (e) => {
        const b = e.target.closest('[data-idx]');
        if (b) { this._achIdx = parseInt(b.dataset.idx, 10); this._updateAchSwiper(); }
      };

      // Edit-goal opens the in-app modal
      const editGoalBtn = document.getElementById('td-edit-goal-btn');
      const goalModal = document.getElementById('goal-modal');
      const goalInput = document.getElementById('goal-input');
      const goalSave = document.getElementById('goal-save-btn');
      const goalCancel = document.getElementById('goal-cancel-btn');
      const closeGoal = () => goalModal && goalModal.classList.remove('active');
      if (editGoalBtn && goalModal) {
        editGoalBtn.onclick = () => {
          if (goalInput) goalInput.value = parseInt(localStorage.getItem('iwrite_daily_goal') || '1000', 10) || 1000;
          goalModal.classList.add('active');
          if (goalInput) setTimeout(() => goalInput.focus(), 60);
        };
      }
      if (goalSave) goalSave.onclick = () => {
        const n = parseInt(goalInput && goalInput.value, 10);
        if (!isNaN(n) && n > 0) { localStorage.setItem('iwrite_daily_goal', String(n)); this._renderTestDashboard(); }
        closeGoal();
      };
      if (goalCancel) goalCancel.onclick = closeGoal;
      if (goalModal) goalModal.addEventListener('click', (e) => { if (e.target === goalModal) closeGoal(); });
      if (goalInput) goalInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && goalSave) goalSave.click(); });
    }
  },

  // Position the achievements swiper (track transform + dots + arrow state)
  _updateAchSwiper() {
    const n = this._achPages || 0;
    const track = document.getElementById('td-ach-track');
    if (!track || !n) return;
    const idx = this._achIdx = Math.max(0, Math.min(this._achIdx || 0, n - 1));
    track.style.transform = `translateX(-${idx * 100}%)`;
    const dots = document.getElementById('td-ach-dots');
    if (dots) [...dots.children].forEach((d, i) => d.classList.toggle('active', i === idx));
    const prev = document.getElementById('td-ach-prev');
    const next = document.getElementById('td-ach-next');
    if (prev) prev.disabled = idx === 0;
    if (next) next.disabled = idx === n - 1;
  },

  _renderHeatmap() {
    const grid = document.getElementById('heatmap-grid');
    const totalEl = document.getElementById('heatmap-total');
    if (!grid) return;

    const dayKey = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    // Build map of last 21 weeks (147 days, ~1 month more than before) —
    // word counts per day. Cell size is shrunk slightly (redesign.css) to
    // fit the extra weeks in the same card width without scrolling.
    const totalDays = 147;
    const dayMap = {};
    for (let i = totalDays - 1; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(d.getDate() - i);
      const key = dayKey(d);
      dayMap[key] = 0;
    }

    // Sum word counts from documents
    const allDocs = this.documents || [];
    let totalWords = 0;
    allDocs.forEach(doc => {
      if (!doc.updatedAt || !doc.wordCount || doc.deletedBySystem) return;
      const key = dayKey(new Date(doc.updatedAt));
      if (key in dayMap) {
        dayMap[key] += doc.wordCount;
        totalWords += doc.wordCount;
      }
    });

    // Find max for intensity scaling
    const values = Object.values(dayMap);
    const maxWords = Math.max(...values, 1);

    // Build weeks grid (columns = weeks, rows = days Mon-Sun)
    // Start from the first Monday on or before the earliest date
    const startDate = new Date(today);
    startDate.setDate(startDate.getDate() - (totalDays - 1));
    // Adjust to previous Monday
    const startDay = startDate.getDay();
    const mondayOffset = startDay === 0 ? -6 : 1 - startDay;
    startDate.setDate(startDate.getDate() + mondayOffset);

    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const dayLabels = ['', 'Mon', '', 'Wed', '', 'Fri', ''];

    // Calculate weeks
    const weeks = [];
    const d = new Date(startDate);
    while (d <= today) {
      const week = [];
      for (let dow = 0; dow < 7; dow++) {
        const key = dayKey(d);
        const words = dayMap[key] || 0;
        const isFuture = d > today;
        const isInRange = key in dayMap;
        let level = 0;
        if (words > 0) {
          const ratio = words / maxWords;
          if (ratio <= 0.25) level = 1;
          else if (ratio <= 0.5) level = 2;
          else if (ratio <= 0.75) level = 3;
          else level = 4;
        }
        week.push({
          key, words, level,
          hide: isFuture || !isInRange,
          isToday: key === dayKey(today),
          month: d.getDate() <= 7 && dow === 0 ? months[d.getMonth()] : null
        });
        d.setDate(d.getDate() + 1);
      }
      weeks.push(week);
    }

    // Render SVG-like grid using divs
    let html = '<div class="heatmap-day-labels">';
    dayLabels.forEach(l => { html += `<span class="heatmap-day-label">${l}</span>`; });
    html += '</div><div class="heatmap-weeks">';

    // Month labels row
    html += '<div class="heatmap-month-row">';
    weeks.forEach((week, wi) => {
      const monthLabel = week[0].month || '';
      html += `<span class="heatmap-month-label">${monthLabel}</span>`;
    });
    html += '</div>';

    // Grid cells
    for (let dow = 0; dow < 7; dow++) {
      html += '<div class="heatmap-row">';
      weeks.forEach(week => {
        const cell = week[dow];
        if (cell.hide) {
          html += '<div class="heatmap-cell heatmap-cell-hidden"></div>';
        } else {
          const todayClass = cell.isToday ? ' heatmap-cell-today' : '';
          const title = cell.words > 0
            ? `${cell.words.toLocaleString()} words on ${cell.key}`
            : `No writing on ${cell.key}`;
          html += `<div class="heatmap-cell${todayClass}" data-level="${cell.level}" title="${title}"></div>`;
        }
      });
      html += '</div>';
    }
    html += '</div>';

    grid.innerHTML = html;

    if (totalEl) {
      const activeDays = values.filter(v => v > 0).length;
      totalEl.textContent = `${totalWords.toLocaleString()} words in ${activeDays} days`;
    }
  },

  _renderDonutChart() {
    const donutEl = document.getElementById('donut-chart');
    const legendEl = document.getElementById('donut-legend');
    if (!donutEl || !legendEl) return;

    const allDocs = this.documents || [];
    const completed = allDocs.filter(d => !d.deletedBySystem && !d.deactivatedByAdmin && d.wordCount > 0).length;
    const failed = allDocs.filter(d => d.deletedBySystem).length;
    const total = completed + failed;

    if (total === 0) {
      donutEl.style.background = 'var(--border)';
      donutEl.innerHTML = `<div class="donut-center"><span class="donut-center-value">--</span><span class="donut-center-label">No data</span></div>`;
      legendEl.innerHTML = '';
      return;
    }

    const completedPct = Math.round((completed / total) * 100);
    const failedPct = 100 - completedPct;
    const completedDeg = (completed / total) * 360;

    donutEl.style.background = `conic-gradient(#34d399 0deg ${completedDeg}deg, #ef4444 ${completedDeg}deg 360deg)`;
    donutEl.innerHTML = `<div class="donut-center"><span class="donut-center-value">${completedPct}%</span><span class="donut-center-label">Success</span></div>`;

    legendEl.innerHTML = `
      <div class="donut-legend-item">
        <span class="donut-legend-dot" style="background:#34d399"></span>
        Completed
        <span class="donut-legend-count">${completed}</span>
      </div>
      <div class="donut-legend-item">
        <span class="donut-legend-dot" style="background:#ef4444"></span>
        Failed
        <span class="donut-legend-count">${failed}</span>
      </div>
    `;
  },

  async loadDocuments(forceRefresh) {
    // Use cache if data already loaded and not dirty
    if (!forceRefresh && !this._docsCacheDirty && this._docsCacheLoaded && this._foldersCacheLoaded) {
      this._renderDocumentsView();
      return;
    }

    try {
      this.documents = await API.getDocuments();
    } catch {
      this.documents = [];
    }
    try {
      this.folders = await API.getFolders();
      this._foldersCacheLoaded = true;
    } catch {
      this.folders = [];
      this._foldersCacheLoaded = false;
    }

    this._docsCacheDirty = false;
    this._docsCacheLoaded = true;
    this._renderDocumentsView();
  },

  _renderDocumentsView() {
    const kickerEl = document.getElementById('sessions-kicker');
    if (kickerEl) {
      const visible = (this.documents || []).filter(d => !d.deletedBySystem && !d.deactivatedByAdmin);
      const totalWords = visible.reduce((sum, d) => sum + (d.wordCount || 0), 0);
      kickerEl.textContent = visible.length ? `${visible.length} session${visible.length === 1 ? '' : 's'} · ${totalWords.toLocaleString()} words` : 'Sessions';
    }

    // Update folder button UI based on plan
    const folderBtn = document.getElementById('create-folder-btn');
    if (folderBtn) {
      const isPro = this.user && this.user.plan === 'premium';
      folderBtn.title = isPro ? 'Create Folder' : 'Folders — Pro Feature';
      folderBtn.style.opacity = '';
      folderBtn.setAttribute('aria-label', isPro ? 'Create folder' : 'Create folder (Pro)');
      const folderHint = document.querySelector('.workspace-folder-hint');
      if (folderHint) folderHint.textContent = isPro ? 'Use + to create a folder.' : 'Create folders with Pro to organise your writing.';
    }

    // Only show non-failed, non-admin-deactivated docs in main list
    const visibleDocs = this.documents.filter(d => !d.deletedBySystem && !d.deactivatedByAdmin);

    // Build breadcrumb path
    const bc = document.getElementById('folder-breadcrumb');
    if (this.currentFolder) {
      const path = this.getFolderPath(this.currentFolder);
      bc.style.display = 'flex';
      let html = `<button class="folder-breadcrumb-link" data-bc-folder="">All Sessions</button>`;
      path.forEach((f, i) => {
        const isLast = i === path.length - 1;
        html += `<span class="folder-breadcrumb-sep">›</span>`;
        if (isLast) {
          html += `<span style="color:var(--text-primary);font-weight:600">${this.escapeHtml(f.name)}</span>`;
        } else {
          html += `<button class="folder-breadcrumb-link" data-bc-folder="${f.id}">${this.escapeHtml(f.name)}</button>`;
        }
      });
      bc.innerHTML = html;
      bc.querySelectorAll('[data-bc-folder]').forEach(btn => {
        btn.onclick = () => {
          this.currentFolder = btn.dataset.bcFolder || null;
          this._docsPage = 1;
          this._renderDocumentsView();
        };
      });
    } else {
      bc.style.display = 'none';
    }

    // Add back button when inside a folder
    const backBtnContainer = document.getElementById('folder-back-btn');
    if (backBtnContainer) {
      if (this.currentFolder) {
        const currentFolderObj = this.folders.find(f => f.id === this.currentFolder);
        const parentId = currentFolderObj?.parentFolder || null;
        const parentName = parentId ? (this.folders.find(f => f.id === parentId)?.name || 'Parent') : 'All Sessions';
        backBtnContainer.style.display = 'flex';
        backBtnContainer.innerHTML = `<button class="folder-back-link" id="folder-back-action">← Back to ${this.escapeHtml(parentName)}</button>`;
        document.getElementById('folder-back-action').onclick = () => {
          this.currentFolder = parentId;
          this._docsPage = 1;
          this._renderDocumentsView();
        };
      } else {
        backBtnContainer.style.display = 'none';
      }
    }

    // Render folders for current level (Pro only for free users)
    const folderContainer = document.getElementById('folder-list');
    const isPro = this.user && this.user.plan === 'premium';
    const childFolders = this.folders;
    document.querySelector('[data-docs-filter=all]')?.classList.toggle('active', !this.currentFolder);
    const activeFilter = this._docsFilter || 'all';
    folderContainer?.classList.toggle('folder-list-compact', childFolders.length > 5);
    if (childFolders.length > 0) {
      folderContainer.innerHTML = childFolders.map(f => {
        const count = this.countDocsInFolder(f.id, visibleDocs);
        const depth = Math.min(3, Math.max(0, this.getFolderPath(f.id).length - 1));
        return `<div class="folder-card${this.currentFolder === f.id ? ' active' : ''}" data-folder-id="${f.id}" style="--folder-depth:${depth}">
          <button type="button" class="workspace-folder-open" data-open-folder="${f.id}" aria-pressed="${this.currentFolder === f.id}">
          <span class="folder-card-icon"><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg></span>
          <span class="folder-card-name">${this.escapeHtml(f.name)}</span>
          <span class="folder-card-count">${count}</span>
          </button>
          <button class="folder-card-menu" data-folder-menu="${f.id}" title="Folder options" aria-label="Options for ${this.escapeHtml(f.name).replace(/"/g, '&quot;')}">⋯</button>
        </div>`;
      }).join('');

      folderContainer.onclick = (e) => {
        const menuBtn = e.target.closest('[data-folder-menu]');
        if (menuBtn) {
          e.stopPropagation();
          this.showFolderMenu(menuBtn.dataset.folderMenu, menuBtn);
          return;
        }
        const card = e.target.closest('.folder-card');
        if (card) {
          this.currentFolder = card.dataset.folderId;
          this._docsPage = 1;
          this._renderDocumentsView();
        }
      };
      folderContainer.ondragover = (e) => {
        const folder = e.target.closest('.folder-card[data-folder-id]');
        if (!folder || !this._dragDocumentId) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        folderContainer.querySelectorAll('.folder-card.is-drop-target').forEach(el => { if (el !== folder) el.classList.remove('is-drop-target'); });
        folder.classList.add('is-drop-target');
      };
      folderContainer.ondragleave = (e) => {
        const folder = e.target.closest('.folder-card[data-folder-id]');
        if (folder && !folder.contains(e.relatedTarget)) folder.classList.remove('is-drop-target');
      };
      folderContainer.ondrop = (e) => {
        const folder = e.target.closest('.folder-card[data-folder-id]');
        if (!folder || !this._dragDocumentId) return;
        e.preventDefault();
        folder.classList.remove('is-drop-target');
        this._moveDraggedDocument(this._dragDocumentId, folder.dataset.folderId);
      };
    } else {
      folderContainer.innerHTML = activeFilter === 'folders'
        ? `<div class="folder-empty-state">
            <strong>No folders here</strong>
            <span>${this.currentFolder ? 'This folder has no child folders yet.' : 'Create a folder and it will stay visible here.'}</span>
          </div>`
        : '<p class="workspace-folder-empty">No folders yet</p>';
    }

    // All includes documents inside folders as well as the root.
    let folderDocs = this.currentFolder
      ? visibleDocs.filter(d => d.folder === this.currentFolder)
      : visibleDocs;

    // Apply search filter (title only)
    if (this._searchQuery) {
      folderDocs = folderDocs.filter(d => (d.title || '').toLowerCase().includes(this._searchQuery));
    }

    // Apply mode/pinned filter pill
    if (['timed', 'dangerous', 'zen', 'duel'].includes(activeFilter)) {
      folderDocs = folderDocs.filter(d => this._getSessionModeMeta(d.mode).key === activeFilter);
    }
    else if (activeFilter === 'pinned') folderDocs = folderDocs.filter(d => d.pinned);

    const allDocsEl = document.getElementById('all-docs');
    if (allDocsEl) allDocsEl.style.display = activeFilter === 'folders' ? 'none' : '';
    if (activeFilter !== 'folders') this.renderDocumentList('all-docs', folderDocs);

    // Shared docs (only at root level)
    if (!this.currentFolder) {
      API.getSharedDocuments().then(sharedDocs => {
        const section = document.getElementById('shared-docs-section');
        if (sharedDocs.length > 0) {
          section.style.display = 'block';
          this.renderSharedDocumentList('shared-docs', sharedDocs);
        } else {
          section.style.display = 'none';
        }
      }).catch(() => {
        document.getElementById('shared-docs-section').style.display = 'none';
      });
    } else {
      document.getElementById('shared-docs-section').style.display = 'none';
    }
  },

  renderSharedDocumentList(containerId, docs) {
    const container = document.getElementById(containerId);
    const permLabels = { view: 'View', comment: 'Comment', edit: 'Edit' };
    const permColors = { view: '#6c5ce7', comment: '#1ab5a0', edit: '#fd6db5' };
    container.innerHTML = docs.map(doc => `
      <div class="doc-card" data-id="${doc.id}" data-token="${doc.token}" style="cursor:pointer">
        <div class="doc-card-info">
          <h4>${this.escapeHtml(doc.title)}
            <span style="display:inline-block;margin-left:6px;padding:2px 8px;border-radius:20px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;background:${permColors[doc.permission] || '#6c5ce7'}22;color:${permColors[doc.permission] || '#6c5ce7'}">${permLabels[doc.permission] || doc.permission}</span>
          </h4>
          <div class="doc-card-meta">
            <span>${doc.wordCount || 0} words</span>
            <span>${this.formatDate(doc.updatedAt)}</span>
          </div>
        </div>
      </div>`).join('');

    container.onclick = (e) => {
      const card = e.target.closest('.doc-card');
      if (card) {
        window.open(`/shared/${card.dataset.token}`, '_blank');
      }
    };
  },

  _getSessionModeMeta(mode) {
    const normalized = String(mode || '').trim().toLowerCase();
    if (normalized === 'dangerous') {
      return { key: 'dangerous', label: 'DANGEROUS', className: 'dangerous', glyphClass: 'dangerous' };
    }
    if (normalized === 'zen') {
      return { key: 'zen', label: 'ZEN', className: 'zen', glyphClass: 'zen' };
    }
    if (normalized === 'duel' || normalized === 'arena') {
      return { key: 'duel', label: 'DUEL', className: 'duel', glyphClass: 'duel' };
    }
    if (!normalized || normalized === 'normal' || normalized === 'time' || normalized === 'timed') {
      return { key: 'timed', label: 'TIMED', className: 'time', glyphClass: 'normal' };
    }
    return { key: 'legacy', label: 'LEGACY', className: 'legacy', glyphClass: 'legacy' };
  },

  _sessionModeIcon(mode) {
    const paths = {
      normal: '<circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/>',
      dangerous: '<path d="M13 3c1 5-4 5-2 9 1-1 2-2 2-4 4 3 5 6 3 9a5 5 0 0 1-8-6c-1 4 1 5 2 5"/>',
      zen: '<path d="M19 4C9 3 4 8 6 14c4 7 15 3 13-10Z"/><path d="M5 20 15 9"/>',
      duel: '<path d="m4 3 17 17M3 4l1-1h3l13 13-4 4L3 7V4Zm17-1L3 20m18-16-1-1h-3l-4 4M8 16l-4 4m12-4 4 4"/>',
      legacy: '<path d="M6 3h9l3 3v15H6Z"/><path d="M9 10h6M9 14h6"/>'
    };
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[mode] || paths.legacy}</svg>`;
  },

  _sessionFolderGlyph(modeGlyphClass) {
    return `<span class="session-folder-mark" aria-hidden="true"><svg class="doc-folder-glyph" width="34" height="30" viewBox="0 0 30 26" fill="none"><path class="doc-folder-glyph-back" d="M2 4a2 2 0 012-2h7l2 2.5h11a2 2 0 012 2V22a2 2 0 01-2 2H4a2 2 0 01-2-2V4z"/><path class="doc-folder-glyph-front" d="M1 9a2 2 0 012-2h24a2 2 0 012 2l-1.6 12.5A2 2 0 0125.4 23H4.6a2 2 0 01-1.98-1.5L1 9z"/></svg><span class="session-folder-mode">${this._sessionModeIcon(modeGlyphClass)}</span></span>`;
  },

  _pinIconSvg(extraClass = '') {
    return `<svg class="doc-pin-icon ${extraClass}" width="30" height="30" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M14.8 3.4 20.6 9.2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
      <path d="M8.2 12.1 4.6 15.7l3.7 3.7 3.6-3.6 4.7-1.1 2.1-2.1-7.3-7.3-2.1 2.1-1.1 4.7Z" fill="currentColor" opacity=".18"/>
      <path d="M8.2 12.1 4.6 15.7l3.7 3.7 3.6-3.6 4.7-1.1 2.1-2.1-7.3-7.3-2.1 2.1-1.1 4.7Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>
      <path d="m4.6 19.4 4.8-4.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
    </svg>`;
  },

  renderDocumentList(containerId, docs) {
    const container = document.getElementById(containerId);
    if (docs.length === 0) {
      if (containerId === 'all-docs' && this._searchQuery) {
        container.innerHTML = '<div class="empty-state"><h3>No matching sessions</h3><button class="btn btn-ghost btn-small" type="button">Clear search</button></div>';
        container.querySelector('button').onclick = () => {
          const search = document.getElementById('session-search');
          search.value = '';
          search.dispatchEvent(new Event('input'));
          search.focus();
        };
        return;
      }
      if (containerId === 'all-docs' && !this.currentFolder && (!this._docsFilter || this._docsFilter === 'all')) {
        container.innerHTML = `
          <section class="first-draft-invitation" aria-labelledby="first-draft-title">
            <div>
              <h2 id="first-draft-title">Start your first draft</h2>
              <p>Your saved sessions will appear here.</p>
              <button type="button" class="btn btn-primary btn-small">Start writing</button>
            </div>
            <img src="/media/hero-notebook-pen.png" width="1061" height="1098" alt="">
          </section>`;
        container.querySelector('button').onclick = () => this.openSessionModal();
        return;
      }
      // Inside a folder, say "No documents in this folder"
      const emptyMsg = this.currentFolder
        ? { title: 'No documents in this folder', sub: 'Move documents here or start a new session.' }
        : { title: 'No documents yet', sub: 'Start a new writing session to create your first document.' };
      container.innerHTML = `
        <div class="empty-state">
          <h3>${emptyMsg.title}</h3>
          <p>${emptyMsg.sub}</p>
          <button class="btn btn-primary btn-small" onclick="App.openSessionModal()">Start writing</button>
        </div>`;
      return;
    }

    // Sort pinned documents to top
    docs.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));

    // Pagination for main docs list
    const isPaginated = containerId === 'all-docs';
    const totalPages = isPaginated ? Math.ceil(docs.length / this._docsPerPage) : 1;
    if (isPaginated && this._docsPage > totalPages) this._docsPage = totalPages || 1;
    const page = isPaginated ? this._docsPage : 1;
    const pageDocs = isPaginated
      ? docs.slice((page - 1) * this._docsPerPage, page * this._docsPerPage)
      : docs;

    let html = pageDocs.map(doc => {
      const isFailed = doc.deletedBySystem;
      const modeMeta = this._getSessionModeMeta(doc.mode);
      const modeGlyphClass = modeMeta.glyphClass;
      if (isPaginated) {
        const preview = document.createElement('template');
        if (!isFailed) preview.innerHTML = (doc.content || '').replace(/<!--iwrite-tab:[^>]*?-->|<br\s*\/?\s*>|<\/(?:p|div|li|h[1-6]|blockquote)>/gi, ' ');
        const excerpt = (preview.content.textContent || '').replace(/\s+/g, ' ').trim();
        const title = this.escapeHtml(doc.title || 'Untitled');
        const words = Number(doc.wordCount) || 0;
        return `<article class="doc-card manuscript${isFailed ? ' doc-failed' : ''}" data-id="${doc.id}" draggable="${!isFailed}">
          <div class="manuscript-sheet">
            ${excerpt ? `<p class="manuscript-excerpt">${this.escapeHtml(excerpt.slice(0, 800))}${excerpt.length > 800 ? '…' : ''}</p>` : ''}
          </div>
          <div class="manuscript-caption">
            <h4>${doc.pinned ? this._pinIconSvg('doc-pin-inline') : ''}${isFailed ? title : `<button type="button" class="manuscript-open">${title}</button>`}</h4>
            <button type="button" class="doc-card-menu-btn" data-doc-id="${doc.id}" aria-label="Options for ${title.replace(/"/g, '&quot;')}">⋯</button>
            <div class="doc-card-meta"><span>${this.formatDate(doc.updatedAt || doc.createdAt)}</span>${isFailed ? '<span>Session lost</span>' : ''}<span>${words.toLocaleString()} ${words === 1 ? 'word' : 'words'}</span></div>
          </div>
        </article>`;
      }
      const leadingIcon = this._sessionFolderGlyph(modeGlyphClass);
      return `
      <div class="doc-card ${isFailed ? 'doc-failed' : ''}" data-id="${doc.id}" data-session-mode="${modeMeta.key}" draggable="${!isFailed}" title="Drag to a folder, or use Options to move">
        <div class="doc-card-info">
          ${leadingIcon}
          <div class="doc-card-text">
            <h4>${doc.pinned ? this._pinIconSvg('doc-pin-inline') : ''}${this.escapeHtml(doc.title)} ${isFailed ? '<span class="badge badge-failed">FAILED</span>' : ''}</h4>
            <div class="doc-card-meta">
              <span>${doc.wordCount || 0} words</span>
              <span>${this.formatDate(doc.updatedAt)}</span>
              ${doc.xpEarned ? `<span class="xp-gained">+${doc.xpEarned} XP</span>` : ''}
            </div>
          </div>
        </div>
        <div class="doc-card-right">
          <span class="doc-mode-badge doc-mode-${modeMeta.className}" role="img" aria-label="${modeMeta.label}" title="${modeMeta.label}">${this._sessionModeIcon(modeGlyphClass)}</span>
          <button class="doc-card-menu-btn" data-doc-id="${doc.id}" title="Options">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>
          </button>
        </div>
      </div>`;
    }).join('');

    // Add pagination controls if more than one page
    if (isPaginated && totalPages > 1) {
      html += `<nav class="docs-pagination" aria-label="Session pages">
        <button class="docs-pagination-btn" id="docs-prev" ${page <= 1 ? 'disabled' : ''}>← Prev</button>
        <span class="docs-pagination-info" aria-live="polite">${(page - 1) * this._docsPerPage + 1}–${Math.min(page * this._docsPerPage, docs.length)} of ${docs.length} · Page ${page} of ${totalPages}</span>
        <button class="docs-pagination-btn" id="docs-next" ${page >= totalPages ? 'disabled' : ''}>Next →</button>
      </nav>`;
    }

    container.innerHTML = html;

    // Bind pagination buttons
    if (isPaginated) {
      const prevBtn = document.getElementById('docs-prev');
      const nextBtn = document.getElementById('docs-next');
      if (prevBtn) prevBtn.onclick = () => { this._docsPage--; this._renderDocumentsView(); };
      if (nextBtn) nextBtn.onclick = () => { this._docsPage++; this._renderDocumentsView(); };
    }

    container.onclick = (e) => {
      if (e.target.closest('.docs-pagination-btn')) return;
      const menuBtn = e.target.closest('.doc-card-menu-btn');
      if (menuBtn) {
        e.stopPropagation();
        const docId = menuBtn.dataset.docId;
        const doc = docs.find(d => d.id === docId);
        this.showDocMenu(menuBtn, doc);
        return;
      }
      const card = e.target.closest('.doc-card');
      if (card && !card.classList.contains('doc-failed')) {
        this.openDocument(card.dataset.id);
      }
    };
    container.ondragstart = (e) => {
      const card = e.target.closest('.doc-card[draggable="true"]');
      if (!card || e.target.closest('button')) { e.preventDefault(); return; }
      this._dragDocumentId = card.dataset.id;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('application/x-iwrite-document', card.dataset.id);
      card.classList.add('is-dragging');
    };
    container.ondragend = () => {
      this._dragDocumentId = null;
      document.querySelectorAll('.doc-card.is-dragging,.folder-card.is-drop-target').forEach(el => el.classList.remove('is-dragging', 'is-drop-target'));
    };
  },

  async _moveDraggedDocument(docId, folderId) {
    const doc = this.documents.find(item => item.id === docId);
    const folder = this.folders.find(item => item.id === folderId);
    if (!doc || !folder || doc.folder === folderId || this._folderMovesInFlight?.has(docId)) return;
    if (!this._folderMovesInFlight) this._folderMovesInFlight = new Set();
    this._folderMovesInFlight.add(docId);
    try {
      await API.moveToFolder(docId, folderId);
      doc.folder = folderId;
      this._renderDocumentsView();
      this.toast(`Added to ${folder.name}`, 'success');
    } catch {
      this.toast('Could not move the session. Please try again.', 'error');
    } finally {
      this._folderMovesInFlight.delete(docId);
    }
  },

  async openDocument(id) {
    try {
      const doc = await API.request(`/documents/${id}`);
      document.getElementById('editor-title').value = doc.title;
      Editor.documentId = id;
      Editor.active = false;
      Editor.isEditing = false;
      Editor.originalContent = doc.content || '';
      Editor.originalTabFonts = Array.isArray(doc.tabFonts) ? doc.tabFonts.slice() : null;
      Editor.originalTitle = doc.title;
      // Restore saved tabs and their own presentation preferences.
      Editor._initTabs(doc.content || '', doc.tabFonts);
      if (Editor._tabs.length === 1) { Editor._tabs[0].name = doc.title || 'Draft'; Editor._renderTabsList(); }

      document.getElementById('editor-container').classList.add('active');
      document.getElementById('editor-timer').textContent = '';
      document.getElementById('editor-mode-badge').textContent = 'Viewing';
      document.getElementById('editor-mode-badge').className = 'editor-mode-badge normal';
      document.getElementById('danger-progress').style.display = 'none';
      document.getElementById('formatting-toolbar').style.display = 'none'; // shown on Edit
      // Hide session-only controls
      document.getElementById('editor-timer-toggle').style.display = 'none';
      document.getElementById('editor-timer').style.display = 'none';
      document.querySelector('.editor-add-time').style.display = 'none';
      document.getElementById('duel-add-time-btn').style.display = 'none';

      // Show Edit button, hide session buttons
      document.getElementById('editor-save-btn').style.display = 'none';
      document.getElementById('editor-edit-btn').style.display = 'inline-flex';
      document.getElementById('editor-save-edit-btn').style.display = 'none';
      document.getElementById('editor-comment-history-btn').style.display = 'inline-flex';

      // Read-only initially
      document.getElementById('editor-title').readOnly = true;
      document.getElementById('editor-textarea').contentEditable = 'false';

      // Show status bar and update word count after rendering
      document.getElementById('status-bar').style.display = 'flex';
      setTimeout(() => Editor.updateWordCount(), 50);

      // Load comments for this document
      CommentSystem.destroy();
      try {
        const comments = await API.getDocumentComments(id);
        if (comments.length > 0) {
          // Find a share token for this doc
          let token = null;
          if (doc.shareLinks && doc.shareLinks.length > 0) {
            const commentLink = doc.shareLinks.find(l => l.type === 'comment' || l.type === 'edit');
            if (commentLink) token = commentLink.token;
            else token = doc.shareLinks[0].token;
          }
          CommentSystem.init(id, comments, true, token);
        }
      } catch {}
    } catch {
      this.toast('Failed to open document', 'error');
    }
  },

  openSessionModal() {
    this._pendingDocumentTitle = '';
    document.getElementById('session-modal').classList.add('active');
    document.getElementById('time-custom-row').style.display = 'none';
    const addBtn = document.getElementById('time-preset-add-btn');
    addBtn.textContent = '+';
    addBtn.classList.remove('active');
    // Nothing is pre-chosen when the picker opens — the grid starts neutral
    // and the user has to actually pick a mode before it lights up.
    document.querySelectorAll('.mode-option').forEach(o => o.classList.remove('active'));
    document.getElementById('mode-selector')?.classList.remove('has-chosen');

    // Start collapsed
    const shell = document.getElementById('session-modal-wrapper');
    const body = document.querySelector('.mp-body');
    if (shell) shell.classList.remove('mp-expanded');
    if (body) body.classList.remove('mp-body-expanded');

    this.sessionMode = null;
    this.sessionDuration = 30;
    this._applyModeConfigPanel(null);
    document.querySelectorAll('#time-presets .time-preset').forEach(b => b.classList.remove('active'));
    document.querySelector('#time-presets .time-preset[data-minutes="30"]').classList.add('active');
    document.getElementById('danger-threshold-input').value = '5';
    document.querySelectorAll('#death-timer-presets .time-preset').forEach(b => b.classList.remove('active'));
    const defaultDeath = document.querySelector('#death-timer-presets .time-preset[data-seconds="5"]');
    if (defaultDeath) defaultDeath.classList.add('active');
    document.getElementById('death-timer-custom-row').style.display = 'none';
    const deathCustBtn = document.getElementById('death-timer-custom-btn');
    if (deathCustBtn) { deathCustBtn.textContent = '+'; deathCustBtn.classList.remove('active'); }
    document.querySelectorAll('#duel-duration-presets .time-preset').forEach(b => b.classList.remove('active'));
    const defaultDuel = document.querySelector('#duel-duration-presets .time-preset[data-minutes="10"]');
    if (defaultDuel) defaultDuel.classList.add('active');
    // Apply plan-based timer restrictions
    this._applyTimerRestrictions();
    this.refreshSessionQuota();
  },

  // Mode lore shown in the picker's detail panel — kept in sync with the
  // "Writing Session + Mode picker" design (figure names, blurbs, rules).
  MODE_LORE: {
    normal: {
      tag: 'NORMAL MODE', figure: 'Aristotle', kicker: 'Timed Mode', tone: 'var(--accent)',
      blurb: 'Aristotle believed excellence is a habit, not an accident — built through steady, measured practice. This mode is his method: a fixed timer, a full toolbar, and formatting and autosave switched on so nothing but the writing itself demands your attention.',
      rules: ['Timer runs; you can add minutes', 'Autosaves as you go', 'Earns XP on completion']
    },
    zen: {
      tag: 'ZEN MODE', figure: 'Eirene', kicker: 'Zen Mode', tone: 'var(--info)',
      blurb: 'Eirene, Greek goddess of peace, is shown with the olive branch and the dove — emblems of a world where nothing needs defending or measuring. Her mode strips away every counter, every XP tally and every streak, so the page asks nothing of you but the words themselves.',
      rules: ['Word count hidden', 'No XP, no streak effect', 'Leave whenever you like']
    },
    dangerous: {
      tag: 'DANGEROUS MODE', figure: 'Leonidas', kicker: 'Dangerous Mode', tone: 'var(--danger)',
      blurb: 'Leonidas held the pass at Thermopylae knowing retreat meant survival and standing meant loss — and chose to stand. His mode carries that same wager: stop typing and the page begins to erase your words, and only three lives stand between you and losing the draft entirely.',
      rules: ['{idle} seconds idle begins the decay', 'Three lives, then the draft is lost', 'Double XP if you survive']
    },
    duel: {
      tag: 'DUEL MODE', figure: 'Arena', kicker: 'Duel Mode', tone: 'var(--warning)',
      blurb: 'The arena was where reputations were made in full view of a crowd — one combatant against another, nothing decided until the contest ended. This mode puts two writers head to head on a live word count, with the pot of XP going to whoever is still ahead when the clock runs out.',
      rules: ['Live word count for both writers', 'Either side may offer +5 min', 'Winner takes the XP pot']
    }
  },

  _renderModeDetailPanel(mode) {
    const lore = this.MODE_LORE[mode];
    const panel = document.getElementById('mode-detail-panel');
    if (!lore) {
      if (panel) panel.innerHTML = '<p class="mode-detail-placeholder">Pick a mode to see how it works.</p>';
      return;
    }
    if (panel && !document.getElementById('mode-detail-tag')) {
      // Placeholder was showing — restore the real structure before filling it in.
      panel.innerHTML = `
        <div class="mode-detail-tag" id="mode-detail-tag"></div>
        <h3 class="mode-detail-figure" id="mode-detail-figure"></h3>
        <div class="mode-detail-kicker" id="mode-detail-kicker"></div>
        <p class="mode-detail-blurb" id="mode-detail-blurb"></p>
        <div class="mode-detail-rules" id="mode-detail-rules"></div>`;
    }
    const tagEl = document.getElementById('mode-detail-tag');
    const figureEl = document.getElementById('mode-detail-figure');
    const kickerEl = document.getElementById('mode-detail-kicker');
    const blurbEl = document.getElementById('mode-detail-blurb');
    const rulesEl = document.getElementById('mode-detail-rules');
    if (tagEl) { tagEl.textContent = lore.tag; tagEl.style.color = lore.tone; tagEl.style.borderColor = lore.tone; }
    if (figureEl) figureEl.textContent = lore.figure;
    if (kickerEl) { kickerEl.textContent = lore.kicker; kickerEl.style.color = lore.tone; }
    if (blurbEl) blurbEl.textContent = lore.blurb;
    if (rulesEl) {
      const idleSecs = document.getElementById('danger-threshold-input')?.value || '5';
      rulesEl.innerHTML = lore.rules.map(r => `<div class="mode-detail-rule"><span style="color:${lore.tone}">·</span><span>${r.replace('{idle}', idleSecs)}</span></div>`).join('');
    }
  },

  // Show/hide mode-specific config sections based on data-for-mode attributes.
  // To add a new mode: tag sections with data-for-mode="newmode" (space-separated for multi-mode).
  _applyModeConfigPanel(mode) {
    const wrapper = document.getElementById('session-modal-wrapper');
    const panel = document.getElementById('session-config-panel');
    if (!wrapper || !panel) return;
    const sections = panel.querySelectorAll('.config-section');
    let anyVisible = false;
    sections.forEach(sec => {
      const modes = (sec.dataset.forMode || '').split(/\s+/).filter(Boolean);
      const show = !!mode && modes.includes(mode);
      sec.style.display = show ? '' : 'none';
      if (show) anyVisible = true;
    });
    // Duration chip rows live in the bottom bar now (not inside the detail
    // panel), so query the whole modal wrapper, not just the config panel.
    wrapper.querySelectorAll('.time-presets[data-for-mode]').forEach(row => {
      const modes = (row.dataset.forMode || '').split(/\s+/).filter(Boolean);
      row.style.display = !!mode && modes.includes(mode) ? 'flex' : 'none';
    });
    wrapper.classList.toggle('has-config', anyVisible);
    this._renderModeDetailPanel(mode);
    this._renderModePickerBottom(mode);
    // Nothing chosen yet — no bottom bar, no starting.
    const bottomBar = document.getElementById('mp-bottom');
    if (bottomBar) bottomBar.style.display = mode ? '' : 'none';
    const startBtn = document.getElementById('modal-start');
    if (startBtn) {
      startBtn.textContent = mode === 'duel' ? 'Find opponent' : 'Start writing';
      startBtn.classList.toggle('btn-danger-solid', mode === 'dangerous');
    }
    this._renderSessionQuota(this._sessionQuota);
  },

  // Bottom bar's goal-line + summary — mirrors the design's goalLine/summary
  // fields exactly, driven by real duration/goal state.
  _renderModePickerBottom(mode) {
    if (!mode) return;
    const goalEl = document.getElementById('mp-goal-line');
    const summaryEl = document.getElementById('mp-summary');
    if (goalEl) {
      if (mode === 'zen') {
        goalEl.textContent = '';
      } else if (mode === 'duel') {
        goalEl.textContent = '';
      } else {
        const goal = parseInt(localStorage.getItem('iwrite_daily_goal') || '1000', 10) || 1000;
        const today = (this.documents || []).filter(d => {
          const dt = new Date(d.updatedAt || d.createdAt);
          const now = new Date();
          return dt.toDateString() === now.toDateString();
        }).reduce((sum, d) => sum + (d.wordCount || 0), 0);
        const left = Math.max(0, goal - today);
        goalEl.textContent = left > 0 ? `${left.toLocaleString()} words left of today's ${goal.toLocaleString()}.` : `Today's ${goal.toLocaleString()}-word goal is done.`;
      }
    }
    if (summaryEl) {
      const modeLabel = { zen: 'ZEN', normal: 'NORMAL', dangerous: 'DANGEROUS', duel: 'DUEL' }[mode] || mode.toUpperCase();
      const minutes = this.sessionDuration || 0;
      summaryEl.textContent = mode === 'duel' ? '' : mode === 'zen' ? 'ZEN · UNLIMITED' : minutes === 0 ? `${modeLabel} · UNLIMITED` : `${modeLabel} · ${minutes} MIN`;
    }
    // Duel has no duration controls or goal line; keep quota and start visible.
    const bottomLeft = document.getElementById('mp-bottom-left');
    const bottomBar = document.getElementById('mp-bottom');
    if (bottomLeft) bottomLeft.style.display = mode === 'duel' ? 'none' : '';
    if (bottomBar) {
      bottomBar.classList.toggle('mp-bottom-solo', mode === 'duel');
      bottomBar.dataset.mode = mode;
    }
  },

  _tabsRailDefaultWidth: 196,
  _tabsRailMinWidth: 58,
  _tabsRailCompactWidth: 82,

  _tabsRailMaxWidth() {
    const body = document.querySelector('.editor-body');
    const width = body ? body.getBoundingClientRect().width : 0;
    return Math.max(this._tabsRailDefaultWidth, Math.floor(width * 0.5));
  },

  _setTabsRailWidth(width, opts = {}) {
    const body = document.querySelector('.editor-body');
    if (!body) return;
    const min = this._tabsRailMinWidth;
    const max = this._tabsRailMaxWidth();
    const next = Math.min(max, Math.max(min, Math.round(Number(width) || this._tabsRailDefaultWidth)));
    body.style.setProperty('--tabs-rail-width', `${next}px`);
    body.classList.toggle('tabs-compact', next <= this._tabsRailCompactWidth);
    const resizer = document.getElementById('editor-tabs-resizer');
    if (resizer) {
      resizer.setAttribute('aria-valuemin', String(min));
      resizer.setAttribute('aria-valuemax', String(max));
      resizer.setAttribute('aria-valuenow', String(next));
    }
    if (opts.save !== false) {
      try { localStorage.setItem('iwrite_tabs_rail_width', String(next)); } catch {}
    }
  },

  _resetTabsRailWidth(opts = {}) {
    this._setTabsRailWidth(this._tabsRailDefaultWidth, opts);
  },

  _initTabsRailResize() {
    const body = document.querySelector('.editor-body');
    const rail = document.getElementById('editor-tabs-rail');
    const resizer = document.getElementById('editor-tabs-resizer');
    if (!body || !rail || !resizer || resizer._bound) return;
    resizer._bound = true;

    let startX = 0;
    let startWidth = this._tabsRailDefaultWidth;
    let dragging = false;
    const saved = parseInt(localStorage.getItem('iwrite_tabs_rail_width') || '', 10);
    this._setTabsRailWidth(Number.isFinite(saved) ? saved : this._tabsRailDefaultWidth, { save: false });

    const stopDrag = () => {
      if (!dragging) return;
      dragging = false;
      body.classList.remove('tabs-resizing');
      resizer.classList.remove('dragging');
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', stopDrag);
      document.removeEventListener('pointercancel', stopDrag);
    };
    const onMove = (e) => {
      if (!dragging) return;
      this._setTabsRailWidth(startWidth + (e.clientX - startX));
    };

    resizer.addEventListener('pointerdown', (e) => {
      if (window.innerWidth <= 900) return;
      dragging = true;
      startX = e.clientX;
      startWidth = rail.getBoundingClientRect().width;
      body.classList.add('tabs-resizing');
      resizer.classList.add('dragging');
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', stopDrag);
      document.addEventListener('pointercancel', stopDrag);
      e.preventDefault();
    });
    resizer.addEventListener('dblclick', () => this._resetTabsRailWidth());
    window.addEventListener('resize', () => {
      const current = rail.getBoundingClientRect().width;
      this._setTabsRailWidth(current, { save: false });
    });
  },

  _openResearch() {
    const drawer = document.getElementById('research-drawer');
    if (!drawer) return;
    const rail = document.getElementById('editor-tabs-rail');
    if (rail && rail.getBoundingClientRect().width > this._tabsRailDefaultWidth) {
      this._resetTabsRailWidth();
    }
    clearTimeout(this._researchCloseTimer);
    drawer.inert = false;
    drawer.classList.add('open');
    drawer.classList.add('docked');
    const editorEl = document.getElementById('editor-container');
    if (editorEl) editorEl.classList.add('has-docked-research');
    this._refreshResearchQuota();
    this._currentResearchTab = this._currentResearchTab || 'wiki';
    this._switchResearchTab(this._currentResearchTab);
  },

  _closeResearch() {
    const drawer = document.getElementById('research-drawer');
    if (drawer) {
      drawer.classList.remove('open');
      drawer.classList.remove('docked');
      drawer.inert = true;
      // Defer clearing inline top/height until after the slide-out transition completes
      // so the drawer's geometry stays stable during the animation.
      clearTimeout(this._researchCloseTimer);
      this._researchCloseTimer = setTimeout(() => {
        if (!drawer.classList.contains('open')) {
          drawer.style.top = '';
          drawer.style.height = '';
        }
      }, 340);
    }
    const editorEl = document.getElementById('editor-container');
    if (editorEl) editorEl.classList.remove('has-docked-research');
  },

  _switchResearchTab(tab) {
    this._currentResearchTab = tab;
    document.querySelectorAll('.research-tab').forEach(t => {
      t.classList.toggle('active', t.dataset.rtab === tab);
      t.setAttribute('aria-pressed', String(t.dataset.rtab === tab));
    });
    document.querySelectorAll('.research-pane').forEach(p => {
      p.style.display = p.dataset.rpane === tab ? '' : 'none';
    });
    const composer = document.getElementById('gem-box');
    if (composer) {
      composer.classList.toggle('show', tab === 'ai');
      composer.style.display = '';
    }
    if (tab === 'ai') this._renderAIChat();
    this._refreshResearchQuota();
  },

  async _refreshResearchQuota() {
    const el = document.getElementById('research-quota');
    if (!el) return;
    if (this._currentResearchTab === 'wiki') {
      el.className = 'research-quota';
      el.textContent = 'Wikipedia · unlimited';
      return;
    }
    try {
      const q = await API.researchQuota();
      const remaining = Math.max(0, q.limit - q.used);
      const capped = remaining === 0;
      el.className = 'research-quota' + (capped ? ' capped' : '');
      el.textContent = capped
        ? (q.isPro ? `You've used all ${q.limit} AI questions this week.` : `Weekly AI limit reached. Upgrade to PRO for 50/week.`)
        : `${remaining} of ${q.limit} AI question${q.limit === 1 ? '' : 's'} left this week${q.isPro ? '' : ' · PRO gets 50/week'}`;
      const askBtn = document.getElementById('gem-send');
      if (askBtn) askBtn.disabled = capped;
    } catch {
      el.textContent = '';
    }
  },

  async _doWikiLookup() {
    const input = document.getElementById('research-wiki-input');
    const out = document.getElementById('research-wiki-results');
    const btn = document.getElementById('research-wiki-btn');
    if (!input || !out) return;
    const q = input.value.trim();
    if (!q) return;
    btn.disabled = true;
    out.innerHTML = '<div class="research-loading">Searching…</div>';
    try {
      const res = await API.researchWiki(q);
      const hasWiki = !!res.summary;
      const hasDdg = !!(res.ddg && (res.ddg.abstract || (res.ddg.related && res.ddg.related.length)));
      if (!hasWiki && !hasDdg) {
        out.innerHTML = '<div class="research-error">No results found.</div>';
        return;
      }

      let html = '';

      if (hasWiki) {
        const s = res.summary;
        html += `
          <div class="research-section-label">Wikipedia</div>
          <div class="research-result-card wiki-card" data-wiki-title="${this._esc(s.title)}" role="button" tabindex="0">
            <div class="research-result-title">${this._esc(s.title)}</div>
            <div class="research-result-extract">${this._esc(s.extract || '')}</div>
            <div class="research-card-hint">Click to read full article →</div>
          </div>
        `;
        if ((res.alternatives || []).length) {
          html += `<div class="research-alternatives">`;
          for (const a of res.alternatives) {
            html += `
              <div class="research-alt-card wiki-card" data-wiki-title="${this._esc(a.title)}" role="button" tabindex="0">
                <div class="research-alt-title">${this._esc(a.title)}</div>
                ${a.snippet ? `<div class="research-alt-snippet">${this._esc(a.snippet)}</div>` : ''}
              </div>
            `;
          }
          html += `</div>`;
        }
      }

      if (hasDdg) {
        html += `<div class="research-section-label">DuckDuckGo</div>`;
        if (res.ddg.abstract) {
          const a = res.ddg.abstract;
          html += `
            <div class="research-result-card ddg-card">
              <div class="research-result-extract">${this._esc(a.text)}</div>
              ${a.url ? `<a class="research-result-link" href="${a.url}" target="_blank" rel="noopener">${this._esc(a.source)} →</a>` : `<div class="research-alt-snippet">${this._esc(a.source)}</div>`}
            </div>
          `;
        }
        if (res.ddg.related && res.ddg.related.length) {
          html += `<div class="research-alternatives">`;
          for (const r of res.ddg.related) {
            html += `
              <a class="research-alt-card ddg-link" href="${r.url}" target="_blank" rel="noopener">
                <div class="research-alt-snippet">${this._esc(r.text)}</div>
              </a>
            `;
          }
          html += `</div>`;
        }
      }

      out.innerHTML = html;

      out.querySelectorAll('.wiki-card').forEach(card => {
        card.addEventListener('click', (e) => {
          if (e.target.closest('a')) return;
          const title = card.getAttribute('data-wiki-title');
          if (title) this._openWikiDetail(title);
        });
      });
    } catch (e) {
      out.innerHTML = `<div class="research-error">${this._esc(e.message || 'Search failed')}</div>`;
    } finally {
      btn.disabled = false;
    }
  },

  async _openWikiDetail(title) {
    const results = document.getElementById('research-wiki-results');
    const detail = document.getElementById('research-wiki-detail');
    const body = document.getElementById('research-wiki-detail-body');
    const backBtn = document.getElementById('research-wiki-back');
    const inputRow = document.querySelector('[data-rpane="wiki"] .research-input-row');
    const hint = document.querySelector('[data-rpane="wiki"] .research-hint');
    if (!results || !detail || !body) return;

    results.style.display = 'none';
    if (inputRow) inputRow.style.display = 'none';
    if (hint) hint.style.display = 'none';
    detail.style.display = 'block';
    body.innerHTML = '<div class="research-loading">Loading article…</div>';

    if (backBtn && !backBtn._wired) {
      backBtn._wired = true;
      backBtn.addEventListener('click', () => this._closeWikiDetail());
    }

    try {
      const full = await API.researchWikiFull(title);
      const paragraphs = (full.extract || '').split(/\n+/).filter(Boolean)
        .map(p => {
          const m = p.match(/^(=+)\s*(.+?)\s*\1$/);
          if (m) {
            const level = Math.min(m[1].length, 6);
            return `<h${level} class="research-section-heading">${this._esc(m[2])}</h${level}>`;
          }
          return `<p>${this._esc(p)}</p>`;
        }).join('');
      body.innerHTML = `
        <div class="research-detail-title">${this._esc(full.title)}</div>
        <div class="research-full-text research-full-text-page">${paragraphs}${full.truncated ? '<p class="research-full-note">Article truncated. Open on Wikipedia for the rest.</p>' : ''}</div>
        <a class="research-result-link" href="${full.url}" target="_blank" rel="noopener">Open on Wikipedia →</a>
      `;
    } catch (e) {
      body.innerHTML = `<div class="research-error">${this._esc(e.message || 'Failed to load article')}</div>`;
    }
  },

  _closeWikiDetail() {
    const results = document.getElementById('research-wiki-results');
    const detail = document.getElementById('research-wiki-detail');
    const inputRow = document.querySelector('[data-rpane="wiki"] .research-input-row');
    const hint = document.querySelector('[data-rpane="wiki"] .research-hint');
    if (detail) detail.style.display = 'none';
    if (results) results.style.display = '';
    if (inputRow) inputRow.style.display = '';
    if (hint) hint.style.display = '';
  },

  _aiChatStorageKey() {
    const uid = this.user?.id || 'anon';
    return `iwrite_ai_chat_${uid}`;
  },

  _loadAIChatHistory() {
    try {
      const raw = localStorage.getItem(this._aiChatStorageKey());
      const saved = raw ? JSON.parse(raw) : [];
      const fromStorage = Array.isArray(saved) ? saved.filter(m => m.role === 'user' || m.role === 'ai') : [];
      if (!this._aiChatHistory || fromStorage.length > this._aiChatHistory.filter(m => m.role === 'user' || m.role === 'ai').length) {
        this._aiChatHistory = fromStorage;
      }
    } catch {
      if (!this._aiChatHistory) this._aiChatHistory = [];
    }
    return this._aiChatHistory;
  },

  _saveAIChatHistory() {
    try {
      const keepable = (this._aiChatHistory || []).filter(m => m.role === 'user' || m.role === 'ai').slice(-60);
      localStorage.setItem(this._aiChatStorageKey(), JSON.stringify(keepable));
    } catch {}
  },

  clearAIChatHistory() {
    this._aiChatHistory = [];
    try { localStorage.removeItem(this._aiChatStorageKey()); } catch {}
    this._renderAIChat();
  },

  _renderAIChat() {
    const chat = document.getElementById('research-ai-chat');
    if (!chat) return;
    const history = this._loadAIChatHistory();
    if (!history.length) {
      chat.innerHTML = '<div class="research-chat-empty">Ask a question, clarify an idea, or explore a topic. This conversation stays during your session.</div>';
      return;
    }
    chat.innerHTML = history.slice().reverse().map(m => {
      if (m.role === 'user') {
        return `<div class="research-chat-bubble research-chat-user">${this._esc(m.text)}</div>`;
      }
      if (m.role === 'loading') {
        return `<div class="research-chat-bubble research-chat-ai research-chat-loading"><span></span><span></span><span></span></div>`;
      }
      if (m.role === 'error') {
        return `<div class="research-chat-bubble research-chat-ai research-chat-err">${this._esc(m.text)}</div>`;
      }
      return `<div class="research-chat-bubble research-chat-ai research-chat-md">${this._renderMarkdown(m.text)}</div>`;
    }).join('');
    chat.scrollTop = 0;
  },

  _renderMarkdown(raw) {
    let s = this._esc(String(raw || ''));

    // Code blocks ```...```
    const codeBlocks = [];
    s = s.replace(/```([\s\S]*?)```/g, (_, code) => {
      codeBlocks.push(code.replace(/^\n/, ''));
      return `\u0000CB${codeBlocks.length - 1}\u0000`;
    });

    // Inline code `...`
    const inlineCodes = [];
    s = s.replace(/`([^`\n]+)`/g, (_, code) => {
      inlineCodes.push(code);
      return `\u0000IC${inlineCodes.length - 1}\u0000`;
    });

    // Headings (### only, to keep it tight)
    s = s.replace(/^###\s+(.+)$/gm, '<h4 class="md-h">$1</h4>');
    s = s.replace(/^##\s+(.+)$/gm, '<h4 class="md-h">$1</h4>');

    // Bold **text** and italic *text*
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    // Also support _italic_
    s = s.replace(/(^|\W)_([^_\n]+)_(?=\W|$)/g, '$1<em>$2</em>');

    // Links [text](url) — only http(s)
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');

    // Lists — group consecutive lines starting with - or * or digit.
    const lines = s.split('\n');
    const out = [];
    let listType = null;
    let listBuf = [];
    const flush = () => {
      if (listBuf.length) {
        out.push(`<${listType}>${listBuf.map(i => `<li>${i}</li>`).join('')}</${listType}>`);
        listBuf = [];
        listType = null;
      }
    };
    for (const line of lines) {
      const ul = line.match(/^\s*[-*]\s+(.+)$/);
      const ol = line.match(/^\s*\d+\.\s+(.+)$/);
      if (ul) {
        if (listType !== 'ul') flush();
        listType = 'ul';
        listBuf.push(ul[1]);
      } else if (ol) {
        if (listType !== 'ol') flush();
        listType = 'ol';
        listBuf.push(ol[1]);
      } else {
        flush();
        out.push(line);
      }
    }
    flush();
    s = out.join('\n');

    // Paragraphs: split on blank lines, wrap non-block chunks in <p>, and turn single newlines into <br>
    const blocks = s.split(/\n{2,}/);
    s = blocks.map(b => {
      const trimmed = b.trim();
      if (!trimmed) return '';
      if (/^<(ul|ol|h4|pre|blockquote)/.test(trimmed)) return trimmed;
      return `<p>${trimmed.replace(/\n/g, '<br>')}</p>`;
    }).join('');

    // Restore code
    s = s.replace(/\u0000IC(\d+)\u0000/g, (_, i) => `<code>${this._esc(inlineCodes[+i])}</code>`);
    s = s.replace(/\u0000CB(\d+)\u0000/g, (_, i) => `<pre><code>${this._esc(codeBlocks[+i])}</code></pre>`);

    return s;
  },

  async _doAIAsk() {
    const input = document.getElementById('gem-input');
    const btn = document.getElementById('gem-send');
    if (!input) return;
    const question = input.value.trim();
    if (!question) return;

    this._loadAIChatHistory();
    const priorHistory = this._aiChatHistory.filter(m => m.role === 'user' || m.role === 'ai');
    this._aiChatHistory.push({ role: 'user', text: question });
    this._aiChatHistory.push({ role: 'loading' });
    this._renderAIChat();
    input.value = '';
    input.style.height = '';
    btn.disabled = true;

    try {
      const res = await API.researchAsk(question, priorHistory);
      this._aiChatHistory.pop();
      this._aiChatHistory.push({ role: 'ai', text: res.answer });
      this._saveAIChatHistory();
      this._renderAIChat();
      this._refreshResearchQuota();
    } catch (e) {
      this._aiChatHistory.pop();
      const msg = e.status === 429
        ? (e.message || 'Weekly limit reached')
        : (e.message || 'AI request failed');
      this._aiChatHistory.push({ role: 'error', text: msg });
      this._saveAIChatHistory();
      this._renderAIChat();
      if (e.status === 429) this._refreshResearchQuota();
    } finally {
      btn.disabled = false;
      input.focus();
    }
  },

  _esc(s) {
    return String(s || '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
  },

  _applyTimerRestrictions() {
    const isPro = this.user && this.user.plan === 'premium';
    // Normal mode presets: show all, but Pro-locked ones get badge for free users
    document.querySelectorAll('#time-presets .time-preset[data-minutes]').forEach(btn => {
      const mins = parseInt(btn.dataset.minutes);
      btn.style.display = '';
      btn.classList.remove('pro-locked');
      // Remove old PRO indicators
      const oldBadge = btn.querySelector('.timer-pro-badge');
      if (oldBadge) oldBadge.remove();
      const freeMinutes = [30, 45, 60];
      if (!isPro && !freeMinutes.includes(mins)) {
        btn.classList.add('pro-locked');
        btn.style.position = 'relative';
        btn.style.opacity = '0.7';
        const badge = document.createElement('span');
        badge.className = 'timer-pro-badge';
        badge.style.cssText = 'position:absolute;top:-5px;right:-5px;font-size:7px;font-weight:700;background:var(--accent);color:#fff;padding:1px 3px;border-radius:4px;line-height:1.2';
        badge.textContent = 'PRO';
        btn.appendChild(badge);
      } else {
        btn.style.opacity = '';
      }
    });
    // Custom "+" button: show for all, badge for free
    const addBtn = document.getElementById('time-preset-add-btn');
    if (addBtn) {
      addBtn.style.display = '';
      const oldBadge = addBtn.querySelector('.timer-pro-badge');
      if (oldBadge) oldBadge.remove();
      if (!isPro) {
        addBtn.style.position = 'relative';
        addBtn.style.opacity = '0.7';
        const badge = document.createElement('span');
        badge.className = 'timer-pro-badge';
        badge.style.cssText = 'position:absolute;top:-5px;right:-5px;font-size:7px;font-weight:700;background:var(--accent);color:#fff;padding:1px 3px;border-radius:4px;line-height:1.2';
        badge.textContent = 'PRO';
        addBtn.appendChild(badge);
      } else {
        addBtn.style.opacity = '';
      }
    }
    // Danger mode presets: all visible
    document.querySelectorAll('#danger-time-presets .time-preset[data-minutes]').forEach(btn => {
      btn.style.display = '';
    });
    // Danger custom time: show for all, badge for free
    const dangerCustomBtn = document.getElementById('danger-custom-time-btn');
    if (dangerCustomBtn) {
      dangerCustomBtn.style.display = '';
      const oldBadge = dangerCustomBtn.querySelector('.timer-pro-badge');
      if (oldBadge) oldBadge.remove();
      if (!isPro) {
        dangerCustomBtn.style.position = 'relative';
        dangerCustomBtn.style.opacity = '0.7';
        const badge = document.createElement('span');
        badge.className = 'timer-pro-badge';
        badge.style.cssText = 'position:absolute;top:-5px;right:-5px;font-size:7px;font-weight:700;background:var(--accent);color:#fff;padding:1px 3px;border-radius:4px;line-height:1.2';
        badge.textContent = 'PRO';
        dangerCustomBtn.appendChild(badge);
      } else {
        dangerCustomBtn.style.opacity = '';
      }
    }
    // Death timer presets: 5s free (displayed), 7s/10s/+ Pro
    document.querySelectorAll('#death-timer-presets .time-preset[data-seconds]').forEach(btn => {
      const secs = parseInt(btn.dataset.seconds);
      const oldBadge = btn.querySelector('.timer-pro-badge');
      if (oldBadge) oldBadge.remove();
      btn.style.opacity = '';
      if (!isPro && secs !== 5) {
        btn.style.position = 'relative';
        btn.style.opacity = '0.7';
        const badge = document.createElement('span');
        badge.className = 'timer-pro-badge';
        badge.style.cssText = 'position:absolute;top:-5px;right:-5px;font-size:7px;font-weight:700;background:var(--accent);color:#fff;padding:1px 3px;border-radius:4px;line-height:1.2';
        badge.textContent = 'PRO';
        btn.appendChild(badge);
      }
    });
    const deathCustomBtn = document.getElementById('death-timer-custom-btn');
    if (deathCustomBtn) {
      const oldBadge = deathCustomBtn.querySelector('.timer-pro-badge');
      if (oldBadge) oldBadge.remove();
      deathCustomBtn.style.opacity = '';
      if (!isPro) {
        deathCustomBtn.style.position = 'relative';
        deathCustomBtn.style.opacity = '0.7';
        const badge = document.createElement('span');
        badge.className = 'timer-pro-badge';
        badge.style.cssText = 'position:absolute;top:-5px;right:-5px;font-size:7px;font-weight:700;background:var(--accent);color:#fff;padding:1px 3px;border-radius:4px;line-height:1.2';
        badge.textContent = 'PRO';
        deathCustomBtn.appendChild(badge);
      }
    }
    // Tab Timer presets: 10s free, everything else Pro
    document.querySelectorAll('#tab-timer-presets .time-preset[data-seconds]').forEach(btn => {
      const secs = parseInt(btn.dataset.seconds);
      const oldBadge = btn.querySelector('.timer-pro-badge');
      if (oldBadge) oldBadge.remove();
      btn.style.opacity = '';
      if (!isPro && secs !== 10) {
        btn.style.position = 'relative';
        btn.style.opacity = '0.7';
        const badge = document.createElement('span');
        badge.className = 'timer-pro-badge';
        badge.style.cssText = 'position:absolute;top:-5px;right:-5px;font-size:7px;font-weight:700;background:var(--accent);color:#fff;padding:1px 3px;border-radius:4px;line-height:1.2';
        badge.textContent = 'PRO';
        btn.appendChild(badge);
      }
    });
    const tabCustomBtn = document.getElementById('tab-timer-custom-btn');
    if (tabCustomBtn) {
      const oldBadge = tabCustomBtn.querySelector('.timer-pro-badge');
      if (oldBadge) oldBadge.remove();
      tabCustomBtn.style.opacity = '';
      if (!isPro) {
        tabCustomBtn.style.position = 'relative';
        tabCustomBtn.style.opacity = '0.7';
        const badge = document.createElement('span');
        badge.className = 'timer-pro-badge';
        badge.style.cssText = 'position:absolute;top:-5px;right:-5px;font-size:7px;font-weight:700;background:var(--accent);color:#fff;padding:1px 3px;border-radius:4px;line-height:1.2';
        badge.textContent = 'PRO';
        tabCustomBtn.appendChild(badge);
      }
    }
    // +1m / +5m add-time buttons: Pro only
    document.querySelectorAll('.editor-add-time-btn').forEach(btn => {
      if (btn.id === 'duel-add-time-btn') return;
      const oldBadge = btn.querySelector('.timer-pro-badge');
      if (oldBadge) oldBadge.remove();
      btn.style.opacity = '';
      if (!isPro) {
        btn.style.position = 'relative';
        btn.style.opacity = '0.7';
        const badge = document.createElement('span');
        badge.className = 'timer-pro-badge';
        badge.style.cssText = 'position:absolute;top:-5px;right:-5px;font-size:7px;font-weight:700;background:var(--accent);color:#fff;padding:1px 3px;border-radius:4px;line-height:1.2';
        badge.textContent = 'PRO';
        btn.appendChild(badge);
      }
    });
  },

  _sessionResetLabel(resetAt) {
    if (!resetAt) return '';
    return `Resets ${new Date(resetAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
  },

  _sessionStartLabel() {
    return this.sessionMode === 'duel' ? 'Find opponent' : 'Start writing';
  },

  _renderSessionQuota(quota) {
    const dashboardLabel = document.getElementById('dashboard-session-quota');
    if (dashboardLabel) dashboardLabel.textContent = !quota
      ? 'Checking today\'s sessions…'
      : quota.plan === 'premium' ? 'Pro · Unlimited sessions' : `Free · ${quota.remaining}/3 sessions left today`;
    const message = document.getElementById('session-quota-message');
    const reset = document.getElementById('session-quota-reset');
    const start = document.getElementById('modal-start');
    if (!message || !reset || !start) return;
    if (!quota) {
      message.textContent = 'Checking today\'s sessions…';
      reset.textContent = '';
      start.textContent = this._sessionStartLabel();
      return;
    }
    if (quota.plan === 'premium') {
      message.textContent = 'Pro · Unlimited sessions';
      reset.textContent = '';
    } else {
      message.textContent = quota.remaining === 0
        ? 'You have used all 3 free sessions today.'
        : `${quota.remaining} of 3 free sessions left today`;
      reset.textContent = this._sessionResetLabel(quota.resetAt);
    }
    start.textContent = quota.plan === 'free' && quota.remaining === 0 ? 'Start writing' : this._sessionStartLabel();
  },

  async refreshSessionQuota() {
    const requestId = this._sessionQuotaRequestId = (this._sessionQuotaRequestId || 0) + 1;
    this._sessionQuota = null;
    this._renderSessionQuota(null);
    try {
      const quota = await API.getSessionQuota();
      if (requestId !== this._sessionQuotaRequestId) return;
      this._sessionQuota = quota;
      this._renderSessionQuota(quota);
      if (quota.plan === 'free' && this.user?.plan === 'premium') {
        this.user = { ...this.user, plan: 'free' };
      }
      if (this._sessionQuotaTimer) clearTimeout(this._sessionQuotaTimer);
      if (quota.plan === 'free') {
        const untilReset = new Date(quota.resetAt).getTime() - Date.now();
        this._sessionQuotaTimer = setTimeout(() => this.refreshSessionQuota(), Math.max(1000, untilReset + 1000));
      }
    } catch {
      if (requestId !== this._sessionQuotaRequestId) return;
      this._sessionQuota = null;
      const dashboardLabel = document.getElementById('dashboard-session-quota');
      if (dashboardLabel) dashboardLabel.textContent = 'Session allowance unavailable';
      document.getElementById('session-quota-message').textContent = 'Session allowance unavailable';
      document.getElementById('session-quota-reset').textContent = '';
      document.getElementById('modal-start').textContent = this._sessionStartLabel();
    }
  },

  showSessionQuotaLimit(quota) {
    this._sessionQuotaRequestId = (this._sessionQuotaRequestId || 0) + 1;
    this._sessionQuota = quota;
    if (quota?.plan === 'free' && this.user?.plan === 'premium') {
      this.user = { ...this.user, plan: 'free' };
    }
    this._renderSessionQuota(quota);
    this.showDailyLimitModal(quota);
  },

  showDailyLimitModal(quota = this._sessionQuota) {
    this.closeSessionModal();
    const reset = document.getElementById('daily-limit-reset');
    reset.textContent = quota?.resetAt ? this._sessionResetLabel(quota.resetAt) : '';
    document.getElementById('daily-limit-stripe-price').textContent = `$${this._stripePricing['1m'].price}/month`;
    document.getElementById('daily-limit-click-price').textContent = `${this._formatSom(this._localPrice('1m'))}/month`;
    document.getElementById('daily-limit-modal').classList.add('active');
    document.getElementById('daily-limit-upgrade').focus();
  },

  closeDailyLimitModal() {
    document.getElementById('daily-limit-modal').classList.remove('active');
  },

  closeSessionModal() {
    document.getElementById('session-modal').classList.remove('active');
  },

  startSession() {
    if (this._sessionQuota?.plan === 'free' && this._sessionQuota.remaining === 0) {
      API.recordBlockedSessionAttempt().catch(error => console.error('Could not record blocked session attempt:', error));
      this.showDailyLimitModal();
      return;
    }
    if (!this.sessionMode) return;
    // Duel mode hands straight off to the real matchmaking flow: close the
    // picker, land on the Duels view, and immediately start searching with
    // the duration chosen in the picker — matching "another window opens
    // instantly starting a searching period, with its own Cancel button" —
    // reusing the real queue/join flow already built there instead of a
    // second, duplicate "searching" modal.
    if (this.sessionMode === 'duel') {
      const duelMinutes = this.sessionDuration || 10;
      this.closeSessionModal();
      this.switchView('duels');
      this._mmDuration = duelMinutes;
      document.querySelectorAll('.duel-mm-dur-btn').forEach(b => {
        b.classList.toggle('active', parseInt(b.dataset.duration) === duelMinutes);
      });
      this.matchmakingFind();
      return;
    }
    this.closeSessionModal();
    // No separate "name your document" step — matches the design, where the
    // title is just an inline editable field in the session header itself
    // (this also sidesteps the old modal's silent required-name validation).
    // Target word count is no longer set up front either — it's adjustable
    // mid-session from the session tools menu instead.
    this._pendingTopic = '';
    this._pendingTargetWords = 0;
    this._confirmDocName('Untitled');
  },

  async _confirmDocName(name) {
    if (this._startingSession) return;
    const titleInput = document.getElementById('editor-title');
    titleInput.value = (!name || name === 'Untitled') ? '' : name;
    titleInput.placeholder = 'Write a title...';
    // Danger threshold from death timer — always add +1s hidden buffer
    // User sees "5s" but internally gets 6s, "10s" becomes 11s, etc.
    let dangerThreshold = 6000;
    if (this.sessionMode === 'dangerous') {
      const threshInput = document.getElementById('danger-threshold-input');
      if (threshInput) dangerThreshold = (Math.max(2, Math.min(30, parseInt(threshInput.value) || 5)) + 1) * 1000;
    }
    let tabGracePeriod = 10;
    const graceInput = document.getElementById('tab-grace-input');
    if (graceInput) tabGracePeriod = Math.max(5, Math.min(300, parseInt(graceInput.value) || 10));
    const duration = this.sessionDuration;
    const mode = this.sessionMode;
    const user = this.user;
    const options = {
      topic: this._pendingTopic || '',
      targetWords: this._pendingTargetWords || 0,
      dangerThreshold,
      tabGracePeriod,
      dangerVariant: mode === 'dangerous' ? (this.sessionDangerVariant || 'classic') : null
    };
    this._startingSession = true;
    let releaseEditor;
    try {
      if (mode === 'normal') releaseEditor = await SessionTour.maybeShow(user, duration);
      if (this.user?.id === user?.id) await Editor.start(duration, mode, options);
    } finally {
      releaseEditor?.();
      this._startingSession = false;
    }
  },

  showSessionFailed(reason) {
    this._closeSessionPopovers?.();
    document.getElementById('sf-reason').textContent = reason;
    document.getElementById('session-failed').classList.add('active');
  },

  // ===== LEADERBOARD =====
  async loadOnlineCount() {
    try {
      const res = await fetch('/api/stats/public');
      const data = await res.json();
      const count = data.activeNow || 0;
      const el = document.getElementById('online-indicator');
      if (el && count > 0) {
        document.getElementById('online-count').textContent = count;
        document.getElementById('online-writer-text').textContent = count === 1 ? 'writer' : 'writers';
        el.style.display = 'inline-flex';
      } else if (el) {
        el.style.display = 'none';
      }
    } catch {}
  },

  // ───────── Dashboard announcements (admin-published) ─────────
  async loadAnnouncements() {
    const container = document.getElementById('dashboard-announcements');
    const row = container?.parentElement;
    if (!container) return;
    try {
      const res = await fetch('/api/announcements', {
        headers: { 'Authorization': `Bearer ${API.getToken()}` }
      });
      if (!res.ok) throw new Error('failed');
      const items = await res.json();
      if (!items || items.length === 0) {
        container.style.display = 'none';
        row?.classList.remove('has-announcements');
        return;
      }
      this._announcements = items;
      this._announcementIdx = 0;
      this._renderAnnouncementsCarousel();
      container.style.display = 'flex';
      row?.classList.add('has-announcements');
    } catch {
      container.style.display = 'none';
      row?.classList.remove('has-announcements');
    }
  },

  _renderAnnouncementsCarousel() {
    const container = document.getElementById('dashboard-announcements');
    if (!container || !this._announcements?.length) return;

    const items = this._announcements;
    // Compact card: title (BIG) + subtitle (short tease) + body preview
    // (truncated, fills remaining space). No image, no link button.
    // Whole card is clickable → opens expand modal for full content.
    const slides = items.map((a, i) => {
      const cat = a.category || 'update';
      const catLabel = { update: 'Update', news: 'News', feature: 'Feature', tip: 'Tip' }[cat] || 'Update';
      // Compact teaser: category + title only. Optional one-line subtitle if explicitly set.
      // Click anywhere on the card to open the full announcement modal.
      const subtitle = a.subtitle || '';
      return `
        <div class="ann-slide${i === this._announcementIdx ? ' active' : ''}" data-idx="${i}" role="button" tabindex="0" aria-label="Open announcement: ${this.escapeHtml(a.title)}">
          <div class="ann-content">
            <div class="ann-cat-row">
              <span class="ann-cat-tag ann-cat-${cat}">${catLabel}</span>
              ${a.pinned ? '<span class="ann-pinned" title="Pinned">📌</span>' : ''}
              <span class="ann-expand-hint">Tap to read →</span>
            </div>
            <div class="ann-title"><span>${this.escapeHtml(a.title)}</span></div>
            ${subtitle ? `<div class="ann-subtitle">${this.escapeHtml(subtitle)}</div>` : ''}
          </div>
        </div>`;
    }).join('');

    const dots = items.length > 1
      ? items.map((_, i) => `<button class="ann-dot${i === this._announcementIdx ? ' active' : ''}" data-dot-idx="${i}" aria-label="Go to slide ${i+1}"></button>`).join('')
      : '';

    const showControls = items.length > 1;
    container.innerHTML = `
      ${slides}
      ${showControls ? `
        <div class="ann-controls">
          <button class="ann-arrow ann-prev" ${this._announcementIdx === 0 ? 'disabled' : ''} aria-label="Previous">‹</button>
          <div class="ann-dots">${dots}</div>
          <button class="ann-arrow ann-next" ${this._announcementIdx === items.length - 1 ? 'disabled' : ''} aria-label="Next">›</button>
        </div>` : ''}
    `;

    // Whole-card click → open modal. Stop propagation on control buttons so they don't trigger the card click.
    container.querySelectorAll('.ann-slide').forEach(slide => {
      slide.addEventListener('click', () => {
        const idx = parseInt(slide.dataset.idx, 10);
        this.openAnnouncementModal(items[idx]);
      });
      slide.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          const idx = parseInt(slide.dataset.idx, 10);
          this.openAnnouncementModal(items[idx]);
        }
      });
    });
    container.querySelector('.ann-prev')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this._announcementIdx > 0) { this._announcementIdx--; this._renderAnnouncementsCarousel(); }
    });
    container.querySelector('.ann-next')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this._announcementIdx < items.length - 1) { this._announcementIdx++; this._renderAnnouncementsCarousel(); }
    });
    container.querySelectorAll('.ann-dot').forEach(d => {
      d.addEventListener('click', (e) => {
        e.stopPropagation();
        this._announcementIdx = parseInt(d.dataset.dotIdx, 10);
        this._renderAnnouncementsCarousel();
      });
    });
  },

  openAnnouncementModal(a) {
    if (!a) return;
    const overlay = document.getElementById('ann-modal-overlay');
    const modal = document.getElementById('ann-modal');
    const imageWrap = document.getElementById('ann-modal-image-wrap');
    const content = document.getElementById('ann-modal-content');
    if (!overlay || !modal) return;

    this._currentAnnouncement = a;
    const cat = a.category || 'update';
    const catLabel = { update: 'Update', news: 'News', feature: 'Feature', tip: 'Tip' }[cat] || 'Update';

    imageWrap.innerHTML = a.imageUrl
      ? `<img class="ann-modal-image" src="${this.escapeHtml(a.imageUrl)}" alt="">`
      : '';
    content.innerHTML = `
      <div class="ann-cat-row" style="margin-bottom:6px">
        <span class="ann-cat-tag ann-cat-${cat}">${catLabel}</span>
        ${a.pinned ? '<span class="ann-pinned" title="Pinned">📌</span>' : ''}
      </div>
      <div class="ann-modal-title">${this.escapeHtml(a.title)}</div>
      ${a.subtitle ? `<div class="ann-modal-subtitle">${this.escapeHtml(a.subtitle)}</div>` : ''}
      <div class="ann-modal-text">${this.escapeHtml(a.body || '')}</div>
      <div class="ann-modal-actions">
        <button class="ann-like-btn" id="ann-like-btn" type="button" aria-pressed="false">
          <svg class="ann-like-heart" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/>
          </svg>
          <span id="ann-like-count">—</span>
        </button>
        ${a.linkUrl ? `<a class="ann-modal-link" href="${this.escapeHtml(a.linkUrl)}" target="_blank" rel="noopener" style="margin-top:0">${this.escapeHtml(a.linkLabel || 'Read more')} →</a>` : ''}
      </div>
    `;

    // Wire like button
    const likeBtn = document.getElementById('ann-like-btn');
    if (likeBtn) {
      likeBtn.addEventListener('click', () => this._toggleAnnouncementLike(a.id));
    }
    this._loadAnnouncementLikeState(a.id);
    this._recordAnnouncementView(a.id);

    // Animate in: display first, then add active class on next frame
    overlay.classList.add('visible');
    modal.classList.add('visible');
    requestAnimationFrame(() => {
      overlay.classList.add('active');
      modal.classList.add('active');
    });
    document.body.style.overflow = 'hidden';

    // Esc closes (one global listener)
    if (!this._annModalEscBound) {
      this._annModalEscBound = true;
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && document.getElementById('ann-modal')?.classList.contains('active')) {
          this.closeAnnouncementModal();
        }
      });
    }
  },

  closeAnnouncementModal() {
    const overlay = document.getElementById('ann-modal-overlay');
    const modal = document.getElementById('ann-modal');
    overlay?.classList.remove('active');
    modal?.classList.remove('active');
    document.body.style.overflow = '';
    // After transition completes, hide entirely so it doesn't catch clicks
    clearTimeout(this._annModalCloseTimer);
    this._annModalCloseTimer = setTimeout(() => {
      overlay?.classList.remove('visible');
      modal?.classList.remove('visible');
    }, 260);
  },

  async _recordAnnouncementView(id) {
    try {
      await fetch('/api/announcements/' + encodeURIComponent(id) + '/view', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${API.getToken()}` }
      });
    } catch {}
  },

  async _loadAnnouncementLikeState(id) {
    try {
      const res = await fetch('/api/announcements/' + encodeURIComponent(id) + '/like', {
        headers: { 'Authorization': `Bearer ${API.getToken()}` }
      });
      if (!res.ok) return;
      const data = await res.json();
      this._renderAnnouncementLike(data.liked, data.count);
    } catch {}
  },

  async _toggleAnnouncementLike(id) {
    const btn = document.getElementById('ann-like-btn');
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    try {
      const res = await fetch('/api/announcements/' + encodeURIComponent(id) + '/like', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${API.getToken()}` }
      });
      if (!res.ok) throw new Error('failed');
      const data = await res.json();
      this._renderAnnouncementLike(data.liked, data.count);
    } catch {} finally {
      btn.disabled = false;
    }
  },

  _renderAnnouncementLike(liked, count) {
    const btn = document.getElementById('ann-like-btn');
    const heart = btn?.querySelector('.ann-like-heart');
    const countEl = document.getElementById('ann-like-count');
    if (!btn || !heart || !countEl) return;
    btn.classList.toggle('liked', !!liked);
    btn.setAttribute('aria-pressed', String(!!liked));
    // Toggle SVG fill: outlined when not liked, filled (currentColor) when liked.
    heart.setAttribute('fill', liked ? 'currentColor' : 'none');
    countEl.textContent = count.toLocaleString();
  },

  async toggleDashboardNotifications(e, refresh = false) {
    e?.preventDefault?.();
    e?.stopPropagation?.();
    const btn = document.getElementById('dashboard-notif-btn');
    if (!btn) return;
    const dropdown = this._ensureDashboardNotifDropdown();
    if (dropdown.classList.contains('active') && !refresh) {
      this.closeDashboardNotifications();
      return;
    }

    const rect = btn.getBoundingClientRect();
    dropdown.style.top = `${Math.round(rect.bottom + 10)}px`;
    dropdown.style.right = `${Math.max(12, Math.round(window.innerWidth - rect.right))}px`;
    const request = this._dashboardNotifRequest = (this._dashboardNotifRequest || 0) + 1;
    if (!refresh) dropdown.innerHTML = '<div class="dashboard-notif-loading">Loading notifications...</div>';
    dropdown.inert = false;
    dropdown.classList.add('active');
    btn.setAttribute('aria-expanded', 'true');

    try {
      const [annRes, notifRes] = await Promise.allSettled([
        fetch('/api/announcements', {
          headers: { 'Authorization': `Bearer ${API.getToken()}` }
        }),
        API.getNotifications()
      ]);
      let announcements = [];
      let notifications = [];
      if (annRes.status === 'fulfilled' && annRes.value.ok) announcements = await annRes.value.json();
      if (notifRes.status === 'fulfilled' && Array.isArray(notifRes.value)) notifications = notifRes.value;
      if (request !== this._dashboardNotifRequest || !dropdown.classList.contains('active')) return;
      const items = this._mergeDashboardNotifications(announcements, notifications);
      clearTimeout(this._dashboardNotifExpiryTimer);
      const expires = NotificationPolicy.nextExpiry(items);
      if (expires) this._dashboardNotifExpiryTimer = setTimeout(() => this.toggleDashboardNotifications(undefined, true), Math.max(10, expires - Date.now() + 1));
      dropdown.innerHTML = this._renderDashboardNotifDropdown(items);
      this._syncDashboardNotifButton(items.filter(item => !item.read).length);
      dropdown.querySelectorAll('[data-dashboard-ann-id]').forEach(row => {
        row.addEventListener('click', () => {
          const item = announcements.find(a => a.id === row.dataset.dashboardAnnId);
          if (item) {
            this.closeDashboardNotifications();
            this.openAnnouncementModal(item);
          }
        });
      });
      dropdown.querySelectorAll('[data-dashboard-notif-id]').forEach(row => {
        row.addEventListener('click', async () => {
          const item = notifications.find(n => n.id === row.dataset.dashboardNotifId);
          if (!item) return;
          if (!item.read) {
            try { await API.markNotifsRead([item.id]); } catch {}
            item.read = true;
            row.classList.remove('unread');
            row.querySelector('.dashboard-notif-dot')?.remove();
            const unreadCount = notifications.filter(n => !n.read).length;
            this._syncDashboardNotifButton(unreadCount);
            const countEl = dropdown.querySelector('[data-dashboard-unread-count]');
            if (countEl) countEl.textContent = `${unreadCount} unread`;
            this.updateNotifBadge?.();
          }
          if (item.storyId) {
            this.closeDashboardNotifications();
            this.switchView('stories');
            await this.selectStory(item.storyId);
          }
        });
      });
    } catch {
      if (request !== this._dashboardNotifRequest) return;
      dropdown.innerHTML = '<div class="dashboard-notif-empty">Couldn’t load notifications.</div>';
    }
  },

  _ensureDashboardNotifDropdown() {
    let dropdown = document.getElementById('dashboard-notif-dropdown');
    if (dropdown) return dropdown;
    dropdown = document.createElement('div');
    dropdown.id = 'dashboard-notif-dropdown';
    dropdown.className = 'dashboard-notif-dropdown';
    dropdown.inert = true;
    dropdown.setAttribute('aria-label', 'Notifications');
    document.getElementById('dashboard-notif-btn')?.setAttribute('aria-expanded', 'false');
    dropdown.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.stopPropagation(); this.closeDashboardNotifications(); document.getElementById('dashboard-notif-btn')?.focus(); }
    });
    document.body.appendChild(dropdown);
    dropdown.addEventListener('click', e => e.stopPropagation());
    if (!this._dashboardNotifOutsideBound) {
      this._dashboardNotifOutsideBound = true;
      document.addEventListener('click', e => {
        if (!e.target.closest('#dashboard-notif-dropdown') && !e.target.closest('#dashboard-notif-btn')) {
          this.closeDashboardNotifications();
        }
      });
      document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && dropdown.classList.contains('active')) {
          this.closeDashboardNotifications(); document.getElementById('dashboard-notif-btn')?.focus();
        }
      });
      window.addEventListener('resize', () => this.closeDashboardNotifications());
      window.addEventListener('scroll', event => {
        // The notification list scrolls inside the popover. Only page scrolling
        // should dismiss it.
        if (event.target instanceof Node && dropdown.contains(event.target)) return;
        this.closeDashboardNotifications();
      }, true);
    }
    return dropdown;
  },

  closeDashboardNotifications() {
    this._dashboardNotifRequest = (this._dashboardNotifRequest || 0) + 1;
    clearTimeout(this._dashboardNotifExpiryTimer);
    const dropdown = document.getElementById('dashboard-notif-dropdown');
    dropdown?.classList.remove('active');
    if (dropdown) dropdown.inert = true;
    document.getElementById('dashboard-notif-btn')?.setAttribute('aria-expanded', 'false');
  },

  _syncDashboardNotifButton(unreadCount = 0) {
    const btn = document.getElementById('dashboard-notif-btn');
    if (!btn) return;
    btn.classList.toggle('has-unread', unreadCount > 0);
    btn.setAttribute('data-unread-count', String(unreadCount));
  },

  _mergeDashboardNotifications(announcements = [], notifications = []) {
    const annItems = (announcements || []).map(a => ({
      kind: 'announcement',
      id: a.id,
      title: a.title || 'Announcement',
      text: a.subtitle || (a.body || '').replace(/\s+/g, ' ').slice(0, 90),
      category: a.category || 'update',
      createdAt: a.createdAt,
      read: true
    }));
    const notifItems = (notifications || []).map(n => ({
      kind: 'notification',
      id: n.id,
      type: n.type || 'notification',
      title: this._dashboardNotificationTitle(n),
      text: this._dashboardNotificationText(n),
      createdAt: n.createdAt,
      read: !!n.read,
      storyId: n.storyId || '',
      fromUserId: n.fromUserId || ''
    }));
    return NotificationPolicy.filter([...notifItems, ...annItems])
      .sort((a, b) => {
        if ((a.read ? 1 : 0) !== (b.read ? 1 : 0)) return (a.read ? 1 : 0) - (b.read ? 1 : 0);
        return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
      })
      .slice(0, 60);
  },

  _dashboardNotificationTitle(n) {
    if (n.type === 'new_follower') return 'New follower';
    if (n.type === 'story_comment') return 'New comment';
    if (n.type === 'comment_reply') return 'Comment reply';
    return 'Notification';
  },

  _dashboardNotificationText(n) {
    const who = n.fromUserName || 'Someone';
    if (n.type === 'new_follower') return `${who} started following you`;
    if (n.type === 'story_comment') return `${who} commented on ${n.storyTitle || 'your story'}`;
    if (n.type === 'comment_reply') return `${who} replied on ${n.storyTitle || 'your story'}`;
    return n.text || 'New notification';
  },

  _dashboardNotificationIconHtml(item) {
    if (item.type === 'new_follower') {
      return `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 21a8 8 0 0 0-16 0"/><circle cx="12" cy="7" r="4"/></svg>`;
    }
    const label = item.kind === 'announcement' ? '!' : item.type === 'comment_reply' ? 'R' : item.type === 'story_comment' ? 'C' : 'N';
    return this.escapeHtml(label);
  },

  _renderDashboardNotifDropdown(items) {
    if (!items || items.length === 0) {
      return `<div class="dashboard-notif-head"><strong>Notifications</strong><span data-dashboard-unread-count>0 unread</span></div><div class="dashboard-notif-empty">No notifications.</div>`;
    }
    const fmtDate = iso => iso ? this._timeAgo(iso) : '';
    const unreadCount = items.filter(item => !item.read).length;
    const rows = items.map(item => {
      const isAnn = item.kind === 'announcement';
      const attrs = isAnn
        ? `data-dashboard-ann-id="${this.escapeHtml(item.id)}"`
        : `data-dashboard-notif-id="${this.escapeHtml(item.id)}"`;
      const cat = item.category || 'update';
      const label = isAnn ? ({ update: 'Update', news: 'News', feature: 'Feature', tip: 'Tip' }[cat] || 'Update') : 'Social';
      return `<button type="button" class="dashboard-notif-row ${item.read ? '' : 'unread'} ${isAnn ? 'announcement' : 'social'}" ${attrs}>
        <span class="dashboard-notif-icon ${isAnn ? 'announcement' : 'social'}">${this._dashboardNotificationIconHtml(item)}</span>
        <span class="dashboard-notif-title">${this.escapeHtml(item.title)}</span>
        <span class="dashboard-notif-date">${fmtDate(item.createdAt)}</span>
        <span class="dashboard-notif-subtitle">${this.escapeHtml(item.text || '')}</span>
        ${item.read ? '' : '<span class="dashboard-notif-dot"></span>'}
        ${isAnn ? '<span class="dashboard-notif-arrow" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg></span>' : ''}
        <span class="dashboard-notif-kind">${this.escapeHtml(label)}</span>
      </button>`;
    }).join('');
    return `<div class="dashboard-notif-head"><strong>Notifications</strong><span data-dashboard-unread-count>${unreadCount} unread</span></div><div class="dashboard-notif-list">${rows}</div>`;
  },

  async openNotificationHistory() {
    // Reuse the existing help-popup overlay for consistency
    const popup = document.getElementById('help-popup');
    const overlay = document.getElementById('help-popup-overlay');
    const body = document.getElementById('help-popup-body');
    if (!popup || !body) return;

    body.innerHTML = '<p style="text-align:center;color:var(--text-muted);padding:30px 0">Loading…</p>';
    overlay.classList.add('active');
    popup.classList.add('active');

    try {
      const res = await fetch('/api/announcements?archive=1', {
        headers: { 'Authorization': `Bearer ${API.getToken()}` }
      });
      if (!res.ok) throw new Error('failed');
      const items = await res.json();
      body.innerHTML = this._renderNotificationHistory(items);

      // Wire each entry to open the announcement modal
      body.querySelectorAll('.notif-history-entry').forEach(el => {
        el.addEventListener('click', () => {
          const id = el.dataset.id;
          const item = items.find(x => x.id === id);
          if (item) this.openAnnouncementModal(item);
        });
      });
    } catch {
      body.innerHTML = '<p style="text-align:center;color:var(--danger);padding:30px 0">Failed to load history</p>';
    }
  },

  _renderNotificationHistory(items) {
    if (!items || items.length === 0) {
      return '<h2 style="font-size:18px;margin-bottom:16px">Announcements</h2><p style="color:var(--text-muted);padding:30px 0;text-align:center">No announcements yet.</p>';
    }
    const fmtDate = (iso) => iso ? this.formatDateFull(iso) : '';
    const rows = items.map(a => {
      const cat = a.category || 'update';
      const catLabel = { update: 'Update', news: 'News', feature: 'Feature', tip: 'Tip' }[cat] || 'Update';
      const subtitle = a.subtitle || (a.body || '').slice(0, 100) + ((a.body || '').length > 100 ? '…' : '');
      const inactive = a.active === false ? ' style="opacity:0.55"' : '';
      return `<div class="notif-history-entry" data-id="${this.escapeHtml(a.id)}"${inactive} role="button" tabindex="0" style="padding:14px 0;border-bottom:1px solid var(--border);cursor:pointer;display:flex;justify-content:space-between;gap:12px;align-items:flex-start">
        <div style="flex:1;min-width:0">
          <div style="display:flex;align-items:center;gap:6px;margin-bottom:4px">
            <span class="ann-cat-tag ann-cat-${cat}">${catLabel}</span>
            ${a.pinned ? '<span class="ann-pinned" title="Pinned">📌</span>' : ''}
            ${a.active === false ? '<span style="font-size:10px;color:var(--text-muted)">archived</span>' : ''}
          </div>
          <div style="font-weight:600;font-size:14px;color:var(--text-primary);margin-bottom:3px">${this.escapeHtml(a.title)}</div>
          <div style="font-size:12px;color:var(--text-muted);line-height:1.4">${this.escapeHtml(subtitle)}</div>
        </div>
        <div style="font-size:11px;color:var(--text-muted);flex-shrink:0;text-align:right">${fmtDate(a.createdAt)}</div>
      </div>`;
    }).join('');
    return `<h2 style="font-size:18px;margin-bottom:6px">Announcements</h2>
      <p style="font-size:12px;color:var(--text-muted);margin-bottom:14px">Every announcement we've published. Tap one to see the full content.</p>
      ${rows}`;
  },

  _lbData: null,
  _lbTab: 'overall',

  async loadLeaderboard() {
    const rowsEl = document.getElementById('leaderboard-rows');

    // Wire up tab buttons once
    if (!this._lbTabsWired) {
      this._lbTabsWired = true;
      document.querySelectorAll('.lb-tab').forEach(btn => {
        btn.addEventListener('click', () => {
          this._lbTab = btn.dataset.lbTab;
          this._lbPage = 1;
          document.querySelectorAll('.lb-tab').forEach(b => b.classList.remove('active'));
          btn.classList.add('active');
          this._fetchLeaderboardPage();
        });
      });
    }

    this._lbPage = 1;
    await this._fetchLeaderboardPage();
  },

  async _fetchLeaderboardPage() {
    const rowsEl = document.getElementById('leaderboard-rows');
    try {
      rowsEl.innerHTML = '<div class="lb-row-empty">Loading leaderboard...</div>';
      this._lbData = await API.getLeaderboard({
        tab: this._lbTab || 'overall',
        page: this._lbPage || 1,
        limit: 10
      });
      this._renderLeaderboard(this._lbData);
    } catch {
      rowsEl.innerHTML = '<div class="lb-row-empty">Failed to load leaderboard</div>';
    }
  },

  // Overall compares each writer's public stats; focused tabs show one metric.
  // Pagination and the signed-in user's ranks are supplied by the API.
  _renderLeaderboard(payload) {
    const rowsEl = document.getElementById('leaderboard-rows');
    const isTime = this._lbTab === 'time';
    const isReferrals = this._lbTab === 'referrals';
    const isStreaks = this._lbTab === 'streaks';
    const isOverall = !isTime && !isReferrals && !isStreaks;

    const lbView = document.getElementById('view-leaderboard');
    if (lbView) {
      lbView.classList.toggle('lb-tab-time', isTime);
      lbView.classList.toggle('lb-tab-streaks', isStreaks);
      lbView.classList.toggle('lb-tab-referrals', isReferrals);
      lbView.classList.toggle('lb-tab-overall', isOverall);
    }

    const metricLabel = isReferrals ? 'Referrals' : isTime ? 'Time' : isStreaks ? 'Streak' : 'XP';
    const kickerBy = isReferrals ? 'referrals' : isTime ? 'time written' : isStreaks ? 'streak' : 'XP';
    const metricLabelEl = document.getElementById('lb-metric-label');
    if (metricLabelEl) metricLabelEl.textContent = metricLabel;
    const kickerEl = document.getElementById('lb-kicker');
    if (kickerEl) kickerEl.textContent = `All users · by ${kickerBy}`;

    const PER_PAGE = 10;
    const data = payload.entries || [];
    const total = payload.total || 0;
    const totalPages = payload.totalPages || Math.max(1, Math.ceil(total / PER_PAGE));
    this._lbPage = payload.page || this._lbPage || 1;
    if (this._lbPage > totalPages) this._lbPage = totalPages;
    const pageOffset = (this._lbPage - 1) * PER_PAGE;

    const rangeEl = document.getElementById('lb-range');
    if (rangeEl) rangeEl.textContent = total ? `Ranks ${pageOffset + 1}–${Math.min(total, pageOffset + PER_PAGE)} of ${total}` : '';

    const pagerEl = document.getElementById('lb-pagination');
    if (pagerEl) {
      if (totalPages > 1) {
        const PAGE_WINDOW = 10;
        const windowStart = Math.floor((this._lbPage - 1) / PAGE_WINDOW) * PAGE_WINDOW + 1;
        const windowEnd = Math.min(totalPages, windowStart + PAGE_WINDOW - 1);
        const pages = [
          `<button class="lb-page-btn lb-page-arrow lb-page-prev" data-lb-step="-1" ${this._lbPage <= 1 ? 'disabled' : ''} aria-label="Previous page">‹</button>`
        ];
        for (let i = windowStart; i <= windowEnd; i++) {
          pages.push(`<button class="lb-page-btn${i === this._lbPage ? ' active' : ''}" data-lb-page="${i}">${i}</button>`);
        }
        pages.push(`<button class="lb-page-btn lb-page-arrow lb-page-next" data-lb-step="1" ${this._lbPage >= totalPages ? 'disabled' : ''} aria-label="Next page">›</button>`);
        pagerEl.style.display = '';
        pagerEl.innerHTML = pages.join('');
        pagerEl.querySelectorAll('[data-lb-page]').forEach(btn => {
          btn.onclick = () => { this._lbPage = parseInt(btn.dataset.lbPage, 10); this._fetchLeaderboardPage(); };
        });
        pagerEl.querySelectorAll('[data-lb-step]').forEach(btn => {
          btn.onclick = () => {
            this._lbPage = Math.max(1, Math.min(totalPages, this._lbPage + parseInt(btn.dataset.lbStep, 10)));
            this._fetchLeaderboardPage();
          };
        });
      } else {
        pagerEl.style.display = 'none';
        pagerEl.innerHTML = '';
      }
    }

    const metricValue = (entry) => isReferrals
      ? (entry.referralCount || 0).toLocaleString()
      : isTime
        ? this._formatWritingTime(entry.minutesWritten)
        : isStreaks
          ? `${entry.streak || 0} day${entry.streak === 1 ? '' : 's'}`
          : (entry.xp || 0).toLocaleString();

    const head = document.querySelector('#leaderboard-container .lb-board-head');
    head.innerHTML = `<span>Rank</span><span>Writer</span><span class="lb-board-metric-th" id="lb-metric-label">${metricLabel}</span>${isOverall ? '<span>Time spent</span><span>Words</span><span>Streak</span><span>Referrals</span><span>Joined</span>' : ''}`;
    rowsEl.innerHTML = data.map((entry, i) => {
      const absRank = (entry.rank || (pageOffset + i + 1)) - 1;
      const isTop3 = absRank < 3;
      const rankLabel = `<span class="lb-rank-emblem"${isTop3 ? ' data-podium="' + (absRank + 1) + '" role="img" aria-label="Rank ' + (absRank + 1) + '"' : ''}>${isTop3 ? ['🥇', '🥈', '🥉'][absRank] : absRank + 1}</span>`;
      const isMe = this.user && (entry.id === this.user.id || entry.name === this.user.name);
      const nameCell = entry.username
        ? this.profileLink(entry.username, this.escapeHtml(entry.name), 'lb-name-link')
        : this.escapeHtml(entry.name);
      return `
        <div class="lb-row${isMe ? ' lb-row-me' : ''}">
          <div class="lb-row-rank${isTop3 ? ' lb-row-rank-medal' : ''}">${rankLabel}</div>
          <div class="lb-row-writer">
            <div class="lb-row-avatar">${entry.name.charAt(0).toUpperCase()}</div>
            <div class="lb-row-writer-info">
              <div class="lb-row-name">${nameCell}${entry.plan === 'premium' ? ' <span class="lb-pro-badge">PRO</span>' : ''}${isMe ? ' <span class="lb-you">YOU</span>' : ''}</div>
              <div class="lb-row-level">Level ${this.calcXPLevel(entry.xp || 0).level}</div>
            </div>
          </div>
          <div class="lb-row-metric">${metricValue(entry)}</div>
          ${isOverall ? `<div class="lb-extra">${this._formatWritingTime(entry.minutesWritten)}</div><div class="lb-extra">${(entry.totalWords || 0).toLocaleString()}</div><div class="lb-extra">${entry.streak || 0} days</div><div class="lb-extra">${entry.referralCount || 0}</div><div class="lb-extra">${entry.createdAt ? new Date(entry.createdAt).toLocaleDateString('en-US', { month: 'short', year: 'numeric' }) : '—'}</div>` : ''}
        </div>`;
    }).join('');

    if (!data.length) {
      rowsEl.innerHTML = '<div class="lb-row-empty">No writers yet. Be the first!</div>';
    }

    // Rail: your place across all four categories, supplied by the API.
    const summary = payload.summary || {};
    const overall = summary.overall || null;
    const rankEl = document.getElementById('lb-your-rank');
    const ofEl = document.getElementById('lb-your-of');
    const noteEl = document.getElementById('lb-your-note');
    if (rankEl) rankEl.textContent = overall?.rank ? `#${overall.rank}` : '—';
    if (ofEl) ofEl.textContent = overall?.rank ? `of ${(overall.total || total).toLocaleString()}` : '';
    if (noteEl) {
      const field = Math.max(1, overall?.total || total || 0);
      const pct = overall?.rank ? Math.max(1, Math.ceil(overall.rank / field * 100)) : null;
      noteEl.textContent = !overall?.rank ? 'Complete a session to get ranked.'
        : field < 10 ? `${field} writer${field === 1 ? '' : 's'} ranked so far`
        : pct <= 50 ? `Top ${pct}% of writers` : `Ahead of ${100 - pct}% of writers`;
    }

    const breakdownRow = (label, item, fmt) => `<div class="lb-rail-row"><span>${label}</span><span class="lb-rail-row-value">${item?.rank ? '#' + item.rank + ' · ' + fmt(item) : '—'}</span></div>`;
    const breakdownEl = document.getElementById('lb-rail-breakdown');
    if (breakdownEl) {
      breakdownEl.innerHTML = [
        breakdownRow('Overall', summary.overall, e => (e.xp || 0).toLocaleString() + ' XP'),
        breakdownRow('Streak', summary.streaks, e => (e.streak || 0) + ' days'),
        breakdownRow('Time spent', summary.time, e => this._formatWritingTime(e.minutesWritten)),
        breakdownRow('Referrals', summary.referrals, e => (e.referralCount || 0).toLocaleString())
      ].join('');
    }
  },

  _lbPlaceNote(idx) {
    if (idx === 0) return "You're #1 — stay ahead of the pack.";
    if (idx < 10) return "You're in the top ten.";
    return `${idx} writer${idx === 1 ? '' : 's'} ahead of you.`;
  },

  _formatWritingTime(minutes) {
    if (!minutes) return '0m';
    if (minutes >= 60) {
      const h = Math.floor(minutes / 60);
      const m = Math.round(minutes % 60);
      return m > 0 ? `${h}h ${m}m` : `${h}h`;
    }
    return `${Math.round(minutes)}m`;
  },

  // ===== PASSWORD CHANGE =====
  async changePassword() {
    const currentPassword = document.getElementById('current-password').value;
    const newPassword = document.getElementById('new-password').value;
    const confirmPassword = document.getElementById('confirm-password').value;
    const errorEl = document.getElementById('password-error');
    const successEl = document.getElementById('password-success');
    errorEl.className = 'auth-error';
    successEl.className = 'auth-error';
    successEl.style.color = 'var(--success)';

    if (!currentPassword || !newPassword || !confirmPassword) {
      errorEl.textContent = 'All password fields are required';
      errorEl.classList.add('visible');
      return;
    }

    if (newPassword !== confirmPassword) {
      errorEl.textContent = 'New passwords do not match';
      errorEl.classList.add('visible');
      return;
    }

    if (newPassword.length < 6) {
      errorEl.textContent = 'New password must be at least 6 characters';
      errorEl.classList.add('visible');
      return;
    }

    try {
      await API.changePassword(currentPassword, newPassword, confirmPassword);
      document.getElementById('current-password').value = '';
      document.getElementById('new-password').value = '';
      document.getElementById('confirm-password').value = '';
      successEl.textContent = 'Password updated successfully!';
      successEl.classList.add('visible');
      setTimeout(() => { successEl.className = 'auth-error'; }, 3000);
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.classList.add('visible');
    }
  },

  _openDeleteModal() {
    const modal = document.getElementById('delete-account-modal');
    const isGoogleUser = this.user && this.user.googleId;
    document.getElementById('delete-account-password-field').style.display = isGoogleUser ? 'none' : '';
    document.getElementById('delete-account-confirm-field').style.display = isGoogleUser ? '' : 'none';
    document.getElementById('delete-account-password').value = '';
    document.getElementById('delete-account-confirm-text').value = '';
    document.getElementById('delete-account-error').textContent = '';
    document.getElementById('delete-account-error').className = 'auth-error';
    modal.style.display = 'flex';
  },

  _closeDeleteModal() {
    document.getElementById('delete-account-modal').style.display = 'none';
  },

  async _submitDeleteAccount() {
    const errorEl = document.getElementById('delete-account-error');
    const submitBtn = document.getElementById('delete-account-submit-btn');
    const isGoogleUser = this.user && this.user.googleId;

    let body = {};
    if (isGoogleUser) {
      const text = document.getElementById('delete-account-confirm-text').value.trim();
      if (text.toUpperCase() !== 'DELETE') {
        errorEl.textContent = 'Please type DELETE to confirm.';
        errorEl.classList.add('visible');
        return;
      }
      body = { confirmation: text };
    } else {
      const pw = document.getElementById('delete-account-password').value;
      if (!pw) {
        errorEl.textContent = 'Password is required.';
        errorEl.classList.add('visible');
        return;
      }
      body = { password: pw };
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Deleting...';
    errorEl.className = 'auth-error';

    try {
      await API.deleteAccount(body);
      // Wipe local state and redirect to landing
      localStorage.clear();
      window.location.href = '/';
    } catch (err) {
      errorEl.textContent = err.message || 'Failed to delete account.';
      errorEl.classList.add('visible');
      submitBtn.disabled = false;
      submitBtn.textContent = 'Delete Forever';
    }
  },

  async openDuelModal(preselectedId) {
    document.getElementById('duel-modal').classList.add('active');
    const select = document.getElementById('duel-friend-select');
    select.innerHTML = '<option value="">Loading friends...</option>';
    // Always fetch fresh friends list. The endpoint returns
    // { friends: [...], total, page, limit } — extract the array.
    try {
      const resp = await API.getFriends(1, 'added', 100);
      this.friends = Array.isArray(resp) ? resp : (resp?.friends || []);
    } catch {}
    select.innerHTML = (this.friends || []).length === 0
      ? '<option value="">No friends yet — add some first</option>'
      : '<option value="">Choose a friend...</option>';
    (this.friends || []).forEach(f => {
      select.innerHTML += `<option value="${f.id}">${this.escapeHtml(f.name)}</option>`;
    });
    if (preselectedId) {
      select.value = preselectedId;
      select.disabled = true;
    } else {
      select.disabled = false;
    }
  },

  closeDuelModal() {
    document.getElementById('duel-modal').classList.remove('active');
    document.getElementById('duel-friend-select').disabled = false;
  },

  // ───── Matchmaking ─────
  _mmDuration: 10,
  _mmInQueue: false,
  _mmHeartbeatInterval: null,
  _mmJoinedAt: null,
  _mmLobbyBuckets: [],

  async refreshDuelLobbyPulse() {
    if (!API.getToken || !API.getToken()) return;
    try {
      const res = await fetch('/api/duels/queue/lobby', {
        headers: { 'Authorization': `Bearer ${API.getToken()}` }
      });
      if (!res.ok) return;
      const data = await res.json();
      this._mmLobbyBuckets = data.buckets || [];
      // Subtract 1 if I'm in queue myself — only show count for OTHERS waiting
      const others = Math.max(0, (data.waitingCount || 0) - (this._mmInQueue ? 1 : 0));
      // Sidebar Duels nav indicator: green chip with count
      const pulse = document.getElementById('duels-lobby-pulse');
      if (pulse) {
        if (others > 0) {
          pulse.style.display = 'inline-flex';
          pulse.textContent = String(others);
        } else {
          pulse.style.display = 'none';
        }
      }
      // In-page lobby chip (header of matchmaking section)
      const chip = document.getElementById('duel-mm-pulse');
      const chipCount = document.getElementById('duel-mm-pulse-count');
      const lobbyText = document.getElementById('duel-mm-lobby-text');
      if (chip && chipCount) {
        chip.style.display = others > 0 ? 'inline-flex' : 'none';
        chipCount.textContent = others;
      }
      if (lobbyText) {
        lobbyText.textContent = others > 0
          ? `${others} ${others === 1 ? 'person is' : 'people are'} waiting. Click "${others === 1 ? '1 waiting' : others + ' waiting'} ▾" to see lobbies.`
          : 'Get matched with someone looking for a duel right now.';
      }
      // If popover is open, refresh its contents too
      const pop = document.getElementById('duel-mm-lobby-popover');
      if (pop && pop.style.display !== 'none') this._renderLobbyPopover();
    } catch {}
  },

  async toggleLobbyPopover(forceOpen) {
    const pop = document.getElementById('duel-mm-lobby-popover');
    if (!pop) return;
    const isOpen = pop.style.display && pop.style.display !== 'none';
    if (forceOpen === false || (isOpen && forceOpen !== true)) {
      pop.style.display = 'none';
      return;
    }
    await this._fetchLobbyDetail();
    this._renderLobbyPopover();
    pop.style.display = 'block';
  },

  async _fetchLobbyDetail() {
    try {
      const res = await fetch('/api/duels/queue/lobby-detail', {
        headers: { 'Authorization': `Bearer ${API.getToken()}` }
      });
      if (!res.ok) { this._mmLobbyEntries = []; return; }
      const data = await res.json();
      this._mmLobbyEntries = data.entries || [];
    } catch { this._mmLobbyEntries = []; }
  },

  _renderLobbyPopover() {
    const list = document.getElementById('duel-mm-lobby-list');
    if (!list) return;
    const fmtWait = (ms) => {
      const s = Math.floor(ms / 1000);
      if (s < 60) return `${s}s`;
      const m = Math.floor(s / 60);
      const rs = s % 60;
      return `${m}m ${rs}s`;
    };
    const entries = this._mmLobbyEntries || [];
    if (!entries.length) {
      list.innerHTML = '<div class="duel-mm-lobby-empty">No one waiting yet. Be the first to start a lobby.</div>';
      return;
    }
    list.innerHTML = entries.map(e => `
      <div class="duel-mm-lobby-row">
        <div class="duel-mm-lobby-user">
          <div class="duel-mm-lobby-name">${this.escapeHtml(e.name)}${e.plan === 'premium' ? ' <span class="duel-mm-lobby-pro">PRO</span>' : ''}</div>
          ${e.username ? `<div class="duel-mm-lobby-username">@${this.escapeHtml(e.username)}</div>` : ''}
        </div>
        <div class="duel-mm-lobby-stats">
          <div><span class="duel-mm-lobby-stat-label">Duel</span> <span class="duel-mm-lobby-dur">${e.duration} min</span></div>
          <div><span class="duel-mm-lobby-stat-label">Waiting</span> <span class="duel-mm-lobby-wait">${fmtWait(e.waitMs)}</span></div>
        </div>
        <button class="duel-mm-lobby-join-btn" onclick="App.matchmakingJoinDuration(${e.duration})">Join duel</button>
      </div>
    `).join('');
  },

  // Live-refresh lobby rows every 5s while the popover is open
  _startLobbyDetailPoll() {
    clearInterval(this._lobbyDetailInterval);
    this._lobbyDetailInterval = setInterval(async () => {
      const pop = document.getElementById('duel-mm-lobby-popover');
      if (!pop || pop.style.display === 'none') return;
      await this._fetchLobbyDetail();
      this._renderLobbyPopover();
    }, 5000);
  },

  matchmakingJoinDuration(duration) {
    const d = parseInt(duration);
    if (!Number.isFinite(d)) return;
    // Set duration UI to match
    const std = [10, 30, 45];
    document.querySelectorAll('.duel-mm-dur-btn').forEach(b => b.classList.remove('active'));
    if (std.includes(d)) {
      const btn = document.querySelector(`.duel-mm-dur-btn[data-duration="${d}"]`);
      if (btn) btn.classList.add('active');
      document.getElementById('duel-mm-custom-input').style.display = 'none';
    } else {
      // Custom (PRO) — show custom input with the value
      const customBtn = document.getElementById('duel-mm-dur-custom');
      if (customBtn) customBtn.classList.add('active');
      const customInput = document.getElementById('duel-mm-custom-input');
      if (customInput) { customInput.value = d; customInput.style.display = 'inline-block'; }
    }
    this._mmDuration = d;
    document.getElementById('duel-mm-lobby-popover').style.display = 'none';
    this.matchmakingFind();
  },

  async matchmakingFind() {
    const dur = parseInt(this._mmDuration);
    if (!Number.isFinite(dur) || dur < 5) {
      this.toast('Pick a valid duration first', 'error');
      return;
    }
    const findBtn = document.getElementById('duel-mm-find-btn');
    if (findBtn) { findBtn.disabled = true; findBtn.textContent = 'Joining…'; }
    try {
      const res = await fetch('/api/duels/queue/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${API.getToken()}` },
        body: JSON.stringify({ duration: dur })
      });
      const data = await res.json();
      if (!res.ok) {
        this.toast(data.error || 'Failed to join queue', 'error');
        if (findBtn) { findBtn.disabled = false; findBtn.textContent = 'Find opponent'; }
        return;
      }
      if (data.matched && data.duelId) {
        this._mmEnterDuel(data.duelId);
        return;
      }
      // Waiting state
      this._mmInQueue = true;
      this._mmJoinedAt = Date.now();
      this._mmShowWaiting(dur);
      this._mmHeartbeatInterval = setInterval(() => this._mmHeartbeat(), 3000);
      this.refreshDuelLobbyPulse();
    } catch (e) {
      this.toast('Failed to join queue', 'error');
      if (findBtn) { findBtn.disabled = false; findBtn.textContent = 'Find opponent'; }
    }
  },

  async matchmakingCancel() {
    clearInterval(this._mmHeartbeatInterval);
    this._mmHeartbeatInterval = null;
    this._mmInQueue = false;
    try {
      await fetch('/api/duels/queue/leave', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${API.getToken()}` }
      });
    } catch {}
    this._mmShowIdle();
    this.refreshDuelLobbyPulse();
  },

  async _mmHeartbeat() {
    // Hard cap: stop searching after 5 minutes
    const MAX_QUEUE_MS = 5 * 60 * 1000;
    if (this._mmJoinedAt && (Date.now() - this._mmJoinedAt) >= MAX_QUEUE_MS) {
      this.matchmakingCancel();
      this.toast("No opponent found in 5 minutes. Try again or pick a different duration.", 'info', 5000);
      return;
    }
    try {
      const res = await fetch('/api/duels/queue/heartbeat', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${API.getToken()}` }
      });
      if (!res.ok) return;
      const data = await res.json();
      if (data.status === 'matched' && data.duelId) {
        clearInterval(this._mmHeartbeatInterval);
        this._mmHeartbeatInterval = null;
        this._mmInQueue = false;
        this._mmEnterDuel(data.duelId);
        return;
      }
      if (data.status === 'idle') {
        // We were evicted (stale)
        clearInterval(this._mmHeartbeatInterval);
        this._mmHeartbeatInterval = null;
        this._mmInQueue = false;
        this._mmShowIdle();
        return;
      }
      // status === 'waiting'
      const elapsed = Math.floor((Date.now() - this._mmJoinedAt) / 1000);
      const remaining = Math.max(0, Math.ceil((MAX_QUEUE_MS - (Date.now() - this._mmJoinedAt)) / 1000));
      const elapsedEl = document.getElementById('duel-mm-elapsed');
      const countEl = document.getElementById('duel-mm-waiting-count');
      const remainingEl = document.getElementById('duel-mm-time-left');
      if (elapsedEl) elapsedEl.textContent = elapsed < 60 ? `${elapsed}s` : `${Math.floor(elapsed/60)}m ${elapsed%60}s`;
      if (countEl) countEl.textContent = data.waitingCount || 0;
      if (remainingEl) remainingEl.textContent = remaining < 60 ? `${remaining}s` : `${Math.floor(remaining/60)}m ${remaining%60}s`;
    } catch {}
  },

  _mmShowWaiting(duration) {
    document.getElementById('duel-mm-idle').style.display = 'none';
    document.getElementById('duel-mm-waiting').style.display = 'flex';
    const label = document.getElementById('duel-mm-duration-label');
    if (label) label.textContent = `${duration} min`;
    const elapsedEl = document.getElementById('duel-mm-elapsed');
    if (elapsedEl) elapsedEl.textContent = '0s';
  },

  _mmShowIdle() {
    document.getElementById('duel-mm-idle').style.display = '';
    document.getElementById('duel-mm-waiting').style.display = 'none';
    const findBtn = document.getElementById('duel-mm-find-btn');
    if (findBtn) { findBtn.disabled = false; findBtn.textContent = 'Find opponent'; }
  },

  _mmEnterDuel(duelId) {
    this._mmShowIdle();
    this.toast('Match found! Entering duel…', 'success', 2000);
    // Drop straight into the countdown — duel was created with status='countdown'
    setTimeout(() => {
      if (typeof this.enterDuelCountdown === 'function') {
        this.enterDuelCountdown(duelId);
      } else {
        window.location.hash = 'duels';
        this.loadDuelsView();
      }
    }, 300);
  },

  // Cancel a matchmaking duel during the countdown phase. Uses the existing
  // /:id/cancel endpoint which only allows pending or countdown cancellation.
  async cancelDuelCountdown() {
    const duelId = this._cancelDuelId;
    if (!duelId) return;
    const overlay = document.getElementById('duel-countdown-overlay');
    try {
      await fetch('/api/duels/' + encodeURIComponent(duelId) + '/cancel', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${API.getToken()}` }
      });
    } catch {}
    if (overlay) overlay.classList.remove('active');
    this._cancelDuelId = null;
    this.toast('Duel cancelled.', 'info');
    this.loadDuelsView();
  },

  async loadDuelsView() {
    // Auto-open the Active Lobbies popover and start the live refresh poll
    // whenever the user enters the Duels view (only if not already in queue —
    // when waiting, the matchmaking section switches to its own UI anyway).
    if (!this._mmInQueue) {
      this.toggleLobbyPopover(true);
      this._startLobbyDetailPoll();
    }
    // Hide the PRO badge on the "+" pill for premium users (in case the user
    // upgraded after page load and we're re-entering the view).
    if (this.user?.plan === 'premium') {
      document.querySelectorAll('.duel-mm-pro-badge').forEach(b => b.style.display = 'none');
    } else {
      document.querySelectorAll('.duel-mm-pro-badge').forEach(b => b.style.display = '');
    }
    try {
      const duelHistoryPage = this._duelHistoryPage || 1;
      // Use allSettled so a single endpoint failure doesn't kill the whole
      // view. Fall back to empty arrays per call so the rest of the page
      // still renders sensibly.
      const results = await Promise.allSettled([
        API.getDuelRequests(),
        API.getSentDuels(),
        API.getDuelHistory(duelHistoryPage, 10)
      ]);
      const requests = results[0].status === 'fulfilled' ? results[0].value : [];
      const sentDuels = results[1].status === 'fulfilled' ? results[1].value : [];
      const historyData = results[2].status === 'fulfilled' ? results[2].value : { items: [], totalPages: 1, page: 1 };
      results.forEach((r, i) => {
        if (r.status === 'rejected') console.warn('[loadDuelsView] call ' + i + ' failed:', r.reason);
      });
      const history = historyData.items || [];
      const totalPages = historyData.totalPages || 1;
      const currentPage = historyData.page || 1;

      // Incoming requests
      const reqSection = document.getElementById('duel-requests-section');
      const reqList = document.getElementById('duel-requests-list');
      if (requests.length > 0) {
        reqSection.style.display = 'block';
        document.getElementById('duel-request-count').textContent = requests.length;
        reqList.innerHTML = requests.map(d => {
          const cPro = d.challengerPlan === 'premium' ? ' <span class="pro-inline-badge">PRO</span>' : '';
          return `
          <div class="duel-request-card">
            <div class="duel-request-info">
              <h4>${this.escapeHtml(d.challengerName)}${cPro} challenged you!</h4>
              <span>${d.duration} min duel</span>
            </div>
            <div class="duel-request-actions">
              <button class="btn btn-primary btn-small" onclick="App.acceptDuel('${d.id}')">Accept</button>
              <button class="btn btn-ghost btn-small" onclick="App.declineDuel('${d.id}')">Decline</button>
            </div>
          </div>`;
        }).join('');
      } else {
        reqSection.style.display = 'none';
      }

      // Sent (pending) challenges
      const sentSection = document.getElementById('duel-sent-section');
      if (sentSection) {
        if (sentDuels.length > 0) {
          sentSection.style.display = 'block';
          document.getElementById('duel-sent-list').innerHTML = sentDuels.map(d => {
            const oPro = d.opponentPlan === 'premium' ? ' <span class="pro-inline-badge">PRO</span>' : '';
            return `
            <div class="duel-request-card duel-sent-card">
              <div class="duel-request-info">
                <h4><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle;margin-right:4px"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>Waiting for ${this.escapeHtml(d.opponentName)}${oPro}</h4>
                <span>${d.duration} min duel</span>
              </div>
              <div class="duel-request-actions">
                <button class="btn btn-primary btn-small" onclick="App.enterDuelWaiting('${d.id}')">Join</button>
                <button class="btn btn-ghost btn-small" onclick="App.cancelDuelRequest('${d.id}')">Cancel</button>
              </div>
            </div>`;
          }).join('');
        } else {
          sentSection.style.display = 'none';
        }
      }

      // Hide active duels section — once you leave, you can't come back
      const activeSection = document.getElementById('duel-active-section');
      if (activeSection) activeSection.style.display = 'none';

      // History
      const historyContainer = document.getElementById('duel-history');
      if (history.length === 0 && currentPage === 1) {
        historyContainer.innerHTML = `<div class="empty-state"><p>Your completed duels will appear here.</p></div>`;
      } else {
        let html = history.map(d => {
          const isChallenger = d.challengerId === this.user.id;
          const oppName = isChallenger ? d.opponentName : d.challengerName;
          const oppUsername = isChallenger ? d.opponentUsername : d.challengerUsername;
          const oppPlan = isChallenger ? d.opponentPlan : d.challengerPlan;
          const oppPro = oppPlan === 'premium' ? ' <span class="pro-inline-badge">PRO</span>' : '';
          const won = d.winnerId === this.user.id;
          const tie = !d.winnerId;
          const resultClass = tie ? 'tie' : (won ? 'won' : 'lost');
          const iForfeited = d.forfeitedBy === this.user.id;
          const oppForfeited = d.forfeitedBy && d.forfeitedBy !== this.user.id;
          const myDocId = isChallenger ? d.challengerDocId : d.opponentDocId;
          const myWords = isChallenger ? (d.challengerWords || 0) : (d.opponentWords || 0);
          const oppWords = isChallenger ? (d.opponentWords || 0) : (d.challengerWords || 0);

          const endDate = d.endAt ? new Date(d.endAt) : new Date(d.createdAt);
          const dateStr = this.formatDateFull(endDate);
          const timeStr = endDate.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

          const docBtn = (myDocId && !iForfeited) ? `<button class="duel-history-doc-btn" onclick="App.openDocument('${myDocId}')">View Doc</button>` : '';

          const detailId = `dhc-detail-${d.id || Math.random().toString(36).slice(2)}`;
          const subtitleText = iForfeited ? 'You left the session'
            : oppForfeited ? `${this.escapeHtml(oppName)} left`
            : `${d.duration} min duel`;
          const resultLabel = tie ? 'TIE' : won ? 'WON' : 'LOST';

          return `
          <div class="duel-history-card ${resultClass}">
            <span class="dhc-badge ${resultClass}">${resultLabel}</span>
            <span class="dhc-vs">vs <strong>${this.escapeHtml(oppName)}</strong>${oppUsername ? ` <span class="dhc-handle">@${this.escapeHtml(oppUsername)}</span>` : ''}${oppPro}</span>
            <span class="dhc-score">${myWords} — ${oppWords}</span>
            <span class="dhc-date">${dateStr}</span>
            <button class="dhc-info-btn" onclick="(function(el){var d=document.getElementById('${detailId}');d.style.display=d.style.display==='none'?'flex':'none';el.classList.toggle('active')})(this)" title="Details">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="13" height="13"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="8"/><line x1="12" y1="12" x2="12" y2="16"/></svg>
            </button>
          </div>
          <div class="dhc-detail" id="${detailId}" style="display:none">
            <span>${subtitleText}</span>
            <span style="color:var(--text-muted)">${timeStr}</span>
            ${docBtn}
          </div>`;
        }).join('');

        // Pagination controls
        if (totalPages > 1) {
          html += `<div class="duel-history-pager">
            <button class="btn btn-ghost btn-small" ${currentPage <= 1 ? 'disabled' : ''} onclick="App._duelHistoryPage=${currentPage - 1};App.loadDuelsView()">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 18 9 12 15 6"/></svg> Prev
            </button>
            <span class="duel-history-pager-info">Page ${currentPage} of ${totalPages}</span>
            <button class="btn btn-ghost btn-small" ${currentPage >= totalPages ? 'disabled' : ''} onclick="App._duelHistoryPage=${currentPage + 1};App.loadDuelsView()">
              Next <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
            </button>
          </div>`;
        }

        historyContainer.innerHTML = html;
      }
    } catch (err) {
      console.warn('[loadDuelsView] render error:', err);
      // Only surface the toast on the user's first explicit load — auto-refresh
      // failures (every 10s) shouldn't spam the user.
      if (!this._duelsViewLoadedOnce) {
        this.toast('Failed to load duels', 'error');
      }
    }
    this._duelsViewLoadedOnce = true;
  },

  async acceptDuel(duelId) {
    try {
      const duel = await API.acceptDuel(duelId);
      this.toast('Duel accepted! Get ready...', 'success');
      this.enterDuelCountdown(duel.id);
    } catch (err) {
      this.toast(err.message || 'Failed to accept duel', 'error');
    }
  },

  async declineDuel(duelId) {
    try {
      await API.declineDuel(duelId);
      this.toast('Challenge declined', '');
      this.loadDuelsView();
    } catch (err) {
      this.toast(err.message || 'Failed to decline', 'error');
    }
  },

  _duelWaitingInterval: null,
  _duelWaitingId: null,

  async enterDuelWaiting(duelId) {
    // Challenger sent the challenge — show waiting screen, poll for acceptance
    try {
      const duel = await API.getDuelStatus(duelId);
      const oppName = duel.opponentName;

      const overlay = document.getElementById('duel-countdown-overlay');
      const timerEl = document.getElementById('duel-countdown-timer');
      const titleEl = document.getElementById('duel-countdown-title');
      const skipRow = document.getElementById('duel-skip-row');
      const skipBtn = document.getElementById('duel-skip-btn');
      const leaveBtn = document.getElementById('duel-leave-btn');

      titleEl.textContent = 'WAITING FOR OPPONENT';
      timerEl.textContent = '60';
      timerEl.style.fontSize = '';
      document.getElementById('duel-countdown-vs').textContent = `You vs ${oppName}`;
      document.getElementById('duel-countdown-duration').textContent = `${duel.duration} minute duel`;
      skipRow.style.display = 'none';
      skipBtn.style.display = 'none';
      leaveBtn.style.display = '';
      leaveBtn.textContent = 'Leave';
      overlay.classList.add('active');

      this._duelWaitingId = duelId;
      const waitingStartTime = Date.now();
      let lastPoll = 0;

      // 1s interval for countdown display, API poll every 3s
      this._duelWaitingInterval = setInterval(async () => {
        // Update countdown
        const waited = Math.floor((Date.now() - waitingStartTime) / 1000);
        const waitRemaining = Math.max(0, 60 - waited);
        timerEl.textContent = waitRemaining;

        if (waitRemaining <= 0) {
          clearInterval(this._duelWaitingInterval);
          this._duelWaitingInterval = null;
          titleEl.textContent = 'NO ONE JOINED';
          timerEl.textContent = '😔';
          timerEl.style.fontSize = '48px';
          leaveBtn.textContent = 'Leave';
          // Cancel the duel
          API.cancelDuel(duelId).catch(() => {});
          this._duelWaitingId = null;
          return;
        }

        // Poll API every 3s
        const now = Date.now();
        if (now - lastPoll < 3000) return;
        lastPoll = now;

        try {
          const latest = await API.getDuelStatus(duelId);
          if (latest.status === 'countdown') {
            clearInterval(this._duelWaitingInterval);
            this._duelWaitingInterval = null;
            overlay.classList.remove('active');
            this.enterDuelCountdown(duelId);
          } else if (latest.status === 'active') {
            clearInterval(this._duelWaitingInterval);
            this._duelWaitingInterval = null;
            overlay.classList.remove('active');
            this.enterDuelMode(duelId);
          } else if (latest.status === 'declined' || latest.status === 'expired' || latest.status === 'cancelled') {
            clearInterval(this._duelWaitingInterval);
            this._duelWaitingInterval = null;
            overlay.classList.remove('active');
            this.toast(latest.status === 'declined' ? `${oppName} declined the duel` : 'Duel cancelled', '');
            this.loadDuelsView();
          }
        } catch {}
      }, 1000);
    } catch (err) {
      this.toast(err.message || 'Failed to start waiting', 'error');
    }
  },

  leaveDuelWaiting() {
    if (this._duelWaitingInterval) {
      clearInterval(this._duelWaitingInterval);
      this._duelWaitingInterval = null;
    }
    const overlay = document.getElementById('duel-countdown-overlay');
    const timerEl = document.getElementById('duel-countdown-timer');
    timerEl.style.fontSize = '';
    overlay.classList.remove('active');
    // Cancel the pending duel
    if (this._duelWaitingId) {
      API.cancelDuel(this._duelWaitingId).catch(() => {});
      this._duelWaitingId = null;
    }
    this.toast('Duel request cancelled', '');
    this.loadDuelsView();
  },

  async cancelDuelRequest(duelId) {
    try {
      await API.cancelDuel(duelId);
      this.toast('Duel request cancelled', '');
      this.loadDuelsView();
    } catch (err) {
      this.toast(err.message || 'Failed to cancel', 'error');
    }
  },

  async enterDuelCountdown(duelId) {
    try {
      const duel = await API.getDuelStatus(duelId);
      if (duel.status === 'active') {
        this.enterDuelMode(duelId);
        return;
      }
      if (duel.status !== 'countdown') {
        this.toast('Duel is not in countdown', 'error');
        return;
      }

      const overlay = document.getElementById('duel-countdown-overlay');
      const timerEl = document.getElementById('duel-countdown-timer');
      const titleEl = document.getElementById('duel-countdown-title');
      const leaveBtn = document.getElementById('duel-leave-btn');
      const cancelBtn = document.getElementById('duel-countdown-cancel-btn');
      const isChallenger = duel.challengerId === this.user.id;
      const oppName = isChallenger ? duel.opponentName : duel.challengerName;

      // Restore countdown UI (may have been in waiting state)
      titleEl.textContent = 'DUEL STARTS IN';
      timerEl.style.fontSize = '';
      leaveBtn.style.display = 'none';
      // Show Cancel button for matchmaking duels — both opted in voluntarily,
      // so either side can back out before the duel actually starts.
      if (cancelBtn) {
        cancelBtn.style.display = duel.fromMatchmaking ? '' : 'none';
        this._cancelDuelId = duel.fromMatchmaking ? duelId : null;
      }

      document.getElementById('duel-countdown-vs').textContent = `You vs ${oppName}`;
      document.getElementById('duel-countdown-duration').textContent = `${duel.duration} minute duel`;

      // Reset skip UI
      const skipRow = document.getElementById('duel-skip-row');
      const skipMe = document.getElementById('duel-skip-me');
      const skipOpp = document.getElementById('duel-skip-opp');
      const skipBtn = document.getElementById('duel-skip-btn');
      skipRow.style.display = '';
      skipMe.textContent = 'Skip';
      skipMe.className = 'duel-skip-status';
      skipOpp.textContent = 'Skip';
      skipOpp.className = 'duel-skip-status';
      skipBtn.style.display = '';
      skipBtn.disabled = false;
      skipBtn.textContent = 'Skip Wait';

      overlay.classList.add('active');

      // Skip button handler
      this._duelSkipHandler = async () => {
        skipBtn.disabled = true;
        skipBtn.textContent = 'Ready!';
        skipMe.textContent = '✓';
        skipMe.classList.add('ready');
        try {
          const updated = await API.duelReady(duelId);
          if (updated.status === 'active') {
            clearInterval(countdownInterval);
            overlay.classList.remove('active');
            this.enterDuelMode(duelId);
          }
        } catch {}
      };
      skipBtn.onclick = this._duelSkipHandler;

      const countdownInterval = setInterval(async () => {
        // Poll duel status to check if opponent is ready, cancelled, or active
        try {
          const latest = await API.getDuelStatus(duelId);
          if (latest.status === 'active') {
            clearInterval(countdownInterval);
            overlay.classList.remove('active');
            this.enterDuelMode(duelId);
            return;
          }
          // Opponent cancelled — bail out, notify the surviving player
          if (latest.status === 'cancelled' || latest.status === 'expired') {
            clearInterval(countdownInterval);
            overlay.classList.remove('active');
            this._cancelDuelId = null;
            const opponentName = isChallenger ? (latest.opponentName || 'Your opponent') : (latest.challengerName || 'Your opponent');
            this.toast(`${opponentName} cancelled the duel.`, 'info', 5000);
            this.loadDuelsView();
            return;
          }
          // Update opponent ready status
          const oppReady = isChallenger ? latest.opponentReady : latest.challengerReady;
          if (oppReady) {
            skipOpp.textContent = '✓';
            skipOpp.classList.add('ready');
          }
        } catch {}

        const remaining = Math.max(0, Math.ceil((new Date(duel.startAt) - Date.now()) / 1000));
        timerEl.textContent = remaining;
        if (remaining <= 0) {
          clearInterval(countdownInterval);
          overlay.classList.remove('active');
          this.enterDuelMode(duelId);
        }
      }, 1000);
    } catch (err) {
      this.toast(err.message || 'Failed to start countdown', 'error');
    }
  },

  _activeDuelId: null,
  _duelPollInterval: null,

  async enterDuelMode(duelId) {
    this._activeDuelId = duelId;
    try {
      const duel = await API.getDuelStatus(duelId);
      if (duel.status !== 'active') {
        if (duel.status === 'completed') {
          this._showDuelResults(duel);
          return;
        }
        this.toast('Duel is not active yet', 'error');
        return;
      }

      const isChallenger = duel.challengerId === this.user.id;
      const oppName = isChallenger ? duel.opponentName : duel.challengerName;

      // Store duel info for the editor
      sessionStorage.setItem('activeDuel', JSON.stringify({
        duelId: duel.id,
        endAt: duel.endAt,
        isChallenger,
        opponentName: oppName,
        duration: duel.duration
      }));

      // Start the editor directly with duel mode
      this.sessionDuration = duel.duration;
      this.sessionMode = 'standard';
      document.getElementById('editor-title').value = `Duel vs ${oppName}`;
      Editor.start(duel.duration, 'standard', { topic: '', targetWords: 0 });
    } catch (err) {
      this.toast(err.message || 'Failed to enter duel', 'error');
    }
  },

  _showDuelResults(duel) {
    const won = duel.winnerId === this.user.id;
    const tie = !duel.winnerId;
    const iForfeited = duel.forfeitedBy === this.user.id;

    document.getElementById('duel-results-emoji').textContent = iForfeited ? '😢' : (tie ? '🤝' : (won ? '🏆' : '😢'));
    document.getElementById('duel-results-title').textContent = iForfeited ? 'You Lost' : (tie ? 'It\'s a Tie!' : (won ? 'You Won!' : 'You Lost'));

    // Hide word counts — just show the result
    const scoresEl = document.getElementById('duel-results-scores');
    if (scoresEl) scoresEl.style.display = 'none';
    document.getElementById('duel-results-modal').classList.add('active');
  },

  async createDuel() {
    const friendId = document.getElementById('duel-friend-select').value;
    if (!friendId) {
      this.toast('Select a friend first', 'error');
      return;
    }
    const activePreset = document.querySelector('#duel-time-presets .time-preset.active');
    const customInput = document.getElementById('duel-custom-time-input');
    let duration;
    if (activePreset?.id === 'duel-custom-time-btn' && customInput.value) {
      duration = Math.min(Math.max(parseInt(customInput.value) || 10, 1), 60);
    } else {
      duration = parseInt(activePreset?.dataset.minutes || 10);
    }
    try {
      const duel = await API.sendDuelChallenge(friendId, duration);
      this.toast(`Duel challenge sent! Waiting for opponent...`, 'success');
      this.closeDuelModal();
      this.enterDuelWaiting(duel.id);
    } catch (err) {
      this.toast(err.message || 'Failed to send challenge', 'error');
    }
  },

  async shareDoc(id) {
    const type = await this.showShareTypeModal();
    if (!type) return;

    try {
      const link = await API.shareDocument(id, type);
      const url = `${window.location.origin}/shared/${link.token}`;
      await navigator.clipboard.writeText(url);
      this.toast(`${type.charAt(0).toUpperCase() + type.slice(1)} link copied to clipboard!`, 'success');
    } catch {
      this.toast('Failed to create share link', 'error');
    }
  },

  showShareTypeModal() {
    return new Promise((resolve) => {
      const overlay = document.getElementById('share-type-modal');
      overlay.classList.add('active');

      const cleanup = () => { overlay.classList.remove('active'); };

      document.getElementById('share-view-btn').onclick = () => { cleanup(); resolve('view'); };
      document.getElementById('share-comment-btn').onclick = () => { cleanup(); resolve('comment'); };
      document.getElementById('share-edit-btn').onclick = () => { cleanup(); resolve('edit'); };
      document.getElementById('share-cancel-btn').onclick = () => { cleanup(); resolve(null); };
    });
  },

  async exportDocPDF(id) {
    try {
      const data = await this._getExportDocumentData(id);
      // Create a printable HTML document and trigger browser print (Save as PDF)
      const printWin = window.open('', '_blank');
      if (!printWin) {
        this.toast('Allow popups to export PDF', 'warning');
        return;
      }
      printWin.document.write(`<!DOCTYPE html><html><head><title>${data.title || 'Document'}</title>
        <style>body{font-family:Georgia,serif;max-width:700px;margin:40px auto;padding:20px;color:#222;line-height:1.7}
        h1{font-size:28px;margin-bottom:8px}
        .meta{font-size:13px;color:#888;margin-bottom:24px;border-bottom:1px solid #eee;padding-bottom:12px}
        .content{font-size:16px}</style></head><body>
        <h1>${this.escapeHtml(data.title || 'Untitled')}</h1>
        <div class="meta">${data.wordCount || 0} words &middot; ${this.formatDateFull(data.createdAt)} &middot; iWrite4.me</div>
        <div class="content">${data.content || ''}</div></body></html>`);
      printWin.document.close();
      setTimeout(() => printWin.print(), 500);
    } catch {
      this.toast('Failed to export document', 'error');
    }
  },

  // --- Free export: Markdown & plain text ---
  async exportDocMarkdown(id) {
    try {
      const data = await this._getExportDocumentData(id);
      const title = data.title || 'Untitled';
      const body = this._htmlToMarkdown(data.content || '');
      this._downloadTextBlob(this._safeFilename(title) + '.md', `# ${title}\n\n${body}\n`, 'text/markdown');
      this.toast('Exported as Markdown', 'success');
    } catch { this.toast('Failed to export document', 'error'); }
  },

  async exportDocText(id) {
    try {
      const data = await this._getExportDocumentData(id);
      const title = data.title || 'Untitled';
      const body = this._htmlToPlainText(data.content || '');
      this._downloadTextBlob(this._safeFilename(title) + '.txt', `${title}\n\n${body}\n`, 'text/plain');
      this.toast('Exported as text', 'success');
    } catch { this.toast('Failed to export document', 'error'); }
  },

  async _getExportDocumentData(id) {
    try {
      return await API.exportDocument(id);
    } catch {
      const doc = await API.request(`/documents/${id}`);
      return {
        title: doc.title,
        content: doc.content,
        wordCount: doc.wordCount,
        createdAt: doc.createdAt
      };
    }
  },

  _safeFilename(name) {
    return (name || 'document').replace(/[^\w\s.-]/g, '').replace(/\s+/g, '-').slice(0, 60) || 'document';
  },

  _downloadTextBlob(filename, text, mime) {
    const blob = new Blob([text], { type: mime + ';charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },

  _htmlToPlainText(html) {
    // DOMParser documents are inert: no scripts run and no images load.
    const div = new DOMParser().parseFromString(html || '', 'text/html').body;
    div.querySelectorAll('br').forEach(br => br.replaceWith(document.createTextNode('\n')));
    div.querySelectorAll('div,p,h1,h2,h3,h4,h5,h6,li,blockquote').forEach(el => el.appendChild(document.createTextNode('\n')));
    return (div.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
  },

  // Lightweight HTML → Markdown for the contenteditable editor / story content.
  _htmlToMarkdown(html) {
    const container = new DOMParser().parseFromString(html || '', 'text/html').body;
    const walk = (node) => {
      let out = '';
      node.childNodes.forEach(child => {
        if (child.nodeType === Node.TEXT_NODE) { out += child.textContent; return; }
        if (child.nodeType !== Node.ELEMENT_NODE) return;
        const tag = child.nodeName.toLowerCase();
        const inner = walk(child);
        switch (tag) {
          case 'h1': out += `\n# ${inner}\n\n`; break;
          case 'h2': out += `\n## ${inner}\n\n`; break;
          case 'h3': case 'h4': case 'h5': case 'h6': out += `\n### ${inner}\n\n`; break;
          case 'b': case 'strong': out += `**${inner}**`; break;
          case 'i': case 'em': out += `*${inner}*`; break;
          case 'a': out += `[${inner}](${child.getAttribute('href') || ''})`; break;
          case 'br': out += '\n'; break;
          case 'blockquote': out += inner.split('\n').map(l => l.trim() ? `> ${l}` : '>').join('\n') + '\n\n'; break;
          case 'ul': out += '\n' + Array.from(child.children).map(li => `- ${walk(li).trim()}`).join('\n') + '\n\n'; break;
          case 'ol': out += '\n' + Array.from(child.children).map((li, i) => `${i + 1}. ${walk(li).trim()}`).join('\n') + '\n\n'; break;
          case 'li': out += inner; break;
          case 'div': case 'p': out += inner + '\n'; break;
          default: out += inner;
        }
      });
      return out;
    };
    return walk(container).replace(/\n{3,}/g, '\n\n').trim();
  },

  async deleteDoc(id) {
    const ok = await this.showConfirm('Delete this document?');
    if (!ok) return;
    try {
      await API.deleteDocument(id);
      this._docsCacheDirty = true;
      if (this.currentView === 'dashboard') this.loadDashboard();
      else this.loadDocuments(true);
    } catch {
      this.toast('Failed to delete document', 'error');
    }
  },

  loadProfile() {
    const profNameEl = document.getElementById('profile-name');
    const profEmailEl = document.getElementById('profile-email');
    if (profNameEl) profNameEl.value = this.user.name;
    if (profEmailEl) profEmailEl.value = this.user.email;
    const usernameEl = document.getElementById('profile-username');
    if (usernameEl) usernameEl.value = this.user.username || '';
    // Bio
    const bioEl = document.getElementById('profile-bio');
    if (bioEl) {
      bioEl.value = this.user.bio || '';
      const countEl = document.getElementById('profile-bio-count');
      if (countEl) countEl.textContent = `${(this.user.bio || '').length}/160`;
      bioEl.oninput = () => { if (countEl) countEl.textContent = `${bioEl.value.length}/160`; };
    }
    // Banner
    const bannerPreview = document.getElementById('profile-banner-preview');
    const removeBannerBtn = document.getElementById('remove-banner-btn');
    if (bannerPreview) {
      bannerPreview.classList.toggle('profile-banner-empty', !this.user.banner);
      const bannerPlaceholder = document.getElementById('profile-banner-placeholder');
      if (this.user.banner) {
        const bannerUrl = `url(${this.user.banner}?t=${this.user.bannerUpdatedAt || 0})`;
        if (bannerPreview.style.backgroundImage !== bannerUrl) bannerPreview.style.backgroundImage = bannerUrl;
        if (removeBannerBtn) removeBannerBtn.style.display = 'inline-flex';
        if (bannerPlaceholder) bannerPlaceholder.style.display = 'none';
      } else {
        bannerPreview.style.backgroundImage = '';
        if (removeBannerBtn) removeBannerBtn.style.display = 'none';
        if (bannerPlaceholder) bannerPlaceholder.style.display = '';
      }
    }
    // Banner upload handler
    const bannerInput = document.getElementById('banner-file-input');
    if (bannerInput && !bannerInput._bound) {
      bannerInput._bound = true;
      bannerInput.addEventListener('change', async () => {
        if (!bannerInput.files[0]) return;
        const fd = new FormData();
        fd.append('banner', bannerInput.files[0]);
        try {
          const res = await fetch('/api/auth/banner', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${API.getToken()}` },
            body: fd
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error);
          this.user = data;
          this.loadProfile();
          this.toast('Banner updated!', 'success');
        } catch (e) { this.toast(e.message || 'Failed to upload banner', 'error'); }
        bannerInput.value = '';
      });
    }
    if (removeBannerBtn && !removeBannerBtn._bound) {
      removeBannerBtn._bound = true;
      removeBannerBtn.addEventListener('click', async () => {
        try {
          const res = await fetch('/api/auth/banner', {
            method: 'DELETE',
            headers: { 'Authorization': `Bearer ${API.getToken()}` }
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error);
          this.user = data;
          this.loadProfile();
          this.toast('Banner removed', 'success');
        } catch (e) { this.toast(e.message || 'Failed to remove banner', 'error'); }
      });
    }
    // Show username change info (Free: 1/30 days, Pro: 3/month)
    const usernameInfo = document.getElementById('profile-username-info');
    const isPro = this.user && this.user.plan === 'premium';
    if (usernameInfo) {
      if (isPro) {
        const currentMonth = new Date().toISOString().slice(0, 7);
        const changesUsed = (this.user.usernameChangesMonth === currentMonth) ? (this.user.usernameChangesCount || 0) : 0;
        if (changesUsed >= 3) {
          usernameInfo.textContent = 'Username change limit reached (3/month)';
          usernameInfo.style.display = 'block';
          usernameEl.disabled = true;
        } else {
          usernameInfo.textContent = `${3 - changesUsed} username changes left this month`;
          usernameInfo.style.display = 'block';
          usernameEl.disabled = false;
        }
      } else if (this.user.lastUsernameChange) {
        const lastChange = new Date(this.user.lastUsernameChange);
        const diffDays = Math.floor((Date.now() - lastChange.getTime()) / (1000 * 60 * 60 * 24));
        if (diffDays < 30) {
          usernameInfo.textContent = `Can change again in ${30 - diffDays} day${30 - diffDays !== 1 ? 's' : ''}`;
          usernameInfo.style.display = 'block';
          usernameEl.disabled = true;
        } else {
          usernameInfo.style.display = 'none';
          usernameEl.disabled = false;
        }
      }
    }
    const pwSection = document.getElementById('change-password-section');
    const pwCopy = document.getElementById('change-password-copy');
    const pwFields = ['current-password', 'new-password', 'confirm-password']
      .map(id => document.getElementById(id))
      .filter(Boolean);
    const pwBtn = document.getElementById('change-password-btn');
    const isGoogleAccount = Boolean(this.user.googleId && !this.user.hasPassword);
    if (pwSection) pwSection.style.display = '';
    if (pwCopy) {
      pwCopy.textContent = isGoogleAccount
        ? 'This account signs in with Google. Manage your password through Google, or use email reset if you add password login later.'
        : 'Update the password for this account. You will keep your current session after the reset succeeds.';
    }
    pwFields.forEach(input => { input.disabled = isGoogleAccount; });
    if (pwBtn) pwBtn.disabled = isGoogleAccount;
    const sinceEl = document.getElementById('profile-since');
    if (sinceEl) sinceEl.value = this.formatDateFull(this.user.createdAt);

    // Avatar
    const letter = this.user.name.charAt(0).toUpperCase();
    const letterEl = document.getElementById('profile-avatar-letter');
    const imgEl = document.getElementById('profile-avatar-img');
    const nameEl = document.getElementById('profile-avatar-name');
    const removeBtn = document.getElementById('remove-avatar-btn');
    if (nameEl) nameEl.textContent = this.user.name;
    const avatarUsernameEl = document.getElementById('profile-avatar-username');
    if (avatarUsernameEl) avatarUsernameEl.textContent = `@${this.user.username || ''}`;

    // Plan row — highlighted box below the avatar block, matching the
    // design's "Free plan · N early completes left / Go Pro" treatment.
    const planInfoEl = document.getElementById('profile-plan-info');
    if (planInfoEl) {
      const isPro = this.user.plan === 'premium';
      if (isPro) {
        let expiryText = 'Lifetime';
        if (this.user.planExpiresAt && this.user.planExpiresAt !== 'infinite') {
          expiryText = `Expires ${this.formatDateFull(this.user.planExpiresAt)}`;
        }
        planInfoEl.innerHTML = `<span>Pro plan · ${expiryText}</span>`;
      } else {
        const currentMonth = new Date().toISOString().slice(0, 7);
        const used = (this.user.earlyCompletesMonth === currentMonth) ? (this.user.earlyCompletes || 0) : 0;
        const left = Math.max(0, 3 - used);
        planInfoEl.innerHTML = `<span>Free plan · ${left} early complete${left === 1 ? '' : 's'} left</span><button class="pill pill-a" id="settings-go-pro-btn">Go Pro</button>`;
        const goProBtn = document.getElementById('settings-go-pro-btn');
        if (goProBtn) goProBtn.onclick = () => this.openPricing();
      }
    }

    if (this.user.avatar && imgEl && letterEl) {
      const t = this.user.avatarUpdatedAt || 0;
      const newSrc = `${this.user.avatar}?t=${t}`;
      if (imgEl.src !== newSrc && !imgEl.src.endsWith(newSrc)) imgEl.src = newSrc;
      imgEl.style.display = 'block';
      if (letterEl) letterEl.style.display = 'none';
      if (removeBtn) removeBtn.style.display = '';
    } else {
      if (imgEl) imgEl.style.display = 'none';
      if (letterEl) { letterEl.style.display = ''; letterEl.textContent = letter; }
      if (removeBtn) removeBtn.style.display = 'none';
    }

    // Avatar file input
    const fileInput = document.getElementById('avatar-file-input');
    if (fileInput && !fileInput._bound) {
      fileInput._bound = true;
      fileInput.addEventListener('change', async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        try {
          const updated = await API.uploadAvatar(file);
          this.user = updated;
          this.updateUserUI();
          this.loadProfile();
          this.toast('Avatar updated!', 'success');
        } catch (err) {
          this.toast(err.message || 'Failed to upload avatar', 'error');
        }
        fileInput.value = '';
      });
    }
    if (removeBtn && !removeBtn._bound) {
      removeBtn._bound = true;
      removeBtn.addEventListener('click', async () => {
        try {
          const updated = await API.deleteAvatar();
          this.user = updated;
          this.updateUserUI();
          this.loadProfile();
          this.toast('Avatar removed', 'success');
        } catch (err) {
          this.toast(err.message || 'Failed to remove avatar', 'error');
        }
      });
    }

    // Referral section
    this._loadReferral();
  },

  async _loadReferral() {
    const wrap = document.getElementById('referral-section');
    if (!wrap) return;
    try {
      const data = await API.request('/auth/referral');
      const link = `${window.location.origin}/join/${data.referralCode}`;
      const progress = data.progress; // 0-4
      const dots = Array.from({length: 5}, (_, i) =>
        `<div class="referral-dot ${i < progress ? 'filled' : ''}"></div>`
      ).join('');

      wrap.innerHTML = `
        <h3 style="font-size:15px;font-weight:700;margin-bottom:12px">Invite Friends</h3>
        <p style="color:var(--text-secondary);font-size:13px;margin-bottom:12px">
          Invite 5 friends and get <strong style="color:var(--success)">1 month of Pro free</strong>. They just need to sign up through your link.
        </p>
        <div style="display:flex;gap:8px;margin-bottom:16px">
          <input type="text" value="${link}" readonly style="flex:1;background:var(--bg-elevated);border:1px solid var(--border);border-radius:var(--radius);padding:8px 12px;color:var(--text-primary);font-size:13px;font-family:var(--font-mono)">
          <button onclick="navigator.clipboard.writeText('${link}').then(()=>App.toast('Link copied!','success'))" class="btn btn-small" style="white-space:nowrap">Copy</button>
        </div>
        <div style="display:flex;align-items:center;gap:12px">
          <div style="display:flex;gap:6px">${dots}</div>
          <span style="color:var(--text-secondary);font-size:13px">${data.referralCount} invited · ${5 - progress} more for Pro</span>
        </div>
        ${data.referredUsers.length ? `
          <div style="margin-top:12px;font-size:12px;color:var(--text-muted)">
            ${data.referredUsers.map(u => `<span style="margin-right:8px">✓ ${this.escapeHtml(u.name)}</span>`).join('')}
          </div>
        ` : ''}
      `;
    } catch (e) {
      wrap.innerHTML = '';
    }
  },

  // ===== MY PROFILE (own public profile view) =====
  async loadMyProfile() {
    if (!this.user || !this.user.username) {
      // No username set — redirect to settings to set one
      this.switchView('settings');
      this.toast('Set a username first to view your profile.', 'info');
      return;
    }
    const esc = s => String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    const initialsFor = n => (n||'?').split(' ').map(w=>w[0]).join('').toUpperCase().slice(0,2);

    try {
      const p = await API.request(`/profiles/${encodeURIComponent(this.user.username)}`);

      // Banner (skip re-render if src unchanged)
      const bannerEl = document.getElementById('mp-banner');
      if (p.banner) {
        const bannerUrl = `url(${p.banner}?t=${p.bannerUpdatedAt || 0})`;
        if (bannerEl.style.backgroundImage !== bannerUrl) {
          bannerEl.style.backgroundImage = bannerUrl;
          bannerEl.innerHTML = '';
        }
      } else {
        bannerEl.style.backgroundImage = '';
        bannerEl.innerHTML = '<span class="up-banner-placeholder">No banner yet</span>';
      }
      bannerEl.className = 'up-banner';

      // Avatar (skip re-render if src unchanged)
      const avatarEl = document.getElementById('mp-avatar');
      if (p.avatar) {
        const avatarSrc = `${esc(p.avatar)}?t=${p.avatarUpdatedAt || 0}`;
        const existingImg = avatarEl.querySelector('img');
        if (!existingImg || !existingImg.src.endsWith(avatarSrc)) {
          avatarEl.innerHTML = `<div class="up-avatar-circle"><img src="${avatarSrc}" alt="${esc(p.name)}'s photo"></div>`;
        }
      } else {
        avatarEl.innerHTML = `<div class="up-avatar-circle"><span>${esc(initialsFor(p.name))}</span></div>`;
      }

      // Name + badge
      document.getElementById('mp-name').textContent = p.name;
      document.getElementById('mp-pro-badge').style.display = p.plan === 'premium' ? 'inline-block' : 'none';

      // Username + bio
      document.getElementById('mp-username').textContent = `@${p.username}`;
      const bioEl = document.getElementById('mp-bio');
      bioEl.textContent = p.bio || '';
      bioEl.style.display = p.bio ? 'block' : 'none';

      // Stats
      document.getElementById('mp-stats').innerHTML = `
        <span class="up-stat-link" data-userid="${this.escapeHtml(p.id)}" data-type="followers"><strong>${p.followerCount}</strong> followers</span>
        <span class="up-stat-link" data-userid="${this.escapeHtml(p.id)}" data-type="following"><strong>${p.followingCount}</strong> following</span>
        <span class="up-stat-link" data-type="stories"><strong>${p.storyCount}</strong> stories</span>
        <span>Joined ${this.formatMonthYear(p.createdAt)}</span>
      `;

      // Tabs
      this._setupMyProfileTabs(p);
      this._renderProfileAbout(p, 'mp-about');
    } catch (err) {
      document.getElementById('mp-banner').className = 'up-banner';
      document.getElementById('mp-name').textContent = 'Error loading profile';
    }
  },

  _setupMyProfileTabs(profile) {
    document.querySelectorAll('[data-mptab]').forEach(tab => {
      tab.onclick = () => {
        document.querySelectorAll('[data-mptab]').forEach(t => { t.classList.remove('active'); t.setAttribute('aria-selected', 'false'); });
        tab.classList.add('active');
        tab.setAttribute('aria-selected', 'true');
        document.getElementById('mp-posts').style.display = 'none';
        document.getElementById('mp-about').style.display = 'none';
        const t = tab.dataset.mptab;
        document.getElementById(`mp-${t}`).style.display = 'block';
        if (t === 'posts') this._renderProfilePosts(profile, 'mp-posts');
        if (t === 'about') this._renderProfileAbout(profile, 'mp-about');
      };
    });
  },

  // ===== PUBLIC USER PROFILE =====
  _profileCache: {},

  async loadUserProfile(username) {
    if (!username) return;
    const esc = s => String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');

    // Show skeleton
    document.getElementById('up-banner').className = 'up-banner up-skeleton';
    document.getElementById('up-avatar').innerHTML = '<div class="up-avatar-circle up-skeleton-circle"></div>';
    document.getElementById('up-name').textContent = '';
    document.getElementById('up-username').textContent = '';
    document.getElementById('up-bio').textContent = '';
    document.getElementById('up-stats').textContent = '';
    document.getElementById('up-actions').innerHTML = '';
    document.getElementById('up-posts').innerHTML = '<div class="up-skeleton-cards"><div class="up-skeleton-card"></div><div class="up-skeleton-card"></div></div>';
    document.getElementById('up-about').innerHTML = '';

    try {
      const profile = await API.request(`/profiles/${encodeURIComponent(username)}`);
      this._profileCache[username] = profile;
      this._renderUserProfile(profile);
    } catch (err) {
      if (err.status === 404) {
        document.getElementById('up-banner').className = 'up-banner';
        document.getElementById('up-banner').style.backgroundImage = '';
        document.getElementById('up-avatar').innerHTML = '<div class="up-avatar-circle"><span style="font-size:40px;color:var(--text-muted)">?</span></div>';
        document.getElementById('up-name').textContent = 'Writer not found';
        document.getElementById('up-username').textContent = `@${username} doesn't exist`;
        document.getElementById('up-posts').innerHTML = '';
      } else {
        document.getElementById('up-name').textContent = 'Error loading profile';
        document.getElementById('up-posts').innerHTML = '<div class="up-empty">Couldn\'t load profile. <a href="javascript:void(0)" onclick="App.loadUserProfile(\'' + esc(username) + '\')">Try again</a></div>';
      }
    }
  },

  _renderUserProfile(p) {
    const esc = s => String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    const initialsFor = n => (n||'?').split(' ').map(w=>w[0]).join('').toUpperCase().slice(0,2);

    // Banner (skip re-render if src unchanged)
    const bannerEl = document.getElementById('up-banner');
    bannerEl.className = 'up-banner';
    if (p.banner) {
      const bannerUrl = `url(${p.banner}?t=${p.bannerUpdatedAt || 0})`;
      if (bannerEl.style.backgroundImage !== bannerUrl) {
        bannerEl.style.backgroundImage = bannerUrl;
        bannerEl.innerHTML = '';
      }
    } else {
      bannerEl.style.backgroundImage = '';
      bannerEl.innerHTML = '<span class="up-banner-placeholder">No banner yet</span>';
    }

    // Avatar (skip re-render if src unchanged)
    const avatarEl = document.getElementById('up-avatar');
    if (p.avatar) {
      const avatarSrc = `${esc(p.avatar)}?t=${p.avatarUpdatedAt || 0}`;
      const existingImg = avatarEl.querySelector('img');
      if (!existingImg || !existingImg.src.endsWith(avatarSrc)) {
        avatarEl.innerHTML = `<div class="up-avatar-circle"><img src="${avatarSrc}" alt="${esc(p.name)}'s photo"></div>`;
      }
    } else {
      avatarEl.innerHTML = `<div class="up-avatar-circle"><span>${esc(initialsFor(p.name))}</span></div>`;
    }

    // Name + badge
    document.getElementById('up-name').textContent = p.name;
    const proBadge = document.getElementById('up-pro-badge');
    proBadge.style.display = p.plan === 'premium' ? 'inline-block' : 'none';

    // Username + bio
    document.getElementById('up-username').textContent = `@${p.username}`;
    const bioEl = document.getElementById('up-bio');
    bioEl.textContent = p.bio || '';
    bioEl.style.display = p.bio ? 'block' : 'none';

    // Actions — follow button or edit profile
    const actionsEl = document.getElementById('up-actions');
    if (p.isOwnProfile) {
      actionsEl.innerHTML = `<button class="btn btn-ghost btn-small" onclick="App.switchView('settings')">Edit Profile</button>`;
    } else if (this.user) {
      const isFollowing = p.isFollowing;
      actionsEl.innerHTML = `<button class="up-follow-btn ${isFollowing ? 'following' : ''}" id="up-follow-btn" data-userid="${esc(p.id)}" data-following="${isFollowing}" aria-label="${isFollowing ? 'Unfollow' : 'Follow'} ${esc(p.name)}">${this._followButtonContent(isFollowing)}</button>`;
      document.getElementById('up-follow-btn').addEventListener('click', (e) => this._toggleFollow(e.currentTarget, p));
    } else {
      actionsEl.innerHTML = `<a href="/app#stories" class="btn btn-primary btn-small">Sign up to follow</a>`;
    }

    // Stats
    document.getElementById('up-stats').innerHTML = `
      <span class="up-stat-link" data-userid="${esc(p.id)}" data-type="followers"><strong>${p.followerCount}</strong> followers</span>
      <span class="up-stat-link" data-userid="${esc(p.id)}" data-type="following"><strong>${p.followingCount}</strong> following</span>
      <span class="up-stat-link" data-type="stories"><strong>${p.storyCount}</strong> stories</span>
      <span>Joined ${this.formatMonthYear(p.createdAt)}</span>
    `;

    // Tabs
    this._setupProfileTabs(p);

    // Default: render About tab
    this._renderProfileAbout(p);
  },

  _setupProfileTabs(profile) {
    document.querySelectorAll('.up-tab').forEach(tab => {
      tab.onclick = () => {
        document.querySelectorAll('.up-tab').forEach(t => { t.classList.remove('active'); t.setAttribute('aria-selected', 'false'); });
        tab.classList.add('active');
        tab.setAttribute('aria-selected', 'true');
        document.getElementById('up-posts').style.display = 'none';
        document.getElementById('up-about').style.display = 'none';
        const t = tab.dataset.uptab;
        document.getElementById(`up-${t}`).style.display = 'block';
        if (t === 'posts') this._renderProfilePosts(profile);
        if (t === 'about') this._renderProfileAbout(profile);
      };
    });
  },

  _renderProfilePosts(p, targetId) {
    const esc = s => String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    const el = document.getElementById(targetId || 'up-posts');
    if (!p.stories || p.stories.length === 0) {
      el.innerHTML = p.isOwnProfile
        ? '<div class="up-empty">You haven\'t published any stories yet. <a href="javascript:void(0)" onclick="App.switchView(\'stories\')">Write your first story →</a></div>'
        : '<div class="up-empty">No published stories yet.</div>';
      return;
    }
    el.innerHTML = p.stories.map(s => `
      <article class="up-story-card" tabindex="0" role="link" data-profile-story="${esc(s.id)}" aria-label="Read ${esc(s.title)}">
        <h3 class="up-story-title">${esc(s.title)}</h3>
        <p class="up-story-excerpt">${esc(s.excerpt || '')}</p>
        <div class="up-story-meta">
          <span>${this.formatDateFull(s.publishedAt || s.updatedAt)}</span>
          <span>${s.readTimeMinutes || 1} min read</span>
          ${this.renderMetric('view', s.viewCount)}
          ${this.renderMetric('heart', s.likeCount)}
          ${this.renderMetric('comment', s.commentCount)}
        </div>
      </article>
    `).join('');
    el.querySelectorAll('[data-profile-story]').forEach(card => {
      card.addEventListener('click', () => this.openCommunityStory(card.dataset.profileStory));
      card.addEventListener('keydown', event => {
        if (event.key === 'Enter') { event.preventDefault(); this.openCommunityStory(card.dataset.profileStory); }
      });
    });
  },

  async _renderProfileActivity(p, targetId) {
    const el = document.getElementById(targetId || 'up-activity');
    const { level, xpInLevel, xpForNextLevel } = this.calcXPLevel ? this.calcXPLevel(p.xp || 0) : { level: p.level || 0, xpInLevel: 0, xpForNextLevel: 100 };

    // Stats cards
    const prefix = targetId ? targetId.replace('-activity', '') : 'up';
    el.innerHTML = `
      <div class="up-activity-stats">
        <div class="up-stat-card up-stat-words"><div class="up-stat-icon" aria-hidden="true"></div><div class="up-stat-value">${(p.totalWords || 0).toLocaleString()}</div><div class="up-stat-label">Total Words</div></div>
        <div class="up-stat-card up-stat-sessions"><div class="up-stat-icon" aria-hidden="true"></div><div class="up-stat-value">${p.totalSessions || 0}</div><div class="up-stat-label">Sessions</div></div>
        <div class="up-stat-card up-stat-streak"><div class="up-stat-icon" aria-hidden="true"></div><div class="up-stat-value">${p.streak || 0}</div><div class="up-stat-label">Day Streak</div></div>
        <div class="up-stat-card up-stat-best"><div class="up-stat-icon" aria-hidden="true"></div><div class="up-stat-value">${p.longestStreak || 0}</div><div class="up-stat-label">Best Streak</div></div>
        <div class="up-stat-card up-stat-xp"><div class="up-stat-icon" aria-hidden="true"></div><div class="up-stat-value">${level}</div><div class="up-stat-label">Level</div></div>
      </div>
      <div id="${prefix}-heatmap" style="margin-top:20px"></div>
      <div class="up-achievements-section" style="margin-top:20px">
        <h3 style="font-size:15px;font-weight:700;margin-bottom:12px;color:var(--text-secondary)">Achievements</h3>
        <div class="up-achievements-grid" id="${prefix}-achievements-grid"></div>
      </div>
    `;

    // Render heatmap
    this._renderProfileHeatmap(p.username, `${prefix}-heatmap`);

    // Render all achievements (earned + unearned) with descriptions
    const grid = document.getElementById(`${prefix}-achievements-grid`);
    if (grid) {
      const allAch = this._getProfileAchievements(p);
      grid.innerHTML = allAch.map(a => `
        <div class="achievement-card ${a.earned ? 'earned' : ''}">
          <div class="achievement-icon">${a.icon}</div>
          <h3>${a.name}</h3>
          <p>${a.description}</p>
        </div>
      `).join('');
    }
  },

  async _renderProfileHeatmap(username, containerId) {
    const container = document.getElementById(containerId || 'up-heatmap');
    if (!container) return;
    try {
      const activity = await API.request(`/profiles/${encodeURIComponent(username)}/activity`);
      if (!activity || activity.every(d => d.sessionCount === 0)) {
        container.innerHTML = '<div class="up-empty" style="padding:12px">No writing sessions in the last 60 days.</div>';
        return;
      }
      // Build day map
      const dayMap = {};
      activity.forEach(d => { dayMap[d.date] = d.sessionCount; });

      // Build GitHub-style grid: weeks as columns, days as rows
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const startDate = new Date(today);
      startDate.setDate(startDate.getDate() - 59);
      // Align to Monday
      const startDay = startDate.getDay();
      const mondayOffset = startDay === 0 ? -6 : 1 - startDay;
      startDate.setDate(startDate.getDate() + mondayOffset);

      const weeks = [];
      const d = new Date(startDate);
      while (d <= today) {
        const week = [];
        for (let dow = 0; dow < 7; dow++) {
          const key = d.toISOString().slice(0, 10);
          const count = dayMap[key] || 0;
          const isFuture = d > today;
          week.push({ key, count, level: count === 0 ? 0 : count === 1 ? 1 : 2, hide: isFuture });
          d.setDate(d.getDate() + 1);
        }
        weeks.push(week);
      }

      let html = '<div class="streak-heatmap"><div class="heatmap-grid" style="display:flex;gap:3px">';
      weeks.forEach(week => {
        html += '<div style="display:flex;flex-direction:column;gap:3px">';
        week.forEach(cell => {
          if (cell.hide) {
            html += '<div class="heatmap-cell" style="visibility:hidden"></div>';
          } else {
            const dt = new Date(cell.key);
            const title = `${this.formatDateFull(dt)} — ${cell.count} session${cell.count !== 1 ? 's' : ''}`;
            html += `<div class="heatmap-cell level-${cell.level}" title="${title}"></div>`;
          }
        });
        html += '</div>';
      });
      html += '</div>';
      html += '<div class="heatmap-legend"><span>Less</span><div class="heatmap-cell level-0"></div><div class="heatmap-cell level-1"></div><div class="heatmap-cell level-2"></div><span>More</span></div>';
      html += '</div>';
      container.innerHTML = html;
    } catch {
      container.innerHTML = '<div class="up-empty" style="padding:12px">Couldn\'t load activity.</div>';
    }
  },

  _renderProfileAbout(p, targetId) {
    const esc = s => String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    const el = document.getElementById(targetId || 'up-about');
    const prefix = targetId ? targetId.replace('-about', '') : 'up';
    const bio = p.bio ? `<p class="up-about-bio">${esc(p.bio)}</p>` : (p.isOwnProfile ? '<p class="up-about-bio" style="color:var(--text-muted)">You haven\'t written a bio yet. <a href="javascript:void(0)" onclick="App.switchView(\'settings\')">Add a bio →</a></p>' : '<p class="up-about-bio" style="color:var(--text-muted)">This writer hasn\'t written a bio yet.</p>');
    const joinDate = this.formatDateFull(p.createdAt);
    const { level } = this.calcXPLevel ? this.calcXPLevel(p.xp || 0) : { level: p.level || 0 };
    // Format total writing time
    const totalSecs = p.totalWritingTime || 0;
    const hrs = Math.floor(totalSecs / 3600);
    const mins = Math.floor((totalSecs % 3600) / 60);
    const timeStr = hrs > 0 ? `${hrs}h ${mins}m` : `${mins}m`;
    const achievements = this._getProfileAchievements(p);
    const earnedAch = achievements.filter(a => a.earned);
    const unearnedAch = achievements.filter(a => !a.earned);
    el.innerHTML = `
      ${bio}
      <div class="up-about-stats">
        <div class="up-about-detail"><strong>Member since</strong> ${joinDate}</div>
        <div class="up-about-detail"><strong>Level</strong> ${level}</div>
        <div class="up-about-detail"><strong>XP</strong> ${(p.xp || 0).toLocaleString()}</div>
        <div class="up-about-detail"><strong>Writing Time</strong> ${timeStr}</div>
      </div>
      <div class="up-activity-stats" style="margin-top:16px">
        <div class="up-stat-card up-stat-words"><div class="up-stat-icon" aria-hidden="true"></div><div class="up-stat-value">${(p.totalWords || 0).toLocaleString()}</div><div class="up-stat-label">Total Words</div></div>
        <div class="up-stat-card up-stat-sessions"><div class="up-stat-icon" aria-hidden="true"></div><div class="up-stat-value">${p.totalSessions || 0}</div><div class="up-stat-label">Sessions</div></div>
        <div class="up-stat-card up-stat-streak"><div class="up-stat-icon" aria-hidden="true"></div><div class="up-stat-value">${p.streak || 0}</div><div class="up-stat-label">Day Streak</div></div>
        <div class="up-stat-card up-stat-best"><div class="up-stat-icon" aria-hidden="true"></div><div class="up-stat-value">${p.longestStreak || 0}</div><div class="up-stat-label">Best Streak</div></div>
      </div>
      <div class="up-about-achievements">
        <h3 class="up-about-achievements-title">Achievements</h3>
        <div class="up-achievements-grid">
          ${earnedAch.map(a => `
            <div class="achievement-card earned">
              <div class="achievement-icon">${a.icon}</div>
              <h3>${a.name}</h3>
              <p>${a.description}</p>
            </div>
          `).join('')}
          ${unearnedAch.map(a => `
            <div class="achievement-card">
              <div class="achievement-icon">${a.icon}</div>
              <h3>${a.name}</h3>
              <p>${a.description}</p>
            </div>
          `).join('')}
        </div>
      </div>
    `;
  },

  _followButtonContent(isFollowing) {
    if (!isFollowing) return 'Follow';
    return '<span class="follow-label"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>Following</span><span class="unfollow-label"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>Unfollow</span>';
  },

  async _toggleFollow(btn, profile) {
    if (btn.disabled) return;
    btn.disabled = true;
    const isFollowing = btn.dataset.following === 'true';
    try {
      if (isFollowing) {
        await API.request(`/follow/${profile.id}`, { method: 'DELETE' });
        btn.dataset.following = 'false';
        btn.classList.remove('following');
        btn.innerHTML = this._followButtonContent(false);
        btn.setAttribute('aria-label', `Follow ${profile.name}`);
        const countEl = document.querySelector('.up-stats strong');
        if (countEl) countEl.textContent = Math.max(0, parseInt(countEl.textContent) - 1);
      } else {
        const res = await API.request(`/follow/${profile.id}`, { method: 'POST' });
        btn.dataset.following = 'true';
        btn.classList.add('following');
        btn.innerHTML = this._followButtonContent(true);
        btn.setAttribute('aria-label', `Unfollow ${profile.name}`);
        const countEl = document.querySelector('.up-stats strong');
        if (countEl) countEl.textContent = res.followerCount;
      }
    } catch (err) {
      this.toast(err.message || 'Failed', 'error');
    }
    btn.disabled = false;
  },

  // ===== FOLLOWERS/FOLLOWING MODAL =====
  async _openFollowList(userId, type) {
    const overlay = document.getElementById('follow-list-overlay');
    const title = document.getElementById('follow-list-title');
    const body = document.getElementById('follow-list-body');
    title.textContent = type === 'followers' ? 'Followers' : 'Following';
    body.innerHTML = '<div class="follow-list-empty">Loading...</div>';
    overlay.classList.add('active');

    try {
      const data = await API.request(`/follow/${encodeURIComponent(userId)}/${type}?limit=50`);
      const list = data[type] || data.users || [];
      if (!list.length) {
        body.innerHTML = `<div class="follow-list-empty">No ${type} yet.</div>`;
        return;
      }
      const esc = s => this.escapeHtml(s);
      body.innerHTML = list.map(u => {
        const avatar = u.avatar
          ? `<img src="${esc(u.avatar)}${u.avatarUpdatedAt ? '?t=' + u.avatarUpdatedAt : ''}" class="fl-avatar" alt="">`
          : `<span class="fl-avatar-fallback">${esc((u.name || '?').charAt(0).toUpperCase())}</span>`;
        const uname = u.username ? `<div class="fl-username">${App.profileLink(u.username)}</div>` : '';
        const pro = u.plan === 'premium' ? ' <span class="pro-inline-badge" style="font-size:9px;padding:1px 4px">PRO</span>' : '';
        return `<div class="follow-list-item">${avatar}<div class="fl-info"><div class="fl-name">${esc(u.name)}${pro}</div>${uname}</div></div>`;
      }).join('');
    } catch (err) {
      body.innerHTML = `<div class="follow-list-empty">Failed to load.</div>`;
    }
  },

  _closeFollowList() {
    document.getElementById('follow-list-overlay').classList.remove('active');
  },

  _initFollowListModal() {
    const overlay = document.getElementById('follow-list-overlay');
    const close = document.getElementById('follow-list-close');
    if (!overlay || !close) return;
    close.addEventListener('click', () => this._closeFollowList());
    overlay.addEventListener('click', (e) => { if (e.target === overlay) this._closeFollowList(); });

    // Delegated click on .up-stat-link (followers, following, stories)
    document.addEventListener('click', (e) => {
      const stat = e.target.closest('.up-stat-link');
      if (!stat) return;
      const userId = stat.dataset.userid;
      const type = stat.dataset.type;
      if (type === 'stories') {
        // Switch to Posts tab on whichever profile view is visible
        const isMyProfile = document.getElementById('view-my-profile')?.style.display !== 'none';
        const postsTab = isMyProfile
          ? document.querySelector('[data-mptab="posts"]')
          : document.querySelector('.up-tab[data-uptab="posts"]');
        if (postsTab) postsTab.click();
        return;
      }
      if (userId && type) this._openFollowList(userId, type);
    });

    // Close modal and navigate when a username link inside the modal is clicked
    document.getElementById('follow-list-body').addEventListener('click', (e) => {
      const link = e.target.closest('.username-link');
      if (link) this._closeFollowList();
    });

    // Back button on user-profile view
    const upBackBtn = document.getElementById('up-back-btn');
    if (upBackBtn) {
      upBackBtn.addEventListener('click', () => {
        if (this._profileReturnView) {
          this.switchView(this._profileReturnView);
          this._profileReturnView = null;
        } else {
          history.back();
        }
      });
    }
  },

  // ===== HOVER CARD =====
  _hoverCardEl: null,
  _hoverCardShowTimeout: null,
  _hoverCardHideTimeout: null,
  _hoverCardLink: null,

  _scheduleHideHoverCard() {
    clearTimeout(this._hoverCardShowTimeout);
    clearTimeout(this._hoverCardHideTimeout);
    this._hoverCardHideTimeout = setTimeout(() => {
      if (this._hoverCardEl) this._hoverCardEl.style.display = 'none';
      this._hoverCardLink = null;
    }, 150);
  },

  _initHoverCards() {
    if (this._hoverCardEl) return;
    const card = document.createElement('div');
    card.className = 'profile-hover-card';
    card.style.display = 'none';
    document.body.appendChild(card);
    this._hoverCardEl = card;

    card.addEventListener('mouseenter', () => {
      clearTimeout(this._hoverCardHideTimeout);
    });
    card.addEventListener('mouseleave', () => this._scheduleHideHoverCard());

    // Delegate hover events on username links.
    // Track the latest cursor position relative to the hovered link so we
    // can position the card a CONSTANT visual distance from the cursor —
    // independent of font metrics / line-leading / device DPI.
    document.addEventListener('mouseenter', (e) => {
      const link = e.target.closest && e.target.closest('.username-link');
      if (!link) return;
      const username = link.dataset.username;
      if (!username) return;
      clearTimeout(this._hoverCardHideTimeout);
      clearTimeout(this._hoverCardShowTimeout);
      this._hoverCardLink = link;
      this._hoverCardCursor = { x: e.clientX, y: e.clientY };
      this._hoverCardShowTimeout = setTimeout(async () => {
        // Only show if user is still hovering this exact link
        if (this._hoverCardLink !== link || !link.matches(':hover')) return;
        try {
          let data = this._profileCache[username];
          if (!data) {
            data = await API.request(`/profiles/${encodeURIComponent(username)}`);
            this._profileCache[username] = data;
          }
          if (this._hoverCardLink !== link || !link.matches(':hover')) return;
          this._showHoverCard(data, link);
        } catch {}
      }, 600);
    }, true);
    // Refresh cursor position while hovering — the show timer fires after
    // 600ms and the cursor may have moved within the link.
    document.addEventListener('mousemove', (e) => {
      if (!this._hoverCardLink) return;
      const link = e.target.closest && e.target.closest('.username-link');
      if (link === this._hoverCardLink) {
        this._hoverCardCursor = { x: e.clientX, y: e.clientY };
      }
    }, true);

    document.addEventListener('mouseleave', (e) => {
      const link = e.target.closest && e.target.closest('.username-link');
      if (!link) return;
      this._scheduleHideHoverCard();
    }, true);

    // Safety net: if pointer leaves the page entirely, hide card
    document.addEventListener('mouseleave', () => this._scheduleHideHoverCard());
    window.addEventListener('blur', () => {
      clearTimeout(this._hoverCardShowTimeout);
      clearTimeout(this._hoverCardHideTimeout);
      if (this._hoverCardEl) this._hoverCardEl.style.display = 'none';
      this._hoverCardLink = null;
    });
  },

  _showHoverCard(profile, anchor) {
    const card = this._hoverCardEl;
    const esc = s => String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
    const initialsFor = n => (n||'?').split(' ').map(w=>w[0]).join('').toUpperCase().slice(0,2);
    const avatar = profile.avatar
      ? `<img src="${esc(profile.avatar)}?t=${profile.avatarUpdatedAt || 0}" alt="" class="hc-avatar-img">`
      : `<span class="hc-avatar-fallback">${esc(initialsFor(profile.name))}</span>`;

    card.innerHTML = `
      <div class="hc-header">
        <div class="hc-avatar">${avatar}</div>
        <div class="hc-info">
          <div style="display:flex;align-items:center;gap:6px"><strong>${esc(profile.name)}</strong>${profile.plan === 'premium' ? '<span class="pro-nav-badge" style="font-size:8px;padding:1px 4px">PRO</span>' : ''}</div>
          <div class="hc-handle">@${esc(profile.username)}</div>
        </div>
      </div>
      <div class="hc-stats">
        <span>Lvl ${profile.level || 0}</span>
        <span>${profile.streak || 0}d streak</span>
        <span>${profile.storyCount || 0} stories</span>
        <span>${profile.followerCount || 0} followers</span>
      </div>
    `;

    // Position relative to the CURSOR — gives a constant visual gap on
    // every device, font, and zoom level. Falls back to the link's
    // bounding rect if cursor wasn't captured (e.g., focus via keyboard).
    card.style.left = '-9999px';
    card.style.top = '0px';
    card.style.display = 'block';
    const cardRect = card.getBoundingClientRect();
    const GAP = 14; // constant visual offset below cursor in CSS pixels
    let top, left;
    if (this._hoverCardCursor) {
      top = this._hoverCardCursor.y + GAP;
      left = this._hoverCardCursor.x - 20; // small left-bias so cursor sits over the card
    } else {
      const rects = anchor.getClientRects();
      const rect = rects.length ? rects[rects.length - 1] : anchor.getBoundingClientRect();
      top = rect.bottom + GAP;
      left = rect.left;
    }
    // Flip above the cursor if there's no room below
    if (top + cardRect.height > window.innerHeight - 8) {
      top = (this._hoverCardCursor ? this._hoverCardCursor.y : top) - cardRect.height - GAP;
    }
    // Clamp horizontally to viewport
    if (left + cardRect.width > window.innerWidth - 8) left = window.innerWidth - cardRect.width - 8;
    card.style.top = `${Math.max(8, top)}px`;
    card.style.left = `${Math.max(8, left)}px`;
  },

  // Stripe pricing data
  _stripePricing: {
    '1m': { price: '2.99', period: '/month', label: '1 month', shortLabel: '1 Mo', stripeUzs: 25000, savings: null },
    '3m': { price: '4.99', period: '/3 months', label: '3 months', shortLabel: '3 Mo', stripeUzs: 62000, savings: 'Popular' },
    '6m': { price: '8.99', period: '/6 months', label: '6 months', shortLabel: '6 Mo', stripeUzs: 112000, savings: 'Best value' }
  },
  _selectedDuration: '1m',
  _defaultLocalPrices: { '1m': 24990, '3m': 59990, '6m': 99990 },

  _formatSom(amount) {
    const n = Number(amount || 0);
    return n ? `${n.toLocaleString('en-US')} so'm` : 'Not available';
  },

  _localPrice(duration) {
    return Number((this._payCfg && this._payCfg.uzs && this._payCfg.uzs[duration]) || this._defaultLocalPrices[duration] || 0);
  },

  _paymentLogo(provider, extraClass = '') {
    if (provider === 'stripe') return `<img src="/img/stripe.svg?v=1" alt="Stripe" class="pay-logo pay-logo-stripe ${extraClass}">`;
    if (provider === 'click') return `<img src="/img/click-logo.png?v=1" alt="Click" class="pay-logo pay-logo-click ${extraClass}" data-chip="click">`;
    return `<span class="pay-chip pay-chip-${provider} ${extraClass}">${provider}</span>`;
  },

  _bindPayLogoFallbacks(root = document) {
    root.querySelectorAll('.pay-logo[data-chip]').forEach(img => {
      if (img._fallbackBound) return;
      img._fallbackBound = true;
      img.addEventListener('error', () => {
        const k = img.dataset.chip;
        const span = document.createElement('span');
        span.className = `pay-chip pay-chip-${k}`;
        span.textContent = img.alt || k;
        img.replaceWith(span);
      });
    });
  },

  _upgradeSomPriceMarkup(duration) {
    if (duration === '1m') {
      return '<span class="uzs-price-offer"><s class="uzs-price-original">35,990</s><strong>~25,000 UZS</strong></span>';
    }
    return this._formatSom(this._localPrice(duration));
  },

  _renderUpgradePriceRows() {
    return Object.entries(this._stripePricing).map(([duration, d]) => {
      return `<button type="button" class="upgrade-price-option${duration === this._selectedDuration ? ' active' : ''}" data-upgrade-duration="${duration}" aria-pressed="${duration === this._selectedDuration}">
        <div class="upgrade-price-option-main">
          <strong>$${d.price}</strong>
          <span>${d.period}</span>
        </div>
        <div class="upgrade-price-option-payments">
          <div class="upgrade-payment-logos">
            ${this._paymentLogo('stripe')}
            ${this._paymentLogo('click')}
          </div>
          <span class="upgrade-price-som">${this._upgradeSomPriceMarkup(duration)}</span>
        </div>
      </button>`;
    }).join('');
  },

  loadUpgrade() {
    const el = document.getElementById('upgrade-plan-cards');
    if (!el) return;
    const isPro = this.user && this.user.plan === 'premium';
    const isStripe = this.user && (this.user.planSource === 'stripe' || this.user.planSource === 'trial');

    const freeFeatures = [
      '3 writing sessions per day',
      'Timed sessions (30, 45 & 60 min)',
      'Dangerous mode (fixed timer)',
      'Streak tracking & tree growth',
      'XP / Level system',
      'Friends & duels',
      'Document sharing'
    ];
    const proFeatures = [
      'Unlimited writing sessions',
      'Everything in Free',
      'All timer options + custom',
      'Custom danger inactivity timer',
      'YouTube background music',
      'Larger word & editing limits',
      'Folders & pinned documents',
      'Export to PDF',
      'Full session analytics',
      'Username change 3x/month',
      'Pro badge on leaderboard',
      'Priority support'
    ];

    const freeExcludedFeatures = proFeatures.filter(feature => ![
      'Everything in Free', 'Larger word & editing limits',
      'Username change 3x/month', 'Pro badge on leaderboard'
    ].includes(feature));

    const expiryInfo = isPro && this.user.planExpiresAt && this.user.planExpiresAt !== 'infinite'
      ? ` · expires ${this.formatDateFull(this.user.planExpiresAt)}`
      : (isPro && this.user.planExpiresAt === 'infinite' ? ' · Lifetime' : '');

    const canTrial = !isPro && !this.user.trialUsed;
    const dur = this._stripePricing[this._selectedDuration];

    el.innerHTML = `
      <div class="upgrade-card${!isPro ? ' upgrade-card-current' : ''}" style="animation-delay:0.1s">
        <div class="upgrade-card-head">
          <h3 class="upgrade-card-name">Free</h3>
          <p class="upgrade-card-desc">Perfect for getting started with focused writing.</p>
          <div class="upgrade-card-price">
            <span class="upgrade-price-dollar">$</span><span class="upgrade-price-amount">0</span><span class="upgrade-price-period">/mo</span>
          </div>
          <div class="upgrade-price-spacer">Free forever</div>
        </div>
        <div class="upgrade-card-btn-wrap">
          ${!isPro ? '<button class="upgrade-card-btn" disabled>Current plan</button>' : '<button class="upgrade-card-btn" disabled>Free plan</button>'}
        </div>
        <div class="upgrade-card-divider"></div>
        <div class="upgrade-card-features">
          <h4>Features</h4>
          <ul>${freeFeatures.map(f => `<li>${f}</li>`).join('')}</ul>
          <h4 class="upgrade-excluded-heading">Not included in Free</h4>
          <ul aria-label="Pro-only features">${freeExcludedFeatures.map(f => `<li class="feature-unavailable">${f}</li>`).join('')}</ul>
        </div>
      </div>

      <div class="upgrade-card upgrade-card-featured${isPro ? ' upgrade-card-current' : ''}" style="animation-delay:0.2s">
        <div class="upgrade-card-head">
          <h3 class="upgrade-card-name">Pro</h3>
          <p class="upgrade-card-desc">Keep writing beyond the daily limit. Choose your own timers and keep your drafts organised.</p>
          ${isPro ? (() => {
            const u = this.user;
            const src = u.planSource === 'trial' ? 'Free Trial' : u.planSource === 'stripe' ? 'Stripe' : u.planSource === 'admin' ? 'Admin' : u.planSource === 'referral' ? 'Referral' : u.planSource || 'Unknown';
            const durLabel = u.planDuration === '6m' ? '6-month' : u.planDuration === '3m' ? '3-month' : u.planDuration === '1m' ? 'Monthly' : '';
            const renewsAt = u.planExpiresAt && u.planExpiresAt !== 'infinite' ? this.formatDateFull(u.planExpiresAt) : null;
            const startedAt = u.planStartedAt ? this.formatDateFull(u.planStartedAt) : null;
            return `
          <div class="upgrade-pro-status">
            <div class="upgrade-pro-status-row"><span class="upgrade-pro-label">Plan</span><span class="upgrade-pro-value">${durLabel ? durLabel + ' Pro' : 'Pro'}</span></div>
            <div class="upgrade-pro-status-row"><span class="upgrade-pro-label">Source</span><span class="upgrade-pro-value">${src}</span></div>
            ${startedAt ? `<div class="upgrade-pro-status-row"><span class="upgrade-pro-label">Started</span><span class="upgrade-pro-value">${startedAt}</span></div>` : ''}
            ${u.cancelAtPeriodEnd && renewsAt
              ? `<div class="upgrade-pro-status-row"><span class="upgrade-pro-label" style="color:var(--danger);font-weight:700">Cancelled</span><span class="upgrade-pro-value" style="color:var(--danger);font-weight:700">Ends ${renewsAt}</span></div>`
              : (renewsAt ? `<div class="upgrade-pro-status-row"><span class="upgrade-pro-label">Renews</span><span class="upgrade-pro-value">${renewsAt}</span></div>` : '')}
            ${u.planExpiresAt === 'infinite' ? `<div class="upgrade-pro-status-row"><span class="upgrade-pro-label">Duration</span><span class="upgrade-pro-value">Lifetime</span></div>` : ''}
          </div>`;
          })() : `
          <div class="upgrade-payment-comparison">
            ${this._renderUpgradePriceRows()}
          </div>
          `}
        </div>
        <div class="upgrade-card-btn-wrap">
          ${isPro
            ? `<button class="upgrade-card-btn upgrade-card-btn-primary" disabled>Current plan${expiryInfo}</button>
               ${isStripe ? '<button class="upgrade-card-btn upgrade-manage-billing-btn" id="manage-billing-btn" style="margin-top:8px">Manage Billing</button>' : ''}`
            : `<button class="upgrade-card-btn upgrade-card-btn-primary" id="purchase-plan-btn">Choose payment for ${dur.label}</button>
               <p class="upgrade-billing-note">Stripe renews automatically. Click is a one-time payment for the selected period.</p>
               ${canTrial ? `<div class="upgrade-trial-offer">
                 <button type="button" class="upgrade-trial-link" id="start-trial-link" aria-describedby="upgrade-trial-terms">Try Pro free for 7 days</button>
                 <p id="upgrade-trial-terms">Via Stripe · $0 today, then $${dur.price}${dur.period}. Renews automatically. Cancel in Manage Billing before day 7 to avoid the charge.</p>
               </div>` : ''}`
          }
        </div>
        <div class="upgrade-card-divider"></div>
        <div class="upgrade-card-features">
          <h4>Features</h4>
          <ul>${proFeatures.map(f => `<li>${f}</li>`).join('')}</ul>
        </div>
      </div>
    `;

    this._bindPayLogoFallbacks(el);

    // Bind purchase button
    const purchaseBtn = document.getElementById('purchase-plan-btn');
    if (purchaseBtn) {
      purchaseBtn.addEventListener('click', () => this.openPaymentChoiceModal());
    }

    el.querySelectorAll('[data-upgrade-duration]').forEach(btn => {
      btn.addEventListener('click', () => {
        this._selectedDuration = btn.dataset.upgradeDuration;
        this.loadUpgrade();
        el.querySelector(`[data-upgrade-duration="${this._selectedDuration}"]`)?.focus({ preventScroll: true });
      });
    });

    // Bind trial link
    const trialLink = document.getElementById('start-trial-link');
    if (trialLink) {
      trialLink.addEventListener('click', () => this._startCheckout(true));
    }

    // Bind manage billing button
    const billingBtn = document.getElementById('manage-billing-btn');
    if (billingBtn) {
      billingBtn.addEventListener('click', () => this._openBillingPortal());
    }

    // Bind subscription history button (idempotent — replace handler)
    const subHistBtn = document.getElementById('sub-history-btn');
    if (subHistBtn && !subHistBtn._bound) {
      subHistBtn._bound = true;
      subHistBtn.addEventListener('click', () => this.openSubscriptionHistory());
    }
    const subHistClose = document.getElementById('sub-history-close');
    if (subHistClose && !subHistClose._bound) {
      subHistClose._bound = true;
      subHistClose.addEventListener('click', () => this.closeSubscriptionHistory());
    }
    const subHistOverlay = document.getElementById('sub-history-sidebar-overlay');
    if (subHistOverlay && !subHistOverlay._bound) {
      subHistOverlay._bound = true;
      subHistOverlay.addEventListener('click', () => this.closeSubscriptionHistory());
    }

    // Local (UZS) payment options + "secure payment via" logos, gated by server config
    this._loadPaymentsConfig().then(() => this._renderUpgradePayments(isPro));
  },

  async _loadPaymentsConfig() {
    if (this._payCfg) return this._payCfg;
    try {
      const res = await fetch('/api/payments/config');
      this._payCfg = await res.json();
    } catch {
      this._payCfg = { providers: { stripe: true }, localEnabled: false, uzs: {} };
    }
    return this._payCfg;
  },

  _renderUpgradePayments(isPro) {
    const cfg = this._payCfg || { providers: {}, localEnabled: false };
    const p = cfg.providers || {};

    const comparison = document.querySelector('#upgrade-plan-cards .upgrade-payment-comparison');
    if (comparison) comparison.querySelectorAll('[data-upgrade-duration]').forEach(button => {
      button.querySelector('.upgrade-price-som').innerHTML = this._upgradeSomPriceMarkup(button.dataset.upgradeDuration);
    });
    const trialOffer = document.querySelector('.upgrade-trial-offer');
    if (trialOffer) trialOffer.hidden = p.stripe === false;

    // The old separate UZS panel is intentionally empty now. The purchase flow
    // chooses duration + provider inside the in-app payment modal.
    const el = document.getElementById('upgrade-payments');
    if (el) {
      el.innerHTML = '';
    }

    // "Secure payment via" logos — centered, just below the hero subtitle.
    const logosEl = document.getElementById('upgrade-pay-logos');
    if (logosEl) {
      const logos = [];
      if (p.stripe !== false) logos.push('<img src="/img/stripe.svg?v=1" alt="Stripe" class="pay-logo pay-logo-stripe">');
      if (p.click) logos.push(this._paymentLogo('click'));
      logosEl.innerHTML = `<div class="pricing-payments"><span class="pricing-payments-label">Secure payment via</span><div class="pricing-payments-logos">${logos.join('')}</div></div>`;
      this._bindPayLogoFallbacks(logosEl);
    }
  },

  async openPaymentChoiceModal() {
    await this._loadPaymentsConfig();
    let modal = document.getElementById('payment-choice-modal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'payment-choice-modal';
      modal.className = 'payment-choice-modal';
      document.body.appendChild(modal);
    }

    const cfg = this._payCfg || { providers: {}, uzs: {} };
    const providers = cfg.providers || {};
    const hasStripe = providers.stripe !== false;
    const hasClick = !!providers.click && !!cfg.localEnabled;
    const selectedProvider = hasClick ? 'click' : hasStripe ? 'stripe' : null;
    const selectedDuration = this._selectedDuration || '1m';

    modal.innerHTML = `<div class="payment-choice-backdrop" data-close-payment-modal></div>
      <div class="payment-choice-dialog" role="dialog" aria-modal="true" aria-labelledby="payment-choice-title">
        <button class="payment-choice-close" type="button" data-close-payment-modal aria-label="Close">&times;</button>
        <div class="payment-choice-head">
          <span class="payment-choice-kicker">Choose your Pro plan</span>
          <h3 id="payment-choice-title">Select duration and payment method</h3>
          <p>Choose Stripe for international cards or Click for local UZS payment.</p>
        </div>
        <div class="payment-choice-section">
          <label>Duration</label>
          <div class="payment-choice-durations">
            ${Object.entries(this._stripePricing).map(([duration, d]) => `<button type="button" class="payment-choice-duration${duration === selectedDuration ? ' active' : ''}" data-duration="${duration}">
              <strong>${d.shortLabel}</strong>
              <span>$${d.price} ${d.period}</span>
            </button>`).join('')}
          </div>
        </div>
        <div class="payment-choice-section">
          <label>Payment method</label>
          <div class="payment-choice-methods">
            ${hasStripe ? `<button type="button" class="payment-choice-method${selectedProvider === 'stripe' ? ' active' : ''}" data-provider="stripe">
              ${this._paymentLogo('stripe')}
              <span class="payment-choice-method-copy"><strong>Stripe</strong><small data-stripe-price></small></span>
            </button>` : ''}
            ${hasClick ? `<button type="button" class="payment-choice-method${selectedProvider === 'click' ? ' active' : ''}" data-provider="click">
              ${this._paymentLogo('click')}
              <span class="payment-choice-method-copy"><strong>Click</strong><small data-click-price></small></span>
            </button>` : ''}
          </div>
        </div>
        <div class="payment-choice-summary" aria-live="polite" aria-atomic="true">
          <div><span data-offer-label></span><strong data-offer-total></strong></div>
          <p data-offer-terms></p>
        </div>
        <button type="button" class="payment-choice-continue" data-payment-continue>Continue</button>
        <p class="payment-choice-footnote">Review your order on the provider’s secure checkout before paying.</p>
      </div>`;

    const state = { duration: selectedDuration, provider: selectedProvider };
    const updatePrices = () => {
      const stripe = this._stripePricing[state.duration];
      const local = this._localPrice(state.duration);
      const stripeLabel = modal.querySelector('[data-stripe-price]');
      const clickLabel = modal.querySelector('[data-click-price]');
      if (stripeLabel) stripeLabel.textContent = `$${stripe.price} ${stripe.period}`;
      if (clickLabel) clickLabel.textContent = `${this._formatSom(local)} for ${stripe.label}`;
      const isClick = state.provider === 'click';
      const amount = isClick ? this._formatSom(local) : `$${stripe.price}`;
      const next = modal.querySelector('[data-payment-continue]');
      modal.querySelector('[data-offer-label]').textContent = `Pro · ${stripe.label}`;
      modal.querySelector('[data-offer-total]').textContent = state.provider ? amount : 'Unavailable';
      modal.querySelector('[data-offer-terms]').textContent = !state.provider
        ? 'Payments are currently unavailable. Please try again later.'
        : isClick
          ? `One payment of ${amount} for ${{ '1m': 30, '3m': 90, '6m': 180 }[state.duration]} days of Pro. No automatic renewal.`
          : `${amount} charged at checkout, then every ${stripe.label}. Cancel future renewals in Manage Billing; access continues until the paid period ends.`;
      next.textContent = state.provider ? `Continue with ${isClick ? 'Click' : 'Stripe'} · ${amount}` : 'Payments unavailable';
      next.disabled = !state.provider;
      modal.querySelectorAll('[data-duration]').forEach(b => {
        const option = this._stripePricing[b.dataset.duration];
        b.setAttribute('aria-pressed', String(b.dataset.duration === state.duration));
        b.querySelector('span').textContent = isClick
          ? `${this._formatSom(this._localPrice(b.dataset.duration))} total`
          : `$${option.price} ${option.period}`;
      });
      modal.querySelectorAll('[data-provider]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.provider === state.provider)));
    };
    updatePrices();
    this._bindPayLogoFallbacks(modal);

    const closePaymentChoice = () => {
      modal.classList.remove('active');
      this.loadUpgrade();
      document.getElementById('purchase-plan-btn')?.focus({ preventScroll: true });
    };
    modal.querySelectorAll('[data-close-payment-modal]').forEach(node => {
      node.addEventListener('click', closePaymentChoice);
    });
    modal.onkeydown = event => {
      if (event.key === 'Escape') { event.preventDefault(); closePaymentChoice(); return; }
      if (event.key !== 'Tab') return;
      const controls = [...modal.querySelectorAll('button:not(:disabled)')];
      const first = controls[0], last = controls[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    modal.querySelectorAll('.payment-choice-duration').forEach(btn => {
      btn.addEventListener('click', () => {
        state.duration = btn.dataset.duration;
        this._selectedDuration = state.duration;
        modal.querySelectorAll('.payment-choice-duration').forEach(b => b.classList.toggle('active', b === btn));
        updatePrices();
      });
    });
    modal.querySelectorAll('.payment-choice-method').forEach(btn => {
      btn.addEventListener('click', () => {
        state.provider = btn.dataset.provider;
        modal.querySelectorAll('.payment-choice-method').forEach(b => b.classList.toggle('active', b === btn));
        updatePrices();
      });
    });
    modal.querySelector('[data-payment-continue]')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      if (state.provider === 'click') await this._payWithProvider('click', btn, state.duration);
      else await this._startCheckout(false, state.duration, btn);
    });

    modal.classList.add('active');
    modal.querySelector('.payment-choice-close')?.focus({ preventScroll: true });
  },

  async _payWithProvider(provider, btn, duration = this._selectedDuration) {
    const original = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Redirecting…'; }
    try {
      const res = await fetch(`/api/${provider}/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${API.getToken()}` },
        body: JSON.stringify({ duration })
      });
      const data = await res.json();
      if (data.url) { window.location.href = data.url; return; }
      this.toast(data.error || 'Could not start payment.', 'error');
    } catch {
      this.toast('Could not start payment.', 'error');
    }
    if (btn) { btn.disabled = false; btn.textContent = original; }
  },

  async openSubscriptionHistory() {
    const modal = document.getElementById('sub-history-modal');
    const overlay = document.getElementById('sub-history-sidebar-overlay');
    const body = document.getElementById('sub-history-body');
    if (!modal || !body) return;

    body.innerHTML = '<p style="text-align:center;color:var(--text-muted);padding:30px 0">Loading...</p>';
    modal.classList.add('active');
    overlay.classList.add('active');

    try {
      const res = await fetch('/api/stripe/history', {
        headers: { 'Authorization': `Bearer ${API.getToken()}` }
      });
      if (!res.ok) throw new Error('Failed to load');
      const data = await res.json();
      body.innerHTML = this._renderSubscriptionHistory(data);
    } catch {
      body.innerHTML = '<p style="text-align:center;color:var(--danger);padding:30px 0">Failed to load history</p>';
    }
  },

  closeSubscriptionHistory() {
    document.getElementById('sub-history-modal')?.classList.remove('active');
    document.getElementById('sub-history-sidebar-overlay')?.classList.remove('active');
  },

  _renderSubscriptionHistory(data) {
    const fmtDate = (iso) => iso ? this.formatDateFull(iso) : '—';
    const fmtAmount = (cents, currency) => {
      if (cents == null) return null;
      const sym = (currency || 'usd').toLowerCase() === 'usd' ? '$' : '';
      return `${sym}${(cents / 100).toFixed(2)}`;
    };
    const durLabel = (d) => d === '6m' ? '6-month' : d === '3m' ? '3-month' : d === '1m' ? 'Monthly' : '';

    const cur = data.currentPlan || {};
    const isPro = cur.plan === 'premium';
    const currentBlock = `
      <div class="sub-history-current">
        <div class="sub-history-current-row">
          <span class="sub-history-current-label">Status</span>
          <span class="sub-history-current-value">${isPro ? 'Premium · Active' : 'Free'}</span>
        </div>
        ${isPro && cur.planSource ? `<div class="sub-history-current-row"><span class="sub-history-current-label">Source</span><span class="sub-history-current-value">${this.escapeHtml(cur.planSource)}</span></div>` : ''}
        ${isPro && cur.planDuration ? `<div class="sub-history-current-row"><span class="sub-history-current-label">Plan</span><span class="sub-history-current-value">${durLabel(cur.planDuration) || cur.planDuration}</span></div>` : ''}
        ${isPro && cur.planStartedAt ? `<div class="sub-history-current-row"><span class="sub-history-current-label">Started</span><span class="sub-history-current-value">${fmtDate(cur.planStartedAt)}</span></div>` : ''}
        ${isPro && cur.planExpiresAt && cur.planExpiresAt !== 'infinite'
          ? (cur.cancelAtPeriodEnd
            ? `<div class="sub-history-current-row"><span class="sub-history-current-label" style="color:var(--danger);font-weight:700">Cancelled</span><span class="sub-history-current-value" style="color:var(--danger);font-weight:700">Ends ${fmtDate(cur.planExpiresAt)}</span></div>`
            : `<div class="sub-history-current-row"><span class="sub-history-current-label">Renews</span><span class="sub-history-current-value">${fmtDate(cur.planExpiresAt)}</span></div>`)
          : ''}
        ${cur.planExpiresAt === 'infinite' ? `<div class="sub-history-current-row"><span class="sub-history-current-label">Duration</span><span class="sub-history-current-value">Lifetime</span></div>` : ''}
        <div class="sub-history-current-row"><span class="sub-history-current-label">Trial used</span><span class="sub-history-current-value">${cur.trialUsed ? 'Yes' : 'No'}</span></div>
      </div>`;

    const events = data.events || [];
    if (events.length === 0) {
      return currentBlock + '<p style="text-align:center;color:var(--text-muted);padding:30px 0">No history yet</p>';
    }

    const sameDay = (a, b) => a && b && a.slice(0, 10) === b.slice(0, 10);
    const invoiceLink = (url) => url
      ? `<a href="${url}" target="_blank" rel="noopener" class="sub-history-entry-amount-muted" style="color:var(--accent);text-decoration:none">View invoice</a>`
      : '';

    const rows = events.map(e => {
      let title = '';
      let amountHtml = '';
      let metaParts = [fmtDate(e.timestamp)];
      let subtitleParts = [];

      switch (e.type) {
        case 'stripe_invoice': {
          const isCreate = e.details.billingReason === 'subscription_create';
          const isRenewal = e.details.billingReason === 'subscription_cycle';
          const isTrial = !!e.details.isTrial;
          const isPromo = !!e.details.isFullyDiscounted;
          const isPaid = !isTrial && !isPromo && e.details.amountPaid > 0;

          let label, tag;
          if (isCreate && isTrial) {
            label = 'Free trial started';
            tag = '<span class="sub-history-tag sub-history-tag-trial">Trial</span>';
          } else if (isCreate && isPromo) {
            label = 'Subscription started';
            const pctTag = e.details.couponPercent ? `${e.details.couponPercent}% off` : 'Promo';
            tag = `<span class="sub-history-tag sub-history-tag-promo">${pctTag}</span>`;
          } else if (isCreate) {
            label = 'Subscription started';
            tag = '<span class="sub-history-tag sub-history-tag-paid">Paid</span>';
          } else if (isRenewal && isPromo) {
            label = 'Subscription renewed';
            tag = `<span class="sub-history-tag sub-history-tag-promo">${e.details.couponPercent ? e.details.couponPercent + '% off' : 'Promo'}</span>`;
          } else if (isRenewal) {
            label = 'Subscription renewed';
            tag = '<span class="sub-history-tag sub-history-tag-renewed">Renewed</span>';
          } else {
            label = 'Invoice';
            tag = '<span class="sub-history-tag sub-history-tag-paid">Paid</span>';
          }
          title = `${label} ${tag}`;

          // Coupon name as a subtitle line if a discount was applied
          if (e.details.couponName) {
            subtitleParts.push(this.escapeHtml(e.details.couponName));
          }

          if (isTrial) {
            amountHtml = `<div class="sub-history-entry-amount" style="color:var(--text-muted)">Free</div>${invoiceLink(e.details.hostedInvoiceUrl)}`;
          } else if (isPromo) {
            const origAmt = fmtAmount(e.details.subtotal, e.details.currency);
            amountHtml = `<div class="sub-history-entry-amount" style="color:var(--text-muted)">Free</div>${origAmt ? `<div class="sub-history-entry-amount-muted" style="text-decoration:line-through">${origAmt}</div>` : ''}${invoiceLink(e.details.hostedInvoiceUrl)}`;
          } else {
            const amt = fmtAmount(e.details.amountPaid, e.details.currency);
            amountHtml = `<div class="sub-history-entry-amount">${amt || '—'}</div>${invoiceLink(e.details.hostedInvoiceUrl)}`;
          }
          break;
        }
        case 'stripe_subscription_created': {
          const isTrial = e.source === 'trial';
          title = `${isTrial ? 'Free trial started' : 'Subscription started'} ${isTrial ? '<span class="sub-history-tag sub-history-tag-trial">Trial</span>' : '<span class="sub-history-tag sub-history-tag-paid">Paid</span>'}`;
          if (e.duration) metaParts.push(durLabel(e.duration) || e.duration);
          break;
        }
        case 'stripe_payment_verified': {
          const isTrial = e.source === 'trial';
          title = `${isTrial ? 'Trial activated' : 'Payment verified'} ${isTrial ? '<span class="sub-history-tag sub-history-tag-trial">Trial</span>' : '<span class="sub-history-tag sub-history-tag-paid">Paid</span>'}`;
          if (e.duration) metaParts.push(durLabel(e.duration) || e.duration);
          break;
        }
        case 'stripe_subscription_renewed':
          title = `Subscription renewed <span class="sub-history-tag sub-history-tag-renewed">Renewed</span>`;
          if (e.duration) metaParts.push(durLabel(e.duration) || e.duration);
          break;
        case 'stripe_subscription_cancelled':
          title = `Subscription cancelled <span class="sub-history-tag sub-history-tag-cancelled">Cancelled</span>`;
          break;
        case 'stripe_subscription_auto_cancelled':
          title = `Auto-cancelled (payment failed) <span class="sub-history-tag sub-history-tag-cancelled">Cancelled</span>`;
          break;
        case 'stripe_subscription_will_cancel': {
          const endsAt = e.details?.cancelAt ? fmtDate(e.details.cancelAt) : null;
          title = `Cancellation scheduled <span class="sub-history-tag sub-history-tag-cancelled">Cancelling</span>`;
          if (endsAt) subtitleParts.push(`Ends ${endsAt}`);
          break;
        }
        case 'stripe_subscription_uncancelled':
          title = `Cancellation reversed <span class="sub-history-tag sub-history-tag-renewed">Reactivated</span>`;
          break;
        case 'stripe_payment_failed':
          title = `Payment failed <span class="sub-history-tag sub-history-tag-failed">Failed</span>`;
          break;
        case 'subscription_expired':
          title = `Subscription expired <span class="sub-history-tag sub-history-tag-expired">Expired</span>`;
          if (e.duration) metaParts.push(durLabel(e.duration) || e.duration);
          break;
        case 'promocode_redeemed':
          title = `Promo code redeemed <span class="sub-history-tag sub-history-tag-promo">Promo</span>`;
          break;
        case 'admin_grant_pro':
          title = `Pro granted by admin <span class="sub-history-tag sub-history-tag-admin">Admin</span>`;
          break;
        case 'referral_pro_granted':
          title = `Pro from referrals <span class="sub-history-tag sub-history-tag-referral">Referral</span>`;
          break;
        default:
          title = this.escapeHtml(e.type);
      }

      // Universal "covers" line: every event with a real period range gets one
      if (e.details?.periodStart && e.details?.periodEnd && !sameDay(e.details.periodStart, e.details.periodEnd)) {
        subtitleParts.push(`covers ${fmtDate(e.details.periodStart)} - ${fmtDate(e.details.periodEnd)}`);
      }
      const subtitleHtml = subtitleParts.length
        ? `<div class="sub-history-entry-subtitle">${subtitleParts.join(' · ')}</div>`
        : '';
      return `<div class="sub-history-entry">
        <div class="sub-history-entry-left">
          <div class="sub-history-entry-title">${title}</div>
          <div class="sub-history-entry-meta">${metaParts.join(' · ')}</div>
          ${subtitleHtml}
        </div>
        <div class="sub-history-entry-right">${amountHtml}</div>
      </div>`;
    }).join('');

    return currentBlock + rows;
  },

  async _startCheckout(isTrial, duration = this._selectedDuration, triggerBtn = null) {
    const initiatingButton = triggerBtn || document.getElementById(isTrial ? 'start-trial-link' : 'purchase-plan-btn');
    const originalLabel = initiatingButton?.textContent;
    try {
      const purchaseBtn = triggerBtn || document.getElementById(isTrial ? 'start-trial-link' : 'purchase-plan-btn');
      const trialLink = document.getElementById('start-trial-link');
      if (purchaseBtn) { purchaseBtn.disabled = true; purchaseBtn.textContent = 'Opening checkout...'; }
      if (trialLink) { trialLink.style.pointerEvents = 'none'; trialLink.style.opacity = '0.5'; }

      const res = await fetch('/api/stripe/create-checkout-session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${API.getToken()}`
        },
        body: JSON.stringify({ duration, trial: isTrial })
      });

      const data = await res.json();
      if (!res.ok) {
        this.toast(data.error || 'Failed to start checkout', 'error');
        if (purchaseBtn) { purchaseBtn.disabled = false; purchaseBtn.textContent = originalLabel; }
        if (trialLink) { trialLink.style.pointerEvents = ''; trialLink.style.opacity = ''; }
        return;
      }

      // Open Stripe checkout in new tab
      window.open(data.url, '_blank');
      document.getElementById('payment-choice-modal')?.classList.remove('active');

      // Update button to show waiting state
      if (purchaseBtn) { purchaseBtn.textContent = 'Waiting for payment...'; }
      this.toast('Complete your payment in the new tab. This page will update automatically.', 'info', 8000);

      // Poll for plan upgrade every 3s (stops after 10 min or when upgraded)
      this._checkoutPollCount = 0;
      this._checkoutPoller = setInterval(async () => {
        this._checkoutPollCount++;
        if (this._checkoutPollCount > 200) {
          clearInterval(this._checkoutPoller);
          if (purchaseBtn) { purchaseBtn.disabled = false; purchaseBtn.textContent = originalLabel; }
          return;
        }
        try {
          const me = await API.getMe();
          if (me.plan === 'premium' && (!this.user || this.user.plan !== 'premium')) {
            clearInterval(this._checkoutPoller);
            this.user = me;
            this.updateUserUI();
            this._applyProLocks();
            this._showProCelebration();
            this.loadUpgrade();
          }
        } catch {}
      }, 3000);
    } catch (err) {
      this.toast('Failed to start checkout. Please try again.', 'error');
      const purchaseBtn = initiatingButton;
      const trialLink = document.getElementById('start-trial-link');
      if (trialLink) { trialLink.style.pointerEvents = ''; trialLink.style.opacity = ''; }
      if (purchaseBtn) { purchaseBtn.disabled = false; purchaseBtn.textContent = originalLabel; }
    }
  },

  async _openBillingPortal() {
    try {
      const btn = document.getElementById('manage-billing-btn');
      if (btn) { btn.disabled = true; btn.textContent = 'Opening...'; }

      const res = await fetch('/api/stripe/create-portal-session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${API.getToken()}`
        }
      });

      const data = await res.json();
      if (!res.ok) {
        this.toast(data.error || 'Failed to open billing', 'error');
        if (btn) { btn.disabled = false; btn.textContent = 'Manage Billing'; }
        return;
      }

      window.location.href = data.url;
    } catch (err) {
      this.toast('Failed to open billing portal.', 'error');
      const btn = document.getElementById('manage-billing-btn');
      if (btn) { btn.disabled = false; btn.textContent = 'Manage Billing'; }
    }
  },

  async _verifyStripeSession(sessionId) {
    try {
      const res = await fetch(`/api/stripe/verify-session?session_id=${encodeURIComponent(sessionId)}`, {
        headers: { 'Authorization': `Bearer ${API.getToken()}` }
      });

      const data = await res.json();
      if (data.success) {
        // Refresh user data
        this.user = await API.getMe();
        this.updateUserUI();
        this._applyProLocks();

        // Show celebration overlay
        this._showProCelebration();
      }
    } catch (err) {
      console.error('Session verification failed:', err);
    }
    // Clean URL
    window.history.replaceState({}, document.title, '/app.html#upgrade');
  },

  _checkTrialEnding() {
    const u = this.user;
    if (!u || u.planSource !== 'trial' || !u.trialEndingAt) return;
    const hoursLeft = (new Date(u.trialEndingAt) - new Date()) / 36e5;
    if (hoursLeft <= 0 || hoursLeft > 72) return;
    const key = `iwrite_trial_reminder_shown_${u.id}`;
    if (localStorage.getItem(key) === u.trialEndingAt) return;
    const days = Math.max(1, Math.ceil(hoursLeft / 24));
    this.toast(`⏰ Your trial ends in ${days} day${days === 1 ? '' : 's'}. You'll be charged automatically. <a href="#" onclick="App.openPricing();return false" style="color:inherit;text-decoration:underline">Manage</a>`, 'warning', 8000);
    localStorage.setItem(key, u.trialEndingAt);
  },

  async checkPendingProCongrats() {
    const p = this.user && this.user.pendingProCongrats;
    if (!p) return;
    this._showProCelebration(p.message || null);
    try { await API.request('/auth/ack-pro-congrats', { method: 'POST' }); } catch {}
    if (this.user) this.user.pendingProCongrats = null;
  },

  _showProCelebration(customMsg) {
    this.launchConfetti();

    const overlay = document.createElement('div');
    overlay.className = 'levelup-overlay pro-celebration-overlay';
    const subText = customMsg
      ? this.escapeHtml(customMsg)
      : 'You just unlocked the full writing experience.';
    const titleText = customMsg ? 'You got PRO!' : 'Welcome to Pro!';
    overlay.innerHTML = `
      <div class="levelup-modal">
        <div class="levelup-glow pro-glow"></div>
        <div class="pro-celebration-text">PRO</div>
        <h2 class="levelup-title pro-title">${titleText}</h2>
        <p class="levelup-sub">${subText}</p>
        <button class="btn btn-primary levelup-btn" style="margin-top:30px">Start Writing</button>
      </div>
    `;
    document.body.appendChild(overlay);
    requestAnimationFrame(() => overlay.classList.add('active'));

    const dismiss = () => {
      overlay.classList.remove('active');
      setTimeout(() => overlay.remove(), 400);
      this.switchView('dashboard');
    };

    overlay.querySelector('.levelup-btn').onclick = dismiss;
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) dismiss();
    });
    document.addEventListener('keydown', function escHandler(e) {
      if (e.key === 'Escape') {
        dismiss();
        document.removeEventListener('keydown', escHandler);
      }
    });
  },

  getAchievements() {
    const u = this.user;
    return [
      // Session milestones
      { icon: '&#x1F331;', name: 'First Seed', description: 'Complete your first session', earned: (u.totalSessions || 0) >= 1 },
      { icon: '&#x270D;&#xFE0F;', name: 'Getting Started', description: 'Complete 5 sessions', earned: (u.totalSessions || 0) >= 5 },
      { icon: '&#x1F4DD;', name: 'Regular Writer', description: 'Complete 25 sessions', earned: (u.totalSessions || 0) >= 25 },
      { icon: '&#x1F58B;&#xFE0F;', name: 'Session Master', description: 'Complete 100 sessions', earned: (u.totalSessions || 0) >= 100 },
      // Streak milestones
      { icon: '&#x1F525;', name: 'On Fire', description: '3-day writing streak', earned: (u.longestStreak || 0) >= 3 },
      { icon: '&#x1F3AF;', name: 'Consistent', description: '7-day writing streak', earned: (u.longestStreak || 0) >= 7 },
      { icon: '&#x1F4AA;', name: 'Dedicated', description: '14-day writing streak', earned: (u.longestStreak || 0) >= 14 },
      { icon: '&#x1F3C6;', name: 'Legend', description: '30-day writing streak', earned: (u.longestStreak || 0) >= 30 },
      { icon: '&#x1F451;', name: 'Unstoppable', description: '60-day writing streak', earned: (u.longestStreak || 0) >= 60 },
      { icon: '&#x1F30D;', name: 'World Writer', description: '100-day writing streak', earned: (u.longestStreak || 0) >= 100 },
      // Word milestones
      { icon: '&#x26A1;', name: 'Speed Writer', description: 'Write 500 total words', earned: (u.totalWords || 0) >= 500 },
      { icon: '&#x1F4D6;', name: 'Storyteller', description: 'Write 2,500 total words', earned: (u.totalWords || 0) >= 2500 },
      { icon: '&#x1F4DA;', name: 'Prolific', description: 'Write 10,000 total words', earned: (u.totalWords || 0) >= 10000 },
      { icon: '&#x1F4D5;', name: 'Novelist', description: 'Write 50,000 total words', earned: (u.totalWords || 0) >= 50000 },
      { icon: '&#x1F3DB;&#xFE0F;', name: 'Epic Author', description: 'Write 100,000 total words', earned: (u.totalWords || 0) >= 100000 },
      // Level milestones
      { icon: '&#x2B50;', name: 'Rising Star', description: 'Reach Level 5', earned: (u.level || 0) >= 5 },
      { icon: '&#x1F31F;', name: 'Shining Bright', description: 'Reach Level 10', earned: (u.level || 0) >= 10 },
      { icon: '&#x1F48E;', name: 'Diamond Writer', description: 'Reach Level 25', earned: (u.level || 0) >= 25 },
      // Special
      { icon: '&#x1F480;', name: 'Danger Zone', description: 'Complete a Dangerous mode', earned: (u.achievements || []).includes('danger_zone') },
      { icon: '&#x1F333;', name: 'Forest', description: 'Grow your tree to max stage', earned: (u.treeStage || 0) >= 11 },
      { icon: '&#x1F91D;', name: 'Social Writer', description: 'Add your first friend', earned: (u.friends || []).length >= 1 },
      { icon: '&#x1F465;', name: 'Writing Circle', description: 'Have 5 friends', earned: (u.friends || []).length >= 5 },
    ];
  },

  _getProfileAchievements(p) {
    return [
      { icon: '&#x1F331;', name: 'First Seed', description: 'Complete your first session', earned: (p.totalSessions || 0) >= 1 },
      { icon: '&#x270D;&#xFE0F;', name: 'Getting Started', description: 'Complete 5 sessions', earned: (p.totalSessions || 0) >= 5 },
      { icon: '&#x1F4DD;', name: 'Regular Writer', description: 'Complete 25 sessions', earned: (p.totalSessions || 0) >= 25 },
      { icon: '&#x1F58B;&#xFE0F;', name: 'Session Master', description: 'Complete 100 sessions', earned: (p.totalSessions || 0) >= 100 },
      { icon: '&#x1F525;', name: 'On Fire', description: '3-day writing streak', earned: (p.longestStreak || 0) >= 3 },
      { icon: '&#x1F3AF;', name: 'Consistent', description: '7-day writing streak', earned: (p.longestStreak || 0) >= 7 },
      { icon: '&#x1F4AA;', name: 'Dedicated', description: '14-day writing streak', earned: (p.longestStreak || 0) >= 14 },
      { icon: '&#x1F3C6;', name: 'Legend', description: '30-day writing streak', earned: (p.longestStreak || 0) >= 30 },
      { icon: '&#x1F451;', name: 'Unstoppable', description: '60-day writing streak', earned: (p.longestStreak || 0) >= 60 },
      { icon: '&#x1F30D;', name: 'World Writer', description: '100-day writing streak', earned: (p.longestStreak || 0) >= 100 },
      { icon: '&#x26A1;', name: 'Speed Writer', description: 'Write 500 total words', earned: (p.totalWords || 0) >= 500 },
      { icon: '&#x1F4D6;', name: 'Storyteller', description: 'Write 2,500 total words', earned: (p.totalWords || 0) >= 2500 },
      { icon: '&#x1F4DA;', name: 'Prolific', description: 'Write 10,000 total words', earned: (p.totalWords || 0) >= 10000 },
      { icon: '&#x1F4D5;', name: 'Novelist', description: 'Write 50,000 total words', earned: (p.totalWords || 0) >= 50000 },
      { icon: '&#x1F3DB;&#xFE0F;', name: 'Epic Author', description: 'Write 100,000 total words', earned: (p.totalWords || 0) >= 100000 },
      { icon: '&#x2B50;', name: 'Rising Star', description: 'Reach Level 5', earned: (p.level || 0) >= 5 },
      { icon: '&#x1F31F;', name: 'Shining Bright', description: 'Reach Level 10', earned: (p.level || 0) >= 10 },
      { icon: '&#x1F48E;', name: 'Diamond Writer', description: 'Reach Level 25', earned: (p.level || 0) >= 25 },
      { icon: '&#x1F480;', name: 'Danger Zone', description: 'Complete a Dangerous mode', earned: (p.achievements || []).includes('danger_zone') },
      { icon: '&#x1F333;', name: 'Forest', description: 'Grow your tree to max stage', earned: (p.treeStage || 0) >= 11 },
      { icon: '&#x1F91D;', name: 'Social Writer', description: 'Add your first friend', earned: (p.friends || []).length >= 1 },
      { icon: '&#x1F465;', name: 'Writing Circle', description: 'Have 5 friends', earned: (p.friends || []).length >= 5 },
    ];
  },

  _friendsPage: 1,
  _friendsSort: 'added',
  _friendsTotalPages: 1,

  async loadFriends() {
    this._friendsLoaded = true;
    this._friendsDirty = false;
    // Copy Invite Link button
    const copyInvBtn = document.getElementById('copy-invite-link-btn');
    if (copyInvBtn) {
      copyInvBtn.onclick = () => {
        const link = `${window.location.origin}/invite/${this.user.username || ''}`;
        navigator.clipboard.writeText(link).then(() => this.toast('Invite link copied!', 'success'));
      };
    }

    // Bind sort buttons (once)
    document.querySelectorAll('.friends-sort-btn').forEach(btn => {
      btn.onclick = () => {
        this._friendsSort = btn.dataset.sort;
        this._friendsPage = 1;
        document.querySelectorAll('.friends-sort-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        this._loadFriendsPage();
      };
    });

    const reqSection = document.getElementById('friend-requests-section');
    const sugSection = document.getElementById('friend-suggestions-section');

    try {
      const [requests, suggestions] = await Promise.all([
        API.getFriendRequests(),
        API.getFriendSuggestions()
      ]);

      // Friend requests
      if (requests.length > 0) {
        reqSection.style.display = 'block';
        document.getElementById('friend-requests-list').innerHTML = requests.map(r => `
          <div class="doc-card" style="margin-bottom:8px">
            <div class="doc-card-info">
              <h4>${this.escapeHtml(r.name)}</h4>
              <div class="doc-card-meta"><span>${r.email}</span><span>Level ${this.calcXPLevel(r.xp || 0).level}</span></div>
            </div>
            <div class="doc-card-actions">
              <button class="btn btn-small btn-primary" onclick="App.acceptRequest('${r.id}')">Accept</button>
              <button class="doc-action-btn delete" onclick="App.rejectRequest('${r.id}')" title="Decline">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
              </button>
            </div>
          </div>`).join('');
      } else {
        reqSection.style.display = 'none';
      }

      // Suggestions
      if (suggestions.length > 0) {
        sugSection.style.display = 'block';
        document.getElementById('friend-suggestions-list').innerHTML = suggestions.map(s => `
          <div class="doc-card" style="margin-bottom:8px">
            <div class="doc-card-info">
              <h4>${this.escapeHtml(s.name)}</h4>
              <div class="doc-card-meta"><span><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="vertical-align:-1px;opacity:.7"><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 00-3-3.87"/><path d="M16 3.13a4 4 0 010 7.75"/></svg> ${s.mutualCount} mutual</span><span><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="vertical-align:-1px;opacity:.7"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg> Lv.${this.calcXPLevel(s.xp || 0).level}</span></div>
            </div>
            <div class="doc-card-actions">
              <button class="btn btn-small btn-primary" onclick="App.addFriendById('${s.email}')" title="Send friend request">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8.5" cy="7" r="4"/><line x1="20" y1="8" x2="20" y2="14"/><line x1="23" y1="11" x2="17" y2="11"/></svg>
              </button>
            </div>
          </div>`).join('');
      } else {
        sugSection.style.display = 'none';
      }

      // Load first page of friends
      await this._loadFriendsPage();
      // Load activity feed (non-blocking)
      this.loadActivityFeed();
    } catch {
      document.getElementById('friends-list').innerHTML = `<div class="empty-state"><p>Failed to load friends.</p></div>`;
    }
  },

  async _loadFriendsPage() {
    const container = document.getElementById('friends-list');
    container.innerHTML = '<div style="padding:20px;text-align:center;color:var(--text-muted)">Loading...</div>';

    try {
      const data = await API.getFriends(this._friendsPage, this._friendsSort);
      const friends = data.friends || [];
      this.friends = friends;
      const limit = data.limit || 10;
      const computedPages = Math.max(1, Math.ceil((data.total || 0) / limit));
      this._friendsTotalPages = Math.min(data.totalPages || computedPages, computedPages);
      if (data.page && data.page !== this._friendsPage) this._friendsPage = data.page;
      if (friends.length === 0 && (data.total || 0) > 0 && this._friendsPage > this._friendsTotalPages) {
        this._friendsPage = this._friendsTotalPages;
        return this._loadFriendsPage();
      }

      const kickerEl = document.getElementById('friends-kicker');
      if (kickerEl) kickerEl.textContent = data.total ? `${data.total} writer${data.total === 1 ? '' : 's'}` : 'See how your friends are progressing.';

      if (data.total === 0) {
        container.innerHTML = `<div class="empty-state"><p>Add friends by their email above to see their progress alongside yours.</p></div>`;
        return;
      }

      const cards = friends.map(f => {
        const fl = this.calcXPLevel(f.xp || 0);
        const fPro = f.plan === 'premium' ? ' <span class="pro-inline-badge">PRO</span>' : '';
        const fHandle = f.username ? ` ${this.profileLink(f.username, null, 'friend-handle')}` : '';
        const initial = this.escapeHtml((f.name || '?').charAt(0).toUpperCase());
        const avatarPath = typeof f.avatar === 'string' && /^\/uploads\/avatars\/[a-zA-Z0-9._-]+$/.test(f.avatar) ? f.avatar : '';
        const avatar = avatarPath ? `<img src="${avatarPath}?t=${Number(f.avatarUpdatedAt) || 0}" alt=""><span class="friend-avatar-fallback" hidden>${initial}</span>` : `<span class="friend-avatar-fallback">${initial}</span>`;
        const presence = f.isOnline ? 'Online' : 'Offline';
        return `
        <div class="friend-row">
          <div class="friend-row-who">
            <div class="friend-row-avatar-wrap">
              <div class="friend-row-avatar">${avatar}</div>
              <span class="friend-row-dot${f.isOnline ? ' is-online' : ''}" data-presence-id="${f.id}" role="img" aria-label="${presence}" title="${presence}"></span>
            </div>
            <div class="friend-row-name-wrap">
              <div class="friend-row-name">${this.escapeHtml(f.name)}${fPro}${fHandle}</div>
              <div class="friend-row-level">Level ${fl.level}</div>
            </div>
          </div>
          <div class="friend-row-streak">${f.streak || 0}&#x1F525;</div>
          <div class="friend-row-words">${(f.totalWords || 0).toLocaleString()}</div>
          <button class="dots" data-friend-menu="${f.id}" data-friend-name="${this.escapeHtml(f.name)}" title="View profile, unfriend">&#x22EF;</button>
        </div>`;
      }).join('');

      // Pagination controls
      let pager = '';
      if (this._friendsTotalPages > 1) {
        const pages = [];
        for (let i = 1; i <= this._friendsTotalPages; i++) {
          pages.push(`<button class="friends-page-btn${i === this._friendsPage ? ' active' : ''}" onclick="App._goFriendsPage(${i})">${i}</button>`);
        }
        pager = `<div class="friends-pager">${pages.join('')}</div>`;
      }

      container.innerHTML = cards + pager;
      container.querySelectorAll('.friend-row-avatar img').forEach(img => {
        img.addEventListener('error', () => { img.hidden = true; img.nextElementSibling.hidden = false; }, { once: true });
      });
      if (!this._friendPresenceInterval) {
        this._friendPresenceInterval = setInterval(() => this._refreshFriendPresence(), 60000);
      }
      container.querySelectorAll('[data-friend-menu]').forEach(btn => {
        btn.onclick = (e) => { e.stopPropagation(); this.showFriendMenu(btn, btn.dataset.friendMenu, btn.dataset.friendName); };
      });
    } catch {
      container.innerHTML = `<div class="empty-state"><p>Failed to load friends.</p></div>`;
    }
  },

  async _refreshFriendPresence() {
    if (this.currentView !== 'friends' || !API.getToken()) return;
    try {
      const { presence } = await API.getFriendPresence();
      document.querySelectorAll('#friends-list [data-presence-id]').forEach(dot => {
        const online = presence?.[dot.dataset.presenceId] === true;
        dot.classList.toggle('is-online', online);
        dot.setAttribute('aria-label', online ? 'Online' : 'Offline');
        dot.title = online ? 'Online' : 'Offline';
      });
    } catch {
      document.querySelectorAll('#friends-list [data-presence-id]').forEach(dot => {
        dot.classList.remove('is-online');
        dot.setAttribute('aria-label', 'Status unavailable');
        dot.title = 'Status unavailable';
      });
    }
  },

  showFriendMenu(anchorEl, friendId, friendName) {
    document.querySelectorAll('.folder-context-menu').forEach(m => m.remove());
    const menu = document.createElement('div');
    menu.className = 'folder-context-menu';
    menu.innerHTML = `<button data-action="remove" style="color:var(--danger)">Remove friend</button>`;
    const rect = anchorEl.getBoundingClientRect();
    menu.style.position = 'fixed';
    menu.style.visibility = 'hidden';
    menu.style.top = `${rect.bottom + 4}px`;
    menu.style.right = `${window.innerWidth - rect.right}px`;
    menu.style.left = 'auto';
    document.body.appendChild(menu);
    const menuH = menu.offsetHeight;
    if (rect.bottom + 4 + menuH > window.innerHeight - 8) menu.style.top = `${Math.max(8, rect.top - menuH - 4)}px`;
    menu.style.visibility = '';
    const close = () => { menu.remove(); document.removeEventListener('click', close); };
    setTimeout(() => document.addEventListener('click', close), 0);
    menu.querySelector('[data-action="remove"]').onclick = (e) => { e.stopPropagation(); close(); this.confirmRemoveFriend(friendId, friendName); };
  },

  _goFriendsPage(page) {
    this._friendsPage = Math.min(Math.max(1, page), this._friendsTotalPages || 1);
    this._loadFriendsPage();
  },

  async addFriend() {
    const input = document.getElementById('friend-email-input');
    const raw = input.value.trim();
    if (!raw) return;
    const isEmail = raw.includes('@');
    const cleaned = isEmail ? raw : raw.replace(/^@/, '');
    try {
      const result = isEmail
        ? await API.sendFriendRequest(cleaned)
        : await API.sendFriendRequestByUsername(cleaned);
      input.value = '';
      this.toast(result.message || 'Request sent!', 'success');
      this.loadFriends();
    } catch (err) {
      this.toast(err.message || 'Failed to send request', 'error');
    }
  },

  async addFriendById(email) {
    try {
      const result = await API.sendFriendRequest(email);
      this.toast(result.message || 'Request sent!', 'success');
      this.loadFriends();
    } catch (err) {
      this.toast(err.message || 'Failed', 'error');
    }
  },

  async acceptRequest(fromId) {
    try {
      await API.acceptFriendRequest(fromId);
      this.toast('Friend request accepted!', 'success');
      this.loadFriends();
      this.updateNotifBadge();
    } catch (err) {
      this.toast(err.message || 'Failed', 'error');
    }
  },

  async rejectRequest(fromId) {
    try {
      await API.rejectFriendRequest(fromId);
      this.toast('Request declined', '');
      this.loadFriends();
      this.updateNotifBadge();
    } catch (err) {
      this.toast(err.message || 'Failed', 'error');
    }
  },

  confirmRemoveFriend(id, name) {
    const modal = document.getElementById('confirm-remove-friend-modal');
    document.getElementById('confirm-remove-friend-name').textContent = name;
    modal.classList.add('active');
    this._removeFriendId = id;
  },

  async removeFriend(id) {
    const modal = document.getElementById('confirm-remove-friend-modal');
    modal.classList.remove('active');
    try {
      await API.removeFriend(id || this._removeFriendId);
      this.toast('Friend removed', '');
      this.loadFriends();
    } catch {
      this.toast('Failed to remove friend', 'error');
    }
  },

  async loadActivityFeed() {
    const container = document.getElementById('activity-feed');
    try {
      const activities = await API.getFriendsFeed();
      const visibleActivities = (activities || []).filter(a => a.type !== 'duel_won');
      if (!visibleActivities.length) {
        this._stopActivityCycle();
        this._activityFeedSignature = '';
        container.innerHTML = `<div class="empty-state"><h3>No activity yet</h3><p>Your friends’ milestones will appear here.</p></div>`;
        return;
      }
      const signature = visibleActivities.map(a => a.id || `${a.userId}-${a.type}-${a.createdAt}`).join('|');
      if (signature === this._activityFeedSignature && container.querySelector('.activity-item')) {
        this._startActivityCycle();
        return;
      }
      this._activityFeedSignature = signature;
      container.innerHTML = visibleActivities.map(a => {
        const { icon, text } = this._formatActivity(a);
        const id = this.escapeHtml(a.id || `${a.userId}-${a.type}-${a.createdAt}`);
        return `
        <div class="activity-item" data-activity-id="${id}">
          <div class="activity-icon">${icon}</div>
          <div class="activity-content">
            <div class="activity-text">${text}</div>
            <div class="activity-time">${this._timeAgo(a.createdAt)}</div>
          </div>
        </div>`;
      }).join('');
      this._startActivityCycle();
    } catch {
      this._stopActivityCycle();
      container.innerHTML = `<div class="empty-state"><p>Failed to load activity.</p></div>`;
    }
  },

  _stopActivityCycle() {
    if (this._activityCycleTimer) clearInterval(this._activityCycleTimer);
    this._activityCycleTimer = null;
  },

  _startActivityCycle() {
    const container = document.getElementById('activity-feed');
    if (!container) return;
    this._stopActivityCycle();
    const tick = () => {
      const items = Array.from(container.querySelectorAll('.activity-item'));
      if (items.length < 2) return;
      const firstRects = new Map(items.map(el => [el, el.getBoundingClientRect()]));
      const incoming = items[items.length - 1];
      container.insertBefore(incoming, items[0]);
      const moved = Array.from(container.querySelectorAll('.activity-item'));
      moved.forEach(el => {
        const first = firstRects.get(el);
        if (!first) return;
        const last = el.getBoundingClientRect();
        const dy = first.top - last.top;
        el.style.transition = 'none';
        if (el === incoming) {
          el.style.transform = 'translateY(-14px) scale(.96)';
          el.style.opacity = '0';
        } else if (dy) {
          el.style.transform = `translateY(${dy}px)`;
        }
      });
      requestAnimationFrame(() => {
        moved.forEach(el => {
          el.style.transition = 'transform 560ms cubic-bezier(.2,.8,.2,1), opacity 420ms ease';
          el.style.transform = '';
          el.style.opacity = '';
        });
      });
    };
    this._activityCycleTimer = setInterval(tick, 4000);
  },

  _formatActivity(a) {
    const rawName = this.escapeHtml(a.data?.name || 'Someone');
    const proBadge = a.userPlan === 'premium' ? ' <span class="pro-inline-badge">PRO</span>' : '';
    const name = `<strong style="color:#d4a017">${rawName}</strong>${proBadge}`;
    switch (a.type) {
      case 'long_session': return { icon: '✍️', text: `${name} wrote for ${a.data.duration} minutes straight!` };
      case 'word_milestone': return { icon: '📚', text: `${name} just hit ${(a.data.words || 0).toLocaleString()} total words!` };
      case 'streak_milestone': return { icon: '🔥', text: `${name} reached a ${a.data.streak}-day streak!` };
      case 'level_up': return { icon: '⭐', text: `${name} reached Level ${a.data.level}!` };
      case 'target_reached': return { icon: '🎯', text: `${name} hit their target of ${a.data.targetWords} words!` };
      default: return { icon: '📝', text: `${name} did something awesome!` };
    }
  },

  _timeAgo(dateStr) {
    const diff = Date.now() - new Date(dateStr).getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    if (days === 1) return 'yesterday';
    if (days < 7) return `${days}d ago`;
    return this.formatDateFull(dateStr);
  },


  _lastDuelRequestCount: -1, // -1 = not yet polled (skip first toast)
  _lastFriendReqCount: -1,   // -1 = not yet polled

  async startNotifPolling() {
    const poll = async () => {
      try { await this.updateNotifBadge(); } catch {}
    };
    poll();
    this.notifInterval = setInterval(poll, 10000); // Poll every 10s for faster notifications
  },

  async updateNotifBadge() {
    try {
      const [friendRequests, duelRequests] = await Promise.all([
        API.getFriendRequests(),
        API.getDuelRequests()
      ]);

      // Friends badge
      const friendBadge = document.getElementById('friends-badge');
      if (friendBadge) {
        if (friendRequests.length > 0) {
          friendBadge.textContent = friendRequests.length;
          friendBadge.style.display = 'inline-flex';
        } else {
          friendBadge.style.display = 'none';
        }
      }
      // A new friend request arrived → Friends view needs a refresh next time it's opened
      if (this._lastFriendReqCount >= 0 && friendRequests.length > this._lastFriendReqCount) {
        this._friendsDirty = true;
        if (this.currentView === 'friends') this.loadFriends();
      }
      this._lastFriendReqCount = friendRequests.length;

      // Duels badge
      const duelBadge = document.getElementById('duels-badge');
      if (duelBadge) {
        if (duelRequests.length > 0) {
          duelBadge.textContent = duelRequests.length;
          duelBadge.style.display = 'inline-flex';
        } else {
          duelBadge.style.display = 'none';
        }
      }

      // Detect new duel requests arriving
      if (this._lastDuelRequestCount >= 0 && duelRequests.length > this._lastDuelRequestCount) {
        // Auto-refresh duels view if currently viewing it
        if (this.currentView === 'duels') {
          this.loadDuelsView();
        }
        // Show toast notification (on any view)
        this.toast(`New duel challenge received! ⚔️`, 'info');
      }
      this._lastDuelRequestCount = duelRequests.length;

      // Notification badge (comment replies + follows)
      try {
        const notifResult = await API.getUnreadNotifCount();
        const count = notifResult.count || 0;
        // Sidebar badge
        const notifBadge = document.getElementById('notif-badge');
        if (notifBadge) {
          if (count > 0) { notifBadge.textContent = count; notifBadge.style.display = 'inline-flex'; }
          else { notifBadge.style.display = 'none'; }
        }
        // Stories bell badge (keep in sync)
        const bellBadge = document.getElementById('stories-notif-count');
        if (bellBadge) {
          if (count > 0) { bellBadge.textContent = count; bellBadge.style.display = 'inline-flex'; }
          else { bellBadge.style.display = 'none'; }
        }
        this._syncDashboardNotifButton(count);
      } catch {}

      // Community new-story green dot
      try {
        const lastSeen = localStorage.getItem('iwrite_community_seen') || '1970-01-01T00:00:00.000Z';
        const latest = await API.getLatestPublished(lastSeen);
        const dot = document.getElementById('community-new-dot');
        if (dot) {
          if (latest.newCount > 0) {
            dot.style.display = 'inline-block';
          } else {
            dot.style.display = 'none';
          }
        }
        // New community posts exist → refresh the Community feed next time it's opened
        // (mark dirty only; don't auto-reload while the user is reading it).
        if (latest.newCount > 0 && this.currentView !== 'stories') this._storiesDirty = true;
      } catch {}
    } catch {}
  },

  _showFolderProPrompt() {
    let overlay = document.getElementById('folder-pro-prompt');
    if (overlay?.classList.contains('active')) return;
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'folder-pro-prompt';
      overlay.innerHTML = `<section class="folder-pro-dialog" role="dialog" aria-modal="true" aria-labelledby="folder-pro-title" aria-describedby="folder-pro-description">
        <button type="button" class="folder-pro-close" aria-label="Close folder offer">&times;</button>
        <span class="folder-pro-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/><path d="M8 12h8M8 16h5"/></svg></span>
        <p class="folder-pro-kicker">Included with Pro</p>
        <h2 id="folder-pro-title">A place for every draft</h2>
        <p id="folder-pro-description">Create folders to organise your sessions by project, topic or idea. Keep everything together with Pro.</p>
        <div class="folder-pro-actions">
          <button type="button" class="folder-pro-upgrade">Explore Pro</button>
          <button type="button" class="folder-pro-dismiss">Not now</button>
        </div>
      </section>`;
      document.body.appendChild(overlay);
    }
    const returnFocus = document.activeElement;
    const workspace = document.querySelector('.app-container');
    const wasInert = workspace?.inert;
    const close = (restoreFocus = true) => {
      overlay.classList.remove('active');
      if (workspace) workspace.inert = wasInert;
      if (restoreFocus && returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    };
    overlay.querySelector('.folder-pro-close').onclick = () => close();
    overlay.querySelector('.folder-pro-dismiss').onclick = () => close();
    overlay.querySelector('.folder-pro-upgrade').onclick = () => {
      close(false);
      this.openPricing();
      const heading = document.querySelector('#view-upgrade h1');
      heading?.setAttribute('tabindex', '-1');
      heading?.focus({ preventScroll: true });
    };
    overlay.onclick = event => { if (event.target === overlay) close(); };
    overlay.onkeydown = event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
      if (event.key !== 'Tab') return;
      const buttons = [...overlay.querySelectorAll('button')];
      if (event.shiftKey && document.activeElement === buttons[0]) { event.preventDefault(); buttons.at(-1).focus(); }
      else if (!event.shiftKey && document.activeElement === buttons.at(-1)) { event.preventDefault(); buttons[0].focus(); }
    };
    if (workspace) workspace.inert = true;
    overlay.classList.add('active');
    overlay.querySelector('.folder-pro-upgrade').focus({ preventScroll: true });
  },

  async createFolder() {
    // Use a simple prompt-style inline approach via the confirm dialog
    const overlay = document.getElementById('confirm-overlay');
    const msgEl = document.getElementById('confirm-message');
    msgEl.innerHTML = '<span>Folder name:</span><br><input id="folder-name-input" style="margin-top:10px;width:100%;padding:8px 12px;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--bg-elevated);color:var(--text-primary);font-family:var(--font-sans);font-size:13px" placeholder="My Folder" autofocus>';
    overlay.classList.add('active');
    setTimeout(() => document.getElementById('folder-name-input')?.focus(), 100);

    const result = await new Promise(resolve => {
      document.getElementById('confirm-ok').onclick = () => {
        const val = document.getElementById('folder-name-input')?.value?.trim();
        overlay.classList.remove('active');
        resolve(val || null);
      };
      document.getElementById('confirm-cancel').onclick = () => {
        overlay.classList.remove('active');
        resolve(null);
      };
    });

    if (!result) return;
    try {
      await API.createFolder(result, this.currentFolder);
      this.toast('Folder created', 'success');
      this._docsCacheDirty = true;
      this._foldersCacheLoaded = false;
      this.loadDocuments(true);
    } catch (err) {
      this.toast(err.message || 'Failed to create folder', 'error');
    }
  },

  getFolderPath(folderId) {
    const path = [];
    let id = folderId;
    while (id) {
      const f = this.folders.find(fl => fl.id === id);
      if (!f) break;
      path.unshift(f);
      id = f.parentFolder || null;
    }
    return path;
  },

  countDocsInFolder(folderId, docs) {
    let count = docs.filter(d => d.folder === folderId).length;
    const children = this.folders.filter(f => f.parentFolder === folderId);
    children.forEach(c => { count += this.countDocsInFolder(c.id, docs); });
    return count;
  },

  getDescendantFolderIds(folderId) {
    const ids = new Set([folderId]);
    const collect = (id) => {
      this.folders.filter(f => f.parentFolder === id).forEach(f => {
        ids.add(f.id);
        collect(f.id);
      });
    };
    collect(folderId);
    return ids;
  },

  showDocMenu(anchorEl, doc) {
    document.querySelectorAll('.folder-context-menu').forEach(m => m.remove());

    const isFailed = doc.deletedBySystem;
    const isPro = this.user && this.user.plan === 'premium';
    const menu = document.createElement('div');
    menu.className = 'folder-context-menu';
    menu.innerHTML = `
      ${isFailed ? '' : `<button data-action="move"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg> Move to folder</button>`}
      ${isFailed ? '' : `<button data-action="publish"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 19V5"/><path d="M5 12l7-7 7 7"/><path d="M5 19h14"/></svg> Publish to Stories</button>`}
      ${isFailed ? '' : `<button data-action="pin">${this._pinIconSvg('doc-menu-pin-icon')} ${doc.pinned ? 'Unpin' : 'Pin to top'}${!isPro ? ' <span style="color:var(--accent);font-size:10px">PRO</span>' : ''}</button>`}
      ${isFailed ? '' : `<div class="folder-context-item doc-export-parent" data-action="export-parent" tabindex="0">
        <span class="folder-context-item-main"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg> Export</span>
        <span class="folder-context-arrow">›</span>
        <div class="doc-export-submenu">
          <button data-action="export-md" type="button">Markdown</button>
          <button data-action="export-txt" type="button">Text</button>
          <button data-action="export-pdf" type="button">PDF</button>
        </div>
      </div>`}
      ${isFailed ? '' : `<button data-action="share"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 12v8a2 2 0 002 2h12a2 2 0 002-2v-8"/><polyline points="16,6 12,2 8,6"/><line x1="12" y1="2" x2="12" y2="15"/></svg> Share</button>`}
      <button data-action="delete" style="color:var(--danger)"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3,6 5,6 21,6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg> Delete</button>
    `;

    const rect = anchorEl.getBoundingClientRect();
    menu.style.position = 'fixed';
    menu.style.visibility = 'hidden';
    menu.style.top = `${rect.bottom + 4}px`;
    menu.style.right = `${window.innerWidth - rect.right}px`;
    menu.style.left = 'auto';
    document.body.appendChild(menu);
    // Flip above the trigger if the menu would overflow the viewport bottom
    const menuH = menu.offsetHeight;
    if (rect.bottom + 4 + menuH > window.innerHeight - 8) {
      const above = rect.top - menuH - 4;
      menu.style.top = `${Math.max(8, above)}px`;
    }
    menu.style.visibility = '';

    const close = () => { menu.remove(); document.removeEventListener('click', close); };
    setTimeout(() => document.addEventListener('click', close), 0);

    if (!isFailed) {
      menu.querySelector('[data-action="move"]').onclick = (e) => { e.stopPropagation(); close(); this.moveDocToFolder(doc.id); };
      menu.querySelector('[data-action="publish"]').onclick = (e) => { e.stopPropagation(); close(); this.createStoryFromDocument(doc.id); };
      menu.querySelector('[data-action="share"]').onclick = (e) => { e.stopPropagation(); close(); this.shareDoc(doc.id); };
      menu.querySelector('[data-action="pin"]').onclick = async (e) => {
        e.stopPropagation(); close();
        if (!isPro) { this.toast('Pin is a Pro feature. Upgrade to Pro!', 'warning'); this.openPricing(); return; }
        try {
          const result = await API.pinDocument(doc.id);
          doc.pinned = result.pinned;
          this.toast(result.pinned ? 'Document pinned' : 'Document unpinned', 'success');
          this._renderDocumentsView();
        } catch { this.toast('Failed to pin document', 'error'); }
      };
      menu.querySelector('[data-action="export-parent"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        e.currentTarget.classList.toggle('open');
      });
      menu.querySelector('[data-action="export-pdf"]').onclick = (e) => {
        e.stopPropagation(); close(); this.exportDocPDF(doc.id);
      };
      menu.querySelector('[data-action="export-md"]').onclick = (e) => { e.stopPropagation(); close(); this.exportDocMarkdown(doc.id); };
      menu.querySelector('[data-action="export-txt"]').onclick = (e) => { e.stopPropagation(); close(); this.exportDocText(doc.id); };
    }
    menu.querySelector('[data-action="delete"]').onclick = (e) => { e.stopPropagation(); close(); this.deleteDoc(doc.id); };
  },

  showFolderMenu(folderId, anchorEl) {
    // Remove existing menu
    document.querySelectorAll('.folder-context-menu').forEach(m => m.remove());

    const menu = document.createElement('div');
    menu.className = 'folder-context-menu';
    menu.innerHTML = `
      <button data-action="rename">Rename</button>
      <button data-action="move">Move to...</button>
      <button data-action="delete" style="color:var(--danger)">Delete</button>
    `;

    const rect = anchorEl.getBoundingClientRect();
    menu.style.position = 'fixed';
    menu.style.visibility = 'hidden';
    menu.style.top = `${rect.bottom + 4}px`;
    menu.style.left = `${rect.left}px`;
    document.body.appendChild(menu);
    const menuH = menu.offsetHeight;
    if (rect.bottom + 4 + menuH > window.innerHeight - 8) {
      const above = rect.top - menuH - 4;
      menu.style.top = `${Math.max(8, above)}px`;
    }
    menu.style.visibility = '';

    const close = () => { menu.remove(); document.removeEventListener('click', close); };
    setTimeout(() => document.addEventListener('click', close), 0);

    menu.querySelector('[data-action="rename"]').onclick = (e) => {
      e.stopPropagation();
      close();
      this.renameFolder(folderId);
    };
    menu.querySelector('[data-action="move"]').onclick = (e) => {
      e.stopPropagation();
      close();
      this.openFolderPicker(folderId, 'folder');
    };
    menu.querySelector('[data-action="delete"]').onclick = (e) => {
      e.stopPropagation();
      close();
      this.deleteFolder(folderId);
    };
  },

  async renameFolder(folderId) {
    const folder = this.folders.find(f => f.id === folderId);
    if (!folder) return;

    const overlay = document.getElementById('confirm-overlay');
    const msgEl = document.getElementById('confirm-message');
    msgEl.innerHTML = `<span>Rename folder:</span><br><input id="folder-rename-input" value="${this.escapeHtml(folder.name)}" style="margin-top:10px;width:100%;padding:8px 12px;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--bg-elevated);color:var(--text-primary);font-family:var(--font-sans);font-size:13px" autofocus>`;
    overlay.classList.add('active');
    setTimeout(() => { const inp = document.getElementById('folder-rename-input'); inp?.focus(); inp?.select(); }, 100);

    const result = await new Promise(resolve => {
      document.getElementById('confirm-ok').onclick = () => {
        const val = document.getElementById('folder-rename-input')?.value?.trim();
        overlay.classList.remove('active');
        resolve(val || null);
      };
      document.getElementById('confirm-cancel').onclick = () => {
        overlay.classList.remove('active');
        resolve(null);
      };
    });

    if (!result || result === folder.name) return;
    try {
      await API.renameFolder(folderId, result);
      this.toast('Folder renamed', 'success');
      this._docsCacheDirty = true;
      this._foldersCacheLoaded = false;
      this.loadDocuments(true);
    } catch (err) {
      this.toast(err.message || 'Failed to rename', 'error');
    }
  },

  async deleteFolder(folderId) {
    const ok = await this.showConfirm('Delete this folder? Documents inside will be moved to the parent folder.');
    if (!ok) return;
    try {
      await API.deleteFolder(folderId);
      if (this.currentFolder === folderId) this.currentFolder = null;
      this.toast('Folder deleted', 'success');
      this._docsCacheDirty = true;
      this._foldersCacheLoaded = false;
      this.loadDocuments(true);
    } catch {
      this.toast('Failed to delete folder', 'error');
    }
  },

  // Finder-style folder picker for moving docs or folders
  openFolderPicker(itemId, itemType) {
    const overlay = document.getElementById('confirm-overlay');
    const msgEl = document.getElementById('confirm-message');
    const okBtn = document.getElementById('confirm-ok');
    const cancelBtn = document.getElementById('confirm-cancel');

    // Exclude the item itself and its descendants (if folder)
    const excludeIds = itemType === 'folder' ? this.getDescendantFolderIds(itemId) : new Set();

    // Build flat indented tree
    const buildTree = (parentId, depth) => {
      const children = this.folders.filter(f =>
        (f.parentFolder || null) === parentId && !excludeIds.has(f.id)
      );
      let rows = [];
      children.forEach(f => {
        rows.push({ id: f.id, name: f.name, depth });
        rows = rows.concat(buildTree(f.id, depth + 1));
      });
      return rows;
    };

    const treeRows = buildTree(null, 0);

    // Determine where the item currently lives
    let currentFolderId = null;
    if (itemType === 'doc') {
      const doc = this.documents.find(d => d.id === itemId);
      currentFolderId = doc?.folder || null;
    } else {
      const folder = this.folders.find(f => f.id === itemId);
      currentFolderId = folder?.parentFolder || null;
    }
    const currentFolderName = currentFolderId
      ? (this.folders.find(f => f.id === currentFolderId)?.name || 'Unknown')
      : 'All Sessions (Root)';
    const isRootCurrent = !currentFolderId;

    let html = `<div class="finder-picker">`;
    html += `<div class="finder-current-loc">Currently in: <strong>${this.escapeHtml(currentFolderName)}</strong></div>`;
    html += `<div class="finder-list">`;
    // Root option
    html += `<div class="finder-row finder-row-depth-0${isRootCurrent ? ' current' : ''}" data-picker-id="">
      <span class="finder-row-icon">📂</span>
      <span class="finder-row-name">All Sessions (Root)</span>
      ${isRootCurrent ? '<span class="finder-row-current">📍 Here</span>' : ''}
    </div>`;
    treeRows.forEach(r => {
      const pad = 12 + r.depth * 24;
      const isCurrent = r.id === currentFolderId;
      html += `<div class="finder-row finder-row-depth-${r.depth}${isCurrent ? ' current' : ''}" data-picker-id="${r.id}" style="padding-left:${pad}px">
        <span class="finder-row-icon">${r.depth === 0 ? '📂' : '📁'}</span>
        <span class="finder-row-name">${this.escapeHtml(r.name)}</span>
        ${isCurrent ? '<span class="finder-row-current">📍 Here</span>' : ''}
      </div>`;
    });
    if (treeRows.length === 0) {
      html += `<div class="finder-empty">No folders yet</div>`;
    }
    html += `</div></div>`;

    msgEl.innerHTML = `<span style="font-weight:600">Move to:</span>${html}`;

    // Bind selection
    msgEl.querySelectorAll('.finder-row[data-picker-id]').forEach(row => {
      row.onclick = () => {
        msgEl.querySelectorAll('.finder-row').forEach(r => r.classList.remove('selected'));
        row.classList.add('selected');
      };
    });

    okBtn.textContent = 'Move Here';
    overlay.classList.add('active');

    const cleanup = () => { okBtn.textContent = 'OK'; };

    return new Promise(resolve => {
      okBtn.onclick = async () => {
        overlay.classList.remove('active');
        cleanup();
        const selected = msgEl.querySelector('.finder-row.selected');
        const target = selected ? (selected.dataset.pickerId || null) : null;
        try {
          if (itemType === 'folder') {
            await API.moveFolderTo(itemId, target);
          } else {
            await API.moveToFolder(itemId, target);
          }
          this.toast('Moved!', 'success');
          this._docsCacheDirty = true;
          if (itemType === 'folder') this._foldersCacheLoaded = false;
          this.loadDocuments(true);
        } catch {
          this.toast('Failed to move', 'error');
        }
        resolve();
      };
      cancelBtn.onclick = () => {
        overlay.classList.remove('active');
        cleanup();
        resolve();
      };
    });
  },

  async moveDocToFolder(docId) {
    if (!this._foldersCacheLoaded) {
      await this.loadDocuments(true);
    }
    if (this.folders.length === 0) {
      this.toast('Create a folder first', 'error');
      return;
    }
    this.openFolderPicker(docId, 'doc');
  },

  openHistoryModal() {
    // Include completed, failed/abandoned, AND admin-deactivated sessions
    const completed = this.documents.filter(d => !d.deleted && !d.deactivatedByAdmin && d.duration > 0);
    const failed = this.documents.filter(d => d.deleted && d.deletedBySystem && !d.deactivatedByAdmin);
    const adminDeactivated = this.documents.filter(d => d.deactivatedByAdmin);

    const totalWords = completed.reduce((s, d) => s + (d.wordCount || 0), 0);
    const totalSessions = completed.length;
    const totalMinutes = Math.round(completed.reduce((s, d) => s + (d.duration || 0), 0) / 60);
    const failedCount = failed.length;

    document.getElementById('history-stats').innerHTML = `
      <div class="history-stat"><div class="history-stat-val">${totalSessions}</div><div class="history-stat-label">Completed</div></div>
      <div class="history-stat"><div class="history-stat-val">${totalWords.toLocaleString()}</div><div class="history-stat-label">Words</div></div>
      <div class="history-stat"><div class="history-stat-val">${totalMinutes}m</div><div class="history-stat-label">Written</div></div>
      <div class="history-stat"><div class="history-stat-val">${failedCount}</div><div class="history-stat-label">Failed</div></div>`;

    // Merge and sort all sessions by date
    const allSessions = [
      ...completed.slice(0, 25).map(d => ({ ...d, _failed: false, _adminDeactivated: false })),
      ...failed.slice(0, 10).map(d => ({ ...d, _failed: true, _adminDeactivated: false })),
      ...adminDeactivated.slice(0, 10).map(d => ({ ...d, _failed: false, _adminDeactivated: true }))
    ].sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));

    document.getElementById('history-sessions').innerHTML = allSessions.length === 0
      ? '<p style="text-align:center;color:var(--text-muted);padding:20px">No sessions yet</p>'
      : allSessions.map(d => {
          const adminTag = d._adminDeactivated
            ? '<span class="session-admin-tag">Deactivated by Admin</span>' : '';
          const failReason = d.failReason === 'typing_stopped'
            ? '<span class="session-danger-tag">Stopped Typing</span>'
            : d.failReason === 'tab_left'
            ? '<span class="session-tab-tag">Left Tab</span>'
            : d.failReason === 'left' || d.failReason === 'abandoned'
            ? '<span class="session-left-tag">Left</span>'
            : d._failed ? '<span class="session-left-tag">Left</span>' : '';
          const modeTag = (() => {
            const modeMeta = this._getSessionModeMeta(d.mode);
            return modeMeta.key === 'dangerous'
              ? '<span class="session-danger-tag" style="background:rgba(239,68,68,0.08)">Dangerous</span>'
              : modeMeta.key === 'legacy'
              ? '<span class="doc-mode-badge doc-mode-legacy" style="margin-left:6px">LEGACY</span>'
              : '';
          })();

          const statusTag = d._adminDeactivated ? adminTag : d._failed ? failReason : modeTag;

          return `<div class="session-entry${d._failed ? ' failed-entry' : ''}${d._adminDeactivated ? ' admin-deactivated-entry' : ''}">
            <div>
              <div style="font-weight:600;color:var(--text-primary);font-size:13px">${this.escapeHtml(d.title)}${statusTag}</div>
              <div style="color:var(--text-muted);font-size:11px;margin-top:3px">${this.formatDate(d.updatedAt)}${d._failed && !failReason ? '&nbsp;· Failed' : ''}${d._adminDeactivated ? '&nbsp;· Admin action' : ''}</div>
            </div>
            <div style="text-align:right;flex-shrink:0">
              ${d._adminDeactivated
                ? `<div style="font-size:12px;color:var(--warning)">${(d.wordCount || 0)} words</div>
                   <div style="font-size:11px;color:var(--text-muted)">Deactivated</div>`
                : d._failed
                ? `<div style="font-size:12px;color:var(--danger)">${(d.wordCount || 0)} words lost</div>`
                : `<div style="font-weight:600;font-size:13px">${(d.wordCount || 0).toLocaleString()} words</div>
                   <div style="color:var(--xp-color);font-size:11px">+${d.xpEarned || 0} XP</div>`}
            </div>
          </div>`;
        }).join('');

    document.getElementById('history-modal').classList.add('active');
    document.getElementById('history-sidebar-overlay').classList.add('active');
  },

  closeHistorySidebar() {
    document.getElementById('history-modal').classList.remove('active');
    document.getElementById('history-sidebar-overlay').classList.remove('active');
  },

  closeCommentHistorySidebar() {
    document.getElementById('comment-history-modal').classList.remove('active');
    document.getElementById('comment-history-sidebar-overlay').classList.remove('active');
  },

  challengeFriend(id) {
    this.openDuelModal(id);
  },

  async saveProfile() {
    const name = document.getElementById('profile-name').value;
    const updates = { name };

    // Username change (if field exists and value changed)
    const usernameEl = document.getElementById('profile-username');
    if (usernameEl && usernameEl.value !== (this.user.username || '')) {
      updates.username = usernameEl.value;
    }
    // Bio
    const bioEl = document.getElementById('profile-bio');
    if (bioEl) updates.bio = bioEl.value;

    try {
      const updated = await API.request('/auth/me', { method: 'PATCH', body: JSON.stringify(updates) });
      this.user = updated;
      this.updateUserUI();
      this.loadProfile();
      this.toast('Profile updated!', 'success');
    } catch (err) {
      this.toast(err.message || 'Failed to update profile', 'error');
    }
  },

  showProfileCompleteModal() {
    const overlay = document.getElementById('profile-complete-overlay');
    if (!overlay) return;
    overlay.style.display = 'flex';
    const nameInput = document.getElementById('profile-complete-name');
    const usernameInput = document.getElementById('profile-complete-username');
    if (nameInput) nameInput.value = this.user.name || '';

    const btn = document.getElementById('profile-complete-btn');
    if (btn && !btn._bound) {
      btn._bound = true;
      btn.addEventListener('click', async () => {
        const name = nameInput.value.trim();
        const username = usernameInput.value.trim();
        const errorEl = document.getElementById('profile-complete-error');

        if (!name) {
          errorEl.textContent = 'Name is required';
          errorEl.classList.add('visible');
          return;
        }
        if (!username || username.length < 3) {
          errorEl.textContent = 'Username must be at least 3 characters';
          errorEl.classList.add('visible');
          return;
        }
        if (username.length > 30) {
          errorEl.textContent = 'Username must be at most 30 characters';
          errorEl.classList.add('visible');
          return;
        }

        try {
          const updated = await API.request('/auth/me', {
            method: 'PATCH',
            body: JSON.stringify({ name, username, needsProfile: false })
          });
          this.user = updated;
          this.updateUserUI();
          overlay.style.display = 'none';
          this.toast('Welcome to iWrite!', 'success');
        } catch (err) {
          errorEl.textContent = err.message || 'Failed to save profile';
          errorEl.classList.add('visible');
        }
      });
    }
  },

  _planFeaturesHTML() {
    const isPro = this.user && this.user.plan === 'premium';
    const freeFeatures = [
      { label: '3 writing sessions per day', yes: true },
      { label: 'Timed sessions (30, 45 & 60 min)', yes: true },
      { label: 'Dangerous mode (fixed timer)', yes: true },
      { label: 'Streak tracking & tree', yes: true },
      { label: 'XP / Level system', yes: true },
      { label: 'Friends & duels', yes: true },
      { label: 'Document sharing', yes: true },
      { label: 'All timer options + custom', yes: false },
      { label: 'Custom danger inactivity timer', yes: false },
      { label: 'YouTube background music', yes: false },
      { label: 'Larger word & editing limits', yes: false },
      { label: 'Folders & pinned documents', yes: false },
      { label: 'Export to PDF', yes: false },
      { label: 'Session analytics', yes: false },
      { label: 'Username change 3x/month', yes: false },
      { label: 'Pro badge on leaderboard', yes: false },
    ];
    const proFeatures = [
      { label: 'Unlimited writing sessions', yes: true },
      { label: 'Everything in Free', yes: true },
      { label: 'All timer options + custom "+"', yes: true },
      { label: 'Custom danger inactivity timer', yes: true },
      { label: 'YouTube background music', yes: true },
      { label: 'Larger word & editing limits', yes: true },
      { label: 'Larger early complete & copy limits', yes: true },
      { label: 'Folders & pinned documents', yes: true },
      { label: 'Export to PDF', yes: true },
      { label: 'Session analytics', yes: true },
      { label: 'Username change 3x/month', yes: true },
      { label: 'Pro badge on leaderboard', yes: true },
      { label: 'Priority support', yes: true },
    ];
    const freeList = freeFeatures.map(f =>
      `<li class="${f.yes ? 'yes' : 'no'}">${f.label}</li>`
    ).join('');
    const proList = proFeatures.map(f =>
      `<li class="${f.yes ? 'yes' : 'no'}">${f.label}</li>`
    ).join('');
    return `
      <div class="pricing-card${!isPro ? ' current' : ''}" id="pricing-free">
        <div class="pricing-card-header">
          <h3>Free</h3>
          <div class="pricing-price"><span class="pricing-currency">$</span>0<span class="pricing-period">/mo</span></div>
        </div>
        <ul class="pricing-features">${freeList}</ul>
        ${!isPro ? '<div class="pricing-current-badge">Current Plan</div>' : ''}
      </div>
      <div class="pricing-card pro${isPro ? ' current' : ''}" id="pricing-pro">
        <div class="pricing-popular">Most Popular</div>
        <div class="pricing-card-header">
          <h3>Pro</h3>
          <div class="pricing-price"><span class="pricing-currency">$</span>2.99<span class="pricing-period">/mo</span><span class="pricing-original"><span class="pricing-original-dollar">$</span><span class="pricing-original-num">4</span></span></div>
          <div class="pricing-uzs"><span class="uzs-price-offer"><s class="uzs-price-original">35,990</s><strong>~25,000 UZS</strong></span></div>
        </div>
        <ul class="pricing-features">${proList}</ul>
        ${isPro ? `<div class="pricing-current-badge">Current Plan${this.user.planExpiresAt && this.user.planExpiresAt !== 'infinite' ? ' · expires ' + this.formatDateFull(this.user.planExpiresAt) : this.user.planExpiresAt === 'infinite' ? ' · Lifetime' : ''}</div>` : ''}
      </div>`;
  },

  openPricing() {
    this.switchView('upgrade');
  },

  closePricing() {
    document.getElementById('pricing-overlay').classList.remove('active');
  },

  // Unified Pro feature gating — applies blur/badge/peek to all lockable elements
  _applyProLocks() {
    const isPro = this.user && this.user.plan === 'premium';
    // Remove any existing pro-lock overlays from previous calls
    document.querySelectorAll('.pro-lock-dynamic').forEach(el => el.remove());

    if (isPro) {
      // Pro user: remove all locks, show pro-only sections
      document.querySelectorAll('.pro-lock-wrap.locked').forEach(w => w.classList.remove('locked'));
      return;
    }

    // --- Small element locks: badge overlay + click → pricing ---
    const smallLocks = [
      { id: 'create-folder-btn', label: 'Folders' },
      { id: 'time-preset-add-btn', label: 'Custom Timer' },
      { id: 'danger-custom-time-btn', label: 'Custom Timer' },
    ];
    smallLocks.forEach(({ id, label }) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.style.position = 'relative';
      el.style.overflow = 'visible';
      // Add small PRO badge
      if (!el.querySelector('.pro-lock-dynamic')) {
        const badge = document.createElement('span');
        badge.className = 'pro-lock-dynamic';
        badge.style.cssText = 'position:absolute;top:-6px;right:-6px;font-size:8px;font-weight:700;background:var(--accent);color:#fff;padding:1px 4px;border-radius:6px;pointer-events:none;z-index:2';
        badge.textContent = 'PRO';
        el.appendChild(badge);
      }
    });

    // --- YouTube Link Pro gate ---
    const ytBadge = document.getElementById('yt-pro-badge');
    const ytInput = document.getElementById('audio-yt-input');
    const ytSection = document.getElementById('audio-yt-section');
    if (ytBadge) ytBadge.style.display = isPro ? 'none' : 'inline';
    if (ytInput) {
      if (!isPro) {
        ytInput.disabled = true;
        ytInput.placeholder = 'Pro feature — Upgrade to use YouTube music';
        ytInput.style.opacity = '0.5';
      } else {
        ytInput.disabled = false;
        ytInput.placeholder = 'Paste YouTube URL...';
        ytInput.style.opacity = '';
      }
    }
    if (ytSection && !isPro) {
      ytSection.style.cursor = 'pointer';
      ytSection.onclick = (e) => {
        if (e.target.closest('.audio-play-btn')) return; // handled by editor.js
        this.toast('YouTube music is a Pro feature.', 'info');
        this.openPricing();
      };
    } else if (ytSection) {
      ytSection.style.cursor = '';
      ytSection.onclick = null;
    }

    // --- Analytics Pro gate: update button to open pricing modal ---
    const analyticsUpgradeBtn = document.querySelector('.btn-upgrade-analytics');
    if (analyticsUpgradeBtn) {
      analyticsUpgradeBtn.onclick = (e) => { e.preventDefault(); this.openPricing(); };
    }

    // Anti-tamper: re-enforce blur on pro-locked analytics sections
    // Even if user removes blur via DevTools, MutationObserver re-applies it
    // Disconnect and reconnect each time to handle SPA re-renders
    if (this._proBlurObserver) {
      this._proBlurObserver.disconnect();
      this._proBlurObserver = null;
    }
    if (!isPro) {
      this._proBlurObserver = new MutationObserver(() => {
        if (this.user && this.user.plan === 'premium') return;
        document.querySelectorAll('.analytics-pro-blur-content').forEach(el => {
          if (!el.style.filter || !el.style.filter.includes('blur')) {
            el.style.filter = 'blur(6px)';
            el.style.pointerEvents = 'none';
            el.style.userSelect = 'none';
          }
        });
      });
      document.querySelectorAll('.analytics-pro-blur-content').forEach(el => {
        this._proBlurObserver.observe(el, { attributes: true, attributeFilter: ['style', 'class'] });
      });
    }

  },

  // Peek animation: briefly unblurs a Pro-locked element to tease content
  _proPeek(wrapEl) {
    if (wrapEl.classList.contains('pro-peeking')) return; // debounce
    wrapEl.classList.add('pro-peeking');
    setTimeout(() => {
      wrapEl.classList.remove('pro-peeking');
      // Show upgrade card near the element
      this._showProUpgradeCard(wrapEl);
    }, 1800);
  },

  _showProUpgradeCard(anchorEl) {
    // Remove any existing card
    document.querySelectorAll('.pro-upgrade-card').forEach(c => c.remove());
    const feature = anchorEl.dataset.proFeature || 'this feature';
    const card = document.createElement('div');
    card.className = 'pro-upgrade-card';
    card.innerHTML = `
      <h4>Unlock ${feature}</h4>
      <p>Upgrade to Pro to access ${feature} and more premium features.</p>
      <button>Unlock Pro</button>
    `;
    document.body.appendChild(card);
    const rect = anchorEl.getBoundingClientRect();
    card.style.top = `${Math.min(rect.bottom + 8, window.innerHeight - card.offsetHeight - 16)}px`;
    card.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - card.offsetWidth - 16))}px`;
    card.querySelector('button').onclick = () => { card.remove(); this.openPricing(); };
    // Auto-dismiss on outside click
    const dismiss = (e) => { if (!card.contains(e.target)) { card.remove(); document.removeEventListener('click', dismiss); } };
    setTimeout(() => document.addEventListener('click', dismiss), 0);
  },

  openStreakPopup() {
    const overlay = document.getElementById('streak-popup-overlay');
    if (overlay.classList.contains('active')) return;
    const streak = Math.max(0, Number(this.user?.streak) || 0);
    const best = Math.max(streak, Number(this.user?.longestStreak) || 0);
    const target = [3, 7, 14, 30, 60, 100, 365].find(day => day > streak) || Math.ceil((streak + 1) / 100) * 100;
    document.getElementById('streak-popup-count').textContent = streak;
    document.getElementById('streak-popup-best').textContent = `Personal best · ${best} day${best === 1 ? '' : 's'}`;
    document.getElementById('streak-milestone-title').textContent = `Next milestone · ${target} days`;
    const remaining = target - streak;
    document.getElementById('streak-milestone-left').textContent = `${remaining} day${remaining === 1 ? '' : 's'} to go`;
    overlay.style.setProperty('--streak-offset', String(100 * (1 - streak / target)));
    document.getElementById('streak-popup-message').textContent = streak >= 7
      ? 'A steady practice, built one day at a time.' : streak > 0
        ? 'Every day you show up, your writing grows.' : 'A little writing today can start something good.';
    this._streakReturnFocus = document.activeElement;
    const workspace = document.querySelector('.app-container');
    this._streakWorkspaceWasInert = workspace?.inert;
    if (workspace) workspace.inert = true;
    overlay.inert = false;
    void overlay.offsetWidth;
    overlay.classList.add('active');
    overlay.querySelector('.streak-popup-close').focus({ preventScroll: true });
    overlay.onclick = event => { if (event.target === overlay) this.closeStreakPopup(); };
    overlay.onkeydown = event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); this.closeStreakPopup(); }
      else if (event.key === 'Tab') { event.preventDefault(); overlay.querySelector('.streak-popup-close').focus(); }
    };
  },

  closeStreakPopup() {
    const overlay = document.getElementById('streak-popup-overlay');
    if (!overlay.classList.contains('active')) return;
    overlay.classList.remove('active');
    overlay.inert = true;
    const workspace = document.querySelector('.app-container');
    if (workspace) workspace.inert = this._streakWorkspaceWasInert || false;
    if (this._streakReturnFocus?.isConnected) this._streakReturnFocus.focus({ preventScroll: true });
  },

  _showLevelUpQueue(levels) {
    if (!levels || levels.length === 0) return;
    const level = levels[0];
    const remaining = levels.slice(1);

    this.launchConfetti();

    const overlay = document.createElement('div');
    overlay.className = 'levelup-overlay';
    const queueText = remaining.length > 0 ? `<p class="levelup-queue">${remaining.length} more level-up${remaining.length > 1 ? 's' : ''} waiting...</p>` : '';
    overlay.innerHTML = `
      <div class="levelup-modal">
        <div class="levelup-glow"></div>
        <div class="levelup-badge">${level}</div>
        <h2 class="levelup-title">Level Up!</h2>
        <p class="levelup-sub">You've reached <strong>Level ${level}</strong></p>
        <p class="levelup-msg">Keep writing to unlock the next level. Every word counts!</p>
        ${queueText}
        <button class="btn btn-primary levelup-btn">${remaining.length > 0 ? 'Next' : 'Keep Writing'}</button>
      </div>
    `;
    document.body.appendChild(overlay);
    requestAnimationFrame(() => overlay.classList.add('active'));

    const dismiss = () => {
      overlay.classList.remove('active');
      setTimeout(() => {
        overlay.remove();
        if (remaining.length > 0) {
          setTimeout(() => this._showLevelUpQueue(remaining), 300);
        }
      }, 400);
    };

    overlay.querySelector('.levelup-btn').onclick = dismiss;
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) dismiss();
    });
  },

  launchConfetti() {
    const colors = ['#6c5ce7', '#a78bfa', '#f59e0b', '#22c55e', '#ef4444', '#3b82f6', '#ec4899'];
    const container = document.createElement('div');
    container.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:30000;overflow:hidden';
    document.body.appendChild(container);

    for (let i = 0; i < 80; i++) {
      const piece = document.createElement('div');
      const color = colors[Math.floor(Math.random() * colors.length)];
      const x = 50 + (Math.random() - 0.5) * 40;
      const rotation = Math.random() * 360;
      const delay = Math.random() * 0.3;
      const size = 6 + Math.random() * 6;
      const shape = Math.random() > 0.5 ? '50%' : '2px';

      piece.style.cssText = `
        position:absolute;left:${x}%;top:40%;width:${size}px;height:${size * 1.4}px;
        background:${color};border-radius:${shape};opacity:1;
        animation:confetti-fall ${1.5 + Math.random()}s ease-out ${delay}s forwards;
      `;
      container.appendChild(piece);
    }

    setTimeout(() => container.remove(), 3000);
  },

  formatDate(dateStr) {
    const d = new Date(dateStr);
    const now = new Date();
    const diff = now - d;
    if (diff < 60000) return 'Just now';
    if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
    return this.formatDateFull(d);
  },

  _ordinalDay(day) {
    const n = Number(day);
    if (n % 100 >= 11 && n % 100 <= 13) return `${n}th`;
    const suffix = n % 10 === 1 ? 'st' : n % 10 === 2 ? 'nd' : n % 10 === 3 ? 'rd' : 'th';
    return `${n}${suffix}`;
  },

  formatDateFull(value) {
    if (!value) return '—';
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return '—';
    const month = d.toLocaleString('en-US', { month: 'long' });
    return `${this._ordinalDay(d.getDate())} ${month}, ${d.getFullYear()}`;
  },

  formatMonthYear(value) {
    if (!value) return '—';
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return '—';
    return `${d.toLocaleString('en-US', { month: 'long' })}, ${d.getFullYear()}`;
  },

  escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  },

  // ===== MAINTENANCE MODE POLLING =====
  _maintInterval: null,
  _maintTickInterval: null,
  _maintShutdownShown: false,
  _maintRemaining: 0,
  _maintShutdown: false,
  _maintActive: false,

  _startMaintenancePolling() {
    this._pollMaintenance();
    this._maintInterval = setInterval(() => this._pollMaintenance(), 10000);
    // Tick the countdown every second
    this._maintTickInterval = setInterval(() => this._tickMaintenanceBanner(), 1000);
  },

  async _pollMaintenance() {
    try {
      const res = await fetch('/api/maintenance-status');
      const data = await res.json();
      const wasActive = this._maintActive;
      this._maintActive = data.active;
      this._maintShutdown = data.shutdownReady;
      if (data.remaining !== undefined) this._maintRemaining = data.remaining;
      this._renderMaintenanceBanner();
      // Refresh copy & complete buttons when maintenance state changes
      if (wasActive !== data.active) this._refreshSessionButtons();
    } catch {}
  },

  // Refresh copy + complete button states based on maintenance
  _refreshSessionButtons() {
    if (typeof Editor === 'undefined' || !Editor.active) return;
    const copyBtn = document.getElementById('editor-copy-btn');
    const saveBtn = document.getElementById('editor-save-btn');
    if (this._maintActive) {
      // Maintenance ON — enable copy, enable complete
      if (copyBtn) { copyBtn.classList.remove('btn-disabled'); copyBtn.style.opacity = ''; copyBtn.style.cursor = ''; }
      if (saveBtn) { saveBtn.classList.remove('btn-disabled'); saveBtn.style.opacity = ''; }
    } else {
      // Maintenance OFF — disable copy, re-check complete limit
      if (copyBtn) { copyBtn.classList.add('btn-disabled'); copyBtn.style.opacity = '0.4'; copyBtn.style.cursor = 'not-allowed'; }
      if (saveBtn) {
        const currentMonth = new Date().toISOString().slice(0, 7);
        const earlyUsed = (this.user && this.user.earlyCompletesMonth === currentMonth) ? (this.user.earlyCompletes || 0) : 0;
        const earlyLimit = (this.user && this.user.plan === 'premium') ? 15 : 3;
        if (earlyUsed >= earlyLimit) {
          saveBtn.classList.add('btn-disabled'); saveBtn.style.opacity = '0.4';
        }
      }
    }
  },

  _tickMaintenanceBanner() {
    if (!this._maintActive || this._maintShutdown) return;
    if (this._maintRemaining > 0) this._maintRemaining--;
    this._renderMaintenanceBanner();
  },

  _renderMaintenanceBanner() {
    let banner = document.getElementById('maintenance-banner');
    if (!this._maintActive) {
      if (banner) { banner.remove(); document.body.style.paddingTop = ''; document.documentElement.style.setProperty('--maint-banner-h', '0px'); }
      this._maintShutdownShown = false;
      return;
    }

    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'maintenance-banner';
      banner.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;background:var(--accent);color:#fff;padding:12px 16px;text-align:center;font-size:13px;font-weight:600;display:flex;align-items:center;justify-content:center;gap:12px;box-shadow:0 2px 12px rgba(0,0,0,0.2)';
      document.body.prepend(banner);
    }

    if (this._maintShutdown) {
      banner.style.background = 'linear-gradient(135deg,#ef4444,#dc2626)';
      banner.style.color = '#fff';
      banner.innerHTML = '<span>Shutting down for maintenance. Please save your work now.</span>';
      if (!this._maintShutdownShown && typeof Editor !== 'undefined' && Editor.documentId) {
        Editor.autoSave && Editor.autoSave();
        this._maintShutdownShown = true;
      }
    } else {
      const mins = Math.floor(this._maintRemaining / 60);
      const secs = this._maintRemaining % 60;
      banner.style.background = 'linear-gradient(135deg,#f59e0b,#d97706)';
      banner.style.color = '#000';
      banner.innerHTML = `<span>Maintenance in <strong>${mins}:${secs.toString().padStart(2, '0')}</strong> — save your work. Unlimited saves/copies enabled.</span>`;
    }

    // Re-measure after content and push everything down
    requestAnimationFrame(() => {
      const h = banner.offsetHeight;
      document.documentElement.style.setProperty('--maint-banner-h', h + 'px');
      document.body.style.paddingTop = h + 'px';
    });
  },

  _applyTheme(theme) {
    const root = document.documentElement;
    if (theme === 'test' || theme === 'sepia') theme = 'light'; // legacy: Test/Sepia folded into Light
    root.classList.toggle('dark', theme === 'dark');
    localStorage.setItem('iwrite_theme', theme);
    const btn = document.getElementById('theme-toggle-btn');
    if (!btn) return;
    const labels = { dark: 'Light Mode', light: 'Dark Mode' };
    btn.querySelector('.theme-icon-dark').style.display = theme === 'dark' ? '' : 'none';
    btn.querySelector('.theme-icon-light').style.display = theme !== 'dark' ? '' : 'none';
    btn.querySelector('.theme-toggle-label').textContent = labels[theme] || 'Dark Mode';
    this._syncAppearanceUI?.();
    this._syncToolsToggles?.();
  },

  _applySidebarCollapsed(collapsed) {
    const container = document.querySelector('.app-container');
    if (!container || container.classList.contains('sidebar-collapsed') === !!collapsed) return;
    const main = container.querySelector('.main-content');
    const before = main?.getBoundingClientRect().left;
    this._sidebarMotion?.cancel();
    container.classList.toggle('sidebar-collapsed', !!collapsed);
    if (!main || !container.classList.contains('shell-motion-ready') || innerWidth <= 768 || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const delta = before - main.getBoundingClientRect().left;
    if (Math.abs(delta) < 1) return;
    main.style.willChange = 'transform';
    const motion = this._sidebarMotion = main.animate([{ transform: `translateX(${delta}px)` }, { transform: 'translateX(0)' }], { duration: 200, easing: 'cubic-bezier(.2,0,0,1)' });
    motion.finished.catch(() => {}).finally(() => {
      if (this._sidebarMotion === motion) { this._sidebarMotion = null; main.style.willChange = ''; }
    });
  },

  async _animateTheme(theme, trigger) {
    const root = document.documentElement;
    if (!this._themeWave && root.classList.contains('dark') === (theme === 'dark')) {
      this._requestedTheme = null; this._applyTheme(theme); return;
    }
    const token = this._themeWaveToken = (this._themeWaveToken || 0) + 1;
    this._requestedTheme = theme;
    this._themeWave?.skipTransition();
    this._themeWaveAnimation?.cancel();
    root.classList.remove('theme-wave');
    if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      this._applyTheme(theme);
      this._requestedTheme = null;
      return;
    }
    root.classList.add('theme-wave');
    try {
      const transition = this._themeWave = document.startViewTransition(() => {
        if (token === this._themeWaveToken) this._applyTheme(theme);
      });
      await transition.ready;
      if (token !== this._themeWaveToken) return;
      // Fade the new snapshot without repainting a full-screen animated clip.
      const animation = this._themeWaveAnimation = root.animate([
        { opacity: 0 }, { opacity: 1 }
      ], { duration: 200, easing: 'ease-out', pseudoElement: '::view-transition-new(root)' });
      await animation.finished.catch(() => {});
      await transition.finished.catch(() => {});
    } catch {
      if (token === this._themeWaveToken) this._applyTheme(theme);
    } finally {
      if (token === this._themeWaveToken) {
        root.classList.remove('theme-wave');
        this._themeWave = null; this._themeWaveAnimation = null; this._requestedTheme = null;
      }
    }
  },

  _cycleTheme(trigger) {
    const current = this._requestedTheme || (document.documentElement.classList.contains('dark') ? 'dark' : 'light');
    const source = trigger || (document.getElementById('editor-tools-menu')?.style.display !== 'none' ? document.getElementById('tools-theme-row') : document.getElementById('editor-container')?.classList.contains('active') ? document.getElementById('editor-tools-btn') : document.getElementById('theme-toggle-btn'));
    return this._animateTheme(current === 'dark' ? 'light' : 'dark', source);
  },

  async openCommentHistory() {
    if (!Editor.documentId) {
      this.toast('No document open', 'error');
      return;
    }
    const sidebar = document.getElementById('comment-history-modal');
    const overlay = document.getElementById('comment-history-sidebar-overlay');
    const list = document.getElementById('comment-history-list');
    list.innerHTML = '<div style="text-align:center;padding:20px;color:var(--text-muted)">Loading...</div>';
    sidebar.classList.add('active');
    overlay.classList.add('active');

    try {
      const history = await API.getCommentHistory(Editor.documentId);
      if (!history || history.length === 0) {
        list.innerHTML = '<p style="text-align:center;color:var(--text-muted);padding:20px">No resolved comments yet.</p>';
        return;
      }
      list.innerHTML = history.map(c => `
        <div style="padding:12px 0;border-bottom:1px solid var(--border-light)">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
            <span style="font-weight:600;font-size:13px">${this.escapeHtml(c.author || 'Unknown')}</span>
            <span style="font-size:11px;color:var(--text-muted)">${this.formatDateFull(c.resolvedAt || c.createdAt)}</span>
          </div>
          ${c.highlightedText ? `<div style="font-size:12px;color:var(--text-muted);font-style:italic;margin-bottom:4px">"${this.escapeHtml(c.highlightedText.substring(0, 80))}${c.highlightedText.length > 80 ? '...' : ''}"</div>` : ''}
          <div style="font-size:13px;color:var(--text-secondary)">${this.escapeHtml(c.text || '')}</div>
          <div style="margin-top:4px">
            <span style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;color:${c.status === 'rejected' ? 'var(--danger)' : 'var(--success)'}">
              ${c.status === 'rejected' ? '✗ Rejected' : '✓ Resolved'}
            </span>
          </div>
        </div>`).join('');
    } catch (err) {
      list.innerHTML = `<p style="text-align:center;color:var(--text-muted);padding:20px">No comment history found.</p>`;
    }
  },

  showConfirm(message) {
    this._dismissConfirm?.();
    return new Promise((resolve) => {
      const overlay = document.getElementById('confirm-overlay');
      const msgEl = document.getElementById('confirm-message');
      const cancel = document.getElementById('confirm-cancel');
      const ok = document.getElementById('confirm-ok');
      const previousFocus = document.activeElement;
      const finish = value => {
        overlay.classList.remove('active');
        document.removeEventListener('keydown', onKeyDown, true);
        cancel.onclick = ok.onclick = null;
        this._dismissConfirm = null;
        if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
        resolve(value);
      };
      const onKeyDown = e => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); finish(false); }
        if (e.key === 'Tab') {
          e.preventDefault(); e.stopImmediatePropagation();
          (document.activeElement === cancel ? ok : cancel).focus();
        }
      };
      msgEl.textContent = message;
      overlay.classList.add('active');
      this._dismissConfirm = () => finish(false);
      ok.onclick = () => finish(true);
      cancel.onclick = () => finish(false);
      document.addEventListener('keydown', onKeyDown, true);
      cancel.focus({ preventScroll: true });
    });
  },

  promptTitle() {
    return new Promise((resolve) => {
      const overlay = document.getElementById('title-prompt-modal');
      const input = document.getElementById('title-prompt-input');
      const saveBtn = document.getElementById('title-prompt-save');
      const skipBtn = document.getElementById('title-prompt-skip');
      if (!overlay || !input || !saveBtn || !skipBtn) return resolve('');
      input.value = '';
      overlay.classList.add('active');
      setTimeout(() => input.focus(), 100);
      const cleanup = () => {
        overlay.classList.remove('active');
        saveBtn.onclick = null;
        skipBtn.onclick = null;
        input.onkeydown = null;
      };
      saveBtn.onclick = () => {
        const val = (input.value || '').trim();
        cleanup();
        resolve(val || 'Untitled');
      };
      skipBtn.onclick = () => {
        cleanup();
        resolve('Untitled');
      };
      input.onkeydown = (e) => {
        if (e.key === 'Enter') saveBtn.onclick();
        else if (e.key === 'Escape') skipBtn.onclick();
      };
    });
  },

  toast(message, type = '', duration = 3000) {
    if (this.toastTimer) clearTimeout(this.toastTimer);
    const el = document.getElementById('toast');
    // Replace "Pro" with styled orange gradient badge
    const styled = message.replace(/\bPro\b/g, '<span class="toast-pro-badge">PRO</span>');
    el.innerHTML = styled;
    el.className = `toast visible ${type}`;
    this.toastTimer = setTimeout(() => {
      el.className = 'toast';
      this.toastTimer = null;
    }, duration);
  },

  // ===== ANALYTICS =====
  _analyticsData: null,
  _analyticsRange: 30,

  // Signature of the writing stats that Analytics depends on — lets us detect
  // when Analytics needs a refresh (i.e. the user actually wrote/changed something).
  _statsSig() {
    const u = this.user || {};
    return `${u.totalWords || 0}|${u.totalSessions || 0}|${u.xp || 0}|${u.treeStage || 0}`;
  },

  async loadAnalytics() {
    this._analyticsLoaded = true;
    this._analyticsDirty = false;
    this._analyticsSig = this._statsSig(); // snapshot stats so we only reload when they change
    const container = document.getElementById('analytics-content');
    container.innerHTML = '<div style="padding:40px;text-align:center;color:var(--text-muted)">Loading analytics...</div>';

    try {
      this._analyticsData = await API.getSessionAnalytics();
      this._renderAnalytics();
    } catch (err) {
      container.innerHTML = `<div style="padding:40px;text-align:center;color:var(--text-muted)">Failed to load analytics.</div>`;
    }
  },

  _fmtDuration(secs) {
    const mins = Math.round(secs / 60);
    if (mins < 60) return `${mins}m`;
    return `${Math.floor(mins / 60)}h ${mins % 60}m`;
  },

  _fmtDate(dateStr) {
    if (!dateStr) return '\u2014';
    return this.formatDateFull(dateStr);
  },

  _pctArrow(pct) {
    if (pct > 0) return `<span style="color:var(--success)">\u25B2 ${pct}%</span>`;
    if (pct < 0) return `<span style="color:#f87171">\u25BC ${Math.abs(pct)}%</span>`;
    return `<span style="color:var(--text-muted)">\u2014 0%</span>`;
  },

  _renderAnalytics() {
    const container = document.getElementById('analytics-content');
    const data = this._analyticsData;
    if (!data) return;
    const range = this._analyticsRange;
    const isPro = data.isPro;

    let html = '';

    // ── PERSONAL RECORDS ──
    const pr = data.personalRecords;
    const longestMins = pr.longestSession ? Math.round((pr.longestSession.duration || 0) / 60) : 0;
    html += `<div class="analytics-chart-section">
      <div class="analytics-chart-title">Personal Records</div>
      <div class="analytics-records-grid">
        <div class="analytics-record">
          <div class="analytics-record-value">${this._fmtDuration(data.totalWritingTime || 0)}</div>
          <div class="analytics-record-label">Total Writing Time</div>
        </div>
        <div class="analytics-record">
          <div class="analytics-record-value">${longestMins}m</div>
          <div class="analytics-record-label">Longest Session</div>
          <div class="analytics-record-detail">${pr.longestSession.words} words \u2022 ${this._fmtDate(pr.longestSession.date)}</div>
        </div>
        <div class="analytics-record">
          <div class="analytics-record-value">${(pr.mostWordsDay.words || 0).toLocaleString()}</div>
          <div class="analytics-record-label">Most Words in a Day</div>
          <div class="analytics-record-detail">${this._fmtDate(pr.mostWordsDay.date)}</div>
        </div>
        <div class="analytics-record">
          <div class="analytics-record-value">${(pr.mostWordsWeek.words || 0).toLocaleString()}</div>
          <div class="analytics-record-label">Most Words in a Week</div>
          <div class="analytics-record-detail">${pr.mostWordsWeek.startDate ? this._fmtDate(pr.mostWordsWeek.startDate) + ' \u2013 ' + this._fmtDate(pr.mostWordsWeek.endDate) : '\u2014'}</div>
        </div>
        <div class="analytics-record">
          <div class="analytics-record-value">${pr.currentStreak} <span style="font-size:14px;color:var(--text-muted)">/ ${pr.bestStreak.days} best</span></div>
          <div class="analytics-record-label">Current Streak (days)</div>
        </div>
        <div class="analytics-record">
          <div class="analytics-record-value">${data.totalWords.toLocaleString()}</div>
          <div class="analytics-record-label">Total Words Written</div>
        </div>
      </div>
    </div>`;

    // ── 2. WRITING RHYTHM ──
    if (isPro && data.writingRhythm) {
      const wr = data.writingRhythm;
      const typeEmoji = wr.writerType === 'Night Writer' ? '\u{1F319}' : wr.writerType === 'Early Bird' ? '\u{1F305}' : '\u2600\uFE0F';
      const article = wr.writerType.match(/^[aeiou]/i) ? 'an' : 'a';
      html += `<div class="analytics-chart-section">
        <div class="analytics-chart-title">Writing Rhythm</div>
        <div class="analytics-rhythm-hero">
          <div class="analytics-rhythm-award">
            <span class="analytics-rhythm-emoji">${typeEmoji}</span>
            <span class="analytics-rhythm-type">You're ${article} <strong>${wr.writerType}</strong></span>
          </div>
        </div>
        <div class="analytics-records-grid">
          <div class="analytics-record">
            <div class="analytics-record-value">${wr.bestDay}</div>
            <div class="analytics-record-label">Best Day of Week</div>
            <div class="analytics-record-detail">${wr.bestDayPct > 0 ? wr.bestDayPct + '% above average' : 'Most sessions'}</div>
          </div>
          <div class="analytics-record">
            <div class="analytics-record-value">${this._fmtDuration(wr.avgSessionLength || 0)}</div>
            <div class="analytics-record-label">Avg Session Length</div>
          </div>
          <div class="analytics-record">
            <div class="analytics-record-value">${(wr.avgWordsPerDay || 0).toLocaleString()}</div>
            <div class="analytics-record-label">Avg Words / Day</div>
          </div>
          <div class="analytics-record">
            <div class="analytics-record-value">${(wr.avgWordsPerWeek || 0).toLocaleString()}</div>
            <div class="analytics-record-label">Avg Words / Week</div>
          </div>
        </div>`;
      const ms = wr.modeSplit;
      const totalMs = ms.normal + ms.dangerous;
      if (totalMs > 0) {
        const normalPct = Math.round((ms.normal / totalMs) * 100);
        const dangerPct = 100 - normalPct;
        html += `<div style="margin-top:16px">
          <div style="display:flex;justify-content:space-between;font-size:12px;color:var(--text-muted);margin-bottom:6px">
            <span>Normal ${normalPct}%</span><span>Dangerous ${dangerPct}%</span>
          </div>
          <div style="display:flex;height:8px;border-radius:4px;overflow:hidden;background:var(--bg-elevated)">
            <div style="width:${normalPct}%;background:var(--accent)"></div>
            <div style="width:${dangerPct}%;background:#ef4444"></div>
          </div>
        </div>`;
      }
      html += `</div>`;
    } else if (!isPro) {
      // Decoy data — obviously fake/scrambled so removing blur reveals nothing useful
      html += `<div class="analytics-chart-section analytics-pro-locked" style="position:relative;overflow:hidden">
        <div class="analytics-pro-blur-content">
          <div class="analytics-chart-title">Writing Rhythm</div>
          <div class="analytics-rhythm-hero">
            <div class="analytics-rhythm-award">
              <span class="analytics-rhythm-emoji">\u{1F512}</span>
              <span class="analytics-rhythm-type">Upgrade to <strong>PRO</strong> to unlock</span>
            </div>
          </div>
          <div class="analytics-records-grid">
            <div class="analytics-record"><div class="analytics-record-value">\u2014</div><div class="analytics-record-label">Best Day of Week</div></div>
            <div class="analytics-record"><div class="analytics-record-value">\u2014</div><div class="analytics-record-label">Avg Session Length</div></div>
            <div class="analytics-record"><div class="analytics-record-value">\u2014</div><div class="analytics-record-label">Avg Words / Day</div></div>
            <div class="analytics-record"><div class="analytics-record-value">\u2014</div><div class="analytics-record-label">Avg Words / Week</div></div>
          </div>
          <div style="margin-top:16px">
            <div style="display:flex;height:8px;border-radius:4px;overflow:hidden;background:var(--bg-elevated)">
              <div style="width:50%;background:var(--bg-elevated)"></div>
              <div style="width:50%;background:var(--bg-elevated)"></div>
            </div>
          </div>
        </div>
        <div class="analytics-pro-gate-overlay" onclick="App.openPricing()">
          <span class="upgrade-label">Upgrade to</span><span class="analytics-pro-badge">PRO</span>
        </div>
      </div>`;
    }

    // ── 3. DAILY WORDS CHART ──
    if (data.dailyWords && Object.keys(data.dailyWords).length > 0) {
      const today = new Date();
      const days = [];
      for (let i = range - 1; i >= 0; i--) {
        const d = new Date(today); d.setDate(today.getDate() - i);
        const key = d.toISOString().split('T')[0];
        days.push({ date: key, words: data.dailyWords[key] || 0, day: d.getDate(), weekday: d.toLocaleDateString('en', { weekday: 'short' }) });
      }
      const maxWords = Math.max(...days.map(d => d.words), 1);
      const totalW = days.reduce((s, d) => s + d.words, 0);
      const activeDays = days.filter(d => d.words > 0).length;
      const bars = days.map(d => {
        const h = Math.max(Math.round((d.words / maxWords) * 72), d.words > 0 ? 4 : 0);
        return `<div class="analytics-bar-wrap" data-tooltip="${d.weekday} ${d.date}: ${d.words.toLocaleString()} words">
          <div class="analytics-bar" style="height:${h}px;background:${d.words > 0 ? 'var(--accent)' : 'var(--bg-elevated)'}"></div>
          <div class="analytics-bar-label">${d.day}</div>
        </div>`;
      }).join('');
      html += `<div class="analytics-chart-section">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:12px">
          <div class="analytics-chart-title" style="margin-bottom:0">Daily Words</div>
          <div class="analytics-range-btns">
            <button class="analytics-range-btn${range === 7 ? ' active' : ''}" data-range="7">7d</button>
            <button class="analytics-range-btn${range === 14 ? ' active' : ''}" data-range="14">14d</button>
            <button class="analytics-range-btn${range === 30 ? ' active' : ''}" data-range="30">30d</button>
          </div>
        </div>
        <div style="display:flex;gap:16px;font-size:12px;color:var(--text-muted);margin-bottom:8px">
          <span>${totalW.toLocaleString()} words</span>
          <span>${activeDays} active days</span>
          <span>Avg ${activeDays > 0 ? Math.round(totalW / activeDays).toLocaleString() : 0}/day</span>
        </div>
        <div class="analytics-bar-chart">${bars}</div>
      </div>`;
    }

    // ── 4. WRITING TIME DISTRIBUTION ──
    if (isPro && data.writingRhythm && data.writingRhythm.hourDistribution) {
      const hd = data.writingRhythm.hourDistribution;
      const maxH = Math.max(...hd, 1);
      const cells = hd.map((v, i) => {
        const pct = v > 0 ? 0.15 + (v / maxH) * 0.75 : 0;
        const bg = v > 0 ? `rgba(74,222,128,${pct.toFixed(2)})` : 'var(--bg-elevated)';
        return `<div class="analytics-hour-cell" style="background:${bg}" data-tooltip="${i}:00 \u2014 ${v} session(s)"></div>`;
      }).join('');
      html += `<div class="analytics-chart-section">
        <div class="analytics-chart-title">Writing Time Distribution</div>
        <div class="analytics-hour-grid">${cells}</div>
        <div class="analytics-hour-labels"><span>12am</span><span>6am</span><span>12pm</span><span>6pm</span><span>11pm</span></div>
      </div>`;
    } else if (!isPro) {
      // Decoy data — all cells empty, no real data exposed
      const emptyCells = Array.from({length: 24}, () => {
        return `<div class="analytics-hour-cell" style="background:var(--bg-elevated)"></div>`;
      }).join('');
      html += `<div class="analytics-chart-section analytics-pro-locked" style="position:relative;overflow:hidden">
        <div class="analytics-pro-blur-content">
          <div class="analytics-chart-title">Writing Time Distribution</div>
          <div class="analytics-hour-grid">${emptyCells}</div>
          <div class="analytics-hour-labels"><span>12am</span><span>6am</span><span>12pm</span><span>6pm</span><span>11pm</span></div>
        </div>
        <div class="analytics-pro-gate-overlay" onclick="App.openPricing()">
          <span class="upgrade-label">Upgrade to</span><span class="analytics-pro-badge">PRO</span>
        </div>
      </div>`;
    }

    // ── 5. WORD COUNT MILESTONES ──
    if (data.milestones) {
      html += `<div class="analytics-chart-section">
        <div class="analytics-chart-title">Word Count Milestones</div>
        <div class="analytics-milestones">`;
      data.milestones.forEach(m => {
        const label = m.target >= 1000 ? (m.target / 1000) + 'k' : m.target;
        const pct = Math.min(100, Math.round((m.current / m.target) * 100));
        html += `<div class="analytics-milestone ${m.unlocked ? 'unlocked' : ''}">
          <div class="analytics-milestone-icon">${m.unlocked ? '\u2705' : '\u{1F512}'}</div>
          <div class="analytics-milestone-info">
            <div style="display:flex;justify-content:space-between;align-items:center">
              <span style="font-weight:600;font-size:13px">${label} words</span>
              ${!m.unlocked ? `<span style="font-size:11px;color:var(--text-muted)">${pct}%</span>` : '<span style="font-size:11px;color:var(--success)">Unlocked!</span>'}
            </div>
            ${!m.unlocked ? `<div class="analytics-milestone-bar"><div class="analytics-milestone-fill" style="width:${pct}%"></div></div>` : ''}
          </div>
        </div>`;
      });
      html += `</div></div>`;
    }

    container.innerHTML = html;

    // Bind date range buttons
    container.querySelectorAll('.analytics-range-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        this._analyticsRange = parseInt(btn.dataset.range);
        this._renderAnalytics();
      });
    });

    // Bind share dropdown
    const shareBtn = document.getElementById('btn-share-analytics-top');
    const shareDropdown = document.getElementById('share-dropdown');
    if (shareBtn && shareDropdown) {
      shareBtn.onclick = (e) => {
        e.stopPropagation();
        shareDropdown.style.display = shareDropdown.style.display === 'none' ? 'block' : 'none';
      };
      // Friend invite link (not referral code)
      const friendLink = () => `${window.location.origin}/invite/${this.user.username || ''}`;
      const shareText = () => `iWrite4.me — a distraction-free writing tool that keeps you focused. If you stop typing, it deletes your work.\n\nTry it: ${friendLink()}`;

      document.getElementById('share-download-card').onclick = () => {
        this._shareAnalyticsCard();
        shareDropdown.style.display = 'none';
      };
      document.getElementById('share-to-x').onclick = () => {
        window.open(`https://x.com/intent/tweet?text=${encodeURIComponent(shareText())}`, '_blank');
        shareDropdown.style.display = 'none';
      };
      document.getElementById('share-to-telegram').onclick = () => {
        window.open(`https://t.me/share/url?url=${encodeURIComponent(shareText())}`, '_blank');
        shareDropdown.style.display = 'none';
      };
      document.getElementById('share-to-instagram').onclick = () => {
        this._shareAnalyticsCard();
        navigator.clipboard.writeText(shareText()).then(() => {
          this.toast('Card downloaded & caption copied — paste in Instagram!', 'success');
        });
        shareDropdown.style.display = 'none';
      };
      // Close dropdown on outside click
      document.addEventListener('click', () => { shareDropdown.style.display = 'none'; });
    }

    // Bind interactive hover tooltips
    this._bindAnalyticsTooltips(container);

    // Reconnect anti-tamper MutationObserver on new DOM elements
    // _applyProLocks() only runs at init, but _renderAnalytics() replaces innerHTML,
    // creating new .analytics-pro-blur-content elements the old observer can't see.
    if (this._proBlurObserver) {
      this._proBlurObserver.disconnect();
      this._proBlurObserver = null;
    }
    if (!isPro) {
      this._proBlurObserver = new MutationObserver(() => {
        if (this.user && this.user.plan === 'premium') return;
        document.querySelectorAll('.analytics-pro-blur-content').forEach(el => {
          if (!el.style.filter || !el.style.filter.includes('blur')) {
            el.style.filter = 'blur(6px)';
            el.style.pointerEvents = 'none';
            el.style.userSelect = 'none';
          }
        });
      });
      document.querySelectorAll('.analytics-pro-blur-content').forEach(el => {
        this._proBlurObserver.observe(el, { attributes: true, attributeFilter: ['style', 'class'] });
      });
    }
  },

  _bindAnalyticsTooltips(container) {
    let tooltip = document.getElementById('analytics-tooltip');
    if (!tooltip) {
      tooltip = document.createElement('div');
      tooltip.id = 'analytics-tooltip';
      tooltip.style.cssText = 'position:fixed;z-index:10000;background:var(--bg-elevated);color:var(--text-primary);border:1px solid var(--border-hover);border-radius:6px;padding:6px 10px;font-size:12px;pointer-events:none;opacity:0;transition:opacity 0.15s;white-space:nowrap;box-shadow:var(--shadow)';
      document.body.appendChild(tooltip);
    }
    container.querySelectorAll('[data-tooltip]').forEach(el => {
      el.addEventListener('mouseenter', (e) => {
        tooltip.textContent = el.dataset.tooltip;
        tooltip.style.opacity = '1';
        const rect = el.getBoundingClientRect();
        tooltip.style.left = `${Math.max(8, rect.left + rect.width / 2 - tooltip.offsetWidth / 2)}px`;
        tooltip.style.top = `${rect.top - tooltip.offsetHeight - 6}px`;
      });
      el.addEventListener('mouseleave', () => { tooltip.style.opacity = '0'; });
    });
  },

  _shareAnalyticsCard() {
    const data = this._analyticsData;
    if (!data) return;
    const isPro = data.isPro;
    const username = data.username || 'writer';
    const displayName = data.displayName || username;

    const W = 600, H = isPro ? 820 : 580;
    const canvas = document.createElement('canvas');
    canvas.width = W * 2; canvas.height = H * 2; // 2x for retina
    const ctx = canvas.getContext('2d');
    ctx.scale(2, 2);

    const pad = 24;
    const gap = 10;
    const r = 14; // border radius

    // Background
    ctx.fillStyle = '#0a0a0a';
    ctx.fillRect(0, 0, W, H);

    // Helper: rounded rect
    const rrect = (x, y, w, h, radius) => {
      ctx.beginPath();
      ctx.moveTo(x + radius, y);
      ctx.lineTo(x + w - radius, y);
      ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
      ctx.lineTo(x + w, y + h - radius);
      ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
      ctx.lineTo(x + radius, y + h);
      ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
      ctx.lineTo(x, y + radius);
      ctx.quadraticCurveTo(x, y, x + radius, y);
      ctx.closePath();
    };

    const drawCard = (x, y, w, h, color) => {
      rrect(x, y, w, h, r);
      ctx.fillStyle = color || '#1a1a1a';
      ctx.fill();
    };

    const drawText = (text, x, y, opts = {}) => {
      ctx.fillStyle = opts.color || '#fff';
      ctx.font = `${opts.weight || '600'} ${opts.size || 13}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.textAlign = opts.align || 'left';
      ctx.fillText(text, x, y);
    };

    // ── Dark-theme tree drawing (inline, adapted from TreeRenderer) ──
    const drawTreeDark = (ctx, centerX, groundY, stage, streak, areaW, areaH) => {
      // Ground - dark mossy ellipse
      ctx.fillStyle = 'rgba(74, 222, 128, 0.08)';
      ctx.beginPath();
      ctx.ellipse(centerX, groundY + 6, Math.min(areaW * 0.35, 80), 12, 0, 0, Math.PI * 2);
      ctx.fill();

      if (stage === 0) {
        // Seed
        ctx.fillStyle = '#8B6914';
        ctx.beginPath();
        ctx.ellipse(centerX, groundY - 6, 6, 8, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#654B0F';
        ctx.beginPath();
        ctx.moveTo(centerX - 2, groundY - 14);
        ctx.quadraticCurveTo(centerX + 2, groundY - 18, centerX + 1, groundY - 11);
        ctx.fill();
        return;
      }

      const trunkHeight = Math.min(20 + stage * 14, 140);
      const trunkWidth = Math.min(3 + stage * 1.5, 18);

      // Streak glow (behind tree)
      if (streak > 0) {
        const intensity = Math.min(streak * 0.04, 0.25);
        const glowR = 40 + streak * 3;
        const glow = ctx.createRadialGradient(centerX, groundY - trunkHeight / 2, 0, centerX, groundY - trunkHeight / 2, glowR);
        glow.addColorStop(0, `rgba(255, 183, 77, ${intensity})`);
        glow.addColorStop(1, 'rgba(255, 183, 77, 0)');
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(centerX, groundY - trunkHeight / 2, glowR, 0, Math.PI * 2);
        ctx.fill();
      }

      // Trunk
      const trunkGrad = ctx.createLinearGradient(centerX - trunkWidth / 2, groundY, centerX + trunkWidth / 2, groundY);
      trunkGrad.addColorStop(0, '#4E342E');
      trunkGrad.addColorStop(0.5, '#6D4C41');
      trunkGrad.addColorStop(1, '#4E342E');
      ctx.fillStyle = trunkGrad;
      ctx.beginPath();
      ctx.moveTo(centerX - trunkWidth / 2, groundY);
      ctx.lineTo(centerX - trunkWidth / 3, groundY - trunkHeight);
      ctx.lineTo(centerX + trunkWidth / 3, groundY - trunkHeight);
      ctx.lineTo(centerX + trunkWidth / 2, groundY);
      ctx.fill();

      // Bark texture lines
      if (stage >= 4) {
        ctx.strokeStyle = 'rgba(62, 39, 35, 0.5)';
        ctx.lineWidth = 0.5;
        for (let i = 0; i < 3; i++) {
          const ly = groundY - trunkHeight * 0.3 - i * 14;
          ctx.beginPath();
          ctx.moveTo(centerX - trunkWidth / 3, ly);
          ctx.quadraticCurveTo(centerX, ly - 2, centerX + trunkWidth / 3, ly);
          ctx.stroke();
        }
      }

      // Roots
      ctx.fillStyle = '#4E342E';
      ctx.beginPath();
      ctx.moveTo(centerX - trunkWidth * 0.8, groundY);
      ctx.quadraticCurveTo(centerX - trunkWidth * 1.2, groundY + 5, centerX - trunkWidth * 0.4, groundY + 4);
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(centerX + trunkWidth * 0.8, groundY);
      ctx.quadraticCurveTo(centerX + trunkWidth * 1.2, groundY + 5, centerX + trunkWidth * 0.4, groundY + 4);
      ctx.fill();

      // Branches
      if (stage >= 2) {
        const branchCount = Math.min(2 + stage, 7);
        ctx.strokeStyle = '#5D4037';
        ctx.lineCap = 'round';
        for (let i = 0; i < branchCount; i++) {
          const side = i % 2 === 0 ? -1 : 1;
          const yOff = 8 + i * 11;
          const len = 15 + stage * 4;
          ctx.lineWidth = Math.max(0.8, 3 - i * 0.3);
          ctx.beginPath();
          ctx.moveTo(centerX, groundY - trunkHeight + yOff);
          ctx.quadraticCurveTo(
            centerX + side * len * 0.6, groundY - trunkHeight + yOff - 10,
            centerX + side * len, groundY - trunkHeight + yOff - 14
          );
          ctx.stroke();
        }
      }

      // Leaves
      const topY = groundY - trunkHeight;
      const leafCount = stage * 10;
      const spread = 15 + stage * 10;
      const opacity = streak > 0 ? 1 : 0.7;
      // Use seeded pseudo-random for consistent rendering
      let seed = stage * 137 + 42;
      const seededRandom = () => { seed = (seed * 16807 + 0) % 2147483647; return seed / 2147483647; };
      for (let i = 0; i < leafCount; i++) {
        const angle = (i / leafCount) * Math.PI * 2;
        const rr = seededRandom() * spread;
        const lx = centerX + Math.cos(angle) * rr;
        const ly = topY - 8 + Math.sin(angle) * rr * 0.6 - seededRandom() * 16;
        const hue = 100 + seededRandom() * 40;
        const sat = 40 + stage * 5;
        const light = 30 + seededRandom() * 18;
        ctx.fillStyle = `hsla(${hue}, ${sat}%, ${light}%, ${opacity})`;
        const sz = 3 + seededRandom() * (stage * 0.7);
        ctx.beginPath();
        ctx.ellipse(lx, ly, sz, sz * 0.7, seededRandom() * Math.PI, 0, Math.PI * 2);
        ctx.fill();
      }

      // Flowers (stage 5+)
      if (stage >= 5) {
        for (let i = 0; i < 4; i++) {
          const angle = (i / 4) * Math.PI * 2;
          const rr = spread * 0.5;
          const fx = centerX + Math.cos(angle) * rr;
          const fy = topY - 14 + Math.sin(angle) * rr * 0.4;
          ctx.fillStyle = `hsla(330, 60%, 80%, ${opacity})`;
          for (let p = 0; p < 5; p++) {
            const pa = (p / 5) * Math.PI * 2;
            ctx.beginPath();
            ctx.ellipse(fx + Math.cos(pa) * 2.5, fy + Math.sin(pa) * 2.5, 2.5, 1.8, pa, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      // Fruits (stage 7+)
      if (stage >= 7) {
        const fruitCount = stage - 6;
        for (let i = 0; i < fruitCount; i++) {
          const angle = (i / fruitCount) * Math.PI * 2 + 0.5;
          const rr = 20 + seededRandom() * 16;
          const fx = centerX + Math.cos(angle) * rr;
          const fy = topY + Math.sin(angle) * rr * 0.4 + 8;
          ctx.fillStyle = '#ef4444';
          ctx.beginPath();
          ctx.arc(fx, fy, 3.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = 'rgba(255,255,255,0.3)';
          ctx.beginPath();
          ctx.arc(fx - 1, fy - 1, 1.2, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    };

    // ── Header ──
    drawText('iWrite4.me', pad, pad + 18, { size: 20, weight: '800', color: '#10b981' });
    drawText(`@${username}`, pad, pad + 38, { size: 13, weight: '400', color: '#888' });

    // PRO badge in header for Pro users
    if (isPro) {
      const badgeX = W - pad - 50;
      const badgeY = pad + 6;
      const grad = ctx.createLinearGradient(badgeX, badgeY, badgeX + 44, badgeY + 22);
      grad.addColorStop(0, '#f59e0b');
      grad.addColorStop(1, '#d97706');
      rrect(badgeX, badgeY, 44, 22, 6);
      ctx.fillStyle = grad;
      ctx.fill();
      drawText('PRO', badgeX + 22, badgeY + 16, { size: 12, weight: '800', color: '#000', align: 'center' });
    }

    const gridTop = pad + 56;
    const colW = (W - pad * 2 - gap) / 2; // 2 columns
    const cardH = 90;
    const pr = data.personalRecords;
    const treeStage = data.treeStage || 0;
    const treeNames = ['', 'Seed', 'Sprout', 'Seedling', 'Sapling', 'Young Tree', 'Growing Tree', 'Mature Tree', 'Strong Tree', 'Grand Tree', 'Ancient Tree', 'World Tree'];

    // ── Row 1: Total Writing Time + Sessions ──
    drawCard(pad, gridTop, colW, cardH, '#1a1a1a');
    const totalMins = Math.round((data.totalWritingTime || 0) / 60);
    const totalHrs = Math.floor(totalMins / 60);
    const remMins = totalMins % 60;
    drawText('\u23F1\uFE0F', pad + 14, gridTop + 50, { size: 28, weight: '400' });
    drawText(totalHrs > 0 ? `${totalHrs}h ${remMins}m` : `${totalMins}m`, pad + 48, gridTop + 48, { size: 32, weight: '800', color: '#10b981' });
    drawText('Total Writing Time', pad + 16, gridTop + 72, { size: 12, weight: '400', color: '#888' });

    drawCard(pad + colW + gap, gridTop, colW, cardH, '#1a1a1a');
    drawText('\u{1F4DD}', pad + colW + gap + 14, gridTop + 50, { size: 26, weight: '400' });
    drawText(`${data.totalSessions}`, pad + colW + gap + 48, gridTop + 48, { size: 28, weight: '800', color: '#fff' });
    drawText('Sessions', pad + colW + gap + 16, gridTop + 72, { size: 12, weight: '400', color: '#888' });

    // ── Rows 2-4 layout: Left stat cards + Right tall tree card ──
    const r2y = gridTop + cardH + gap;
    const treeSpanRows = 3; // tree spans rows 2, 3, 4
    const treeCardH = cardH * treeSpanRows + gap * (treeSpanRows - 1);
    const rightX = pad + colW + gap;

    // Draw tree card (tall, right side, rows 2-4) — always shown, even at stage 0 (seed)
    drawCard(rightX, r2y, colW, treeCardH, '#111');
    const treeCX = rightX + colW / 2;
    const treeGroundY = r2y + treeCardH - 20;
    const treeAreaH = treeCardH - 40;
    ctx.save();
    ctx.beginPath();
    rrect(rightX, r2y, colW, treeCardH, r);
    ctx.clip();
    drawTreeDark(ctx, treeCX, treeGroundY, treeStage, pr.currentStreak || 0, colW, treeAreaH);
    ctx.restore();

    // Row 2 left: Words Written (with relatable comparison)
    drawCard(pad, r2y, colW, cardH, '#1a1a1a');
    drawText('\u270D\uFE0F', pad + 14, r2y + 44, { size: 24, weight: '400' });
    drawText(data.totalWords.toLocaleString(), pad + 46, r2y + 42, { size: 28, weight: '800', color: '#fff' });
    const tw = data.totalWords || 0;
    let comparison = '';
    if (tw >= 100000) comparison = `\u2248 ${Math.round(tw / 250)} pages \u2022 a full novel`;
    else if (tw >= 50000) comparison = `\u2248 ${Math.round(tw / 250)} pages \u2022 a novel`;
    else if (tw >= 25000) comparison = `\u2248 ${Math.round(tw / 250)} pages \u2022 half a novel`;
    else if (tw >= 10000) comparison = `\u2248 ${Math.round(tw / 250)} pages \u2022 a novella`;
    else if (tw >= 5000) comparison = `\u2248 ${Math.round(tw / 250)} pages \u2022 a short story`;
    else if (tw >= 1000) comparison = `\u2248 ${Math.round(tw / 250)} pages`;
    else comparison = 'Words Written';
    if (tw >= 1000) {
      drawText('Words Written', pad + 16, r2y + 60, { size: 11, weight: '400', color: '#888' });
      drawText(comparison, pad + 16, r2y + 76, { size: 10, weight: '400', color: '#666' });
    } else {
      drawText(comparison, pad + 16, r2y + 72, { size: 12, weight: '400', color: '#888' });
    }

    // Row 3 left: Longest Session
    const r3y = r2y + cardH + gap;
    drawCard(pad, r3y, colW, cardH, '#1a1a1a');
    const longestMins = pr.longestSession ? Math.round((pr.longestSession.duration || 0) / 60) : 0;
    drawText('\u{1F3C6}', pad + 14, r3y + 50, { size: 26, weight: '400' });
    drawText(`${longestMins}m`, pad + 48, r3y + 48, { size: 28, weight: '800', color: '#8b5cf6' });
    drawText('Longest Session', pad + 16, r3y + 72, { size: 12, weight: '400', color: '#888' });

    // Row 4 left: Streak
    const r4y = r3y + cardH + gap;
    drawCard(pad, r4y, colW, cardH, '#1a1a1a');
    drawText('\u{1F525}', pad + 14, r4y + 50, { size: 30, weight: '400' });
    drawText(`${pr.currentStreak}`, pad + 50, r4y + 48, { size: 32, weight: '800', color: '#f59e0b' });
    drawText('day streak', pad + 16, r4y + 72, { size: 12, weight: '400', color: '#888' });
    drawText(`best: ${pr.bestStreak.days}`, pad + colW - 16, r4y + 72, { size: 11, weight: '400', color: '#666', align: 'right' });

    // ── Row 5: Focus Score + Tree name ──
    const r5y = r4y + cardH + gap;
    drawCard(pad, r5y, colW, cardH, '#1a1a1a');
    drawText('\u{1F3AF}', pad + 14, r5y + 50, { size: 26, weight: '400' });
    drawText(`${data.focusScore}%`, pad + 48, r5y + 48, { size: 28, weight: '800', color: '#06b6d4' });
    drawText('Focus Score', pad + 16, r5y + 72, { size: 12, weight: '400', color: '#888' });

    if (treeStage > 0) {
      drawCard(rightX, r5y, colW, cardH, '#1a1a1a');
      drawText(`${treeNames[treeStage] || 'Tree'}`, rightX + 16, r5y + 42, { size: 22, weight: '800', color: '#4ade80' });
      drawText(`Stage ${treeStage}`, rightX + 16, r5y + 66, { size: 13, weight: '400', color: '#888' });
    } else {
      drawCard(rightX, r5y, colW, cardH, '#1a1a1a');
      drawText('Plant your seed!', rightX + 16, r5y + 42, { size: 16, weight: '600', color: '#4ade80' });
      drawText('Start writing daily', rightX + 16, r5y + 66, { size: 13, weight: '400', color: '#888' });
    }

    let nextY = r5y + cardH + gap;

    // ── Pro-only rows ──
    if (isPro && data.writingRhythm) {
      const wr = data.writingRhythm;

      // Writer Type (full width)
      drawCard(pad, nextY, W - pad * 2, 70, '#1a2a1a');
      const typeEmoji = wr.writerType === 'Night Writer' ? '\u{1F319}' : wr.writerType === 'Early Bird' ? '\u{1F305}' : '\u2600\uFE0F';
      drawText(`${typeEmoji}  ${wr.writerType}`, pad + 16, nextY + 38, { size: 22, weight: '800', color: '#4ade80' });
      drawText(`${(wr.avgWordsPerDay || 0).toLocaleString()} words/day \u2022 ${(wr.avgWordsPerWeek || 0).toLocaleString()} words/week`, pad + 16, nextY + 58, { size: 12, weight: '400', color: '#888' });
      nextY += 77 + gap;

      // Danger survival / Best day + Writing Journey milestones
      if (data.dangerReport && data.dangerReport.total > 0) {
        drawCard(pad, nextY, colW, cardH, '#2a1a1a');
        drawText('\u{1F480}', pad + 14, nextY + 50, { size: 26, weight: '400' });
        drawText(`${data.dangerReport.survivalRate}%`, pad + 48, nextY + 48, { size: 28, weight: '800', color: data.dangerReport.survivalRate >= 50 ? '#4ade80' : '#f87171' });
        drawText('Danger Survival', pad + 16, nextY + 72, { size: 12, weight: '400', color: '#888' });
      } else {
        drawCard(pad, nextY, colW, cardH, '#1a1a1a');
        drawText('\u2728', pad + 14, nextY + 50, { size: 24, weight: '400' });
        drawText(wr.bestDay, pad + 46, nextY + 48, { size: 22, weight: '800', color: '#fff' });
        drawText('Most Inspired Day', pad + 16, nextY + 72, { size: 12, weight: '400', color: '#888' });
      }

      // Writing Journey milestones progress bar
      drawCard(rightX, nextY, colW, cardH, '#1a1a2a');
      const milestones = data.milestones || [];
      const unlocked = milestones.filter(m => m.unlocked).length;
      const milestoneLabels = ['1K', '5K', '10K', '25K', '50K', '100K'];
      const barX = rightX + 16;
      const barY = nextY + 44;
      const labeledW = colW - 52; // space for labeled milestones
      const tailW = 16; // extra tail after 100K to show "no limit"
      const barW = labeledW + tailW;
      const barH = 8;
      drawText('\u{1F4DA}  Writing Journey', barX, nextY + 24, { size: 11, weight: '600', color: '#818cf8' });
      // Background bar (full width including tail)
      rrect(barX, barY, barW, barH, 4);
      ctx.fillStyle = '#2a2a3a';
      ctx.fill();
      // Filled portion — extends past 100K if all unlocked
      if (unlocked > 0) {
        let fillW;
        if (unlocked >= milestones.length) {
          // All milestones complete — fill extends into the tail with fade
          fillW = labeledW + tailW * 0.7;
        } else {
          fillW = Math.max(barH, (unlocked / milestones.length) * labeledW);
        }
        rrect(barX, barY, fillW, barH, 4);
        const grad = ctx.createLinearGradient(barX, barY, barX + fillW, barY);
        grad.addColorStop(0, '#818cf8');
        grad.addColorStop(0.85, '#a78bfa');
        grad.addColorStop(1, unlocked >= milestones.length ? 'rgba(167,139,250,0.3)' : '#a78bfa');
        ctx.fillStyle = grad;
        ctx.fill();
      }
      // Tail fade dots (after 100K, showing infinity)
      for (let d = 0; d < 3; d++) {
        const dx = barX + labeledW + 4 + d * 5;
        ctx.beginPath();
        ctx.arc(dx, barY + barH / 2, 1.2, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(129, 140, 248, ${0.4 - d * 0.12})`;
        ctx.fill();
      }
      // Milestone dots (on the labeled portion)
      for (let i = 0; i < milestones.length; i++) {
        const dotX = barX + ((i + 1) / milestones.length) * labeledW;
        ctx.beginPath();
        ctx.arc(dotX, barY + barH / 2, 3, 0, Math.PI * 2);
        ctx.fillStyle = milestones[i].unlocked ? '#86efac' : '#3a3a4a';
        ctx.fill();
      }
      // Milestone labels (only for the 6 labeled milestones)
      ctx.textAlign = 'center';
      for (let i = 0; i < milestoneLabels.length; i++) {
        const lx = barX + ((i + 1) / milestones.length) * labeledW;
        ctx.fillStyle = milestones[i] && milestones[i].unlocked ? '#a78bfa' : '#555';
        ctx.font = '400 8px -apple-system, BlinkMacSystemFont, sans-serif';
        ctx.fillText(milestoneLabels[i], lx, barY + barH + 14);
      }
      ctx.textAlign = 'left';
      // Next milestone text
      const nextMilestone = data.nextMilestone;
      if (nextMilestone) {
        const pct = Math.round((tw / nextMilestone.target) * 100);
        drawText(`${pct}% to ${nextMilestone.target >= 1000 ? (nextMilestone.target / 1000) + 'K' : nextMilestone.target} words`, barX, nextY + 78, { size: 10, weight: '400', color: '#666' });
      } else {
        drawText('All milestones complete! Keep going \u2192', barX, nextY + 78, { size: 10, weight: '400', color: '#a78bfa' });
      }

      nextY += cardH + gap;
    }

    // ── Footer: invite link ──
    const footerY = Math.max(nextY + 4, H - 40);
    const actualH = footerY + 30;

    // Resize canvas FIRST if content exceeds initial height, so footer draws inside bounds
    if (actualH !== H) {
      const tempCanvas = document.createElement('canvas');
      tempCanvas.width = W * 2; tempCanvas.height = actualH * 2;
      const tempCtx = tempCanvas.getContext('2d');
      tempCtx.fillStyle = '#0a0a0a';
      tempCtx.fillRect(0, 0, W * 2, actualH * 2);
      tempCtx.drawImage(canvas, 0, 0);
      canvas.width = W * 2;
      canvas.height = actualH * 2;
      ctx.drawImage(tempCanvas, 0, 0);
      ctx.scale(2, 2);
    }

    // Draw footer background + invite link text
    ctx.fillStyle = '#0a0a0a';
    ctx.fillRect(0, footerY - 10, W, 50);
    drawText(`Add me on iWrite \u2192 iwrite4.me/invite/${username}`, W / 2, footerY + 8, { size: 12, weight: '500', color: '#fff', align: 'center' });

    // Copy invite link to clipboard
    const inviteLink = `https://iwrite4.me/invite/${username}`;
    navigator.clipboard.writeText(inviteLink).catch(() => {});

    // Convert to blob and download/share
    canvas.toBlob(blob => {
      if (navigator.share && navigator.canShare) {
        const file = new File([blob], 'iwrite-stats.png', { type: 'image/png' });
        if (navigator.canShare({ files: [file] })) {
          navigator.share({
            title: 'My iWrite Progress',
            text: `Check out my writing progress on iWrite! Add me: iwrite4.me/invite/${username}`,
            files: [file]
          }).catch(() => this._downloadBlob(blob, 'iwrite-stats.png'));
          return;
        }
      }
      this._downloadBlob(blob, 'iwrite-stats.png');
    }, 'image/png');
  },

  _downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    this.toast('Stats card downloaded! Your invite link was copied to clipboard.', 'success');
  },

  // ===== SUPPORT =====
  async loadSupport() {
    const list = document.getElementById('support-tickets-list');
    try {
      const tickets = await API.getSupportTickets();
      if (tickets.length === 0) {
        list.innerHTML = '<div class="empty-state"><p>No tickets yet. Submit one above!</p></div>';
        return;
      }
      list.innerHTML = tickets.map(t => {
        const statusClass = t.status === 'open' ? 'open' : t.status === 'replied' ? 'replied' : 'closed';
        return `
        <div class="ticket">
          <div class="ticket-row">
            <span class="ticket-type ticket-type--${t.type}">${t.type}</span>
            <strong class="ticket-subject">${this._esc(t.subject)}</strong>
            <span class="ticket-meta">
              <span class="ticket-date">${this.formatDateFull(t.createdAt)}</span>
              <span class="ticket-status ticket-status--${statusClass}">${t.status}</span>
            </span>
          </div>
          <p class="ticket-body">${this._esc(t.message)}</p>
          ${t.image && t.image.base64 ? `<div class="ticket-image-wrap"><img class="ticket-image-user" src="data:${this._esc(t.image.mime || 'image/png')};base64,${t.image.base64}" onclick="App.openSupportLightbox(this.src)" alt="Attachment"></div>` : ''}
          ${t.adminReply ? `<div class="ticket-reply"><span class="ticket-reply-label">Reply</span> ${this._esc(t.adminReply)}</div>` : ''}
        </div>`;
      }).join('');
    } catch {
      list.innerHTML = '<div class="empty-state"><p>Failed to load tickets.</p></div>';
    }
  },

  _supportImage: null,

  initSupportImageUpload() {
    if (this._supportImageInit) return;
    this._supportImageInit = true;
    const drop = document.getElementById('support-image-drop');
    const input = document.getElementById('support-image-input');
    const removeBtn = document.getElementById('support-image-remove');
    if (!drop || !input) return;

    drop.addEventListener('click', (e) => {
      if (e.target.closest('.support-image-remove')) return;
      input.click();
    });
    input.addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (file) this._handleSupportImage(file);
      input.value = '';
    });
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('dragging'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('dragging'));
    drop.addEventListener('drop', (e) => {
      e.preventDefault();
      drop.classList.remove('dragging');
      const file = e.dataTransfer.files[0];
      if (file) this._handleSupportImage(file);
    });
    removeBtn?.addEventListener('click', (e) => { e.stopPropagation(); this._clearSupportImage(); });

    this._supportPasteHandler = (e) => {
      const view = document.getElementById('view-support');
      if (!view || view.style.display === 'none') return;
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) { this._handleSupportImage(file); e.preventDefault(); break; }
        }
      }
    };
    document.addEventListener('paste', this._supportPasteHandler);
  },

  _handleSupportImage(file) {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) {
      this.toast('Only PNG, JPG, or WebP images allowed', 'error');
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      this.toast('Image must be under 2MB', 'error');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result;
      this._supportImage = { mime: file.type, base64: String(dataUrl).split(',')[1] };
      document.getElementById('support-image-thumb').src = dataUrl;
      document.getElementById('support-image-empty').style.display = 'none';
      document.getElementById('support-image-preview').style.display = 'flex';
    };
    reader.readAsDataURL(file);
  },

  openSupportLightbox(src) {
    const overlay = document.createElement('div');
    overlay.className = 'support-lightbox';
    overlay.innerHTML = `<img src="${src}" alt="Attachment"><button class="support-lightbox-close" aria-label="Close">&times;</button>`;
    const close = () => overlay.remove();
    overlay.addEventListener('click', (e) => { if (e.target === overlay || e.target.classList.contains('support-lightbox-close')) close(); });
    const escHandler = (e) => { if (e.key === 'Escape') { close(); document.removeEventListener('keydown', escHandler); } };
    document.addEventListener('keydown', escHandler);
    document.body.appendChild(overlay);
  },

  _clearSupportImage() {
    this._supportImage = null;
    document.getElementById('support-image-thumb').src = '';
    document.getElementById('support-image-empty').style.display = 'flex';
    document.getElementById('support-image-preview').style.display = 'none';
  },

  async submitSupportTicket() {
    const type = document.getElementById('support-type').value;
    const subject = document.getElementById('support-subject').value.trim();
    const message = document.getElementById('support-message').value.trim();
    if (!subject || !message) {
      this.toast('Please fill in subject and message', 'error');
      return;
    }
    const btn = document.getElementById('support-submit-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Submitting...'; }
    try {
      await API.submitSupportTicket(subject, message, type, this._supportImage);
      document.getElementById('support-subject').value = '';
      document.getElementById('support-message').value = '';
      this._clearSupportImage();
      this.toast('Ticket submitted!', 'success');
      this.loadSupport();
    } catch (err) {
      this.toast(err.message || 'Failed to submit', 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Submit Ticket'; }
    }
  },

  _esc(str) {
    const d = document.createElement('div');
    d.textContent = str || '';
    return d.innerHTML;
  },

  // ===== HELP POPUP =====
  _helpTopics: {
    'v2.3': {
      title: 'v2.3 — Community & Themes',
      html: `
        <p style="color:var(--text-muted);margin-bottom:16px">March 2026</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Community (formerly Stories)</h4>
        <p>Share your writing with the community. Featured hero cards, editorial reader layout, floating selection toolbar for composing, and a format dropdown with Heading, Subheader, Blockquote, and Lists.</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Three Theme Modes</h4>
        <p>Cycle between <strong>Dark</strong> (black + green), <strong>Light</strong> (white + green), and <strong>Sepia</strong> (warm parchment with paper texture) — now unlocked for all users, not just Pro.</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Friends Pagination & Sorting</h4>
        <p>Friends list now loads in pages with sort options: newest, oldest, streak, and XP. Scales better for users with many friends.</p>
        <h4 style="margin-top:16px;margin-bottom:8px">UI Improvements</h4>
        <p>Challenge button visibility fix, PRO badge sepia styling, story title input cleanup, share progress button theming, and dozens of small polish fixes across all three themes.</p>`
    },
    'v2.2': {
      title: 'v2.2 — Share & Analytics',
      html: `
        <p style="color:var(--text-muted);margin-bottom:16px">March 2026</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Share My Progress</h4>
        <p>Generate a beautiful shareable card showing your writing tree, stats, streak, and achievements. Share your writing journey on social media or with friends — your tree is always displayed, from tiny seed to mighty forest.</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Writing Analytics</h4>
        <p>Deep insights into your writing habits — <strong>Writing Rhythm</strong> reveals your best writing patterns, and <strong>Time Distribution</strong> shows which hours of the day you're most productive. Understand yourself as a writer.</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Security & Stability</h4>
        <p>Major under-the-hood improvements to app security, session handling, and overall stability.</p>`
    },
    'v2.0': {
      title: 'v2.0 — Usernames & Streaks',
      html: `
        <p style="color:var(--text-muted);margin-bottom:16px">March 2026</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Usernames</h4>
        <p>Pick a unique username (3-30 characters) in your Profile. It appears on the leaderboard next to your name. You can change it once per month.</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Streak Leaderboard</h4>
        <p>The leaderboard now ranks by <strong>writing streak</strong> first. The podium highlights each writer's current streak.</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Smart Document Search</h4>
        <p>Filter your documents with <code>status=active</code>, <code>mode=dangerous</code>, <code>words=500</code>, or just type to search by title.</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Session Word Limits</h4>
        <p>Free accounts have a <strong>1,500 word</strong> limit per session. Pro users get up to <strong>10,000 words</strong> per session and <strong>20,000 words</strong> when editing. A counter appears near the limit.</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Dangerous Mode</h4>
        <p>Cleaner visuals — text stays normal color, only screen edges glow red. Auto-enters fullscreen to keep you focused.</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Version Indicator</h4>
        <p>Current app version now shown below the logo in the sidebar.</p>`
    },
    'v1.2': {
      title: 'v1.2 — Polish & Limits',
      html: `
        <p style="color:var(--text-muted);margin-bottom:16px">March 2026</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Early Complete Limit</h4>
        <p>Free accounts can end sessions early up to 5 times per month. Pro users get a larger limit.</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Online Writers</h4>
        <p>See how many writers are online right now on your dashboard.</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Mobile Improvements</h4>
        <p>Better toolbar layout, timer visibility, and modal alignment on small screens.</p>`
    },
    'v1.1': {
      title: 'v1.1 — Friends & Duels',
      html: `
        <p style="color:var(--text-muted);margin-bottom:16px">February 2026</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Writing Duels</h4>
        <p>Challenge your friends to timed head-to-head writing battles. Most words wins.</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Friends System</h4>
        <p>Add friends by email, see friend suggestions, and track their activity.</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Document Sharing</h4>
        <p>Share completed documents with view, comment, or edit permissions via unique links.</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Session History</h4>
        <p>View your past sessions with stats — total words, time spent, dangerous completions.</p>`
    },
    'v1.0': {
      title: 'v1.0 — Launch',
      html: `
        <p style="color:var(--text-muted);margin-bottom:16px">February 2026</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Write It or Lose It</h4>
        <p>Timed writing sessions with tab-lock. Leave the tab and your work gets a 10-second countdown before it's gone.</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Dangerous Mode</h4>
        <p>Stop typing for 5 seconds and your session fails. No exceptions.</p>
        <h4 style="margin-top:16px;margin-bottom:8px">XP & Levels</h4>
        <p>Earn XP for every session based on words written and time spent. Level up with increasing thresholds.</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Streaks & Writing Tree</h4>
        <p>Write every day to grow your streak and watch your tree evolve through 12 stages — from seed to forest over 30 days.</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Leaderboard</h4>
        <p>Top 10 writers displayed with a podium for the top 3. See where you rank.</p>
        <h4 style="margin-top:16px;margin-bottom:8px">Google Sign-In</h4>
        <p>One-click sign-in with your Google account.</p>`
    },
    'how-it-works': {
      title: 'How It Works',
      html: `<p>iWrite4.me is a distraction-free writing tool built on one rule: <strong>write it or lose it</strong>.</p>
        <ol><li>Set a timer and choose a mode.</li><li>The editor opens — tab switching is locked.</li><li>Leave the tab and a 10-second countdown starts. Don't come back in time and your writing is deleted forever.</li><li>Complete the session to save your document and earn XP.</li></ol>`
    },
    'writing-modes': {
      title: 'Writing Modes',
      html: `<p>Choose your level of risk before each session.</p>
        <p><strong>Time</strong> — Tab-lock only. Leave the tab and your writing gets a 10-second grace period. Come back before it runs out.</p>
        <p><strong>Dangerous</strong> — Stop typing for <strong>5 seconds</strong> and the session fails automatically. Your writing is deleted. No exceptions.</p>`
    },
    'xp-levels': {
      title: 'XP & Levels',
      html: `<p>Every completed session earns you XP based on your output:</p>
        <ul><li><strong>Base XP</strong> — 0.5 XP per word written</li><li><strong>Time bonus</strong> — 2 XP per minute of writing</li><li><strong>Dangerous bonus</strong> — +50% of base XP for completing Dangerous mode</li></ul>
        <p>You level up at increasing XP thresholds. Level 1 = <strong>300 XP</strong>, each next level requires <strong>25% more</strong> (375, 469, 586...). There's no level cap — keep writing.</p>`
    },
    'streaks': {
      title: 'Streaks',
      html: `<p>Write at least one session every day to maintain your streak.</p>
        <ul><li>Miss a day and your streak resets to 0.</li><li>Your longest streak is always saved on your profile.</li><li>Streak milestones unlock achievements.</li></ul>`
    },
    'tree': {
      title: 'Your Writing Tree',
      html: `<p>Your tree is a visual reflection of your consistency. It evolves as your streak grows — reaching full Forest at 30 days.</p>
        <ul><li>12 stages: Seed → Sprout (1d) → Seedling (3d) → Sapling (5d) → Young Tree (8d) → Growing Tree (11d) → Mature Tree (14d) → Strong Tree (17d) → Grand Tree (20d) → Ancient Tree (23d) → World Tree (27d) → <strong>Forest (30d)</strong></li><li>Break your streak and your tree <strong>resets back to a seed</strong>.</li><li>Active streaks give your tree a warm golden glow.</li></ul>`
    },
    'leaderboard': {
      title: 'Leaderboard',
      html: `<p>The leaderboard ranks writers by <strong>writing streak</strong> first, then total words.</p>
        <ul><li>The podium shows the top 3 writers with their current streak.</li><li>Usernames are displayed below names.</li><li>Your row is highlighted so you can see where you stand.</li><li>Keep your streak alive to climb the ranks!</li></ul>`
    },
    'friends': {
      title: 'Friends',
      html: `<p>Add friends by their email address to see their progress alongside yours.</p>
        <ul><li><strong>Adding friends</strong> — enter their email in the Friends tab. They'll appear in your friends list.</li><li><strong>Friends list</strong> — see each friend's level, streak, and total words at a glance.</li></ul>`
    },
    'sharing': {
      title: 'Sharing Documents',
      html: `<p>Completed documents can be shared with a unique link.</p>
        <ul><li><strong>View</strong> — recipient can read your document.</li><li><strong>Comment</strong> — recipient can leave comments.</li><li><strong>Edit</strong> — recipient can edit the content.</li></ul>
        <p>Click the share icon on any document card to copy a view link to clipboard.</p>`
    }
  },

  openHelpTopic(key) {
    const topic = this._helpTopics[key];
    if (!topic) return;
    document.getElementById('help-popup-body').innerHTML = `<h3>${topic.title}</h3>${topic.html}`;
    document.getElementById('help-popup-overlay').classList.add('visible');
    document.getElementById('help-popup').classList.add('visible');
  },

  closeHelpPopup() {
    document.getElementById('help-popup-overlay').classList.remove('visible');
    document.getElementById('help-popup').classList.remove('visible');
  }
};

// ===== COMMENT SYSTEM =====
const CommentSystem = {
  comments: [],
  documentId: null,
  shareToken: null,
  isOwner: false,
  _selectionHandler: null,

  init(documentId, comments, isOwner, shareToken) {
    this.documentId = documentId;
    this.comments = comments.filter(c => c.status === 'pending');
    this.isOwner = isOwner;
    this.shareToken = shareToken;
    this.renderHighlights();
    this.renderPanel();
    this.bindSelectionListener();
  },

  destroy() {
    if (this._selectionHandler) {
      document.getElementById('editor-textarea')?.removeEventListener('mouseup', this._selectionHandler);
      this._selectionHandler = null;
    }
    const panel = document.getElementById('comments-panel');
    if (panel) panel.remove();
    const btn = document.getElementById('add-comment-btn');
    if (btn) btn.remove();
    const popup = document.getElementById('comment-input-popup');
    if (popup) popup.remove();
    document.getElementById('editor-container')?.classList.remove('has-comments');
    this.comments = [];
  },

  bindSelectionListener() {
    const contentEl = document.getElementById('editor-textarea');
    if (!contentEl) return;

    this._selectionHandler = () => {
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
        this.hideCommentButton();
        return;
      }

      const range = selection.getRangeAt(0);
      if (!contentEl.contains(range.commonAncestorContainer)) return;

      const selectedText = selection.toString().trim();
      if (selectedText.length === 0) return;

      const preRange = document.createRange();
      preRange.selectNodeContents(contentEl);
      preRange.setEnd(range.startContainer, range.startOffset);
      const startOffset = preRange.toString().length;
      const endOffset = startOffset + selectedText.length;

      this.showCommentButton(range, selectedText, startOffset, endOffset);
    };

    contentEl.addEventListener('mouseup', this._selectionHandler);
  },

  showCommentButton(range, selectedText, startOffset, endOffset) {
    let btn = document.getElementById('add-comment-btn');
    if (!btn) {
      btn = document.createElement('button');
      btn.id = 'add-comment-btn';
      btn.className = 'comment-add-btn';
      btn.textContent = 'Comment';
      document.body.appendChild(btn);
    }

    const rect = range.getBoundingClientRect();
    btn.style.display = 'block';
    btn.style.top = `${rect.top - 40 + window.scrollY}px`;
    btn.style.left = `${rect.left + rect.width / 2}px`;

    btn.onclick = () => {
      this.showCommentInput(selectedText, startOffset, endOffset, rect);
      btn.style.display = 'none';
    };
  },

  hideCommentButton() {
    const btn = document.getElementById('add-comment-btn');
    if (btn) btn.style.display = 'none';
  },

  showCommentInput(selectedText, startOffset, endOffset, rect) {
    let popup = document.getElementById('comment-input-popup');
    if (!popup) {
      popup = document.createElement('div');
      popup.id = 'comment-input-popup';
      popup.className = 'comment-input-popup';
      popup.innerHTML = `
        <div style="font-size:12px;color:var(--text-muted);margin-bottom:8px;font-style:italic">"${App.escapeHtml(selectedText.substring(0, 60))}${selectedText.length > 60 ? '...' : ''}"</div>
        <textarea id="comment-input-text" placeholder="Write your comment..."></textarea>
        <div class="comment-input-actions">
          <button class="btn btn-ghost btn-small" id="comment-input-cancel">Cancel</button>
          <button class="btn btn-primary btn-small" id="comment-input-submit">Post</button>
        </div>
      `;
      document.body.appendChild(popup);
    } else {
      popup.querySelector('div').innerHTML = `"${App.escapeHtml(selectedText.substring(0, 60))}${selectedText.length > 60 ? '...' : ''}"`;
      popup.querySelector('textarea').value = '';
    }

    popup.style.top = `${rect.bottom + 8 + window.scrollY}px`;
    popup.style.left = `${Math.min(rect.left, window.innerWidth - 300)}px`;
    popup.classList.add('active');
    popup.querySelector('textarea').focus();

    document.getElementById('comment-input-cancel').onclick = () => {
      popup.classList.remove('active');
    };

    document.getElementById('comment-input-submit').onclick = async () => {
      const text = document.getElementById('comment-input-text').value.trim();
      if (!text) return;

      try {
        // Find a comment-type share token for this document
        let token = this.shareToken;
        if (!token) {
          // Owner commenting on own doc — need to find or create a share link
          const link = await API.shareDocument(this.documentId, 'comment');
          token = link.token;
          this.shareToken = token;
        }
        const comment = await API.addComment(token, text, selectedText, startOffset, endOffset);
        this.comments.push(comment);
        this.renderHighlights();
        this.renderPanel();
        popup.classList.remove('active');
        App.toast('Comment added', 'success');
      } catch (e) {
        App.toast('Failed to add comment', 'error');
      }
    };
  },

  renderHighlights() {
    const contentEl = document.getElementById('editor-textarea');
    if (!contentEl) return;

    // Remove existing highlights
    contentEl.querySelectorAll('.comment-highlight').forEach(mark => {
      const parent = mark.parentNode;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      parent.removeChild(mark);
    });

    if (this.comments.length === 0) return;

    // Sort comments by startOffset descending to avoid offset shifting
    const sorted = [...this.comments]
      .filter(c => c.startOffset !== null && c.endOffset !== null)
      .sort((a, b) => b.startOffset - a.startOffset);

    sorted.forEach(comment => {
      try {
        this._highlightRange(contentEl, comment.startOffset, comment.endOffset, comment.id);
      } catch {}
    });
  },

  _highlightRange(root, startOffset, endOffset, commentId) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let currentOffset = 0;
    let startNode = null, startNodeOffset = 0;
    let endNode = null, endNodeOffset = 0;

    while (walker.nextNode()) {
      const node = walker.currentNode;
      const nodeLen = node.textContent.length;

      if (!startNode && currentOffset + nodeLen > startOffset) {
        startNode = node;
        startNodeOffset = startOffset - currentOffset;
      }
      if (currentOffset + nodeLen >= endOffset) {
        endNode = node;
        endNodeOffset = endOffset - currentOffset;
        break;
      }
      currentOffset += nodeLen;
    }

    if (!startNode || !endNode) return;

    const range = document.createRange();
    range.setStart(startNode, Math.min(startNodeOffset, startNode.textContent.length));
    range.setEnd(endNode, Math.min(endNodeOffset, endNode.textContent.length));

    const mark = document.createElement('mark');
    mark.className = 'comment-highlight';
    mark.dataset.commentId = commentId;
    mark.addEventListener('click', () => {
      document.querySelectorAll('.comment-bubble').forEach(b => b.classList.remove('active'));
      const bubble = document.querySelector(`.comment-bubble[data-id="${commentId}"]`);
      if (bubble) {
        bubble.classList.add('active');
        bubble.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });

    try {
      range.surroundContents(mark);
    } catch {
      // If range spans multiple nodes, wrap what we can
      mark.appendChild(range.extractContents());
      range.insertNode(mark);
    }
  },

  renderPanel() {
    let panel = document.getElementById('comments-panel');
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'comments-panel';
      panel.className = 'comments-panel';
      document.getElementById('editor-container')?.appendChild(panel);
    }

    if (this.comments.length === 0) {
      panel.classList.remove('active');
      document.getElementById('editor-container')?.classList.remove('has-comments');
      return;
    }

    panel.classList.add('active');
    document.getElementById('editor-container')?.classList.add('has-comments');

    panel.innerHTML = `
      <div class="comments-panel-header">Comments (${this.comments.length})</div>
      ${this.comments.map(c => `
        <div class="comment-bubble" data-id="${c.id}">
          <div class="comment-bubble-header">
            <span class="comment-bubble-author">${App.escapeHtml(c.author)}</span>
            <span class="comment-bubble-date">${this.formatDateFull(c.createdAt)}</span>
          </div>
          ${c.highlightedText ? `<div class="comment-bubble-quote">"${App.escapeHtml(c.highlightedText.substring(0, 80))}${c.highlightedText.length > 80 ? '...' : ''}"</div>` : ''}
          <div class="comment-bubble-text">${App.escapeHtml(c.text)}</div>
          ${this.isOwner ? `
            <div class="comment-bubble-actions">
              <button class="comment-resolve-btn accept" onclick="CommentSystem.resolveComment('${c.id}', 'done')">Done</button>
            </div>
          ` : ''}
        </div>
      `).join('')}
    `;

    // Hover highlight connection
    panel.querySelectorAll('.comment-bubble').forEach(bubble => {
      bubble.addEventListener('mouseenter', () => {
        const mark = document.querySelector(`.comment-highlight[data-comment-id="${bubble.dataset.id}"]`);
        if (mark) mark.classList.add('active');
      });
      bubble.addEventListener('mouseleave', () => {
        document.querySelectorAll('.comment-highlight.active').forEach(m => m.classList.remove('active'));
      });
    });
  },

  async resolveComment(commentId, status) {
    try {
      let token = this.shareToken;
      if (!token) {
        // Find a share link for this document
        const link = await API.shareDocument(this.documentId, 'comment');
        token = link.token;
        this.shareToken = token;
      }
      await API.resolveComment(token, commentId, status);
      this.comments = this.comments.filter(c => c.id !== commentId);
      this.renderHighlights();
      this.renderPanel();
      App.toast('Comment marked as done', 'success');
    } catch {
      App.toast('Failed to resolve comment', 'error');
    }
  }
};

document.addEventListener('DOMContentLoaded', () => App.init());
