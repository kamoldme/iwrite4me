const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

test('guest previews can start repeatedly from one IP and claim exactly once without using account quota', { skip: process.env.RUN_GUEST_DB_TESTS !== '1' }, async () => {
  assert.equal(process.env.STAGING_MODE, '1');
  const express = require('express');
  const jwt = require('jsonwebtoken');
  const { pool, initDB } = require('../server/utils/storage');
  await initDB();
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/guest', require('../server/routes/guest-trial'));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const url = `http://127.0.0.1:${server.address().port}/guest`;
  const user = crypto.randomUUID();
  const other = crypto.randomUUID();
  const ip = `198.18.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 254) + 1}`;
  const request = async (path, body, id) => {
    const headers = { 'content-type': 'application/json', 'x-forwarded-for': ip };
    if (id) headers.authorization = `Bearer ${jwt.sign({ id, role: 'user' }, process.env.JWT_SECRET)}`;
    const response = await fetch(url + path, { method: 'POST', headers, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };
  let documentId;
  const tokenHashes = [];
  try {
    for (const id of [user, other]) await pool.query('INSERT INTO users (id, data) VALUES ($1, $2)', [id, JSON.stringify({ id, plan: 'free' })]);
    const starts = await Promise.all([request('/start', {}), request('/start', {})]);
    starts.push(await request('/start', {}));
    assert.deepEqual(starts.map(r => r.status), [201, 201, 201]);
    const tokens = starts.map(r => r.data.token);
    assert.equal(new Set(tokens).size, 3);
    for (const token of tokens) tokenHashes.push(crypto.createHash('sha256').update(token).digest('hex'));
    const { rows } = await pool.query('SELECT DISTINCT document_id FROM guest_trial_claims WHERE token_hash = ANY($1::text[])', [tokenHashes]);
    assert.equal(rows.length, 3);
    const token = tokens[0];
    const first = await request('/claim', { token, title: 'Test', content: '<p>My draft</p><script>alert(1)</script>' }, user);
    assert.equal(first.status, 201);
    documentId = first.data.id;
    const again = await request('/claim', { token, content: '<p>Other text</p>' }, user);
    assert.equal(again.status, 200);
    assert.equal(again.data.id, documentId);
    assert.equal((await request('/claim', { token, content: 'other' }, other)).status, 409);
    const doc = (await pool.query('SELECT data FROM documents WHERE id = $1', [documentId])).rows[0].data;
    assert.match(doc.content, /My draft/);
    assert.doesNotMatch(doc.content, /<script/i);
    assert.equal(doc.quotaExempt, true);
    const account = (await pool.query('SELECT data FROM users WHERE id = $1', [user])).rows[0].data;
    assert.equal(account.totalWords, 2);
    assert.equal(account.totalSessions, 1);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM session_daily_usage WHERE user_id = $1', [user])).rows[0].n, 0);
  } finally {
    if (documentId) await pool.query('DELETE FROM documents WHERE id = $1', [documentId]);
    await pool.query('DELETE FROM guest_trial_claims WHERE token_hash = ANY($1::text[])', [tokenHashes]);
    await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[user, other]]);
    await new Promise(resolve => server.close(resolve));
    await pool.end();
  }
});
