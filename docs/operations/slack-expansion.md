# Slackのリンク展開

Slackアプリをサイトごとに作り、使いたいアプリだけをチャンネルに招待する。たとえば、X用とGitHub用を招待したチャンネルでは、このBotはその2サイトのURLを展開する。対象は管理ダッシュボードの管理者に紐づけたSlackアカウントの新規投稿。

展開コード、ワークスペースID、管理者の対応表は共通。SlackとのSocket Mode接続、Botトークン、担当サイト、招待されたチャンネルはアプリごとに管理する。

## セットアップ

1. 利用するサイトのSlackアプリを作る。各アプリで [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/) を有効にし、`connections:write` のアプリレベルトークンを発行する。
2. Bot Token Scopesに `channels:read`、`groups:read`、`channels:history`、`groups:history`、`chat:write`、`files:write` を追加する。Botイベントは `message.channels` と `message.groups`。
3. 元投稿にカードを付けたいドメインを **App unfurl domains** に登録し、`links:read`、`links:write` とBotイベント `link_shared` を追加する。Slackの上限は1アプリ5ドメイン。アプリ間で同じドメインや親子ドメインの登録を重複させない。
4. 同じワークスペースに必要なアプリをインストールし、各チャンネルに利用するサイトのBotだけを招待する。
5. リポジトリー直下の `config.json` に `slack` を追加する。`users` はSlackユーザーIDから管理ダッシュボードのDiscordユーザーIDへの対応表。管理者を環境変数で追加している場合は、ダッシュボードとSlackプロセスで同じ `DASHBOARD_ADMIN_USER_IDS` を設定する。

```json
{
  "slack": {
    "enabled": true,
    "teamId": "T012ABCD345",
    "locale": "ja",
    "users": {
      "U012ABCD345": "123456789012345678"
    },
    "apps": {
      "twitter": {
        "appId": "A012ABCDE01",
        "unfurlDomains": ["x.com", "twitter.com"]
      },
      "github": {
        "appId": "A012ABCDE02",
        "unfurlDomains": ["github.com"]
      }
    }
  }
}
```

`slack.apps` のキーはプロバイダーID。各アプリを起動する環境に `SLACK_<ID大文字>_APP_TOKEN` と `SLACK_<ID大文字>_BOT_TOKEN` を設定する。たとえば、X用は `SLACK_TWITTER_APP_TOKEN` と `SLACK_TWITTER_BOT_TOKEN`。アプリIDとトークンは各アプリ固有のものを使う。

`npm run start:slack` で登録したアプリが同じプロセスに接続する。対応表やアプリ設定を変更したときはプロセスを再起動する。アプリIDがソケット接続と一致することを確認してからイベントを処理する。従来の単一アプリ構成から切り替える場合は、従来の `slack.appId` と `slack.unfurlDomains` を外し、アプリごとの設定を `slack.apps` に移す。

## 本番への反映と切り戻し

1. Node.js と依存ライブラリを配置したリリースを用意し、`/opt/cbte-slack/current` をそのリリースに向ける。`config.json` にはプロバイダーの実行に必要な設定とダッシュボードと同じ管理者設定を配置する。環境変数で追加した管理者を紐づける場合は、Slackサービスにも同じ管理者一覧を設定する。
2. `cbte-slack` の専用ユーザーとグループを作る。`/etc/cbte-slack/slack.json` に上記 `slack` オブジェクトを格納し、同じファイルの `tokens` オブジェクトに `tokens.<プロバイダーID>.appToken` と `tokens.<プロバイダーID>.botToken` を格納する。単一アプリ設定のキーは `tokens.shared`。ディレクトリとファイルは `root:cbte-slack` が所有し、モードはそれぞれ `0750` と `0640`。ワークスペース名は設定に不要。
3. `deploy/systemd/cbte-slack.service` を systemd に登録し、`systemctl daemon-reload`、`systemctl enable --now cbte-slack.service` を実行する。サービスには資格情報ファイルのパスを渡す。運用中は `journalctl -u cbte-slack.service -b` の `Socket Mode connected.` を対象アプリごとに確認する。
4. ロールバックは `systemctl stop cbte-slack.service` で受信を止め、`/opt/cbte-slack/current` のリンクと対応する資格情報を直前の版に戻してから再起動する。初回の取り消しはサービスを停止して自動起動を解除する。Discord Botとダッシュボードは独立したサービスで動く。

## サイト別の登録候補

| アプリキー | App unfurl domains の候補 |
| --- | --- |
| `amazon` | `amazon.co.jp`、`amazon.com`、`a.co`、`amzn.to`、`primevideo.com` |
| `booth` | `booth.pm` |
| `github` | `github.com` |
| `instagram` | `instagram.com` |
| `niconico` | `nicovideo.jp`、`nico.ms` |
| `pixiv` | `pixiv.net`、`phixiv.net`、`ppxiv.net` |
| `spotify` | `open.spotify.com` |
| `steam` | `steampowered.com`、`steamcommunity.com`、`s.team` |
| `tiktok` | `tiktok.com` |
| `twitch` | `twitch.tv` |
| `twitter` | `x.com`、`twitter.com` |
| `youtube` | `youtube.com`、`youtube-nocookie.com`、`youtu.be` |

Slack側に登録したドメインと `slack.apps.<ID>.unfurlDomains` を一致させる。登録済みリンクは `chat.unfurl` で元投稿に本文と画像を表示する。Xの動画は、元投稿がチャンネルならチャンネルに、スレッドなら同じスレッドに、Slackで再生できるファイルとして添付する。Xのカードに収まらない追加の表示も元投稿と同じ場所に送る。他のサイトでカードに収まらない内容や、登録外ドメインで認識できるリンクの展開はスレッドに表示する。

## 利用条件

- 既存ダッシュボードの管理者IDに対応するSlackユーザーの新規投稿が対象。DM、複数人DM、Bot投稿、編集イベントは対象外。
- アプリは担当サイトのリンクを選び、Slack APIでそのBotのチャンネル参加を確認する。カード表示、返信、ファイル公開の直前にも参加を確認する。
- Slackの再送はアプリごとにプロセス内で重複排除する。送信結果が不明な書き込みは自動再送しない。メディアを添付できない場合は、表示できる元リンクを使う。ダウンロードは1ファイル20 MiBまで。
