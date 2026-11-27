// SillyTavern's Custom source POSTs the assembled messages to its own backend.
// Answer just that transport, and only when the request selects our reserved URL.
const endpoint = 'https://manual-relay.invalid/v1';
const prefix = '/api/backends/chat-completions/';
const model = 'manual-relay';
const context = () => window.SillyTavern.getContext();
let pending = null;

function chatIdentity() {
    const ctx = context();
    return JSON.stringify([ctx.groupId, ctx.characterId, ctx.getCurrentChatId()]);
}

function abortError() {
    return new DOMException('手动转发已结束', 'AbortError');
}

async function copyPrompt(field, status) {
    try {
        await navigator.clipboard.writeText(field.value);
        status.textContent = '已复制';
    } catch {
        field.focus();
        field.select();
        let copied = false;
        try { copied = document.execCommand('copy'); } catch { /* Use native selection. */ }
        status.textContent = copied ? '已复制' : '已选中，请手动复制';
    }
}

function askForReply(messages, character, signal) {
    if (signal?.aborted) throw abortError();
    if (pending) throw new Error('请先完成当前的手动转发。');

    const chat = chatIdentity();
    const ctx = context();
    const dialog = document.createElement('dialog');
    dialog.className = 'st-manual-relay';
    dialog.setAttribute('aria-labelledby', 'relay-title');
    // User, character and prompt data are assigned exclusively as text or values.
    dialog.innerHTML = `
        <h2 id="relay-title">手动转发</h2>
        <div class="relay-row">
            <label for="relay-prompt">提示词</label>
            <button class="menu_button" type="button" data-copy autofocus>复制</button>
        </div>
        <textarea id="relay-prompt" class="text_pole" rows="7" readonly spellcheck="false"></textarea>
        <label for="relay-answer">粘贴</label>
        <textarea id="relay-answer" class="text_pole" rows="6"></textarea>
        <div role="status" aria-live="polite"></div>
        <div class="relay-actions">
            <button class="menu_button" type="button" data-cancel>取消</button>
            <button class="menu_button" type="button" data-save disabled>确定</button>
        </div>`;
    const title = dialog.querySelector('h2');
    if (character) title.textContent += ' · ' + character;
    const prompt = dialog.querySelector('#relay-prompt');
    const reply = dialog.querySelector('#relay-answer');
    const save = dialog.querySelector('[data-save]');
    const status = dialog.querySelector('[role="status"]');
    prompt.value = JSON.stringify(messages, null, 2);

    return new Promise((resolve, reject) => {
        const onAbort = () => finish();
        const onChatChange = () => { if (chatIdentity() !== chat) finish(); };
        function finish(value) {
            if (pending !== onAbort) return;
            pending = null;
            signal?.removeEventListener('abort', onAbort);
            ctx.eventSource.removeListener(ctx.eventTypes.CHAT_CHANGED, onChatChange);
            if (dialog.open) dialog.close();
            dialog.remove();
            if (value === undefined) reject(abortError());
            else resolve(value);
        }
        function cancel() {
            finish();
            if (chatIdentity() === chat) ctx.stopGeneration?.();
        }
        pending = onAbort;
        ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, onChatChange);
        signal?.addEventListener('abort', onAbort, { once: true });
        dialog.addEventListener('cancel', event => { event.preventDefault(); cancel(); });
        dialog.addEventListener('close', onAbort);
        dialog.querySelector('[data-cancel]').onclick = cancel;
        dialog.querySelector('[data-copy]').onclick = () => copyPrompt(prompt, status);
        reply.oninput = () => { save.disabled = !reply.value.trim(); };
        save.onclick = () => {
            if (chatIdentity() !== chat || signal?.aborted) return finish();
            if (reply.value.trim()) finish(reply.value);
        };
        document.body.append(dialog);
        try { dialog.showModal(); } catch { finish(); }
    });
}

function completion(content, stream) {
    const choice = { index: 0, finish_reason: 'stop' };
    if (!stream) {
        return Response.json({ model, choices: [{ ...choice, message: { role: 'assistant', content } }] });
    }
    const packet = { model, choices: [{ ...choice, delta: { role: 'assistant', content } }] };
    return new Response('data: ' + JSON.stringify(packet) + '\n\ndata: [DONE]\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
    });
}

const nativeFetch = window.fetch;
async function relayFetch(input, init) {
    const forward = () => nativeFetch.call(window, input, init);
    const request = input instanceof Request ? input : null;
    const url = new URL(request ? request.url : input, document.baseURI);
    const method = init?.method ?? request?.method ?? 'GET';
    if (method.toUpperCase() !== 'POST' || url.origin !== location.origin ||
        (url.pathname !== prefix + 'status' && url.pathname !== prefix + 'generate')) return forward();

    const body = init?.body ?? (request ? await request.clone().text() : null);
    if (typeof body !== 'string' || !body.includes('manual-relay.invalid')) return forward();
    let data;
    try { data = JSON.parse(body); } catch { return forward(); }
    if (data.chat_completion_source !== 'custom' ||
        String(data.custom_url).replace(/\/+$/, '') !== endpoint) return forward();

    if (url.pathname === prefix + 'status') {
        return Response.json({ data: [{ id: model, object: 'model' }] });
    }
    if (!Array.isArray(data.messages) || !data.messages.length) {
        throw new Error('酒馆没有提供本轮消息。');
    }
    if (data.type === 'quiet') {
        throw new Error('手动连接只处理聊天，请从角色聊天框发送消息。');
    }
    const reply = await askForReply(data.messages, data.char_name, init?.signal ?? request?.signal);
    return completion(reply, data.stream);
}

window.fetch = relayFetch;

// Use the same local transport after installation, including on an unconfigured
// instance. Keep the user's last connection so switching back needs one click.
function setField(id, value, event) {
    const field = document.getElementById(id);
    if (field.value === value) return;
    field.value = value;
    field.dispatchEvent(new Event(event, { bubbles: true }));
}

function setConnection(api, source, url, modelName) {
    setField('custom_api_url_text', url, 'input');
    setField('custom_model_id', modelName, 'input');
    setField('chat_completion_source', source, 'change');
    setField('main_api', api, 'change');
}

async function applyMode(enabled) {
    const ctx = context();
    const prefs = ctx.extensionSettings.manualRelay ??= {};
    const settings = ctx.chatCompletionSettings;
    const core = await import('../../../../script.js');
    core.cancelStatusCheck();
    if (enabled) {
        prefs.previous ??= {
            api: ctx.mainApi, source: settings.chat_completion_source,
            url: settings.custom_url, model: settings.custom_model,
        };
        setConnection('openai', 'custom', endpoint, model);
        core.setOnlineStatus('手动转发');
    } else if (prefs.previous) {
        const old = prefs.previous;
        setConnection(old.api, old.source, old.url ?? '', old.model ?? '');
        delete prefs.previous;
    }
    prefs.enabled = enabled;
    const checkbox = document.getElementById('manual-relay-mode');
    if (checkbox) checkbox.checked = enabled;
    document.getElementById('manual-relay-menu-entry')?.setAttribute('aria-pressed', String(enabled));
    ctx.saveSettingsDebounced();
}

async function initializeMode() {
    const ctx = context();
    const settingsPanel = document.getElementById('extensions_settings');
    if (!settingsPanel || document.getElementById('manual-relay-mode')) return;
    const drawer = document.createElement('div');
    drawer.className = 'inline-drawer';
    drawer.innerHTML = `
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>手动转发</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <label class="checkbox_label manual-relay-setting">
                <input type="checkbox" id="manual-relay-mode"><span>启用</span>
            </label>
        </div>`;
    const checkbox = drawer.querySelector('input');
    checkbox.checked = ctx.extensionSettings.manualRelay?.enabled ?? true;
    settingsPanel.append(drawer);
    checkbox.onchange = () => applyMode(checkbox.checked);

    const entry = document.createElement('a');
    entry.id = 'manual-relay-menu-entry';
    entry.className = 'list-group-item';
    entry.href = '#';
    entry.setAttribute('role', 'button');
    entry.setAttribute('aria-pressed', String(checkbox.checked));
    entry.innerHTML = '<i class="fa-lg fa-solid fa-copy" aria-hidden="true"></i><span>手动转发</span><span class="fa-solid fa-check relay-menu-check" aria-hidden="true"></span>';
    entry.onclick = event => {
        event.preventDefault();
        checkbox.click();
    };
    entry.onkeydown = event => {
        if (event.key === ' ' || event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) entry.click();
        }
    };
    function placeMenuEntry() {
        const menu = document.querySelector('#options .options-content') ?? document.getElementById('options');
        if (!menu) return;
        const toolbox = menu.querySelector('#chat-toolbox-menu-entry');
        if (toolbox && toolbox.nextElementSibling !== entry) toolbox.after(entry);
        else if (entry.parentElement !== menu) menu.append(entry);
    }
    placeMenuEntry();
    document.getElementById('options_button')?.addEventListener('click', placeMenuEntry);
    if (checkbox.checked) await applyMode(true);
}

export async function restoreConnection() {
    if (context().extensionSettings.manualRelay?.previous) await applyMode(false);
}

const host = context();
host.eventSource.on(host.eventTypes.APP_READY, initializeMode);

// Presets can select another provider. Keep normal chat on the local transport
// while the manual switch is on, including after a linked preset is loaded.
function keepManualConnection() {
    const ctx = context();
    if (!ctx.extensionSettings.manualRelay?.enabled) return;
    const settings = ctx.chatCompletionSettings;
    if (ctx.mainApi !== 'openai' || settings.chat_completion_source !== 'custom' ||
        settings.custom_url !== endpoint || ctx.onlineStatus === 'no_connection') {
        return applyMode(true);
    }
}
host.eventSource.on(host.eventTypes.GENERATION_AFTER_COMMANDS, (_type, _options, dryRun) => {
    if (!dryRun) return keepManualConnection();
});
for (const event of [host.eventTypes.MAIN_API_CHANGED, host.eventTypes.CHATCOMPLETION_SOURCE_CHANGED]) {
    host.eventSource.on(event, () => setTimeout(keepManualConnection, 0));
}
