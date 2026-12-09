# Meta 翻訳ジョブの運用

main への対象 source 更新後は15分待って最新 source を照合し、新規翻訳を [共通の Batch 設定](../config/ai-models.generated.json) に従って OpenAI に投入する。Meta の合成 probe は Responses API の `muse-ember-1.1` / `medium` を `background: true` と `store: true` で送信する。受付済みの Meta 翻訳は journal に保存されたモデルで照合する。モデル記録を持たない旧 journal は `muse-ember-1.0` として回収する。

`translation/meta-journal` branch の `.translation-meta/journal.json` に要求hash、source識別子、送信状態、受理response ID、送信時モデルを保存する。原文、翻訳本文、APIキーは記録しない。GitHub contents APIの更新SHAで同時実行を調停し、POST前に `dispatching` を保存する。同じ翻訳要求はgroupをまたいで同じ送信状態とresponse IDを共有する。モデル更新後も既存の要求hashを引き継ぐ。POST応答が消失した場合はID不明として自動再送しない。受理IDはjournalと30日保持のActions artifactに記録する。受理直後のjournal書込失敗時はreceipt artifactから照合し、不明状態を確認してから復旧する。

定期collectorは受理IDをGETして全件の終了を確認し、既存のsourceHash検査に合う結果だけを既存の翻訳PR経路へ渡す。PR作成または変更不要の処理済み記録が成功した後にjournalをprocessedにし、Meta側responseを削除する。同一responseを参照するすべてのgroupの処理完了後に削除を予約し、削除失敗時は同一要求を待機させて後続collectorで再試行する。unknownや未送信が残るgroupは適用しない。Metaの保存期限は未確認であり、受理後は早めに回収する。

GitHub Actionsの `META_TRANSLATION_API_KEY` と `GITHUB_TOKEN` のcontents writeが必要。APIキー自体はjournal、artifact、ログに保存しない。送信元のsourceが更新された結果は適用時のhash照合で破棄する。POST不明状態や失敗groupはjournalと該当run artifactを確認し、プロバイダー状態を照合してから手動復旧する。

## 合成 probe と復旧

既存の submit workflow を `workflow_dispatch` で `probe_only=true` にして実行すると、指定refの `github.sha` をcheckoutし、通常の翻訳投入・journal更新・PR作成を行わず、固定の合成文字列1件だけを同じ翻訳schemaで POST → GET → DELETE する。受理IDと状態は `meta-translation-probe-<run id>-<attempt>` artifactに保存する。GET失敗や未完了ではIDを残し、送信や削除を自動で繰り返さない。

Metaへの送信にはgroup IDとrequest hashだけをmetadataとして付ける。受理後のjournal書込が失敗してreceipt artifactにIDが残った場合、取得した `meta-translation-receipts.jsonl` を使い `node --experimental-strip-types scripts/reconcile-meta-translation.ts <receipt-file>` で復旧できる。GitHub repository/token/SHA と Meta key は安全な環境変数から与える。このコマンドはMetaにGETし、返却モデルとmetadataをjournalの受付モデル・group・request hashと照合してからIDを記録する。新しいPOSTは送らない。receiptもIDも存在しない `dispatching` は結果不明なので、自動再送せずprovider側と作業記録を確認する。

明示的な429のみ短いbackoffで最大3回まで再試行し、それでも429なら未送信に戻す。ネットワーク障害・5xxやID不明は送信済みの可能性を残す。providerのgroup内失敗分は旧Batchと同様に適用対象から除外し、正常な結果のみsourceHashを確認する。

## 2026年11月12日のsecurity-policy受付復旧

`meta-b01257981f8143b2013652711f0567bd` は、英語1件の受理後にjournal保存が失敗し、残り7言語が未送信のまま停止した。PR #337（`a12f6846eac8f243ea6848d07ebc1075a69e4800`）で同じ日本語sourceと8言語の `pages.securityPolicy` がすでに統合されているため、追加翻訳を送信せず、この統合内容を根拠として終了させる。

専用の `Recover accepted Meta security policy translation` workflowは、自身のYAMLを変更するmain push、またはmain上での手動実行だけで動く。元のrun `43138470203` のreceipt artifactを固定指定で取得する。現在のmainをcheckoutし、PR #337のcommitが祖先であること、日本語sourceのhashが受理要求と同じであること、正しいtargetPathにある8言語の全キー・本文が統合済みcommitと一致することを検証する。検証中にmainが進んだ場合や、他言語にも未確定送信が見つかった場合は停止する。

処理は既存の英語responseへのGETでmetadataを照合し、受理IDを復旧する。providerが終了状態であれば、未送信7件を `superseded` に変更し、PR番号・統合commit・検証commit・sourceHash・8言語のtarget hash・受理済みresponseの終了状態をjournalへ残す。その後、このgroupのresponseだけを既存の共有参照検査に通してDELETEする。日本語sourceや翻訳本文は変更せず、新しいprovider POSTも送らない。

再実行時は同じ完了記録を確認し、必要な削除だけを再試行する。providerがまだ処理中なら受理IDの復旧だけを行い、7件は未送信のまま保持する。mainが進んだ場合やproviderが未完了の場合は、状態を確認後に失敗jobを再実行できる。根拠の不一致・receipt不一致・GET失敗では未確定要求を送信前状態へ戻さない。

journalの読取りはbranch名ではなくcommit SHAを指定する。保存APIが返したcommitを保持し、branch参照の反映が遅れても自分の保存より古い内容へ戻らない。並行更新は祖先関係とcontents SHAで照合し、履歴が分岐した場合は停止する。
