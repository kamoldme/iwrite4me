const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function fixture() {
  const tasks = [];
  const document = { hidden: false, hasFocus: () => true };
  const sandbox = { document, clearInterval, setTimeout: fn => tasks.push(fn) };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/editor.js'), 'utf8') + '\nglobalThis.editor = Editor;', sandbox);
  const editor = sandbox.editor;
  editor.active = true;
  let leaves = 0, returns = 0;
  editor.onTabLeave = () => leaves++;
  const returnToTab = editor.onTabReturn.bind(editor);
  editor.onTabReturn = () => returns++;
  return { editor, document, returnToTab, flush: () => tasks.splice(0).forEach(fn => fn()), counts: () => ({ leaves, returns }) };
}

test('iframe focus does not start a leave countdown or steal focus back', () => {
  const f = fixture();
  f.editor.onWindowBlur();
  f.flush();
  f.editor.onWindowFocus();
  assert.deepEqual(f.counts(), { leaves: 0, returns: 0 });
});

test('leaving the window still starts a countdown and returning clears it', () => {
  const f = fixture();
  f.document.hasFocus = () => false;
  f.editor.onWindowBlur();
  f.flush();
  assert.equal(f.counts().leaves, 1);
  f.editor.tabCountdown = 1;
  f.editor.onWindowFocus();
  assert.equal(f.counts().returns, 1);
});

test('a hidden tab still starts the countdown', () => {
  const f = fixture();
  f.document.hidden = true;
  f.editor.onWindowBlur();
  f.flush();
  assert.equal(f.counts().leaves, 1);
});

test('the countdown alarm schedules accelerating beeps and stops early on return', () => {
  const f = fixture();
  const oscillators = [];
  const parameter = () => ({
    value: 0,
    events: [],
    setValueAtTime(value, time) { this.events.push({ value, time }); },
    linearRampToValueAtTime() {},
    exponentialRampToValueAtTime() {},
    cancelScheduledValues() {},
    setTargetAtTime() {}
  });
  f.editor._tabAlarmContext = {
    state: 'running', currentTime: 1, destination: {},
    createOscillator() {
      const oscillator = {
        frequency: parameter(),
        connect() {},
        start(time) { this.startedAt = time; },
        stop(time) { this.stopsAt = time; }
      };
      oscillators.push(oscillator);
      return oscillator;
    },
    createGain() { return { gain: parameter(), connect() {} }; }
  };
  f.editor._startTabAlarm();
  f.editor._startTabAlarm();
  assert.equal(oscillators.length, 1);
  const [buzzer] = oscillators;
  assert.equal(buzzer.startedAt, 1);
  assert.equal(buzzer.stopsAt, 1 + f.editor.tabGracePeriod);
  const beeps = buzzer.frequency.events;
  assert.ok(beeps.length > 2);
  assert.ok(beeps.at(-1).time - beeps.at(-2).time < beeps[1].time - beeps[0].time);
  f.editor._tabAlarmContext.currentTime = 4;
  f.editor._stopTabAlarm();
  assert.equal(buzzer.stopsAt, 4.08);
  assert.equal(f.editor._tabAlarmNodes, null);
});

test('an editor that becomes visible without focus keeps the original leave deadline', () => {
  const f = fixture();
  f.document.hasFocus = () => false;
  f.editor.tabCountdown = 1;
  const leftAt = Date.now() - 3000;
  f.editor.tabLeftTime = leftAt;
  f.returnToTab();
  assert.equal(f.editor.tabCountdown, 1);
  assert.equal(f.editor.tabLeftTime, leftAt);
});

test('return after a suspended grace countdown applies the session deadline', () => {
  const f = fixture();
  f.editor.tabCountdown = 1;
  f.editor.tabLeftTime = Date.now() - (f.editor.tabGracePeriod + 1) * 1000;
  let abandoned = false;
  f.editor.abandonSession = () => { abandoned = true; };
  f.returnToTab();
  assert.equal(abandoned, true);
});

test('a tour replay pauses the clock and resumes from the same elapsed time', () => {
  let now = 10000;
  let intervals = 0;
  const sandbox = {
    Date: { now: () => now },
    window: { addEventListener() {}, removeEventListener() {} },
    document: { hidden: false, hasFocus: () => true },
    clearInterval() {}, setInterval() { return ++intervals; }
  };
  const source = fs.readFileSync(path.join(__dirname, '../public/js/editor.js'), 'utf8');
  const editor = vm.runInNewContext(source + '\nEditor', sandbox);
  Object.assign(editor, { active: true, startTime: 1000, timerInterval: 7, _saveSessionState() {}, updateTimer() {} });
  editor.pauseForTour();
  now += 6500;
  assert.equal(editor.timerInterval, null);
  assert.equal(now - editor.startTime - editor._effectivePaused(), 9000);
  editor.onTabLeave();
  assert.equal(editor.tabCountdown, null);
  editor.resumeAfterTour();
  editor.resumeAfterTour();
  assert.equal(intervals, 1);
  assert.equal(now - editor.startTime - editor._effectivePaused(), 9000);
  now += 1200;
  assert.equal(now - editor.startTime - editor._effectivePaused(), 10200);
});

test('retry clears the old tab deadline and ignores pending blur from the failed draft', () => {
  const f = fixture();
  const editor = f.editor;
  Object.defineProperty(editor, 'tabWarning', { value: { classList: { remove() {} } } });
  editor.documentId = 'failed-draft';
  editor.tabCountdown = 12;
  editor.tabLeftTime = Date.now() - 15000;
  f.document.hasFocus = () => false;
  editor.onWindowBlur();
  editor._resetTabGuard();
  editor.documentId = 'new-draft';
  f.flush();
  assert.equal(editor.tabCountdown, null);
  assert.equal(editor.tabLeftTime, null);
  assert.equal(f.counts().leaves, 0);
});
