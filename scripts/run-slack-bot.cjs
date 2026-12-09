'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readSlackConfigs } = require('../src/slack/config');
const { createSlackApi } = require('../src/slack/api');
const { runSlackSocket } = require('../src/slack/socket');
const { createSlackExpansion } = require('../src/slack/expand');
const { createSlackInbox, channelAvailable } = require('../src/slack/events');

async function startSlackApp(config, signal) {
    const label = '[Slack/' + (config.providerId || 'shared') + '] ';
    const warn = message => { if (!signal.aborted) console.warn(label + message); };
    const api = createSlackApi(config, { signal });
    const identity = await api.call('auth.test');
    if (identity.team_id !== config.teamId || !identity.bot_id || !/^[UW][A-Z0-9]{2,31}$/.test(identity.user_id || '')) {
        throw new Error('Slack bot token has an unexpected workspace or identity.');
    }
    const canUseChannel = channel => channelAvailable(api, channel, config.teamId);
    const expand = createSlackExpansion({
        api, locale: config.locale, providerId: config.providerId, unfurlDomains: config.unfurlDomains, canUseChannel, signal, warn,
    });
    const inbox = createSlackInbox({ ...config, botUserId: identity.user_id }, expand, warn);
    try {
        console.info(label + 'Starting Socket Mode.');
        await runSlackSocket({ api, appId: config.appId, accept: inbox.accept, signal, warn });
    } finally { await inbox.close(); }
}

async function main() {
    let root;
    try { root = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8')); }
    catch { throw new Error('Load the repository config.json to configure Slack expansion.'); }
    const configs = readSlackConfigs(root);
    if (!configs.length) {
        console.info('[Slack] Expansion is disabled in config.json.');
        return;
    }
    const abort = new AbortController();
    for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => abort.abort());
    const results = await Promise.all(configs.map(async config => {
        try {
            await startSlackApp(config, abort.signal);
            return true;
        } catch (error) {
            if (!abort.signal.aborted) console.error('[Slack/' + (config.providerId || 'shared') + '] ' + error.message);
            return false;
        }
    }));
    if (!abort.signal.aborted && !results.some(Boolean)) process.exitCode = 1;
}

if (require.main === module) main().catch(error => {
    console.error('[Slack] ' + error.message);
    process.exitCode = 1;
});
