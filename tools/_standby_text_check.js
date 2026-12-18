// Temp-root test for the new standby text state + command.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('C:/Users/longxia/Desktop/NikkiStage/app/store.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nikki-stage-standby-'));
fs.copyFileSync('C:/Users/longxia/Desktop/NikkiStage/version.json', path.join(tmp, 'version.json'));
const assert = require('assert');
let store = new Store({ root: tmp });
assert.strictEqual(store.state.standby.label, '暖暖生贺大屏');
assert.strictEqual(store.state.standby.kicker, '无限暖暖 · 生日会');
assert.strictEqual(store.state.standby.title, '暖暖生贺大屏');
assert.strictEqual(store.state.standby.sub, '愿你走过的每一段路，都开满花');
assert.strictEqual(store.snapshot().standby.title, '暖暖生贺大屏');
console.log('PASS default standby text =', JSON.stringify(store.state.standby));

let r = store.command('standby_text', { action: 'set', label: '  庆典  ', kicker: '  周年庆典  ', title: '  我的  生日大屏  ', sub: '  今天也要开心  ' });
assert(r.ok === true, 'set should succeed');
assert.deepStrictEqual(store.state.standby, { label: '庆典', kicker: '周年庆典', title: '我的 生日大屏', sub: '今天也要开心' });
store._saveNow();
const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'state.json'), 'utf8'));
assert.strictEqual(saved.standby.title, '我的 生日大屏');
assert.strictEqual(saved.standby.label, '庆典');
console.log('PASS set + persist + broadcast state');

// reload with a new Store instance from that saved state
store = new Store({ root: tmp });
assert.strictEqual(store.state.standby.title, '我的 生日大屏');
assert.strictEqual(store.state.standby.kicker, '周年庆典');
assert.strictEqual(store.state.standby.label, '庆典');
console.log('PASS reload restores custom text');

r = store.command('standby_text', { action: 'reset' });
assert(r.ok === true);
assert.strictEqual(store.state.standby.label, '暖暖生贺大屏');
assert.strictEqual(store.state.standby.title, '暖暖生贺大屏');
assert.strictEqual(store.state.standby.kicker, '无限暖暖 · 生日会');
console.log('PASS reset restores default');

r = store.command('standby_text', { action: 'set', kicker: '', title: '', sub: '' });
assert(r.ok === true);
store._saveNow();
store = new Store({ root: tmp });
assert.strictEqual(store.state.standby.kicker, '');
assert.strictEqual(store.state.standby.title, '');
assert.strictEqual(store.state.standby.sub, '');
console.log('PASS empty lines are persisted (hide lines on screen)');

r = store.command('standby_text', { action: 'set', label: '   ' });
assert.strictEqual(store.state.standby.label, '暖暖生贺大屏');
console.log('PASS blank scene label falls back to default');

r = store.command('standby_text', { action: 'nonsense' });
assert.strictEqual(r.ok, false);
console.log('PASS unknown action rejected');

// malformed saved values do not crash and stay strings
fs.writeFileSync(path.join(tmp, 'data', 'state.json'), JSON.stringify({ standby: { kicker: 123, title: null, sub: ['x'] } }));
store = new Store({ root: tmp });
assert.strictEqual(store.state.standby.kicker, '无限暖暖 · 生日会');
assert.strictEqual(store.state.standby.title, '暖暖生贺大屏');
console.log('PASS malformed saved values fall back to defaults');
console.log('ALL STANDBY TEXT TESTS PASSED');
process.exit(0);
