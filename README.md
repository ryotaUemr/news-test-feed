# news-test-feed

フィードリーダー・フィード収集プログラムの動作確認に使う、テスト用の Atom フィードです。
A test Atom feed site for checking feed readers and feed collectors.

- **掲載している記事はすべて架空のダミーデータです。** 実在のニュース・団体・人物とは関係ありません。
  All articles are fictional dummy data and are not real news.
- 記事のタイトルは `[TEST]` で始まります。タイトルに含まれる `@everyone` やメンション風の記法・ID（`000…`）は、表示の無害化を確かめるためのダミーの文字列です。
- 公開先（GitHub Pages、`main` ブランチの `docs/`）: https://ryotauemr.github.io/news-test-feed/

## ファイル

| パス | 内容 |
| --- | --- |
| `docs/feed-a.xml`〜`docs/feed-d.xml` | Atom 1.0 のフィード |
| `docs/items/*.html` | 各記事のリンク先のダミーのページ |
| `docs/index.html` | 入口のページ |
| `tools/feedgen.mjs` | 生成・確認のスクリプト（Node.js 22 の標準ライブラリだけ） |
| `tools/items.json` | 記事の ID・リンク・公開日時の固定値 |

## 使い方

```sh
# 段階（U0〜U3）までのフィードと記事のページを生成する（記事の値は items.json に固定され、再計算しない）
node tools/feedgen.mjs build --stage U0 [--now 2026-12-14T12:00:00Z]

# 公開されたフィードを確かめる（200・XML の Content-Type・改訂の印・記事の一致。30 秒ごと、最大 15 分）
node tools/feedgen.mjs verify --base https://ryotauemr.github.io/news-test-feed --rev <build が出力した改訂の印>
```

`verify` は公開状態の簡易な構造の確認で、XML の完全な妥当性の検証ではありません。
