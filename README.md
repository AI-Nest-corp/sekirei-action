# Sekirei Action

- [GitHub Actions の導入](docs/github/README.md)
- [GitLab CI/CD の導入](docs/gitlab/README.md)

Linux x64 で Claude または Codex を使用する。差分スキャンは Sekirei CLI 0.7.1、フルスキャンは 0.5.0 を使う。

## 開発と配布

Node.js 24 で `npm ci --ignore-scripts`、`npm run check` を実行する。ビルド時に `dist/main.cjs` と [GitLab コンポーネント](templates/scan.yml) のバージョン・SHA-256 を更新する。

`npm run package:gitlab` で `build/sekirei-gitlab.zip` を作成し、`src/api/client.ts` の `ACTION_VERSION` と同じタグの [GitHub Release](https://github.com/AI-Nest-corp/sekirei-action/releases) に添付する。
