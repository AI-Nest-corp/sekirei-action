# GitHub Actions で Sekirei を使う

1. **Settings → Secrets and variables → Actions** に `SEKIREI_API_KEY` と `ANTHROPIC_API_KEY` を登録する。
2. 以下を `.github/workflows/sekirei.yml` に保存する。
3. 同じリポジトリ内で PR を作り、コメントと Actions の Summary・Artifacts を確認する。

```yaml
name: Sekirei
on: pull_request
permissions:
  contents: read
  pull-requests: write
jobs:
  review:
    if: github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          ref: ${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
          persist-credentials: false
      - uses: AI-Nest-corp/sekirei-action@be4f783c6147cad848aef340b51e00ccb0f608c0
        with:
          api-key: ${{ secrets.SEKIREI_API_KEY }}
          scan-type: diff
          agent: claude
          ai-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
```

手動のフルスキャンは `on: workflow_dispatch`、`scan-type: full` に変更し、`if` と `ref` を削除する。
