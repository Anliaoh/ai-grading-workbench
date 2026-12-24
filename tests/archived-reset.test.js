'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, '..', '02-旧软件-稳定版', 'main.js'), 'utf8');

test('归档后新建任务允许 freshLogin 重置旧登录存储，其余网站操作仍被封禁', () => {
  assert.match(src, /const archivedLoginReset = channel === 'open-grading-site' && !!\(args\[1\] && args\[1\]\.freshLogin === true\);/);
  assert.match(src, /if \(ARCHIVE_BLOCKED_CHANNELS\.has\(channel\) && currentArchived\(\) && !archivedLoginReset\)/);
  const allowed = (channel, args, archived) =>
    !(ARCHIVE_BLOCKED_CHANNELS.has(channel) && archived && !(channel === 'open-grading-site' && !!(args[1] && args[1].freshLogin === true)));
  const ARCHIVE_BLOCKED_CHANNELS = new Set(['open-grading-site', 'site-submit-score', 'session-correct']);
  assert.equal(allowed('open-grading-site', ['https://example.test', { freshLogin: true }], true), true);
  assert.equal(allowed('open-grading-site', ['https://example.test', { freshLogin: false }], true), false);
  assert.equal(allowed('open-grading-site', ['https://example.test'], true), false);
  assert.equal(allowed('site-submit-score', [], true), false);
  assert.equal(allowed('session-correct', [], true), false);
  assert.equal(allowed('site-submit-score', [], false), true);
});
