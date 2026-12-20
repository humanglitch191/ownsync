import assert from 'node:assert/strict';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import type {App} from 'obsidian';
import type {FakeEl} from './ui-small-obsidian';

const stub = fileURLToPath(new URL('./ui-small-obsidian.ts', import.meta.url));
const jiti = createJiti(import.meta.url, {alias: {obsidian: stub}, tryNative: false});
const {moveScreen} = jiti('../src/app/moveScreen.ts') as typeof import('../src/app/moveScreen');
const {MoveHttpError} = jiti('../src/import/move.ts') as typeof import('../src/import/move');
const {ListModal} = jiti('../src/ui/listModal.ts') as typeof import('../src/ui/listModal');
const tick = () => new Promise(resolve => setImmediate(resolve));

for (const desktop of [false, true]) test((desktop?'Desktop':'Android')+' checks storage afresh before either action and defaults to Cancel', async t => {
    const {Modal, Platform} = jiti(stub) as typeof import('./ui-small-obsidian');
    Object.assign(Platform, {isAndroidApp: !desktop, isDesktopApp: desktop});
    t.after(() => { Reflect.deleteProperty(Platform, 'isAndroidApp'); Platform.isDesktopApp=false; });
    const opened: InstanceType<typeof Modal>[] = [];
    const open = Modal.prototype.open;
    t.mock.method(Modal.prototype, 'open', function(this: InstanceType<typeof Modal>) {
        open.call(this);
        opened.push(this);
    });
    // A file over the opening allowance stays in place. The 220 MB file needs
    // 440 MB with History, rounded up to 500 MB, plus 500 MB of working space.
    const sizes = new Map([['Video.bin', 220_000_000], ['Huge.bin', 5_000_000_000]]);
    const app = {vault: {
        configDir: '.obsidian',
        adapter: {list: async () => ({files: [...sizes.keys()], folders: []})},
        getFileByPath: (path: string) => ({path, stat: {size: sizes.get(path)}}),
    }} as unknown as App;
    const calls: unknown[] = [];
    function action(name: string) {
        return async (budget?: number) => {
            calls.push([name, budget]);
            return 'Paused.';
        };
    }
    const controller = new AbortController();
    t.after(() => controller.abort());
    const move = 'Move this vault', backup = 'Back up local work';
    const result = moveScreen(app, 'Move explanation.', action(move), controller.signal, action(backup), 250_000_000);
    await tick();
    const main = opened[0]!;
    const button = (body: FakeEl, label: string) => body.all().find(e => e.tag === 'button' && e.text === label)!;
    async function ask(label: string) {
        const before = calls.length, count = opened.length;
        button(main.contentEl, label).onclick!();
        await tick();
        assert.equal(calls.length, before);
        assert.equal(opened.length, count + 1);
        const prompt = opened[count]!;
        const body = prompt.contentEl;
        const text = body.all().map(el => el.text).join(' ');
        if(desktop){
            assert.match(text, /storage settings for the drive that holds this vault/);
            assert.doesNotMatch(text, /Android/);
        }else assert.match(text, /Android Settings.*Storage/);
        assert.match(text, /hidden \.ownsync-backup-\*.*private plaintext.*vault folder’s permissions.*other sync tools/);
        assert.match(text, /local app data.*unsent edits/);
        assert.match(text, /1\.0 GB free.*History.*working space/);
        assert.match(text, /opening limit.*excluded/);
        const cancel = button(body, 'Cancel'), confirm = button(body, label);
        assert.ok(cancel.focused);
        assert.ok(confirm.disabled);
        const input = body.all().find(el => el.tag === 'input')! as FakeEl & {oninput(): void};
        assert.equal(input.value, '');
        const enter = (amount: string) => { input.value = amount; input.oninput(); };
        for (const amount of ['', '0.006', '0.999', '-12', 'NaN', '1e9', '123 MB']) {
            enter(amount);
            assert.ok(confirm.disabled, amount);
            confirm.onclick!();
        }
        await tick();
        assert.equal(calls.length, before);
        enter('1.0');
        assert.equal(confirm.disabled, false);
        return {cancel, confirm, enter, prompt};
    }
    (await ask(move)).cancel.onclick!();
    await tick();
    (await ask(backup)).prompt.close();
    await tick();
    assert.deepEqual(calls, []);
    (await ask(backup)).confirm.onclick!();
    await tick();
    assert.deepEqual(calls, [[backup, 500_000_000]]);
    const next = await ask(move);
    next.enter('2,5');
    next.confirm.onclick!();
    await tick();
    assert.deepEqual(calls, [[backup, 500_000_000], [move, 2_000_000_000]]);
    const pending = await ask(backup);
    controller.abort();
    pending.confirm.onclick!();
    assert.equal(await result, false);
    assert.equal(calls.length, 2);
});

test('Move protects open work after Android storage failures without assuming a network failure is local', async t => {
    let content: FakeEl;
    const open = ListModal.prototype.onOpen;
    t.mock.method(ListModal.prototype, 'onOpen', function(this: InstanceType<typeof ListModal>) {
        open.call(this);
        content = this.contentEl as unknown as FakeEl;
    });
    const controller = new AbortController();
    t.after(() => controller.abort());
    let failure: Error;
    const attempts: string[] = [];
    const fail = (label: string) => async () => { attempts.push(label); throw failure; };
    const result = moveScreen({} as never, 'Move explanation.', fail('Move this vault'), controller.signal, fail('Back up local work'));
    await tick();
    async function press(error: Error, label = 'Move this vault') {
        failure = error;
        const before = attempts.length;
        const button = content.all().find(e => e.tag === 'button' && e.text === label);
        assert.ok(button && !button.disabled);
        button.onclick!();
        await tick();
        assert.deepEqual(attempts.slice(before), [label]);
        const message = content.all().find(e => e.classes.includes('setting-item-description'))?.text;
        assert.ok(message);
        return message;
    }
    function checkRecovery(message: string) {
        assert.match(message, /Keep Obsidian open/);
        assert.match(message, /keep.*vault.*backup/i);
        assert.match(message, /copy.*unsent edits/i);
        assert.match(message, /free up space/i);
        assert.match(message, /don’t clear app data/i);
        assert.doesNotMatch(message, /restart|reopen|close Obsidian|retry Move|try again/i);
    }

    const short = 'Connection is closing.';
    const transaction = "Failed to execute 'transaction' on 'IDBDatabase': The database connection is closing.";
    const ambiguous = await press(Error(short));
    assert.match(ambiguous, /^Connection is closing\. If .*storage/i);
    checkRecovery(ambiguous);
    checkRecovery(await press(new DOMException(short, 'UnknownError')));
    const closed = await press(new DOMException(transaction, 'InvalidStateError'));
    assert.match(closed, /local database/i);
    checkRecovery(closed);
    checkRecovery(await press(Error(transaction), 'Back up local work'));
    checkRecovery(await press(new DOMException('Quota exceeded.', 'QuotaExceededError')));
    checkRecovery(await press(Object.assign(Error('write failed'), {code: 'ENOSPC'})));
    checkRecovery(await press(Error('write failed: ENOSPC (No space left on device)')));

    for (const error of [
        Error('WebSocket connection is closing.'), Error('Network connection is closing.'),
        new DOMException(short, 'NetworkError'), new MoveHttpError(503, short), Object.assign(Error(short), {offline: true}),
        Error('Frozen reader disconnected.'), Error('Could not read ENOSPC.md'),
        Error('Backup needs 1234 bytes. Start the move from another device.'),
        new DOMException('Transaction inactive.', 'InvalidStateError'),
    ]) assert.equal(await press(error), error.message);
    controller.abort();
    assert.equal(await result, false);
});
