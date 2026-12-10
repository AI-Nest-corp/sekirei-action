# Sekirei Action

現在の例は開発環境向けです。`api-url`とAPIキーは同じ環境のものを指定してください。Action `v1.1.0`はスキル`0.1.0`を固定して使い、Actionのtagを変えるまでスキルは切り替わりません。

## 使い方

リポジトリのSecretsに`SEKIREI_API_KEY`と`ANTHROPIC_API_KEY`を登録し、`.github/workflows/security-review.yml`に以下を追加します。

```yaml
name: Security review

on:
  pull_request:

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    if: github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
          persist-credentials: false
      - uses: AI-Nest-corp/sekirei-action@v1.1.0
        with:
          api-url: https://dev-api.sekirei.ai
          api-key: ${{ secrets.SEKIREI_API_KEY }}
          scan-type: diff
          agent: claude
          ai-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
```

PRの差分をレビューし、結果をPRコメントとActionsのSummaryに表示します。実行成果物には Markdown の `report.md`、実行診断の `report.json`、生成できた場合は最終結果の `result.json` が含まれます。

## フルスキャン

`.github/workflows/security-review-full.yml`に以下を追加し、Actions画面から手動実行します。

```yaml
name: Full Scan

on:
  workflow_dispatch:

permissions:
  contents: read

jobs:
  review:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: AI-Nest-corp/sekirei-action@v1.1.0
        with:
          api-url: https://dev-api.sekirei.ai
          api-key: ${{ secrets.SEKIREI_API_KEY }}
          scan-type: full
          agent: claude
          ai-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
```

結果はActionsのSummaryで確認できます。
