const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');

const scriptPath = path.join(__dirname, '..', 'twitch-chat.user.js');
const source = fs.readFileSync(scriptPath, 'utf8');
const testSource = source.replace(
    '    boot();\n})();',
    '    globalThis.__tmTestApi = { sendChatMessage, clearChatInput, insertChatText, waitForStableEditorText, waitForInputClear };\n})();'
);

if (testSource === source) {
    throw new Error('Could not expose chat sender for browser tests.');
}

test.beforeEach(async ({ page }) => {
    await page.setContent('<!doctype html><html><body><div class="chat-scrollable-area__message-container" data-test-selector="chat-scrollable-area__message-container"></div><div data-a-target="chat-input"><div id="editor" data-slate-editor="true" contenteditable="true" role="textbox"></div><div data-a-target="chat-input-placeholder">Сообщение</div></div><button type="button" data-a-target="chat-send-button">Send</button></body></html>');
    await page.addScriptTag({ content: testSource });
    await page.evaluate(() => {
        const input = document.querySelector('#editor');
        const button = document.querySelector('[data-a-target="chat-send-button"]');
        const nativeExecCommand = document.execCommand.bind(document);
        window.sentMessages = [];
        window.pasteStartContents = [];
        window.inputSnapshots = [];
        window.debugLogs = [];
        const originalConsoleInfo = console.info.bind(console);
        console.info = (...args) => {
            window.debugLogs.push(args);
            originalConsoleInfo(...args);
        };
        document.execCommand = (command, ...args) => nativeExecCommand(command, ...args);
        input.addEventListener('paste', event => {
            window.pasteStartContents.push(input.innerText);
            event.preventDefault();
            nativeExecCommand('insertText', false, event.clipboardData.getData('text/plain'));
        });
        input.addEventListener('input', () => {
            window.inputSnapshots.push(input.innerText);
        });
        button.addEventListener('click', () => {
            window.sentMessages.push(input.innerText);
            input.replaceChildren();
            input.dispatchEvent(new InputEvent('input', { bubbles: true }));
        });
    });
});

test('clears an existing draft before inserting and sends only the new text', async ({ page }) => {
    await page.locator('#editor').evaluate(input => {
        input.textContent = 'OLD DRAFT';
    });

    const result = await page.evaluate(() => window.__tmTestApi.sendChatMessage('NEW MESSAGE', 'test'));

    expect(result.ok).toBe(true);
    expect(await page.evaluate(() => window.pasteStartContents.map(value => value.trim()))).toEqual(['']);
    expect(await page.evaluate(() => window.sentMessages)).toEqual(['NEW MESSAGE']);
});

test('clears text that reappears late before inserting', async ({ page }) => {
    await page.evaluate(() => {
        const input = document.querySelector('#editor');
        input.textContent = 'OLD DRAFT';
        const nativeExecCommand = document.execCommand.bind(document);
        let injected = false;
        document.execCommand = (command, ...args) => {
            const result = nativeExecCommand(command, ...args);
            if (command === 'delete' && !injected) {
                injected = true;
                setTimeout(() => {
                    if (input.innerText === '') {
                        input.textContent = 'LATE OLD TEXT';
                        input.dispatchEvent(new InputEvent('input', { bubbles: true }));
                    }
                }, 140);
            }
            return result;
        };
    });

    const execution = await page.evaluate(async () => {
        const result = await window.__tmTestApi.sendChatMessage('ONLY NEW TEXT', 'test');
        return { result, debugLogs: window.debugLogs };
    });

    expect(execution.result.ok, JSON.stringify(execution)).toBe(true);
    expect(await page.evaluate(() => window.pasteStartContents.map(value => value.trim()))).toEqual(['']);
    expect(await page.evaluate(() => window.sentMessages)).toEqual(['ONLY NEW TEXT']);
});

test('does not insert or send when the composer cannot be cleared', async ({ page }) => {
    await page.evaluate(() => {
        const input = document.querySelector('#editor');
        input.textContent = 'LOCKED OLD TEXT';
        Object.defineProperty(input, 'innerText', {
            configurable: true,
            get: () => 'LOCKED OLD TEXT'
        });
        document.execCommand = () => false;
    });

    const result = await page.evaluate(() => window.__tmTestApi.sendChatMessage('MUST NOT SEND', 'test'));

    expect(result.ok).toBe(false);
    expect(result.restriction.type).toBe('input-clear');
    expect(await page.evaluate(() => window.pasteStartContents)).toEqual([]);
    expect(await page.evaluate(() => window.sentMessages)).toEqual([]);
});

test('rejects a second send while the first send is active', async ({ page }) => {
    const results = await page.evaluate(async () => {
        const first = window.__tmTestApi.sendChatMessage('FIRST MESSAGE', 'test');
        const second = await window.__tmTestApi.sendChatMessage('SECOND MESSAGE', 'test');
        return { first: await first, second };
    });

    expect(results.first.ok).toBe(true);
    expect(results.second.ok).toBe(false);
    expect(results.second.restriction.type).toBe('busy');
    expect(await page.evaluate(() => window.sentMessages)).toEqual(['FIRST MESSAGE']);
});

test('supports consecutive sends without carrying text from the previous send', async ({ page }) => {
    const results = await page.evaluate(async () => {
        const first = await window.__tmTestApi.sendChatMessage('FIRST MESSAGE', 'timer');
        const second = await window.__tmTestApi.sendChatMessage('SECOND MESSAGE', 'timer');
        return { first, second };
    });

    expect(results.first.ok).toBe(true);
    expect(results.second.ok).toBe(true);
    expect(await page.evaluate(() => window.pasteStartContents.map(value => value.trim()))).toEqual(['', '']);
    expect(await page.evaluate(() => window.sentMessages)).toEqual(['FIRST MESSAGE', 'SECOND MESSAGE']);
});

test('stops safely when Twitch restores old text after dispatching a send', async ({ page }) => {
    await page.locator('[data-a-target="chat-send-button"]').evaluate(button => {
        const input = document.querySelector('#editor');
        button.addEventListener('click', () => {
            setTimeout(() => {
                input.textContent = 'RESTORED OLD TEXT';
                input.dispatchEvent(new InputEvent('input', { bubbles: true }));
            }, 150);
        });
    });

    const result = await page.evaluate(() => window.__tmTestApi.sendChatMessage('SEND ONCE', 'timer'));

    expect(result.ok).toBe(false);
    expect(result.restriction.type).toBe('ack');
    expect(await page.evaluate(() => window.sentMessages)).toEqual(['SEND ONCE']);
});

test('never falls back to typing into the chat input wrapper', async ({ page }) => {
    await page.locator('#editor').evaluate(editor => editor.remove());

    const result = await page.evaluate(() => window.__tmTestApi.sendChatMessage('MUST NOT OVERLAP PLACEHOLDER', 'test'));

    expect(result.ok).toBe(false);
    expect(result.restriction.type).toBe('noinput');
    expect(await page.locator('[data-a-target="chat-input"]').innerText()).toContain('Сообщение');
    expect(await page.evaluate(() => window.pasteStartContents)).toEqual([]);
    expect(await page.evaluate(() => window.sentMessages)).toEqual([]);
});

test('accepts a new matching chat message when Twitch leaves text in the composer', async ({ page }) => {
    await page.evaluate(() => {
        const input = document.querySelector('#editor');
        const button = document.querySelector('[data-a-target="chat-send-button"]');
        const messageContainer = document.querySelector('[data-test-selector="chat-scrollable-area__message-container"]');
        input.replaceChildren = () => {};
        button.addEventListener('click', () => {
            const row = document.createElement('div');
            row.setAttribute('data-test-selector', 'chat-line-message');
            row.innerHTML = 'KEKW <img alt="TeaTime" src="emote.png">';
            messageContainer.appendChild(row);
        });
    });

    const result = await page.evaluate(() => window.__tmTestApi.sendChatMessage('KEKW TeaTime', 'timer'));

    expect(result.ok).toBe(true);
    expect(result.method).toContain('chat-message');
    expect(await page.locator('#editor').innerText()).toBe('KEKW TeaTime');
    expect(await page.evaluate(() => window.sentMessages)).toEqual(['KEKW TeaTime']);
});

test('treats whitespace-only content as an empty Twitch composer', async ({ page }) => {
    await page.locator('#editor').evaluate(input => {
        input.textContent = 'OLD DRAFT';
        input.addEventListener('input', () => {
            if (input.textContent === '') input.innerHTML = '&nbsp;';
        });
    });

    const execution = await page.evaluate(async () => {
        const result = await window.__tmTestApi.sendChatMessage('WHITESPACE CHECK', 'test');
        return {
            result,
            logs: window.debugLogs,
            pasted: window.pasteStartContents,
            sent: window.sentMessages,
            editorText: document.querySelector('#editor').innerText
        };
    });

    expect(execution.result.ok, JSON.stringify(execution)).toBe(true);
    expect(execution.sent).toEqual(['WHITESPACE CHECK']);
});
