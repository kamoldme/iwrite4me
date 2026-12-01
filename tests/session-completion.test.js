const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { wordCountFromHtml, isCompletedSession, sanitizeDocumentHtml } = require('../server/utils/sanitize-html');

test('inline formatting, paragraph spacing, and old session records survive counting', () => {
  const html = '<!--iwrite-tab:A--><h2>After</h2><p style="line-height: 1.5; margin-bottom: 8pt">break<b>fast</b></p><!--iwrite-tab:B-->Tea';
  assert.equal(wordCountFromHtml(sanitizeDocumentHtml(html)), 3);
  assert.match(sanitizeDocumentHtml(html), /line-height: 1.5; margin-bottom: 8pt/);
  assert.equal(wordCountFromHtml('<!--iwrite-tab:A--><p><br></p>'), 0);
  assert.equal(isCompletedSession({ wordCount: 1, completed: true, duration: 0 }), true);
  assert.equal(isCompletedSession({ wordCount: 2, completed: false, duration: 120 }), false);
  assert.equal(isCompletedSession({ wordCount: 2, duration: 120 }), true);
});

test('concurrent finishes count each nonempty document once even with a used-up legacy quota', {
  skip: process.env.RUN_STAGING_DB_TESTS !== '1'
}, async t => {
  assert.equal(process.env.STAGING_MODE, '1');
  const { pool } = require('../server/utils/storage');
  assert.equal((await pool.query('SELECT current_database() AS name')).rows[0].name, 'iwrite_staging');
  const express = require('express'), jwt = require('jsonwebtoken');
  const app = express();
  app.use(express.json());
  app.use('/documents', require('../server/routes/documents'));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const userId = randomUUID();
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await pool.query("DELETE FROM logs WHERE data->>'userId'=$1", [userId]);
    await pool.query('DELETE FROM documents WHERE id=ANY($1::uuid[])', [ids]);
    await pool.query('DELETE FROM users WHERE id=$1', [userId]);
    await pool.end();
  });
  const date = new Date(Date.now() - 3600000).toISOString();
  await pool.query('INSERT INTO users(id,data) VALUES ($1,$2)', [userId, {id:userId, plan:'free', totalSessions:0, xp:0, earlyCompletes:3, earlyCompletesMonth:new Date().toISOString().slice(0,7)}]);
  for (const id of ids) await pool.query('INSERT INTO documents(id,data) VALUES ($1,$2)', [id,{id,userId,createdAt:date,mode:'normal',shareLinks:[]}]);
  const token = jwt.sign({id:userId, role:'user'}, process.env.JWT_SECRET);
  async function finish(id, content) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/documents/${id}/complete`, {
      method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer '+token},
      body:JSON.stringify({earlyComplete:true, duration:600, content, wordCount:50})
    });
    assert.equal(res.status,200);
    return res.json();
  }
  const results = await Promise.all([finish(ids[0],'hello'), finish(ids[0],'hello'), finish(ids[1],'world'), finish(ids[2],'<p><br></p>')]);
  assert.equal(results.filter(r=>r.alreadyCompleted).length,1);
  assert.equal(results[0].document.duration,600);
  assert.equal(results[3].document,null);
  const user=(await pool.query('SELECT data FROM users WHERE id=$1',[userId])).rows[0].data;
  assert.equal(user.totalSessions,2);
  assert.equal(user.totalWords,2);
  assert.equal(user.earlyCompletes,3);
});
