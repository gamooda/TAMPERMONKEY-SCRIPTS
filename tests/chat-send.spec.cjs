const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');

const scriptPath = path.join(__dirname, '..', 'twitch-chat.user.js');
const source = fs.readFileSync(scriptPath, 'utf8');
const testSource = source.replace('    boot();\n})();', '    globalThis.__tmTestApi = { sendChatMessage, clearChatInput, insertChatText, waitForStableEditorText };\n})();');

if (testSource === source) {
    throw new Error('Could not expose chat sender for browser tests.');
}

test.beforeEach(async ({ page }) => {
    await page.setContent('<!doctype html><html><body><div data-a-target="chat-input"><div id="editor" contenteditable="true" role="textbox"></div></div><button type="button" data-a-target="chat-send-button">Send</button></body></html>');
    await page.addScriptTag({ content: testSource });
    await page.evaluate(() => {
        const input = document.querySelector('#editor');
        const button = document.querySelector('[data-a-target="chat-send-button"]');
        window.sentMessages = [];
        window.pasteStartContents = [];
        input.addEventListener('paste', event => {
            window.pasteStartContents.push(input.innerText);
            event.preventDefault();
            document.execCommand('insertText', false, event.clipboardData.getData('text/plain'));
        });
        button.addEventListener('click', () => {
            window.sentMessages.push(input.innerText);
            input.replaceChildren();
            input.dispatchEvent(new InputEvent('input', { bubbles: true }));
        });
    });
});

test('clears an existing draft before pasting and sends only the new text', async ({ page }) => {
    await page.locator('#editor').evaluate(input => {
        input.textContent = 'OLD DRAFT';
    });

    const result = await page.evaluate(() => window.__tmTestApi.sendChatMessage('NEW MESSAGE', 'test'));

    expect(result.ok).toBe(true);
    expect(await page.evaluate(() => window.pasteStartContents.map(value => value.trim()))).toEqual(['']);
    expect(await page.evaluate(() => window.sentMessages)).toEqual(['NEW MESSAGE']);
});

test('clears text that reappears late before pasting', async ({ page }) => {
    await page.evaluate(() => {
        const input = document.querySelector('#editor');
        input.textContent = 'OLD DRAFT';
        let injected = false;
        const observer = new MutationObserver(() => {
            if (!injected && input.innerText === '') {
                injected = true;
                setTimeout(() => {
                    input.textContent = 'LATE OLD TEXT';
                    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
                }, 140);
            }
        });
        observer.observe(input, { childList: true, subtree: true, characterData: true });
    });

    const result = await page.evaluate(() => window.__tmTestApi.sendChatMessage('ONLY NEW TEXT', 'test'));

    expect(result.ok).toBe(true);
    expect(await page.evaluate(() => window.pasteStartContents.map(value => value.trim()))).toEqual(['']);
    expect(await page.evaluate(() => window.sentMessages)).toEqual(['ONLY NEW TEXT']);
});

test('does not paste or send when the composer cannot be cleared', async ({ page }) => {
    await page.evaluate(() => {
        const input = document.querySelector('#editor');
        input.textContent = 'LOCKED OLD TEXT';
        Object.defineProperty(document, 'execCommand', { configurable: true, value: () => false });
        input.replaceChildren = () => {
            throw new Error('Composer is locked');
        };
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
