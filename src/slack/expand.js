'use strict';

const { extractAllUrls } = require('../providers/_loader');
const { PROVIDER_DEFAULTS } = require('../providers/_provider_settings');
const telemetry = require('../adminSupport/telemetry');
const { runBoundedFetches } = require('../automation/fetch-budget');
const { validateTwitterMediaUrl } = require('../providers/twitter/safeMedia');
const { describeTwitterPhoto } = require('../providers/twitter/attachmentNames');
const { mediaUrl, fileSpec, prepareSlackFile } = require('./media');
const { usesSlackUnfurl } = require('./config');

function slackText(text) {
    return text.replace(/<(https?:\/\/[^>|]+)(?:\|[^>]*)?>/gi, '$1')
        .replace(/&(amp|lt|gt);/g, (_match, entity) => ({ amp: '&', lt: '<', gt: '>' }[entity]));
}

function chunks(text) {
    const out = [];
    let value = typeof text === 'string' ? text.trim() : '';
    while (value) {
        let cut = Math.min(2900, value.length);
        if (cut < value.length && /[\uD800-\uDBFF]/.test(value[cut - 1])) cut--;
        out.push(value.slice(0, cut));
        value = value.slice(cut);
    }
    return out;
}

function escapeSlackText(text) {
    return text.replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[char]));
}

function slackLink(raw) {
    const url = mediaUrl(raw);
    if (!url) return null;
    const escaped = escapeSlackText(url.href.replace(/[|<>]/g, char => encodeURIComponent(char)));
    return '<' + escaped + '>';
}

function makeBlocks(step, fallbackLinks = []) {
    const blocks = [], referenced = new Set(), images = new Set();
    for (const file of step.files || []) {
        const spec = fileSpec(file);
        const direct = typeof file === 'string' ? file : file?.fallbackUrl || file?.attachment;
        const url = spec?.url || mediaUrl(direct);
        if (url) referenced.add(url.href);
    }
    const text = value => {
        for (const part of chunks(value)) blocks.push({ type: 'section', text: { type: 'plain_text', text: part, emoji: false } });
    };
    const links = new Set(fallbackLinks);
    text(step.content);
    for (const value of step.embeds || []) {
        const embed = typeof value?.toJSON === 'function' ? value.toJSON() : value || {};
        text([embed.title, embed.author?.name, embed.description].filter(Boolean).join('\n'));
        for (const field of embed.fields || []) text([field.name, field.value].filter(Boolean).join('\n'));
        for (const image of [embed.image?.url, embed.thumbnail?.url]) {
            const url = mediaUrl(image);
            if (!url || url.href.length > 3000 || referenced.has(url.href) || images.has(url.href) || /^SPOILER_/i.test(url.pathname.split('/').at(-1) || '')) continue;
            images.add(url.href);
            blocks.push({ type: 'image', image_url: url.href, alt_text: String(embed.title || 'Image').slice(0, 100) });
        }
        if (embed.url) links.add(embed.url);
        if (embed.video?.url) links.add(embed.video.url);
    }
    for (const row of step.components || []) {
        for (const component of row?.toJSON?.().components || row?.components || []) {
            const data = component.toJSON?.() || component;
            if (data?.style === 5 && data.url) links.add(data.url);
        }
    }
    for (const value of links) {
        const link = slackLink(value);
        if (link && link.length <= 2900) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: link } });
    }
    return blocks;
}

async function extractSteps(match, event, locale) {
    const actor = { id: event.discordUserId, username: 'Slack' };
    const prohibited = async () => { throw new Error('Discord mutation is unavailable in Slack'); };
    // The providers return presentation steps. Slack never dispatches their Discord
    // buttons, source-message deletion, or embed suppression instructions.
    const message = { id: event.ts, content: match.url, author: actor, user: actor,
        guildId: null, guild: null, channelId: event.channel, channel: { id: event.channel, nsfw: false, send: prohibited },
        reply: prohibited, delete: prohibited, suppressEmbeds: prohibited };
    const settings = { ...structuredClone(PROVIDER_DEFAULTS), enabled: true, defaultLanguage: locale,
        legacy_mode: false, anonymous_expand: true, non_nsfw_channel_sensitive_restriction_enabled: true,
        pixiv_r18_non_nsfw_channel_sensitive_restriction_enabled: true,
        pixiv_r18g_non_nsfw_channel_sensitive_restriction_enabled: true };
    const output = await telemetry.run({ preview: true, provider_id: match.provider.id }, () =>
        runBoundedFetches(12, () => match.provider.extract(message, match.url, settings)));
    return Array.isArray(output) ? output : output ? [output] : [];
}

function mayShowFallback(step, value) {
    if (!step.safeTwitterMedia) return true;
    try { validateTwitterMediaUrl(value); return true; }
    catch { return false; }
}

function makeUnfurlBlocks(steps) {
    const blocks = [];
    for (const step of steps) {
        blocks.push(...makeBlocks(step));
        for (const entry of step.files || []) {
            const file = fileSpec(entry);
            if (!file) continue;
            if (typeof file.value !== 'string' || !file.url || file.url.href.length > 3000) return null;
            if (step.safeTwitterMedia) {
                try { validateTwitterMediaUrl(file.url.href, 'photo'); }
                catch { return null; }
            } else if (!describeTwitterPhoto(file.url.href) && !/\.(?:jpe?g|png|gif|webp|avif)$/i.test(file.name)) {
                return null;
            }
            blocks.push({ type: 'image', image_url: file.url.href, alt_text: file.name.slice(0, 100) || 'Image' });
        }
        if (blocks.length > 45) return null;
    }
    return blocks;
}

/** @param {{ api: ReturnType<import("./api").createSlackApi>, locale: string, signal?: AbortSignal,
 * canUseChannel: (channel: string) => Promise<boolean>, warn?: (message: string) => void,
 * findUrls?: typeof extractAllUrls, extract?: typeof extractSteps, prepareFile?: typeof prepareSlackFile, providerId?: string | null, unfurlDomains?: Set<string> }} options */
function createSlackExpansion({ api, locale, signal, canUseChannel, warn = (_message) => {},
    findUrls = extractAllUrls, extract = extractSteps, prepareFile = prepareSlackFile, providerId, unfurlDomains = new Set() }) {
    const siteMatches = text => findUrls(text).filter(match => !providerId || match.provider.id === providerId);
    async function publishStep(event, step) {
        if (!await canUseChannel(event.channel)) return false;
        const uploaded = [], fallbackLinks = [];
        for (const entry of step.files || []) {
            signal?.throwIfAborted();
            const spec = fileSpec(entry);
            if (!spec) continue;
            try {
                const file = await prepareFile(entry, { checkTwitter: step.safeTwitterMedia === true, signal });
                if (file) uploaded.push(await api.upload(file));
            } catch {
                signal?.throwIfAborted();
                if (spec.url && mayShowFallback(step, spec.url.href)) fallbackLinks.push(spec.url.href);
                warn('Slack media could not be attached');
            }
        }
        const blocks = makeBlocks(step, fallbackLinks);
        const reply = { channel: event.channel, thread_ts: event.threadTs };
        const label = locale === 'en' ? 'Link preview' : 'リンクのプレビュー';
        for (let i = 0; i < blocks.length; i += 45) {
            if (!await canUseChannel(event.channel)) return false;
            const part = blocks.slice(i, i + 45);
            const summary = part.find(item => item.text?.type === 'plain_text')?.text.text || label;
            await api.call('chat.postMessage', { ...reply, text: escapeSlackText(summary), blocks: part,
                mrkdwn: false, parse: 'none', unfurl_links: false, unfurl_media: false });
        }
        for (let i = 0; i < uploaded.length; i += 10) {
            if (!await canUseChannel(event.channel)) return false;
            await api.call('files.completeUploadExternal', {
                channel_id: reply.channel, thread_ts: reply.thread_ts, files: uploaded.slice(i, i + 10),
            });
        }
        return true;
    }

    async function readSteps(match, event) {
        signal?.throwIfAborted();
        try { return await extract(match, event, locale); }
        catch {
            signal?.throwIfAborted();
            warn('Slack provider expansion failed: ' + match.provider.id);
            return [];
        }
    }

    async function publishThread(event, steps) {
        // A failed or ambiguous post is never retried. Stop its continuations.
        for (const step of steps) if (!await publishStep(event, step)) return false;
        return true;
    }

    async function publishUnfurls(event) {
        const candidates = [];
        for (const url of event.urls) {
            if (!usesSlackUnfurl(url, unfurlDomains)) continue;
            // Use the exact link received from Slack as the unfurl key even if
            // the provider matcher removes query parameters for extraction.
            const match = siteMatches(url).find(candidate => url.startsWith(candidate.url));
            if (match) candidates.push({ url, match });
        }
        if (!candidates.length || !await canUseChannel(event.channel)) return;
        const unfurls = {}, threads = [];
        for (const { url, match } of candidates) {
            const steps = await readSteps(match, event);
            const blocks = makeUnfurlBlocks(steps);
            if (!blocks) {
                if (!event.refresh) threads.push(steps);
            } else if (blocks.length) {
                unfurls[url] = { blocks };
            }
        }
        if (Object.keys(unfurls).length) {
            if (!await canUseChannel(event.channel)) return;
            await api.call('chat.unfurl', { channel: event.channel, ts: event.ts, unfurls });
        }
        for (const steps of threads) if (!await publishThread(event, steps)) return;
    }

    return async function expand(event) {
        if (event.urls) return publishUnfurls(event);
        // Slack delivers both message and link_shared for a registered URL.
        // Only link_shared owns that URL so it cannot also receive a reply.
        const urls = siteMatches(slackText(event.text)).filter(match => !usesSlackUnfurl(match.url, unfurlDomains)).slice(0, 5);
        if (!urls.length || !await canUseChannel(event.channel)) return;
        for (const match of urls) if (!await publishThread(event, await readSteps(match, event))) return;
    };
}

module.exports = { createSlackExpansion, makeBlocks, slackText, extractSteps };
