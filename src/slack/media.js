'use strict';

const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const { filetypeinfo } = require('magic-bytes.js');
const { lookup, isPublicAddress } = require('../providers/autoWatch/publicDns');
const { fetchTwitterMedia } = require('../providers/twitter/safeMedia');
const { describeTwitterPhoto, twitterPhotoFilename } = require('../providers/twitter/attachmentNames');
const { requestSignal } = require('./api');

const MAX_FILE_BYTES = 20 * 1024 * 1024;

function mediaUrl(value) {
    try {
        const url = new URL(value);
        const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
        if (url.protocol === 'https:' && !url.username && !url.password && !url.port
            && (net.isIP(host) ? isPublicAddress(host) : host.includes('.') && !/\.(?:local|internal|localhost)$/i.test(host))) return url;
    } catch { /* Only render public HTTPS media. */ }
    return null;
}

function fileSpec(file) {
    const entry = typeof file === 'object' && !Buffer.isBuffer(file) ? file : null;
    const value = entry ? entry.attachment : file;
    if (entry?.spoiler === true || /^SPOILER_/i.test(entry?.name || '')) return null;
    const url = mediaUrl(typeof value === 'string' ? value : entry?.fallbackUrl);
    const filename = url && path.posix.basename(url.pathname);
    if (filename && /^SPOILER_/i.test(filename)) return null;
    return { value, url, name: typeof entry?.name === 'string' && entry.name ? entry.name : filename || '' };
}

async function fetchBytes(source, signal) {
    const agent = new https.Agent({ lookup, keepAlive: false });
    const deadline = requestSignal(signal, 10000);
    let target = source;
    try {
        for (let redirects = 0; redirects <= 3; redirects++) {
            const response = await require('node-fetch')(target.href, {
                agent, signal: deadline, redirect: 'manual', size: MAX_FILE_BYTES,
            });
            try {
                if (![301, 302, 303, 307, 308].includes(response.status)) {
                    if (!response.ok) throw new Error('Slack media download failed');
                    const length = Number(response.headers.get('content-length'));
                    if (length > MAX_FILE_BYTES) throw new Error('Slack media size limit');
                    return { bytes: await response.buffer(), contentType: response.headers.get('content-type') || '' };
                }
                const dest = response.headers.get('location');
                target = dest ? mediaUrl(new URL(dest, target)) : null;
                if (!target) throw new Error('Invalid Slack media redirect');
            } finally { response.body?.destroy(); }
        }
        throw new Error('Slack media redirect limit');
    } finally { agent.destroy(); }
}

/** @param {any} file @param {{ checkTwitter?: boolean, signal?: AbortSignal }} [options] */
async function prepareSlackFile(file, { checkTwitter = false, signal } = {}) {
    const spec = fileSpec(file);
    if (!spec || !Buffer.isBuffer(spec.value) && !spec.url) return null;
    let bytes, contentType;
    if (Buffer.isBuffer(spec.value)) {
        bytes = spec.value;
    } else if (checkTwitter) {
        signal?.throwIfAborted();
        const result = await fetchTwitterMedia(spec.url.href, { maxBytes: MAX_FILE_BYTES, timeoutMs: 10000 });
        bytes = result.data;
        contentType = result.format === 'mp4' ? 'video/mp4' : 'image/' + result.format;
    } else {
        ({ bytes, contentType } = await fetchBytes(spec.url, signal));
    }
    if (!bytes.length || bytes.length > MAX_FILE_BYTES) throw new Error('Slack media size limit');
    const type = filetypeinfo(bytes.subarray(0, 4096))?.[0];
    const explicitName = typeof file === 'object' && !Buffer.isBuffer(file) ? file?.name : undefined;
    const photo = spec.url && describeTwitterPhoto(spec.url.href, explicitName);
    const cleaned = (twitterPhotoFilename(photo, bytes, contentType) || spec.name)
        // eslint-disable-next-line no-control-regex -- filenames must be safe in multipart headers
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/[. ]+$/, '').trim() || 'media';
    const extension = /\.[a-z0-9]{1,12}$/i.exec(cleaned)?.[0] || '';
    const name = extension ? cleaned.slice(0, -extension.length).slice(0, 120 - extension.length) + extension
        : cleaned.slice(0, 108) + '.' + (type?.extension || 'bin');
    return { name, bytes, contentType: type?.mime || contentType };
}

module.exports = { mediaUrl, fileSpec, prepareSlackFile };
