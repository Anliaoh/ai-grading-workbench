'use strict';
// 重启/恢复不能再从各行 result.jsonl 的第0行重放旧结论。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('评分路游标跨重启持久化，并保留迁移水位防止旧冲突重新点亮', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', '02-旧软件-稳定版', 'main.js'), 'utf8');
  assert.match(source, /LANE_APPLIED_CURSOR_FILE = path\.join\(OFFLINE_ROOT, 'lane-apply-cursors\.json'\)/);
  assert.match(source, /saved\.version === 1/);
  assert.match(source, /saved\.rows[\s\S]{0,220}_laneAppliedRows\.set/);
  assert.match(source, /if \(_laneAppliedSession !== laneSid\) loadLaneApplyCursors\(s\)/);
  assert.match(source, /const retryFloor = Math\.min\(startRow, _laneAppliedFloor\.get\(k\) \|\| 0\)/);
  assert.match(source, /rows\.slice\(retryFloor, startRow\)/);
  assert.match(source, /_laneAppliedRows\.set\(k, rows\.length\);\s*saveLaneApplyCursors\(s\)/);
  // 旧唤醒/恢复路径也只能重载持久化进度，不能清空为0重放全部历史。
  assert.match(source, /reloadLaneApplyCursors\(\)/);
  assert.doesNotMatch(source, /try \{ _laneAppliedRows\.clear\(\); wakeDiag\('api-resume-clear-applied-rows'/);
});
