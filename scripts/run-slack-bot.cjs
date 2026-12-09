'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { readSlackConfigs } = require('../src/slack/config');
const { createSlackApi } = require('../src/slack/api');
const { runSlackSocket } = require('../src/slack/socket');
const { createSlackExpansion } = require('../src/slack/expand');
const { createSlackInbox, channelAvailable } = require('../src/slack/events');

function loadSlackRuntime(root, env = process.env) {
    const credentialFile = env.CBTE_SLACK_CREDENTIAL_FILE
        || (env.CREDENTIALS_DIRECTORY && path.join(env.CREDENTIALS_DIRECTORY, 'slack.json'));
    if (!credentialFile) return readSlackConfigs(root, env);
    let file;
    try { file = JSON.parse(fs.readFileSync(credentialFile, 'utf8')); }
    catch { throw new Error('Unable to read the Slack service credential.'); }
    if (file?.slack?.enabled !== true || !file.tokens || typeof file.tokens !== 'object' || Array.isArray(file.tokens)) {
        throw new Error('The Slack service credential needs enabled settings and app tokens.');
    }
    return readSlackConfigs({ ...root, slack: file.slack }, env, file.tokens);
}

async function verifyIdentity(api, teamId, signal, warn) {
    let delay = 1000;
    while (!signal.aborted) {
        let identity;
        try { identity = await api.call('auth.test'); }
        catch {
            if (signal.aborted) return null;
            warn('Slack bot authentication will retry.');
            try { await sleep(delay, undefined, { signal }); }
            catch (error) { if (!signal.aborted) throw error; }
            delay = Math.min(delay * 2, 30000);
            continue;
        }
        if (identity.team_id !== teamId || !identity.bot_id || !/^[UW][A-Z0-9]{2,31}$/.test(identity.user_id || '')) {
            throw new Error('Slack bot token has an unexpected workspace or identity.');
        }
        return identity;
    }
    return null;
}

async function startSlackApp(config, signal) {
    const label = '[Slack/' + (config.providerId || 'shared') + '] ';
    const warn = message => { if (!signal.aborted) console.warn(label + message); };
    const api = createSlackApi(config, { signal });
    const identity = await verifyIdentity(api, config.teamId, signal, warn);
    if (!identity) return;
    const canUseChannel = channel => channelAvailable(api, channel, config.teamId);
    const expand = createSlackExpansion({
        api, locale: config.locale, providerId: config.providerId, unfurlDomains: config.unfurlDomains, canUseChannel, signal, warn,
    });
    const inbox = createSlackInbox({ ...config, botUserId: identity.user_id }, expand, warn);
    try {
        console.info(label + 'Starting Socket Mode.');
        await runSlackSocket({ api, appId: config.appId, accept: inbox.accept, signal, warn,
            onReady: () => console.info(label + 'Socket Mode connected.') });
    } finally { await inbox.close(); }
}

async function main() {
    let root;
    try { root = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8')); }
    catch { throw new Error('Load the repository config.json to configure Slack expansion.'); }
    const configs = loadSlackRuntime(root);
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
        } catch {
            if (!abort.signal.aborted) console.error('[Slack/' + (config.providerId || 'shared') + '] App stopped after an identity or connection error.');
            return false;
        }
    }));
    if (!abort.signal.aborted && !results.some(Boolean)) process.exitCode = 1;
}

if (require.main === module) main().catch(() => {
    console.error('[Slack] Startup configuration is missing or invalid. Check the private service settings.');
    process.exitCode = 1;
});

module.exports = { loadSlackRuntime, verifyIdentity };
