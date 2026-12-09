'use strict';

const { WebSocket } = require('ws');
const { setTimeout: sleep } = require('node:timers/promises');

function socketUrl(value) {
    const url = new URL(value);
    if (url.protocol !== 'wss:' || !/^wss(?:-[a-z0-9-]+)?\.slack\.com$/.test(url.hostname)
        || url.username || url.password || url.port || url.hash) throw new Error('Invalid Slack Socket Mode URL');
    return url.href;
}

function connectOnce(url, { accept, signal, createSocket }) {
    if (signal?.aborted) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const socket = createSocket(url);
        let opened = false, answered = true, finished = false;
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
            signal?.removeEventListener('abort', onAbort);
            socket.terminate();
            if (error) reject(error);
            else resolve();
        }
        function onAbort() { done(); }
        signal?.addEventListener('abort', onAbort, { once: true });
        socket.on('open', () => { opened = true; });
        socket.on('pong', () => { answered = true; });
        socket.on('error', () => done(new Error('Slack Socket Mode connection failed')));
        socket.on('close', () => done(opened ? undefined : new Error('Slack Socket Mode could not connect')));
        socket.on('message', frame => {
            if (finished) return;
            let packet;
            try { packet = JSON.parse(frame.toString()); }
            catch { return; }
            if (packet?.type === 'disconnect') { done(); return; }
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

/** @param {{ api: ReturnType<import("./api").createSlackApi>, accept: (payload: unknown) => boolean, signal?: AbortSignal,
 * warn?: (message: string) => void, createSocket?: (url: string) => WebSocket }} options */
async function runSlackSocket({ api, accept, signal, warn = (_message) => {},
    createSocket = url => new WebSocket(url, { handshakeTimeout: 10000, maxPayload: 512 * 1024, perMessageDeflate: false }) }) {
    let backoff = 1000;
    while (!signal?.aborted) {
        try {
            const connection = await api.call('apps.connections.open');
            await connectOnce(socketUrl(connection.url), { accept, signal, createSocket });
            backoff = 1000;
        } catch {
            if (signal?.aborted) break;
            warn('Slack connection will retry');
            backoff = Math.min(backoff * 2, 30000);
        }
        try { await sleep(backoff, undefined, { signal }); }
        catch (error) { if (!signal?.aborted) throw error; }
    }
}

module.exports = { runSlackSocket, connectOnce, socketUrl };
