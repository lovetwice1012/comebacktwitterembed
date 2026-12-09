# Slackのリンク展開

Slackのアプリを招待した公開・非公開チャンネルで、管理ダッシュボードの管理者が投稿した対応URLを展開する。展開元は既存のプロバイダーレジストリに登録された12サイト。本文・画像・添付・リンクをSlack向けに組み立て、返信は元のチャンネル内から閲覧できる。Xの添付では元のダウンロードURLを維持し、拡張子がない画像は実データや形式指定を使って命名する。

## Slackアプリの設定

1. Slackアプリで [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/) を有効化し、`connections:write` を持つアプリレベルトークンを発行する。
2. Bot Token Scopesに `channels:read`、`groups:read`、`channels:history`、`groups:history`、`chat:write`、`files:write` を追加する。Event SubscriptionsのBotイベントは `message.channels` と `message.groups`。
3. 対象のワークスペースにアプリをインストールし、使うチャンネルにBotを招待する。Slack上の表示名に依存せず、管理者本人のSlackユーザーIDとDiscordユーザーIDを対応付ける。
4. リポジトリー直下の `config.json` に `slack` を追加し、起動するサービスの環境に `SLACK_APP_TOKEN` と `SLACK_BOT_TOKEN` を設定する。環境変数で管理者を追加している場合は、ダッシュボードとSlackプロセスで同じ `DASHBOARD_ADMIN_USER_IDS` を組み込む。

```json
{
  "slack": {
    "enabled": true,
    "teamId": "T012ABCD345",
    "appId": "A012ABCD345",
    "locale": "ja",
    "users": {
      "U012ABCD345": "123456789012345678"
    }
  }
}
```

`npm run start:slack` でSlack専用プロセスを起動する。Slackのトークンや `enabled: true` が揃ったプロセスだけが接続する。対応表や管理者設定を変更したときはSlackプロセスを再起動する。同一ワークスペースのこの接続は単一プロセスで運用する。

## 元投稿にカードを表示する

Slackアプリの **App unfurl domains** に対象ホストを登録する。1アプリにつき最大5ドメインで、Xの `x.com` と `twitter.com` も別ドメインとして数える。Bot Token Scopesに `links:read` と `links:write` を追加し、Botイベントの `link_shared` を購読してワークスペースに再インストールする。登録したドメインを `config.json` の `slack.unfurlDomains` にも同じように設定する。

```json
{ "slack": { "unfurlDomains": ["x.com", "twitter.com"] } }
```

登録済みリンクは、送信された投稿の `link_shared` イベントで受け付け、`chat.unfurl` で元投稿にカードを付ける。公開されている画像はカード内に表示する。登録外のサイト、ファイルのアップロードが必要な展開、カードに収まらない内容はスレッドで表示する。Slackが登録済みURLのイベントを別アプリへ配信する場合、そのURLのカードはそのアプリが担当する。

## 利用条件

- 既存ダッシュボードの管理者IDに対応するSlackユーザーの新規投稿が対象。DM、複数人DM、Bot投稿、編集イベントは対象外。
- Slack APIでBotの参加を確認してから展開し、カード表示、返信、ファイル公開の直前にも参加を再確認する。
- Slackの再送はプロセス内で重複排除する。送信結果が不明な書き込みは自動再送しない。メディアを添付できない場合は、表示できる元リンクを使う。ダウンロードは1ファイル20 MiBまで。
