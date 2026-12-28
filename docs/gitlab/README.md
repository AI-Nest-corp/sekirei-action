# GitLab CI/CD で Sekirei を使う

## 社内 GitLab の管理者が初回に行う作業

1. [GitHub Releases](https://github.com/AI-Nest-corp/sekirei-action/releases) で対象バージョンの **Assets** を開き、 `sekirei-gitlab.zip` をダウンロードして展開する。`v1.4.0` 公開前に試す場合は [検証用のソース ZIP](https://github.com/AI-Nest-corp/sekirei-action/archive/4a9a3c535e90a2c90de6b5442883bb866f5b1128.zip) を使う。
2. 非公開プロジェクト `platform/sekirei` を作り、展開した `templates/scan.yml` と `dist/main.cjs` を同じパスでコミットする。配布版と同名のタグ（例 `v1.4.0`）を付ける。
3. 利用者に配布プロジェクトの Reporter 以上の権限を付ける。配布側の **Settings → CI/CD → Job token permissions → CI/CD job token allowlist** に利用グループまたはプロジェクトを追加する。
4. 配布プロジェクトのパス、数値 ID、タグを各チームに伝える。更新時は両ファイルを入れ替えて新しいタグを付ける。

## 各チームの設定

**Settings → CI/CD → Variables** に以下を登録する。キーはマスクし、信頼できるジョブだけに渡す。

| 変数 | 値 |
| --- | --- |
| `SEKIREI_API_KEY` | Sekirei API キー |
| `SEKIREI_AI_API_KEY` | Claude または Codex 用の API キー |
| `SEKIREI_GITLAB_TOKEN` | 任意。MR コメント用の `api` スコープ付きトークン |

`.gitlab-ci.yml` に以下を追加する。既存 CI では `workflow` と `include` に必要な項目だけを追加する。

```yaml
workflow:
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
    - if: '$CI_PIPELINE_SOURCE == "web"'
include:
  - component: $CI_SERVER_FQDN/platform/sekirei/scan@v1.4.0
    inputs:
      runner: "gitlab:123"  # 配布プロジェクトの数値 ID
      agent: claude
  - component: $CI_SERVER_FQDN/platform/sekirei/scan@v1.4.0
    inputs:
      runner: "gitlab:123"
      scan-type: full
```

**GitLab.com** で非公開配布する場合も同じ手順。外部参照が可能な場合、v1.4.0 公開後は上の `workflow` を残し、差分スキャンの `include` を次に置き換えられる。

```yaml
include:
  - remote: 'https://raw.githubusercontent.com/AI-Nest-corp/sekirei-action/v1.4.0/templates/scan.yml'
    integrity: 'sha256-Vg08OPcnrLAQ1BgAvNTrDZNcMstMBiVNNiMpb/s+/v0='
```

## 実行

- 同じプロジェクト内の通常の MR で `sekirei-diff` の Artifacts を確認する。フォーク、マージ結果パイプライン、マージトレインは対象外。
- フルスキャンは **Build → Pipelines → New pipeline** から実行し、`sekirei-full` の Artifacts を確認する。
- Linux x64 Runner と Node 24 を使う。社内イメージは `inputs.image` で指定する。npm、Sekirei API、CLI 配布先、AI API への通信が必要。レビュー対象コードは AI に送られる。
