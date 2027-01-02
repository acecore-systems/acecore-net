# Meta 翻訳ジョブの運用

種類: 手順書
状態: 有効
確認日: 未確認

Metaの受付済み翻訳ジョブの照合・回収と、合成試験・復旧の手順をまとめます。

## 目的

main への対象 source 更新後は15分待って最新 source を照合し、新規翻訳を [共通の翻訳設定](../config/ai-models.generated.json) に従って Meta に投入する。Meta の合成 probe は Responses API の `muse-ember-1.1` / `max` を `background: true` と `store: true` で送信する。受付済みの Meta 翻訳は journal に保存されたモデルで照合する。モデル記録を持たない旧 journal は `muse-ember-1.0` として回収する。

## 前提

`translation/meta-journal` branch の `.translation-meta/journal.json` に要求hash、source識別子、送信状態、受理response ID、送信時モデルを保存する。原文、翻訳本文、APIキーは記録しない。GitHub contents APIの更新SHAで同時実行を調停し、POST前に `dispatching` を保存する。同じ翻訳要求はgroupをまたいで同じ送信状態とresponse IDを共有する。モデル更新後も既存の要求hashを引き継ぐ。POST応答が消失した場合はID不明として自動再送しない。受理IDはjournalと30日保持のActions artifactに記録する。受理直後のjournal書込失敗時はreceipt artifactから照合し、不明状態を確認してから復旧する。

GitHub Actionsの `META_TRANSLATION_API_KEY` と `GITHUB_TOKEN` のcontents writeが必要。APIキー自体はjournal、artifact、ログに保存しない。送信元のsourceが更新された結果は適用時のhash照合で破棄する。POST不明状態や失敗groupはjournalと該当run artifactを確認し、プロバイダー状態を照合してから手動復旧する。

## 手順

定期collectorは受理IDをGETして全件の終了を確認し、既存のsourceHash検査に合う結果だけを既存の翻訳PR経路へ渡す。PR作成または変更不要の処理済み記録が成功した後にjournalをprocessedにし、Meta側responseを削除する。同一responseを参照するすべてのgroupの処理完了後に削除を予約し、削除失敗時は同一要求を待機させて後続collectorで再試行する。unknownや未送信が残るgroupは適用しない。Metaの保存期限は未確認であり、受理後は早めに回収する。

Metaへの送信にはgroup IDとrequest hashだけをmetadataとして付ける。受理後のjournal書込が失敗してreceipt artifactにIDが残った場合、取得した `meta-translation-receipts.jsonl` を使い `node --experimental-strip-types scripts/reconcile-meta-translation.ts <receipt-file>` で復旧できる。GitHub repository/token/SHA と Meta key は安全な環境変数から与える。このコマンドはMetaにGETし、返却モデルとmetadataをjournalの受付モデル・group・request hashと照合してからIDを記録する。新しいPOSTは送らない。receiptもIDも存在しない `dispatching` は結果不明なので、自動再送せずprovider側と作業記録を確認する。

明示的な429のみ短いbackoffで最大3回まで再試行し、それでも429なら未送信に戻す。ネットワーク障害・5xxやID不明は送信済みの可能性を残す。

## 一部の翻訳が失敗した場合

ブログは記事ごとに受付を分ける。同じ翻訳ファイルを共有する固定文はまとめて処理する。準備や受付に失敗した場合も別の記事を処理し、失敗した組は Actions で報告する。回収時は原文の版、受付記録、応答の対応を照合し、適用する全言語をファイル書き込み前に検査する。

- 受付が不明なときは再送しない。上記の手順で受理記録を照合する。回収待ちの間に訳文だけを編集した場合も、既存の訳と応答を比較するまで保留する。
- 差分翻訳で検証に失敗した項目だけを親ごとに1回再依頼する。1回の回収で新しく依頼する再翻訳は1組までとし、受理済みなら保存済みの応答を照会する。再検証にも失敗した親には `manualReview: invalid_after_repair` を残す。次回以降も警告を出し、ほかの記事を先に回収する。
- 手動確認では、親と再翻訳の受付記録、原文と訳文の差分、警告を照合する。記録を消して再送したり、未確認の応答を処理済みにしたりしない。案内欄の既訳や言語別 URL が維持されていることも確認する。

## 検証

`npm run test:openai-translation` で、公開済み記事への連続した編集、受付と再翻訳の失敗、別記事の回収を検証する。外部の翻訳 API は呼び出さない。

### 合成 probe と復旧

既存の submit workflow を `workflow_dispatch` で `probe_only=true` にして実行すると、指定refの `github.sha` をcheckoutし、通常の翻訳投入・journal更新・PR作成を行わず、固定の合成文字列1件だけを同じ翻訳schemaで POST → GET → DELETE する。受理IDと状態は `meta-translation-probe-<run id>-<attempt>` artifactに保存する。GET失敗や未完了ではIDを残し、送信や削除を自動で繰り返さない。

## 切り戻し

該当なし

## 参照

### 2026年11月12日のsecurity-policy受付復旧

- [Meta security-policy翻訳受付の復旧記録](archive/02_Meta翻訳受付の復旧記録.md)
