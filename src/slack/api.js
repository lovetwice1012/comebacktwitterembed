'use strict';

const { setTimeout: sleep } = require('node:timers/promises');

function requestSignal(signal, timeout) {
    const deadline = AbortSignal.timeout(timeout);
    return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

/** @param {{ appToken: string, botToken: string }} config
 * @param {{ fetch?: typeof globalThis.fetch, signal?: AbortSignal }} [options] */
function createSlackApi(config, { fetch = globalThis.fetch, signal } = {}) {
    async function call(method, payload = {}) {
        const appLevel = method === 'apps.connections.open';
        const readConversation = method === 'conversations.info';
        const form = appLevel || method === 'files.getUploadURLExternal' || method === 'chat.unfurl';
        const parameters = new URLSearchParams();
        if (readConversation || form) {
            for (const [key, value] of Object.entries(payload)) {
                parameters.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
            }
        }
        const endpoint = 'https://slack.com/api/' + method + (readConversation ? '?' + parameters : '');
        const headers = { authorization: 'Bearer ' + (appLevel ? config.appToken : config.botToken) };
        if (!readConversation) headers['content-type'] = form ? 'application/x-www-form-urlencoded' : 'application/json';
        for (let attempt = 0; attempt < 2; attempt++) {
            const response = await fetch(endpoint, {
                method: readConversation ? 'GET' : 'POST',
                headers,
                body: readConversation ? undefined : form ? parameters : JSON.stringify(payload),
                redirect: 'error',
                signal: requestSignal(signal, 8000),
            });
            if (response.status === 429 && attempt === 0) {
                const retryAfter = Number(response.headers.get('retry-after'));
                if (retryAfter > 0 && retryAfter <= 5) {
                    await response.body?.cancel();
                    await sleep(retryAfter * 1000, undefined, { signal });
                    continue;
                }
            }
            if (!response.ok) throw new Error('Slack API request failed: ' + method);
            const result = /** @type {{ ok?: boolean, upload_url?: string, file_id?: string, url?: string, team_id?: string, bot_id?: string, user_id?: string }} */ (await response.json());
            if (result?.ok !== true) throw new Error('Slack API rejected: ' + method);
            return result;
        }
        throw new Error('Slack API rate limit: ' + method);
    }

    async function upload(file) {
        const allocated = await call('files.getUploadURLExternal', { filename: file.name, length: file.bytes.length });
        const target = new URL(allocated.upload_url);
        if (target.protocol !== 'https:' || target.hostname !== 'files.slack.com' || target.username || target.password
            || target.port || typeof allocated.file_id !== 'string' || !/^F[A-Z0-9]{2,31}$/.test(allocated.file_id)) {
            throw new Error('Invalid Slack file upload location');
        }
        const response = await fetch(target.href, {
            method: 'POST',
            headers: { 'content-type': file.contentType || 'application/octet-stream' },
            body: file.bytes,
            redirect: 'error',
            signal: requestSignal(signal, 15000),
        });
        if (!response.ok) throw new Error('Slack file transfer failed');
        await response.body?.cancel();
        return { id: allocated.file_id, title: file.name };
    }

    return { call, upload };
}

module.exports = { createSlackApi, requestSignal };
