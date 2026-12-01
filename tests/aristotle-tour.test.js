const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

test('the tour is offered once per account across devices, independent of writing history', {
  skip: process.env.RUN_STAGING_DB_TESTS !== '1'
}, async () => {
  assert.equal(process.env.STAGING_MODE, '1');
  const express = require('express');
  const { pool, initDB } = require('../server/utils/storage');
  const { generateToken } = require('../server/middleware/auth');
  const users = [randomUUID(), randomUUID(), randomUUID()];
  const [returning, previouslySeen, newcomer] = users;
  const doc = randomUUID();
  let server;
  try {
    assert.equal((await pool.query('SELECT current_database() AS name')).rows[0].name, 'iwrite_staging');
    await initDB();
    for (const id of users) {
      const data = { id, role: 'user', plan: 'free' };
      if (id === previouslySeen) data.aristotleTourSeenAt = new Date().toISOString();
      await pool.query('INSERT INTO users(id,data) VALUES ($1,$2)', [id, data]);
    }
    await pool.query('INSERT INTO documents(id,data) VALUES ($1,$2)', [doc, { id: doc, mode: 'normal', userId: returning, completed: true }]);
    const app = express();
    app.use('/documents', require('../server/routes/documents'));
    server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    const url = 'http://127.0.0.1:' + server.address().port + '/documents/aristotle-tour';
    const request = async (id, action) => {
      const res = await fetch(url + (action ? '/' + action : ''), {
        method: action ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + generateToken({ id, role: 'user' }) }
      });
      assert.equal(res.status, 200);
      return res.json();
    };
    assert.equal((await fetch(url + '/claim', { method: 'POST' })).status, 401);
    assert.equal((await request(previouslySeen, 'claim')).eligible, false);
    assert.equal((await request(returning)).eligible, true);
    const devices = await Promise.all([request(returning, 'claim'), request(returning, 'claim')]);
    assert.equal(devices.filter(result => result.eligible).length, 1);
    await request(returning, 'seen');
    await pool.query("UPDATE aristotle_tour_views SET reserved_at = NOW() - interval '2 minutes' WHERE user_id = $1", [returning]);
    assert.equal((await request(returning, 'claim')).eligible, false);
    assert.equal((await request(returning)).eligible, false);
    assert.equal((await request(newcomer, 'claim')).eligible, true);
    await pool.query("UPDATE aristotle_tour_views SET reserved_at = NOW() - interval '2 minutes' WHERE user_id = $1", [newcomer]);
    assert.equal((await request(newcomer, 'claim')).eligible, true);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await pool.query('DELETE FROM documents WHERE id = $1', [doc]);
    await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [users]);
    await pool.end();
  }
});
