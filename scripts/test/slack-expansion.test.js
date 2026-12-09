'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadSlackRuntime, verifyIdentity } = require('../run-slack-bot.cjs');
const { readSlackConfigs } = require('../../src/slack/config');
const readSlackConfig = (root, env) => readSlackConfigs(root, env)[0] ?? null;
const { authorizedEvent, createSlackInbox, channelAvailable } = require('../../src/slack/events');
const { createSlackExpansion, extractSteps, makeBlocks, slackText } = require('../../src/slack/expand');
const { createSlackApi } = require('../../src/slack/api');
const { prepareSlackFile } = require('../../src/slack/media');
const { connectOnce, socketUrl } = require('../../src/slack/socket');
const { extractAllUrls, loadProviders } = require('../../src/providers/_loader');

const teamId = 'TTEST', appId = 'ATEST', channel = 'CTEST', actor = 'UADMIN', discordUserId = '123456789012345678';
const tokens = { SLACK_APP_TOKEN: 'xapp-test', SLACK_BOT_TOKEN: 'xoxb-test' };
const root = {
    dashboard: { adminUserIds: [discordUserId] },
    slack: { enabled: true, teamId, appId, users: { [actor]: discordUserId, UOTHER: '111111111111111111' } },
};
const config = readSlackConfig(root, tokens);

test('service credentials contain workspace settings and tokens without inheriting token environment variables', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbte-slack-credential-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const secret = path.join(dir, 'slack.json');
    const env = { ...tokens, CBTE_SLACK_CREDENTIAL_FILE: secret };
    const writeCredential = credentials => fs.writeFileSync(secret, JSON.stringify({ slack: root.slack, tokens: credentials }));
    assert.throws(() => loadSlackRuntime(root, env), /Unable to read/);
    fs.writeFileSync(secret, 'invalid-private-value');
    assert.throws(() => loadSlackRuntime(root, env), { message: 'Unable to read the Slack service credential.' });
    writeCredential({ shared: { appToken: 'xapp-fixture', botToken: 'xoxb-fixture' } });
    const [loaded] = loadSlackRuntime({ dashboard: root.dashboard, slack: { enabled: false } }, env);
    assert.equal(loaded.teamId, teamId);
    assert.equal(loaded.appToken, 'xapp-fixture');
    assert.equal(loaded.permitted.get(actor), discordUserId);
    writeCredential({ shared: { appToken: 'xapp-fixture', botToken: 'xoxb-fixture\n' } });
    assert.throws(() => loadSlackRuntime(root, env), /requires app and bot tokens/);
    writeCredential({});
    assert.throws(() => loadSlackRuntime(root, env), /requires app and bot tokens/);
});

test('bot identity can recover a transient error without logging the upstream response', async () => {
    const controller = new AbortController();
    const warnings = [];
    const identity = { team_id: teamId, bot_id: 'BTEST', user_id: 'UBOT' };
    let calls = 0;
    const api = { async call() {
        if (++calls === 1) throw new Error('private upstream diagnostic');
        return identity;
    } };
    assert.equal(await verifyIdentity(api, teamId, controller.signal, message => warnings.push(message)), identity);
    assert.deepEqual(warnings, ['Slack bot authentication will retry.']);
    await assert.rejects(verifyIdentity(api, 'TOTHER', controller.signal, () => {}), /unexpected workspace/);
    controller.abort();
    assert.equal(await verifyIdentity(api, teamId, controller.signal, () => {}), null);
});
const ts = '1730000000.123456';
const eventPayload = (changes = {}, outer = {}) => ({
    type: 'event_callback', team_id: teamId, api_app_id: appId, event_id: 'EvSAMPLE',
    event: { type: 'message', channel_type: 'channel', channel, user: actor, ts, text: 'https://x.com/u/status/1', ...changes },
    ...outer,
});

test('Slack access follows the dashboard admin policy and rejects foreign workspaces/apps and non-channel events', () => {
    assert.equal(readSlackConfig({}, tokens), null);
    assert.throws(() => readSlackConfig({ slack: root.slack }, tokens), /No mapped Slack user/);
    assert.throws(() => readSlackConfig(root, {}), /requires app and bot tokens/);
    assert.equal(readSlackConfig({ slack: root.slack }, { ...tokens, DASHBOARD_ADMIN_USER_IDS: discordUserId }).permitted.has(actor), true);
    const accepted = authorizedEvent(eventPayload({ thread_ts: '1720000000.123456' }), config);
    assert.equal(accepted.discordUserId, discordUserId);
    assert.equal(accepted.threadTs, '1720000000.123456');
    assert.equal(authorizedEvent(eventPayload({ channel_type: 'group', channel: 'GTEST' }), config).channel, 'GTEST');
    for (const changes of [{ user: 'UOTHER' }, { bot_id: 'BTEST' }, { bot_profile: {} }, { subtype: 'message_changed' },
        { channel_type: 'im', channel: 'DTEST' }, { channel_type: 'mpim', channel: 'GTEST' }, { ts: 'invalid' }, { thread_ts: 'invalid' }]) {
        assert.equal(authorizedEvent(eventPayload(changes), config), null);
    }
    for (const changes of [{ team_id: 'TOTHER' }, { api_app_id: 'AOTHER' }, { event_id: 'bad' }]) {
        assert.equal(authorizedEvent(eventPayload({}, changes), config), null);
    }
});

test('the channel membership check uses Slack’s GET API with the Bot token in the header', async () => {
    let isMember = true;
    const api = createSlackApi(config, { fetch: async (url, request) => {
        assert.equal(url, 'https://slack.com/api/conversations.info?channel=' + channel);
        assert.equal(request.method, 'GET');
        assert.equal(request.body, undefined);
        assert.deepEqual(request.headers, { authorization: 'Bearer ' + tokens.SLACK_BOT_TOKEN });
        assert.equal(request.redirect, 'error');
        return Response.json({ ok: true, channel: { id: channel, is_member: isMember, is_channel: true, context_team_id: teamId } });
    } });
    assert.equal(await channelAvailable(api, channel, teamId), true);
    isMember = false;
    assert.equal(await channelAvailable(api, channel, teamId), false);
});

test('channel membership, thread and dedupe are enforced before processing or posting', async () => {
    const flags = { id: channel, is_member: true, is_channel: true, context_team_id: teamId };
    for (const overrides of [{ is_member: false }, { is_archived: true }, { is_im: true }, { is_mpim: true }, { id: 'COTHER' }, { context_team_id: 'TOTHER' }]) {
        assert.equal(await channelAvailable({ call: async () => ({ channel: { ...flags, ...overrides } }) }, channel, teamId), false);
    }
    assert.equal(await channelAvailable({ call: async () => ({ channel: flags }) }, channel, teamId), true);
    let finished;
    const done = new Promise(resolve => { finished = resolve; });
    const processed = [];
    const inbox = createSlackInbox(config, async event => { processed.push(event); finished(); });
    assert.equal(inbox.accept(eventPayload({ user: 'UOTHER' })), true);
    assert.equal(inbox.accept(eventPayload()), true);
    assert.equal(inbox.accept(eventPayload()), true);
    await done;
    await inbox.close();
    assert.equal(processed.length, 1);
    assert.equal(processed[0].threadTs, ts);

    const visited = [];
    let checks = 0;
    const expand = createSlackExpansion({
        canUseChannel: async () => ++checks === 1,
        api: { call: async () => assert.fail('bot left channel'), upload: async () => assert.fail('bot left channel') },
        locale: 'ja',
        extract: async () => { visited.push('extract'); return [{ content: 'rendered', files: ['https://pbs.twimg.com/media/image'] }]; },
    });
    await expand(processed[0]);
    assert.deepEqual(visited, ['extract']);
    const beforeExtract = createSlackExpansion({
        canUseChannel: async () => false,
        api: { call: async () => assert.fail('bot is not a member') },
        locale: 'ja',
        extract: async () => assert.fail('bot is not a member'),
    });
    await beforeExtract(processed[0]);
});

const samples = {
    amazon: 'https://www.amazon.co.jp/dp/B0ABCDE123',
    booth: 'https://test.booth.pm/items/1234',
    github: 'https://github.com/example/project',
    instagram: 'https://www.instagram.com/p/SomePost1/',
    niconico: 'https://www.nicovideo.jp/watch/sm9',
    pixiv: 'https://www.pixiv.net/artworks/1234',
    spotify: 'https://open.spotify.com/track/abcdefghijklmnopqrstuv',
    steam: 'https://store.steampowered.com/app/123/Title/',
    tiktok: 'https://www.tiktok.com/@example/video/1234567890123456789',
    twitch: 'https://www.twitch.tv/example',
    twitter: 'https://x.com/example/status/1234567890123456789',
    youtube: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
};

test('Slack uses every currently registered provider and publishes to the original thread', async () => {
    assert.deepEqual(loadProviders().map(provider => provider.id).sort(), Object.keys(samples).sort());
    const calls = [];
    const expand = createSlackExpansion({
        api: { call: async (method, body) => calls.push({ method, body }) },
        canUseChannel: async () => true, locale: 'ja',
        extract: async match => [{ embeds: [{ title: match.provider.id, description: '<!channel> <@UADMIN>', url: match.url,
            image: { url: 'https://assets.example/image.png' } }], deleteSource: true, suppressSourceEmbeds: true }],
    });
    for (const [expected, url] of Object.entries(samples)) {
        const decorated = '<' + url + '|example>';
        assert.equal(extractAllUrls(slackText(decorated))[0]?.provider.id, expected);
        await expand({ text: decorated, ts, threadTs: '1720000000.123456', channel, discordUserId });
    }
    assert.equal(calls.length, Object.keys(samples).length);
    for (const { method, body } of calls) {
        assert.equal(method, 'chat.postMessage');
        assert.equal(body.channel, channel);
        assert.equal(body.thread_ts, '1720000000.123456');
        assert.equal(body.mrkdwn, false);
        assert.doesNotMatch(body.text, /<!channel>|<@UADMIN>/);
        assert.equal(body.unfurl_links, false);
        assert.equal(body.blocks[0].text.type, 'plain_text');
        assert.match(body.blocks[0].text.text, /<!channel>/);
        const image = body.blocks[0].text.text.startsWith('amazon\n') ? body.blocks[0].accessory : body.blocks[1];
        assert.equal(image.type, 'image');
    }
});

test('marked spoilers stay hidden and a failed attachment retains only a safe public link', async () => {
    const secret = 'https://pbs.twimg.com/media/hidden?format=png';
    assert.deepEqual(makeBlocks({ files: [{ attachment: secret, name: 'SPOILER_hidden.png' }],
        embeds: [{ image: { url: secret } }, { image: { url: 'https://127.0.0.1/private' } }] }), []);
    const calls = [];
    const visible = 'https://pbs.twimg.com/media/a-photo?format=png&name=orig';
    const expand = createSlackExpansion({
        api: { call: async (method, body) => calls.push([method, body]) },
        canUseChannel: async () => true, locale: 'ja',
        extract: async () => [{ safeTwitterMedia: true, files: [visible, { attachment: secret, spoiler: true }, 'https://bad.example/photo'] }],
        prepareFile: async () => { throw new Error('unavailable'); },
    });
    await expand({ text: samples.twitter, channel, threadTs: ts });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1].blocks[0].text.text, '<https://pbs.twimg.com/media/a-photo?format=png&amp;name=orig>');
});

test('X photo extension inference and Slack upload work without leaking credentials to the upload host', async () => {
    const calls = [];
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    const file = await prepareSlackFile({ attachment: png, fallbackUrl: 'https://pbs.twimg.com/media/photo?format=jpg&name=orig' });
    assert.equal(file.name, 'photo.png');
    const client = createSlackApi(config, {
        fetch: async (url, request) => {
            calls.push({ url, request });
            return url.startsWith('https://files.slack.com/') ? new Response('ok') :
                Response.json({ ok: true, upload_url: 'https://files.slack.com/upload/v1/example', file_id: 'F123456' });
        },
    });
    assert.deepEqual(await client.upload(file), { id: 'F123456', title: 'photo.png' });
    assert.deepEqual(Object.fromEntries(calls[0].request.body), { filename: 'photo.png', length: String(png.length) });
    assert.match(calls[0].request.headers.authorization, /^Bearer xoxb-/);
    assert.equal(calls[1].request.headers.authorization, undefined);
    assert.equal(calls[1].request.redirect, 'error');
    assert.deepEqual(calls[1].request.body, png);
});

test('Socket Mode acknowledges accepted events, leaves a full inbox unacknowledged and shuts down', async () => {
    assert.equal(socketUrl('wss://wss-primary.slack.com/link/?ticket=fixture').split('?')[0], 'wss://wss-primary.slack.com/link/');
    assert.throws(() => socketUrl('wss://wss.slack.com.example.org/link/'), /Invalid Slack Socket Mode/);
    const output = [];
    const socket = Object.assign(new EventEmitter(), { send: (message, cb) => { output.push(JSON.parse(message)); cb(); },
        terminate() {}, ping() {} });
    const abort = new AbortController();
    const pending = connectOnce('wss://wss.slack.com/link/', {
        accept: payload => payload.ok, signal: abort.signal, createSocket: () => socket,
    });
    socket.emit('open');
    socket.emit('message', Buffer.from(JSON.stringify({ envelope_id: 'accepted', type: 'events_api', payload: { ok: true } })));
    socket.emit('message', Buffer.from(JSON.stringify({ envelope_id: 'full', type: 'events_api', payload: { ok: false } })));
    abort.abort();
    await pending;
    assert.deepEqual(output, [{ envelope_id: 'accepted' }]);
});

test('the actual TikTok extractor can build a Slack preview without a Discord guild', async () => {
    const provider = require('../../src/providers/tiktok');
    const url = 'https://www.tiktok.com/@creator';
    const prefetched = { resolved: { kind: 'profile', id: 'creator' },
        data: { user: { uniqueId: 'creator', nickname: 'Creator', signature: 'Public profile' }, stats: {} } };
    const calls = [];
    const expand = createSlackExpansion({
        api: { call: async (method, body) => calls.push([method, body]) },
        canUseChannel: async () => true,
        locale: 'ja',
        findUrls: () => [{ url, provider: { ...provider,
            extract: (message, target, settings) => provider.extract(message, target, settings, { [provider.prefetchOption]: prefetched }) } }],
    });
    await expand({ text: url, ts, threadTs: ts, channel, discordUserId });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'chat.postMessage');
    assert(calls[0][1].blocks.some(block => block.text?.text.includes('Public profile')));
});

test('the file share stays inside the original thread and stops after an ambiguous write', async () => {
    const calls = [];
    const image = { attachment: Buffer.from('89504e470d0a1a0a', 'hex'), name: 'photo' };
    const expand = createSlackExpansion({
        canUseChannel: async () => true,
        locale: 'ja',
        api: {
            upload: async file => ({ id: 'F123456', title: file.name }),
            call: async (method, body) => {
                calls.push([method, body]);
                throw new Error('request result unknown');
            },
        },
        extract: async () => [{ files: [image] }, { content: 'second Discord step' }],
    });
    await assert.rejects(expand({ text: samples.twitter, channel, threadTs: ts }), /result unknown/);
    assert.deepEqual(calls, [['files.completeUploadExternal', {
        channel_id: channel, thread_ts: ts, files: [{ id: 'F123456', title: 'photo.png' }],
    }]]);
});

const inlineConfig = readSlackConfig({ ...root, slack: { ...root.slack, unfurlDomains: ['x.com', 'twitter.com'] } }, tokens);
const xLink = samples.twitter + '?s=20&utm_source=fixture';
const xImage = 'https://pbs.twimg.com/media/no-extension?format=webp&name=orig';
const postedUnfurl = (changes = {}) => ({
    ...eventPayload(),
    event: { type: 'link_shared', user: actor, channel, source: 'conversations_history', is_bot_user_member: true,
        message_ts: ts, links: [{ url: xLink }], ...changes },
});

test('unfurl domains must match Slack app registration limits', () => {
    assert.throws(() => readSlackConfig({ ...root, slack: { ...root.slack, unfurlDomains: ['https://x.com'] } }, tokens), /must be hostnames/);
    const six = ['x.com', 'twitter.com', 'github.com', 'youtube.com', 'pixiv.net', 'nicovideo.jp'];
    assert.throws(() => readSlackConfig({ ...root, slack: { ...root.slack, unfurlDomains: six } }, tokens), /up to five/);
});

test('only an authorized posted link_shared in an added channel can request an unfurl', () => {
    for (const changes of [
        { source: 'composer' }, { user: 'UOTHER' }, { is_bot_user_member: false },
        { channel: 'DPRIVATE' }, { message_ts: 'composer' }, { links: [{ url: 'https://notx.com/u/status/1' }] },
    ]) assert.equal(authorizedEvent(postedUnfurl(changes), inlineConfig), null);
    assert.equal(authorizedEvent(postedUnfurl(), config), null);
    const event = authorizedEvent(postedUnfurl(), inlineConfig);
    assert.equal(event.ts, ts);
    const enterprise = authorizedEvent(postedUnfurl({ source: undefined, message_ts: '1730000000.123' }), inlineConfig);
    assert.equal(enterprise.ts, '1730000000.123');
    assert.deepEqual(event.urls, [xLink]);
});

test('registered links unfurl once on the original post and other sites still use the thread', async () => {
    const calls = [], extracted = [];
    const expand = createSlackExpansion({
        api: { call: async (method, body) => calls.push([method, body]), upload: async () => assert.fail('public photo uses Block Kit') },
        canUseChannel: async () => true, locale: 'ja', unfurlDomains: inlineConfig.unfurlDomains,
        extract: async match => {
            extracted.push(match.url);
            return [{ content: match.provider.id, ...(match.provider.id === 'twitter' ? { safeTwitterMedia: true, files: [xImage] } : {}) }];
        },
    });
    const message = authorizedEvent(eventPayload({ text: '<' + xLink + '|X> ' + samples.github }), inlineConfig);
    const link = authorizedEvent(postedUnfurl(), inlineConfig);
    await expand(message);
    await expand(link);
    assert.deepEqual(calls.map(([method]) => method), ['chat.postMessage', 'chat.unfurl']);
    assert.deepEqual(extracted, [samples.github, xLink]);
    const body = calls.at(-1)[1];
    assert.equal(body.ts, ts);
    assert.equal(body.channel, channel);
    assert.deepEqual(Object.keys(body.unfurls), [xLink]);
    assert.equal(body.unfurls[xLink].blocks[1].image_url, xImage);
});

test('Amazon’s inline card keeps the product facts, one thumbnail and distinct destinations', () => {
    const source = 'https://amazon.co.jp/dp/B0ABCDEFGHI';
    const canonical = 'https://www.amazon.co.jp/dp/B0ABCDEFGHI';
    const another = 'https://www.amazon.co.jp/dp/B0ABCDEFFF';
    const title = '開発キット。';
    const blocks = makeBlocks({
        embeds: [{ title, url: canonical, description: title + 'がグラフィックボードストアでいつでもお買い得。当日お届け可能です。',
            image: { url: 'https://example.com/product.jpg' }, fields: [
                { name: '価格', value: '￥950,978', inline: true },
                { name: 'Brand', value: 'ブランド: NVIDIA', inline: true },
                { name: 'Review count', value: '30', inline: true },
            ] }],
        components: [{ components: [{ style: 5, url: source }, { style: 5, url: another }] }],
    }, [], { sourceUrl: source, providerId: 'amazon', locale: 'ja' });
    assert.equal(blocks.length, 3);
    assert.equal(blocks[0].text.text, title);
    assert.equal(blocks[0].accessory.image_url, 'https://example.com/product.jpg');
    assert.deepEqual(blocks[1].fields.map(field => field.text), ['価格\n￥950,978', 'ブランド\nNVIDIA', 'レビュー数\n30']);
    assert.equal(blocks[2].text.text, '<' + another + '>');

    const description = makeBlocks({ embeds: [{ title, description: title + 'メモリは128GBです。' }] }, [], { providerId: 'amazon' });
    assert.equal(description[0].text.text, title + '\nメモリは128GBです。');
});

test('X’s Slack extractor keeps the real post author, body and single photo, and skips flagged posts', async () => {
    const twitter = require('../../src/providers/twitter');
    const xPhoto = 'https://pbs.twimg.com/media/attachment.jpg';
    const tweet = { user_name: 'Creator', user_screen_name: 'example', text: 'A photo and its description',
        tweetURL: samples.twitter, mediaURLs: [xPhoto], tweetID: '1234567890123456789',
        replies: 15, retweets: 26, likes: 167, date: '2026-12-10T12:00:00Z' };
    const getSteps = data => extractSteps({ url: samples.twitter, provider: { ...twitter,
        extract: (message, url, settings, opts) => twitter.extract(message, url, settings, {
            ...opts, [twitter.prefetchOption]: structuredClone(data),
        }),
    } }, { channel, ts, discordUserId }, 'ja');

    const [step] = await getSteps(tweet);
    assert.equal(step.embeds[0].title, 'Creator (@example)');
    assert.equal(step.embeds[0].description, 'A photo and its description');
    assert.equal(step.embeds[0].image.url, xPhoto);
    assert.equal(step.embeds[0].author, undefined);
    assert.equal(step.embeds[0].fields, undefined);
    const blocks = makeBlocks(step, [], { providerId: 'twitter', sourceUrl: samples.twitter });
    assert.equal(blocks[2].type, 'context');
    assert.equal(blocks[2].elements[0].text, '💬 15件のリプライ • 🔁 26件のリポスト • ♥ 167件のいいね');
    assert.match(blocks[2].elements[1].text, /^<!date\^\d+\^\{date_short_pretty\} \{time\}\|2026-12-10 12:00 UTC>$/);
    assert.deepEqual(await getSteps({ ...tweet, possibly_sensitive: true }), []);
});

test('X shares a playable file alongside the source in its channel or existing thread and refresh only updates the card', async () => {
    const calls = [], uploads = [];
    const video = 'https://video.twimg.com/ext_tw_video/123/pu/vid/example.mp4';
    const expand = createSlackExpansion({
        canUseChannel: async () => true, locale: 'ja', unfurlDomains: inlineConfig.unfurlDomains,
        api: { call: async (method, body) => calls.push([method, body]), upload: async file => {
            uploads.push(file.name);
            return { id: 'FVIDEO', title: file.name };
        } },
        extract: async () => [{ embeds: [{ title: 'Creator', description: 'The actual post',
            url: samples.twitter.replace('x.com', 'twitter.com') }], files: [video, xImage], safeTwitterMedia: true }],
        prepareFile: async entry => {
            assert.equal(entry, video);
            return { name: 'upstream.mp4', bytes: Buffer.from('video'), contentType: 'video/mp4' };
        },
    });
    await expand(authorizedEvent(postedUnfurl(), inlineConfig));
    await expand(authorizedEvent(postedUnfurl({ thread_ts: '1720000000.123456' }), inlineConfig));
    await expand(authorizedEvent(postedUnfurl({ is_unfurl_refresh: true }), inlineConfig));
    assert.deepEqual(calls.map(([method]) => method), ['chat.unfurl', 'files.completeUploadExternal',
        'chat.unfurl', 'files.completeUploadExternal', 'chat.unfurl']);
    assert.deepEqual(uploads, ['example-video.mp4', 'example-video.mp4']);
    const blocks = calls[0][1].unfurls[xLink].blocks;
    assert.equal(blocks[0].text.text, 'Creator\nThe actual post');
    assert.equal(blocks[1].image_url, xImage);
    assert.equal(blocks.length, 2);
    assert.deepEqual(calls[1][1], { channel_id: channel, files: [{ id: 'FVIDEO', title: 'example-video.mp4' }] });
    assert.equal(calls[3][1].thread_ts, '1720000000.123456');
});

test('an uploaded file uses the parent thread and a refresh does not send the same file again', async () => {
    const calls = [];
    const uploaded = [];
    const expand = createSlackExpansion({
        api: { call: async (method, body) => calls.push([method, body]), upload: async file => { uploaded.push(file); return { id: 'F1234', title: file.name }; } },
        canUseChannel: async () => true, locale: 'ja', unfurlDomains: inlineConfig.unfurlDomains,
        extract: async () => [{ files: [{ attachment: Buffer.from('89504e470d0a1a0a', 'hex'), name: 'attachment' }] }],
    });
    await expand(authorizedEvent(postedUnfurl({ thread_ts: '1720000000.123456' }), inlineConfig));
    await expand(authorizedEvent(postedUnfurl({ thread_ts: '1720000000.123456', is_unfurl_refresh: true }), inlineConfig));
    assert.equal(uploaded.length, 1);
    assert.deepEqual(calls, [['files.completeUploadExternal', { channel_id: channel, thread_ts: '1720000000.123456',
        files: [{ id: 'F1234', title: 'attachment.png' }] }]]);
});

test('Slack API encodes the URL-keyed unfurls object in form data', async () => {
    const api = createSlackApi(inlineConfig, { fetch: async (url, options) => {
        assert.equal(url, 'https://slack.com/api/chat.unfurl');
        assert.equal(options.headers['content-type'], 'application/x-www-form-urlencoded');
        assert.deepEqual(JSON.parse(options.body.get('unfurls')), { [xLink]: { blocks: [] } });
        return Response.json({ ok: true });
    } });
    await api.call('chat.unfurl', { channel, ts, unfurls: { [xLink]: { blocks: [] } } });
});

test('unfurl is skipped when the bot leaves before publication', async () => {
    let checks = 0;
    const expand = createSlackExpansion({
        api: { call: async () => assert.fail('bot is no longer in the channel') },
        canUseChannel: async () => ++checks === 1, locale: 'ja', unfurlDomains: inlineConfig.unfurlDomains,
        extract: async () => [{ content: 'rendered' }],
    });
    await expand(authorizedEvent(postedUnfurl(), inlineConfig));
    assert.equal(checks, 2);
});

const siteAppSettings = {
    twitter: { appId: 'AXSITE', unfurlDomains: ['x.com'] },
    github: { appId: 'AGITHUBSITE' },
};
const siteTokens = {
    SLACK_TWITTER_APP_TOKEN: 'xapp-twitter',
    SLACK_TWITTER_BOT_TOKEN: 'xoxb-twitter',
    SLACK_GITHUB_APP_TOKEN: 'xapp-github',
    SLACK_GITHUB_BOT_TOKEN: 'xoxb-github',
};
const siteRoot = apps => ({ ...root, slack: { enabled: true, teamId, users: root.slack.users, apps } });

test('site configuration loads all providers independently and rejects duplicate credentials or domains', () => {
    const ids = loadProviders().map(provider => provider.id);
    const allApps = Object.fromEntries(ids.map((id, index) => [id, { appId: 'ASITE' + index }]));
    const allTokens = Object.fromEntries(ids.flatMap(id => [
        ['SLACK_' + id.toUpperCase() + '_APP_TOKEN', 'xapp-' + id],
        ['SLACK_' + id.toUpperCase() + '_BOT_TOKEN', 'xoxb-' + id],
    ]));
    const apps = readSlackConfigs(siteRoot(allApps), allTokens);
    assert.deepEqual(apps.map(app => app.providerId), ids);
    assert(apps.every(app => app.permitted.has(actor) && !app.permitted.has('UOTHER')));
    assert.equal(readSlackConfigs({}, allTokens).length, 0);
    assert.throws(() => readSlackConfigs(siteRoot({ unknown: siteAppSettings.twitter }), allTokens), /existing provider ID/);
    assert.throws(() => readSlackConfigs(siteRoot({ ...siteAppSettings, github: { appId: siteAppSettings.twitter.appId } }), siteTokens), /own app ID and tokens/);
    assert.throws(() => readSlackConfigs(siteRoot(siteAppSettings), { ...siteTokens, SLACK_GITHUB_BOT_TOKEN: siteTokens.SLACK_TWITTER_BOT_TOKEN }), /own app ID and tokens/);
    assert.throws(() => readSlackConfigs(siteRoot({ ...siteAppSettings, github: { ...siteAppSettings.github, unfurlDomains: ['www.x.com'] } }), siteTokens), /must not overlap/);
    assert.throws(() => readSlackConfigs({ ...root, slack: { ...root.slack, apps: siteAppSettings } }, siteTokens), /own app IDs/);
});

test('each app expands only its site in the channels where that bot was invited', async () => {
    const entries = readSlackConfigs(siteRoot(siteAppSettings), siteTokens);
    const posted = [];
    const runs = entries.map(config => ({
        config,
        expand: createSlackExpansion({
            api: { call: async (method, body) => posted.push({ provider: config.providerId, method, body }) },
            canUseChannel: async slackChannel => slackChannel === (config.providerId === 'twitter' ? 'CTWITTER' : 'CGITHUB'),
            locale: 'ja', providerId: config.providerId, unfurlDomains: config.unfurlDomains,
            extract: async match => [{ content: match.provider.id }],
        }),
    }));
    const text = [xLink, 'https://twitter.com/example/status/123', samples.github].join(' ');
    for (const { config, expand } of runs) {
        for (const slackChannel of ['CTWITTER', 'CGITHUB']) {
            const event = authorizedEvent(eventPayload({ channel: slackChannel, text }, { api_app_id: config.appId }), config);
            assert(event);
            await expand(event);
        }
    }
    assert.deepEqual(posted.map(({ provider, body }) => [provider, body.channel, body.blocks[0].text.text]), [
        ['twitter', 'CTWITTER', 'twitter'], ['github', 'CGITHUB', 'github'],
    ]);
    const twitter = runs[0];
    const event = authorizedEvent({ ...postedUnfurl({ channel: 'CTWITTER' }), api_app_id: twitter.config.appId }, twitter.config);
    assert(event);
    await twitter.expand(event);
    assert.equal(posted.at(-1).method, 'chat.unfurl');
    assert.deepEqual(Object.keys(posted.at(-1).body.unfurls), [xLink]);
    const outside = authorizedEvent({ ...postedUnfurl({ channel: 'CGITHUB', is_bot_user_member: false }), api_app_id: twitter.config.appId }, twitter.config);
    assert.equal(outside, null);
});

test('Amazon uses its own Bot for registered previews and for other supported regional domains', async () => {
    const [app] = readSlackConfigs(siteRoot({
        amazon: { appId: 'AAMAZON', unfurlDomains: ['amazon.co.jp', 'amazon.com', 'amzn.to', 'a.co', 'primevideo.com'] },
    }), { SLACK_AMAZON_APP_TOKEN: 'xapp-amazon', SLACK_AMAZON_BOT_TOKEN: 'xoxb-amazon' });
    const calls = [];
    const expand = createSlackExpansion({
        api: { call: async (method, body) => calls.push([method, body]) },
        canUseChannel: async () => true,
        locale: 'ja', providerId: app.providerId, unfurlDomains: app.unfurlDomains,
        extract: async match => [{ content: match.url }],
    });
    const foreign = 'https://www.amazon.de/dp/B0ABCDE123';
    const text = [samples.amazon, foreign, samples.youtube].join(' ');
    await expand(authorizedEvent(eventPayload({ text }, { api_app_id: app.appId }), app));
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'chat.postMessage');
    assert.equal(calls[0][1].text, foreign);
    await expand(authorizedEvent({ ...postedUnfurl({ links: [{ url: samples.amazon }] }), api_app_id: app.appId }, app));
    assert.equal(calls.length, 2);
    assert.equal(calls[1][0], 'chat.unfurl');
    assert.deepEqual(Object.keys(calls[1][1].unfurls), [samples.amazon]);
});

test('an event explicitly authorized for a different bot is rejected', () => {
    const app = { ...config, botUserId: 'UPOSTINGBOT' };
    assert.equal(authorizedEvent(eventPayload({}, { authorizations: [{ is_bot: true, user_id: 'UOTHERBOT' }] }), app), null);
    assert(authorizedEvent(eventPayload({}, { authorizations: [{ is_bot: true, user_id: 'UPOSTINGBOT' }] }), app));
    assert(authorizedEvent(eventPayload({}, { authorizations: [{ is_bot: false, user_id: actor }] }), app));
});

test('a site socket admits events only after Slack confirms the configured app ID', async () => {
    const frame = (socket, payload) => socket.emit('message', Buffer.from(JSON.stringify(payload)));
    const envelope = { envelope_id: 'fixture', type: 'events_api', payload: { ok: true } };
    const mockSocket = () => Object.assign(new EventEmitter(), { send(_message, done) { done(); }, terminate() {}, ping() {} });
    const calls = [];
    const wrong = mockSocket();
    const wrongResult = connectOnce('wss://wss.slack.com/link/', {
        accept: payload => { calls.push(payload); return true; }, appId: 'AXSITE', createSocket: () => wrong,
    });
    frame(wrong, envelope);
    frame(wrong, { type: 'hello', connection_info: { app_id: 'AGITHUBSITE' } });
    await assert.rejects(wrongResult, /wrong app token/);
    assert.equal(calls.length, 0);
    const correct = mockSocket();
    const abort = new AbortController();
    const correctResult = connectOnce('wss://wss.slack.com/link/', {
        accept: payload => { calls.push(payload); return true; }, appId: 'AXSITE', signal: abort.signal, createSocket: () => correct,
    });
    frame(correct, { type: 'hello', connection_info: { app_id: 'AXSITE' } });
    frame(correct, envelope);
    abort.abort();
    await correctResult;
    assert.deepEqual(calls, [envelope.payload]);
});
