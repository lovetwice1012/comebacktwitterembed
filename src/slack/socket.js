'use strict';

const { WebSocket } = require('ws');
const { setTimeout: sleep } = require('node:timers/promises');

function socketUrl(value) {
    const url = new URL(value);
    if (url.protocol !== 'wss:' || !/^wss(?:-[a-z0-9-]+)?\.slack\.com$/.test(url.hostname)
        || url.username || url.password || url.port || url.hash) throw new Error('Invalid Slack Socket Mode URL');
    return url.href;
}

class SlackAppMismatchError extends Error {}

/** @param {string} url @param {{ accept: (payload: unknown) => boolean, appId?: string, signal?: AbortSignal, createSocket: (url: string) => WebSocket, onReady?: () => void }} options */
function connectOnce(url, { accept, appId, signal, createSocket, onReady }) {
    if (signal?.aborted) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const socket = createSocket(url);
        let opened = false, answered = true, finished = false, admitted = !appId;
        const helloTimeout = appId ? setTimeout(() => done(new Error('Slack Socket Mode did not confirm its app ID')), 15000) : null;
        const pulse = setInterval(() => {
            if (!opened || finished) return;
            if (!answered) { done(new Error('Slack Socket Mode heartbeat timed out')); return; }
            answered = false;
            try { socket.ping(); } catch { done(new Error('Slack Socket Mode heartbeat failed')); }
        }, 30000);
        function done(error) {
            if (finished) return;
            finished = true;
            clearInterval(pulse);
            clearTimeout(helloTimeout);
            signal?.removeEventListener('abort', onAbort);
            socket.terminate();
            if (error) reject(error);
            else resolve();
        }
        function onAbort() { done(); }
        signal?.addEventListener('abort', onAbort, { once: true });
        socket.on('open', () => {
            opened = true;
            if (!appId) onReady?.();
        });
        socket.on('pong', () => { answered = true; });
        socket.on('error', () => done(new Error('Slack Socket Mode connection failed')));
        socket.on('close', () => done(opened ? undefined : new Error('Slack Socket Mode could not connect')));
        socket.on('message', frame => {
            if (finished) return;
            let packet;
            try { packet = JSON.parse(frame.toString()); }
            catch { return; }
            if (packet?.type === 'disconnect') { done(); return; }
            if (packet?.type === 'hello' && appId) {
                if (packet.connection_info?.app_id !== appId) {
                    done(new SlackAppMismatchError('Slack Socket Mode was opened with the wrong app token.'));
                    return;
                }
                if (!admitted) onReady?.();
                admitted = true;
                clearTimeout(helloTimeout);
            }
            if (!admitted) return;
            if (typeof packet?.envelope_id !== 'string' || packet.envelope_id.length > 128) return;
            try {
                if (packet.type !== 'events_api' || accept(packet.payload)) {
                    socket.send(JSON.stringify({ envelope_id: packet.envelope_id }), error => {
                        if (error) done(new Error('Slack event acknowledgement failed'));
                    });
                }
            } catch {
                done(new Error('Slack event acknowledgement failed'));
            }
        });
    });
}

/** @param {{ api: ReturnType<import("./api").createSlackApi>, accept: (payload: unknown) => boolean, appId?: string, signal?: AbortSignal,
 * warn?: (message: string) => void, createSocket?: (url: string) => WebSocket, onReady?: () => void }} options */
async function runSlackSocket({ api, accept, appId, signal, warn = (_message) => {},
    onReady,
    createSocket = url => new WebSocket(url, { handshakeTimeout: 10000, maxPayload: 512 * 1024, perMessageDeflate: false }) }) {
    let backoff = 1000;
    while (!signal?.aborted) {
        try {
            const connection = await api.call('apps.connections.open');
            await connectOnce(socketUrl(connection.url), { accept, appId, signal, createSocket, onReady: () => {
                backoff = 1000;
                onReady?.();
            } });
        } catch (error) {
            if (signal?.aborted) break;
            if (error instanceof SlackAppMismatchError) throw error;
            warn('Slack connection will retry');
            backoff = Math.min(backoff * 2, 30000);
        }
        try { await sleep(backoff, undefined, { signal }); }
        catch (error) { if (!signal?.aborted) throw error; }
    }
}

module.exports = { runSlackSocket, connectOnce, socketUrl };
