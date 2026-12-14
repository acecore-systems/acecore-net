# 旧Vectorize索引の置換・同期記録

種類: 記録
実施日: 2026-10-15
対象: Acecore公式サイトの旧OpenAI・BGE-M3索引

2026年7月から10月にかけて、旧検索索引の大量削除を回避して置換した経緯と検証結果を記録します。

## 目的

該当なし

## 対象と方法

該当なし

## 経過

該当なし

## 結果

2026-07-31の監査では、旧 `acecore-net-search-openai-1536-production` は164 vectors、公開corpusとの差分は42 upsert・35 delete（21.3%）でした。大量削除の安全gateに従い、旧indexに対する35件の直接deleteは実行せず、同じ1536次元・cosine設定の `acecore-net-search-openai-1536-production-v2` をreplacementとして作成しました。v2の全量同期、ID集合の完全一致、query canaryがProduction workflowで成功したことを確認して一時的にbindingを切り替え、旧indexを削除しました。2026-08-01に正規名indexを再作成・全量同期して通常同期とbindingを戻し、収束確認後にv2も削除しました。以後の復旧は、別のreplacement indexを新規作成して公開corpusを全量同期する手順とします。top-level／Previewはbindingを持たず `SEARCH_ENABLED=false`、Productionだけを `true` とします。Preview用indexは運用せず、接続・利用しません。

2026-08-14の公開corpusは341 vectorsで、正規名indexの330 vectorsに対して106 upsert・95 delete（28.8%）となり、20%の安全gateがmutation前に停止しました。既存indexへ大量deleteを適用せず、承認済みのreplacement `acecore-net-search-openai-1536-production-v3` を新規作成して341 vectorsを全量upsertしました。同期workflowでID集合の完全一致とquery canaryを確認してからProduction bindingをv3へ切り替え、正規名indexは330 vectorsのままロールバック用に保持します。同期workflowとscriptはv3だけをmutation許可対象に固定します。

2026-10-15の公開corpus `cdf2a67613f9e82bc54c` は345 vectorsで、BGE-M3 v1 indexの386 vectorsに対して132 upsert・173 delete（44.8%）となり、20%の安全gateがmutation前に停止しました。1024次元・cosineのreplacement `acecore-net-search-bge-m3-1024-production-v2` へ、公開build markerと一致する345 vectorsを全量同期しました。削除件数を0に固定し、mutation `00c7f6ab-b021-4605-a5f8-6c2f10e2a53c` の反映、ID集合の完全一致、query canaryの成功を確認しています。本番bindingの切替はこの検証後にレビュー済みPRのマージで行います。旧 `acecore-net-search-bge-m3-1024-production-v1` は386 vectorsのまま保持し、この復旧でmutation・削除しません。

## 判断

該当なし

## 残件

該当なし

## 参照

- [Vectorize検索・AI横断検索運用](../04_運用設計/02_Vectorize検索・AI横断検索運用.md)
