'use strict';

const { extractAllUrls } = require('../providers/_loader');
const { PROVIDER_DEFAULTS } = require('../providers/_provider_settings');
const telemetry = require('../adminSupport/telemetry');
const { runBoundedFetches } = require('../automation/fetch-budget');
const { validateTwitterMediaUrl } = require('../providers/twitter/safeMedia');
const { describeTwitterPhoto } = require('../providers/twitter/attachmentNames');
const { mediaUrl, fileSpec, prepareSlackFile } = require('./media');
const { usesSlackUnfurl } = require('./config');

/** @typedef {{ sourceUrl?: string, providerId?: string, locale?: string }} SlackPresentation */
/** @typedef {{ type: string, text: string, emoji?: boolean }} SlackText */
/** @typedef {{ type: string, image_url: string, alt_text: string }} SlackImage */
/** @typedef {{ type: string, text?: SlackText, fields?: SlackText[], elements?: SlackText[], accessory?: SlackImage, image_url?: string, alt_text?: string }} SlackBlock */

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

function linkKey(url) {
    if (/^(www\.)?(x|twitter)\.com$/.test(url.hostname)) {
        const post = /^\/(?:[^/]+|i\/web)\/status\/(\d+)\/?$/.exec(url.pathname);
        if (post) return 'x:' + post[1];
    }
    return url.href.replace(/^https:\/\/www\.(?=amazon\.)/, 'https://');
}

function amazonDescription(title, description) {
    if (!title || typeof description !== 'string' || !description.startsWith(title)) return description;
    const rest = description.slice(title.length);
    if (rest && !/[。.!?！？]$/.test(title) && !/^[\s。.!?！？]|^が[^。\n]*ストアでいつでもお買い得/u.test(rest)) return description;
    const detail = rest.trim().replace(/^[。.!?！？]+\s*/, '');
    return /^が[^。\n]*ストアでいつでもお買い得[。．.]/u.test(detail) ? '' : detail;
}

/** @param {any} step @param {string[]} [fallbackLinks] @param {SlackPresentation} [presentation] */
function makeBlocks(step, fallbackLinks = [], { sourceUrl, providerId, locale } = {}) {
    /** @type {SlackBlock[]} */
    const blocks = [];
    const referenced = new Set(), images = new Set();
    for (const file of step.files || []) {
        const spec = fileSpec(file);
        const direct = typeof file === 'string' ? file : file?.fallbackUrl || file?.attachment;
        const url = spec?.url || mediaUrl(direct);
        if (url) referenced.add(url.href);
    }
    const plain = value => ({ type: 'plain_text', text: value, emoji: false });
    const text = value => {
        /** @type {SlackBlock[]} */
        const sections = chunks(value).map(part => ({ type: 'section', text: plain(part) }));
        blocks.push(...sections);
        return sections[0];
    };
    const links = new Map();
    const source = mediaUrl(sourceUrl);
    const sourceKey = source && linkKey(source);
    const addLink = raw => {
        const url = mediaUrl(raw);
        if (!url) return;
        const key = linkKey(url);
        if (key !== sourceKey && !links.has(key)) links.set(key, url.href);
    };
    for (const link of fallbackLinks) addLink(link);
    text(step.content);
    for (const value of step.embeds || []) {
        const embed = typeof value?.toJSON === 'function' ? value.toJSON() : value || {};
        const amazon = providerId === 'amazon';
        const description = amazon ? amazonDescription(embed.title, embed.description) : embed.description;
        const summary = text([embed.title, embed.author?.name, description].filter(Boolean).join('\n'));
        let fields = [];
        const flushFields = () => {
            if (!fields.length) return;
            blocks.push({ type: 'section', fields });
            fields = [];
        };
        for (const field of embed.fields || []) {
            let name = field.name;
            let fieldValue = field.value;
            if (amazon && locale === 'ja') {
                if (name === 'Brand') {
                    name = 'ブランド';
                    if (typeof fieldValue === 'string') fieldValue = fieldValue.replace(/^(?:ブランド|Brand)\s*[：:]\s*/i, '');
                } else if (name === 'Review count') name = 'レビュー数';
            }
            const details = [name, fieldValue].filter(part => part != null && part !== '').join('\n');
            if (field.inline === true && details && details.length <= 2000) {
                fields.push(plain(details));
                if (fields.length === 10) flushFields();
            } else {
                flushFields();
                text(details);
            }
        }
        flushFields();
        for (const image of [embed.image?.url, embed.thumbnail?.url]) {
            const url = mediaUrl(image);
            if (!url || url.href.length > 3000 || referenced.has(url.href) || images.has(url.href) || /^SPOILER_/i.test(url.pathname.split('/').at(-1) || '')) continue;
            images.add(url.href);
            const picture = { type: 'image', image_url: url.href, alt_text: String(embed.title || 'Image').slice(0, 100) };
            if (amazon && summary && !summary.accessory) summary.accessory = picture;
            else blocks.push(picture);
        }
        if (providerId === 'twitter') {
            const elements = [];
            if (embed.footer?.text) elements.push(plain(embed.footer.text));
            const timestamp = embed.timestamp && new Date(embed.timestamp).getTime();
            if (Number.isFinite(timestamp)) {
                const fallback = new Date(timestamp).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
                elements.push({ type: 'mrkdwn', text: `<!date^${Math.floor(timestamp / 1000)}^{date_short_pretty} {time}|${fallback}>` });
            }
            if (elements.length) blocks.push({ type: 'context', elements });
        }
        addLink(embed.url);
        addLink(embed.video?.url);
    }
    for (const row of step.components || []) {
        for (const component of row?.toJSON?.().components || row?.components || []) {
            const data = component.toJSON?.() || component;
            if (data?.style === 5) addLink(data.url);
        }
    }
    for (const value of links.values()) {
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
    const opts = match.provider.id === 'twitter' ? { presentation: 'slack' } : undefined;
    const output = await telemetry.run({ preview: true, provider_id: match.provider.id }, () =>
        runBoundedFetches(12, () => match.provider.extract(message, match.url, settings, opts)));
    return Array.isArray(output) ? output : output ? [output] : [];
}

function mayShowFallback(step, value) {
    if (!step.safeTwitterMedia) return true;
    try { validateTwitterMediaUrl(value); return true; }
    catch { return false; }
}

function makeUnfurl(steps, presentation) {
    const blocks = [], attachments = [];
    for (const step of steps) {
        blocks.push(...makeBlocks(step, [], presentation));
        const files = [];
        for (const entry of step.files || []) {
            const file = fileSpec(entry);
            if (!file) continue;
            const url = file.url?.href;
            let publicImage = typeof file.value === 'string' && url && url.length <= 3000;
            if (publicImage && step.safeTwitterMedia) {
                try { validateTwitterMediaUrl(url, 'photo'); }
                catch { publicImage = false; }
            } else if (publicImage) {
                publicImage = Boolean(describeTwitterPhoto(url) || /\.(?:jpe?g|png|gif|webp|avif)$/i.test(file.name));
            }
            if (publicImage) {
                blocks.push({ type: 'image', image_url: url, alt_text: file.name.slice(0, 100) || 'Image' });
            } else {
                files.push(entry);
            }
        }
        if (files.length) attachments.push({ files, safeTwitterMedia: step.safeTwitterMedia });
        if (blocks.length > 45) return { blocks: [], attachments: steps };
    }
    return { blocks, attachments };
}

function nameTwitterVideo(file, presentation, index) {
    if (presentation?.providerId !== 'twitter' || file.contentType !== 'video/mp4') return file;
    const handle = mediaUrl(presentation.sourceUrl)?.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/status\/\d+/)?.[1];
    const name = (handle || 'x') + '-video' + (index > 1 ? '-' + index : '') + '.mp4';
    return { ...file, name };
}

/** @param {{ api: ReturnType<import("./api").createSlackApi>, locale: string, signal?: AbortSignal,
 * canUseChannel: (channel: string) => Promise<boolean>, warn?: (message: string) => void,
 * findUrls?: typeof extractAllUrls, extract?: typeof extractSteps, prepareFile?: typeof prepareSlackFile, providerId?: string | null, unfurlDomains?: Set<string> }} options */
function createSlackExpansion({ api, locale, signal, canUseChannel, warn = (_message) => {},
    findUrls = extractAllUrls, extract = extractSteps, prepareFile = prepareSlackFile, providerId, unfurlDomains = new Set() }) {
    const siteMatches = text => findUrls(text).filter(match => !providerId || match.provider.id === providerId);
    async function publishStep(event, step, presentation) {
        if (!await canUseChannel(event.channel)) return false;
        const uploaded = [], fallbackLinks = [];
        let videoIndex = 0;
        for (const entry of step.files || []) {
            signal?.throwIfAborted();
            const spec = fileSpec(entry);
            if (!spec) continue;
            try {
                const file = await prepareFile(entry, { checkTwitter: step.safeTwitterMedia === true, signal });
                if (file) {
                    if (file.contentType === 'video/mp4') videoIndex++;
                    uploaded.push(await api.upload(nameTwitterVideo(file, presentation, videoIndex)));
                }
            } catch {
                signal?.throwIfAborted();
                if (spec.url && mayShowFallback(step, spec.url.href)) fallbackLinks.push(spec.url.href);
                warn('Slack media could not be attached');
            }
        }
        const blocks = makeBlocks(step, fallbackLinks, presentation);
        const threadTs = presentation?.providerId === 'twitter' && event.threadTs === event.ts ? undefined : event.threadTs;
        const thread = threadTs ? { thread_ts: threadTs } : {};
        const label = locale === 'en' ? 'Link preview' : 'リンクのプレビュー';
        for (let i = 0; i < blocks.length; i += 45) {
            if (!await canUseChannel(event.channel)) return false;
            const part = blocks.slice(i, i + 45);
            const summary = part.find(item => item.text?.type === 'plain_text')?.text.text || label;
            await api.call('chat.postMessage', { channel: event.channel, ...thread, text: escapeSlackText(summary), blocks: part,
                mrkdwn: false, parse: 'none', unfurl_links: false, unfurl_media: false });
        }
        for (let i = 0; i < uploaded.length; i += 10) {
            if (!await canUseChannel(event.channel)) return false;
            await api.call('files.completeUploadExternal', {
                channel_id: event.channel, ...thread, files: uploaded.slice(i, i + 10),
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

    async function publishFollowUps(event, steps, presentation) {
        // A failed or ambiguous post is never retried. Stop its continuations.
        for (const step of steps) if (!await publishStep(event, step, presentation)) return false;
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
        const unfurls = {}, followUps = [];
        for (const { url, match } of candidates) {
            const steps = await readSteps(match, event);
            const presentation = { sourceUrl: url, providerId: match.provider.id, locale };
            const { blocks, attachments } = makeUnfurl(steps, presentation);
            if (blocks.length) unfurls[url] = { blocks };
            if (!event.refresh && attachments.length) followUps.push({ steps: attachments, presentation });
        }
        if (Object.keys(unfurls).length) {
            if (!await canUseChannel(event.channel)) return;
            await api.call('chat.unfurl', { channel: event.channel, ts: event.ts, unfurls });
        }
        for (const { steps, presentation } of followUps) if (!await publishFollowUps(event, steps, presentation)) return;
    }

    return async function expand(event) {
        if (event.urls) return publishUnfurls(event);
        // Slack delivers both message and link_shared for a registered URL.
        // Only link_shared owns that URL so it cannot also receive a reply.
        const urls = siteMatches(slackText(event.text)).filter(match => !usesSlackUnfurl(match.url, unfurlDomains)).slice(0, 5);
        if (!urls.length || !await canUseChannel(event.channel)) return;
        for (const match of urls) {
            const presentation = { sourceUrl: match.url, providerId: match.provider.id, locale };
            if (!await publishFollowUps(event, await readSteps(match, event), presentation)) return;
        }
    };
}

module.exports = { createSlackExpansion, makeBlocks, slackText, extractSteps };
