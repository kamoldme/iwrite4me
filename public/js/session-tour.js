/* The tour points at real editor controls while the modal keeps them inert. */
const SessionTour = (() => {
  const draftTabs = {
    requires: '#editor-tabs-rail', targets: ['#editor-tab-new'],
    title: 'Keep notes in a separate tab',
    text: 'Use New tab to keep notes and drafts side by side in the same session. Adding tabs is available on Pro.'
  };
  const ambientSound = {
    panel: 'editor-audio-dropdown',
    targets: ['#editor-audio-dropdown .audio-section:has(.typewriter-select-wrap) .audio-section-label', '#editor-audio-dropdown .audio-track[data-audio="wind"]'],
    title: 'Choose how writing sounds',
    text: 'Open Ambient sound to pick music or background noise, adjust its volume, or choose a typewriter sound for your keys.'
  };
  const steps = [
    {
      targets: ['#editor-timer', '#editor-timer-toggle', '#add-time-5'],
      title: 'Your writing timer',
      text: 'The clock shows how much time is left. Use the eye to hide the display while the timer keeps running. Use +5m to add five minutes.'
    },
    {
      panel: 'editor-tools-menu', targets: ['#tools-formatting-row'],
      title: 'Show or hide formatting',
      text: 'Open Session tools and choose Formatting to show or hide the toolbar for headings, font sizes, and text styles.'
    },
    draftTabs,
    {
      panel: 'editor-focus-dropdown', targets: ['#editor-focus-dropdown'],
      title: 'Focus on your current line',
      text: 'The middle line shows how Focus mode looks while you write. Turn it on in Session tools with Pro.'
    },
    ambientSound,
    {
      panel: 'editor-tools-menu', targets: ['#tools-research-row'],
      title: 'Research beside your draft',
      text: 'Open the Research assistant to look up a question. It opens beside your draft so you can stay in the session.'
    },
    {
      targets: ['#editor-save-btn'],
      title: 'Finish and save',
      text: 'Your draft autosaves while you write. The session completes when the time runs out. Use Complete if you’re ready to finish sooner.'
    }
  ];
  const guestSteps = [
    {
      targets: ['#editor-timer', '#editor-timer-toggle'],
      title: 'Your 30-minute test run',
      text: 'You can switch tabs freely here. In a signed-in timed session, leaving the tab starts a countdown. If you don’t return in time, your draft is deleted. That risk gives you a reason to stay and focus on your writing.'
    },
    {
      panel: 'editor-tools-menu', targets: ['.editor-quick-controls'],
      title: 'Set up your page',
      text: 'Open Session tools (•••) to switch themes, show the formatting toolbar, or turn on Pageless for a continuous page.'
    },
    draftTabs,
    {
      panel: 'editor-tools-menu', targets: ['#tools-focus-row'],
      title: 'Focus on one line',
      text: 'Focus mode dims the surrounding lines as you write. It’s available with Pro.'
    },
    ambientSound,
    {
      targets: ['#editor-save-btn'], title: 'Keep your writing',
      text: 'Your draft stays on this device. Choose Save your writing, then log in or register to keep it in your account.'
    }
  ];
  let dialog;

  function canReplay() {
    return (!!App.user?.id || Editor._guestTrial) && Editor.active
      && !Editor.tabCountdown && !Editor._completing && Editor.mode === 'normal' && Editor.duration > 0 && !sessionStorage.getItem('activeDuel');
  }

  async function maybeShow(user, duration) {
    if (!user?.id || duration <= 0 || typeof HTMLDialogElement === 'undefined') return;
    // Older clients cached "ineligible" for anyone with a past session.
    // Consult the account record, and only cache a tour actually displayed here.
    const key = 'iwrite_aristotle_tour_shown:' + user.id;
    let cached;
    try { cached = localStorage.getItem(key); } catch {}
    async function acknowledge() {
      try {
        await API.markAristotleTourSeen();
        try { localStorage.setItem(key, 'seen'); } catch {}
        return true;
      } catch { return false; }
    }
    if (cached === 'seen') return;
    if (cached === 'pending') { void acknowledge(); return; }
    try {
      const { eligible } = await API.claimAristotleTour(AbortSignal.timeout?.(3000));
      if (!eligible || App.user?.id !== user.id) return;
    } catch { return; }
    const closed = show({ beforeStart: true, duration });
    if (!dialog?.open) return;
    try { localStorage.setItem(key, 'pending'); } catch {}
    const recorded = acknowledge();
    const releaseEditor = await closed;
    recorded.then(ok => { if (!ok && App.user?.id === user.id) acknowledge(); });
    return releaseEditor;
  }

  function show({ beforeStart = false, duration = 30 } = {}) {
    const editor = document.getElementById('editor-container');
    const tools = document.getElementById('editor-tools-menu');
    const audio = document.getElementById('editor-audio-dropdown');
    if (dialog?.open || !editor || !tools || !audio || typeof HTMLDialogElement === 'undefined') {
      return Promise.resolve(false);
    }

    const returnFocus = document.getElementById('editor-tools-btn');
    const focus = document.getElementById('editor-focus-dropdown');
    const focusSwitch = focus.querySelector('[role="switch"]');
    const originalFocus = focusSwitch.getAttribute('aria-checked');
    const panels = [tools, audio, focus];
    const status = document.getElementById('status-bar');
    const timer = document.getElementById('editor-timer');
    const originalTimer = timer.textContent;
    const previewElements = [
      [timer, ''], [document.getElementById('editor-timer-toggle'), ''],
      [document.querySelector('.editor-add-time'), ''],
      [document.getElementById('editor-save-btn'), 'inline-flex'],
      [document.getElementById('formatting-toolbar'), 'flex']
    ];
    const displays = previewElements.map(([element]) => element.style.display);
    const tour = document.createElement('dialog');
    tour.id = 'aristotle-tour';
    tour.setAttribute('aria-labelledby', 'aristotle-tour-title');
    tour.setAttribute('aria-describedby', 'aristotle-tour-copy');
    tour.innerHTML = `
      <div class="aristotle-tour-spotlight" aria-hidden="true"></div>
      <section class="aristotle-tour-card">
        <div class="aristotle-tour-progress" aria-live="polite"></div>
        <h2 id="aristotle-tour-title" tabindex="-1"></h2>
        <p id="aristotle-tour-copy"></p>
        <div class="aristotle-tour-actions">
          <button type="button" data-tour-action="skip">Skip tour</button>
          <button type="button" data-tour-action="back">Back</button>
          <button type="button" data-tour-action="next">Next</button>
        </div>
      </section>`;
    document.body.append(tour);
    dialog = tour;

    if (beforeStart) {
      editor.classList.add('active');
      document.body.classList.add('editor-active');
      timer.textContent = duration + ':00';
      previewElements.forEach(([element, display]) => { element.style.display = display; });
      App._syncToolsToggles?.();
    }
    editor.classList.remove('chrome-hidden');
    status?.classList.remove('chrome-hidden');
    document.body.classList.add('aristotle-tour-open');
    tour.showModal();
    if (!beforeStart) Editor.pauseForTour();

    const spotlight = tour.querySelector('.aristotle-tour-spotlight');
    const card = tour.querySelector('.aristotle-tour-card');
    const heading = tour.querySelector('h2');
    const copy = tour.querySelector('p');
    const progress = tour.querySelector('.aristotle-tour-progress');
    const skip = tour.querySelector('[data-tour-action="skip"]');
    const back = tour.querySelector('[data-tour-action="back"]');
    const next = tour.querySelector('[data-tour-action="next"]');
    const itinerarySteps = !beforeStart && Editor._guestTrial ? guestSteps : steps;
    const availableSteps = () => itinerarySteps.filter(step => (
      !step.requires || document.querySelector(step.requires)?.getClientRects().length
    ));
    let itinerary = availableSteps();
    let index = 0;
    let frame;
    let result = false;

    function place() {
      const margin = 12;
      const width = tour.clientWidth;
      const height = tour.clientHeight;
      const rects = itinerary[index].targets.map(selector => document.querySelector(selector))
        .filter(element => element?.getClientRects().length)
        .map(element => element.getBoundingClientRect());
      const cardWidth = card.offsetWidth;
      const cardHeight = card.offsetHeight;
      if (!rects.length) {
        tour.classList.add('aristotle-tour-no-target');
        card.style.left = Math.max(margin, (width - cardWidth) / 2) + 'px';
        card.style.top = Math.max(margin, (height - cardHeight) / 2) + 'px';
        return;
      }
      tour.classList.remove('aristotle-tour-no-target');
      const left = Math.max(3, Math.min(...rects.map(rect => rect.left)) - 6);
      const top = Math.max(3, Math.min(...rects.map(rect => rect.top)) - 6);
      const right = Math.min(width - 3, Math.max(...rects.map(rect => rect.right)) + 6);
      const bottom = Math.min(height - 3, Math.max(...rects.map(rect => rect.bottom)) + 6);
      Object.assign(spotlight.style, { transform: `translate(${left}px, ${top}px)`, width: (right - left) + 'px', height: (bottom - top) + 'px' });
      const middleX = (left + right - cardWidth) / 2;
      const middleY = (top + bottom - cardHeight) / 2;
      const gap = 16;
      let x = middleX;
      let y = bottom + gap;
      if (itinerary[index].panel && left - gap - cardWidth >= margin) {
        x = left - gap - cardWidth;
        y = middleY;
      } else if (y + cardHeight > height - margin) {
        if (left - gap - cardWidth >= margin) {
          x = left - gap - cardWidth;
          y = middleY;
        } else if (right + gap + cardWidth <= width - margin) {
          x = right + gap;
          y = middleY;
        } else {
          y = top - gap - cardHeight;
        }
      }
      card.style.left = Math.max(margin, Math.min(x, width - cardWidth - margin)) + 'px';
      card.style.top = Math.max(margin, Math.min(y, height - cardHeight - margin)) + 'px';
    }

    function render() {
      const step = itinerary[index];
      panels.forEach(panel => { panel.style.display = panel.id === step.panel ? 'block' : 'none'; });
      // Preview the visual state without changing the editor or saved preference.
      focusSwitch.setAttribute('aria-checked', step.panel === focus.id ? 'true' : originalFocus);
      if (step.panel) document.getElementById(step.panel).scrollTop = 0;
      progress.textContent = (index + 1) + ' of ' + itinerary.length;
      heading.textContent = step.title;
      const signedInTimerReplay = !beforeStart && !Editor._guestTrial && index === 0;
      copy.textContent = signedInTimerReplay ? step.text + ' Your timer is paused during this tour.' : step.text;
      const lastStep = index === itinerary.length - 1;
      skip.hidden = lastStep;
      back.hidden = index === 0 || lastStep;
      next.textContent = lastStep ? 'Done' : 'Next';
      place();
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
      heading.focus({ preventScroll: true });
    }

    function finish(seen = true) {
      result = seen;
      if (tour.open) tour.close();
    }

    function onResize() {
      const updated = availableSteps();
      if (updated.length === itinerary.length) {
        place();
        return;
      }
      const current = updated.indexOf(itinerary[index]);
      itinerary = updated;
      index = current >= 0 ? current : Math.min(index, itinerary.length - 1);
      render();
    }

    const exitObserver = new MutationObserver(() => {
      if (!editor.classList.contains('active')) finish(false);
    });
    exitObserver.observe(editor, { attributes: true, attributeFilter: ['class'] });
    window.addEventListener('resize', onResize);
    tour.addEventListener('cancel', event => { event.preventDefault(); finish(); });
    tour.addEventListener('click', event => {
      // Keep the editor's outside-click handlers from closing a highlighted menu.
      event.stopPropagation();
      const action = event.target.closest('[data-tour-action]')?.dataset.tourAction;
      if (action === 'skip' || (action === 'next' && index === itinerary.length - 1)) finish();
      else if (action === 'back' || action === 'next') {
        tour.classList.add('aristotle-tour-moving');
        index += action === 'next' ? 1 : -1;
        render();
      }
    });

    return new Promise(resolve => {
      tour.addEventListener('close', () => {
        let releaseEditor;
        cancelAnimationFrame(frame);
        exitObserver.disconnect();
        window.removeEventListener('resize', onResize);
        panels.forEach(panel => { panel.style.display = 'none'; });
        focusSwitch.setAttribute('aria-checked', originalFocus);
        tour.remove();
        dialog = null;
        document.body.classList.remove('aristotle-tour-open');
        if (beforeStart) {
          // Keep the editor onscreen while the session document is being created.
          const release = () => {
            editor.inert = false;
            editor.removeAttribute('aria-busy');
            if (Editor.active) {
              Editor.textarea.focus({ preventScroll: true });
              return;
            }
            timer.textContent = originalTimer;
            previewElements.forEach(([element], idx) => { element.style.display = displays[idx]; });
            App._syncToolsToggles?.();
            editor.classList.remove('active');
            document.body.classList.remove('editor-active');
          };
          if (result) {
            editor.inert = true;
            editor.setAttribute('aria-busy', 'true');
            releaseEditor = release;
          } else {
            release();
          }
        } else if (editor.classList.contains('active')) {
          Editor.resumeAfterTour();
          Editor._lastMove = Date.now();
          returnFocus?.focus();
        }
        resolve(releaseEditor);
      }, { once: true });
      render();
    });
  }

  return { canReplay, maybeShow, show };
})();
