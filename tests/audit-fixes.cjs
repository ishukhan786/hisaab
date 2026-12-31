'use strict';
/* Regression tests for the 2026-12-31 audit batch-1 fixes:
   PIN plain-text, chat inheritance, trash wipe, Urdu full words,
   Pusher channel collision, atomic lockout. Plain node, no installs. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

/* 4. Urdu amount-in-words: full, no truncation */
const { amountToUrduFull, amountToUrduShort } = require(path.join(root, 'urdu-amount.js'));
assert.equal(amountToUrduFull(0), 'صفر');
assert.equal(amountToUrduFull(5), 'پانچ');
assert.equal(amountToUrduFull(150), 'ایک سو پچاس');
assert.equal(amountToUrduFull(1050), 'ایک ہزار پچاس');
assert.equal(amountToUrduFull(150000), 'ایک لاکھ پچاس ہزار');
assert.equal(amountToUrduFull(250000), 'دو لاکھ پچاس ہزار');
assert.equal(amountToUrduFull(104020), 'ایک لاکھ چار ہزار بیس');
assert.equal(amountToUrduFull(100000), 'ایک لاکھ');
assert.equal(amountToUrduFull(10000000), 'ایک کروڑ');
assert.equal(amountToUrduFull(12345678), 'ایک کروڑ تئیس لاکھ پینتالیس ہزار چھ سو اٹھہتر');
assert.equal(amountToUrduFull('150,000'), 'ایک لاکھ پچاس ہزار');
assert.equal(amountToUrduFull(null), '');
assert.equal(amountToUrduShort(150000), 'ایک لاکھ', 'short label stays short');
console.log('  ✓ Urdu full amount-in-words (receipts/vouchers), short label unchanged');

const appJs = read('app.js');
const thermalJs = read('thermal-print.js');
assert.ok(appJs.includes('window.amountToUrduFull'), 'receipts use full words');
assert.ok(thermalJs.includes('window.amountToUrduFull'), 'thermal slip uses full words');

/* 1. PIN: no plain pinCode in state, no default 1234 injection */
assert.ok(!/pinCode:\s*''/.test(appJs), 'initial state has no pinCode field');
assert.ok(!appJs.includes("pinCode = '1234'"), 'no default PIN injection');
assert.ok(!/lockedDates, pinCode,/.test(appJs), 'migrate does not carry plain pinCode');
assert.ok(read('database.js').includes('delete data.pinCode;'), 'server validator strips plain pinCode');
console.log('  ✓ Plain PIN dropped from state; server strips it from old clients');

/* 3. Trash preserved through migrate */
assert.ok(!appJs.includes('rows, trash: [],'), 'migrate no longer wipes trash');
assert.ok(appJs.includes('source.trash.slice(-20)'), 'migrate preserves trash (capped)');
console.log('  ✓ Trash preserved through migrate/load/save');

/* 5. Pusher channel encoding is collision-free */
const serverJs = read('server.js');
const fnMatch = serverJs.match(/function pusherChannelKey\(username\) \{[\s\S]*?\n\}/);
assert.ok(fnMatch, 'pusherChannelKey exists');
const pusherChannelKey = new Function(fnMatch[0] + '; return pusherChannelKey;')();
assert.notEqual(pusherChannelKey('a.b'), pusherChannelKey('a_b'));
assert.notEqual(pusherChannelKey('a_b'), pusherChannelKey('a_ub'));
assert.equal(pusherChannelKey('Ali-786'), 'ali-786', 'plain usernames unchanged');
assert.ok(/^[a-z0-9_-]+$/.test(pusherChannelKey('a.b_c+d')), 'channel-safe characters only');
console.log('  ✓ Pusher channel encoding collision-free (a.b != a_b)');

/* 2. Chat inheritance: rename migrates, delete wipes */
assert.ok(serverJs.includes('migrateChatUsername(previousUsername, user.username)'), 'rename migrates chat');
assert.ok(serverJs.includes('await deleteChatForUser(user.username);'), 'user delete wipes chat');
assert.ok(serverJs.includes('HisaabChatMessage.deleteMany'), 'chat messages deleted');
assert.ok(serverJs.includes('HisaabChatMediaRelay.deleteMany'), 'chat media deleted');
console.log('  ✓ Chat follows rename; deleted user chat is wiped');

/* 6. Lockout counting is atomic */
assert.ok(serverJs.includes("registerFailedAttempt(user, 'login', req)"), 'login uses atomic counter');
assert.ok(serverJs.includes("registerFailedAttempt(user, 'recovery', req)"), 'recovery uses atomic counter');
assert.ok(serverJs.includes('$inc: { [failField]: 1 }'), 'counter uses $inc');
assert.ok(!serverJs.includes('Number(user.failedLoginAttempts || 0) + 1'), 'no read-modify-write login counter');
assert.ok(!serverJs.includes('Number(user.failedRecoveryAttempts || 0) + 1'), 'no read-modify-write recovery counter');
console.log('  ✓ Login/recovery lockout counters are atomic ($inc)');

console.log('🎉 All audit batch-1 fix tests passed!');
