# CMS保存・自動公開運用

種類: 手順書
状態: 有効
確認日: 2026-07-30

Acecore公式サイトのCMS認証、保存、自動公開、翻訳への引き継ぎをまとめます。

## 目的

### 構成

- GitHub repository: `acecore-systems/acecore-net`
- CMS: Sveltia CMS
- 編集者認証: AcecoreID / Cloudflare Access（[切替条件](../acecoreid-admin-migration.md)を満たしてから本番反映）
- repository actor: `acecore-net`専用GitHub App
- publication branch: `main`
- 保存API: 同一originの`/admin/api/github/*`と`/admin/api/graphql`
- 本番deploy: Cloudflare PagesのGitHub連携`main`

`publish_mode: editorial_workflow`は設定しません。Sveltia CMSでは現時点でEditorial Workflowが未実装であり、保存と公開の制御には同一origin proxyを使います。

## 前提

### CMS管理対象

- `src/content/blog/*.md`の日本語source記事（locale subdirectoryは対象外）
- `src/content/authors/*.json`
- `src/content/tags/*.json`
- `src/i18n/source/ja/campaigns/*.json`と`public/admin/config.yml`の`files`に列挙した日本語source JSON
- `public/uploads/**`の許可済み画像形式（AVIF / GIF / JPEG / PNG / WebP）

翻訳ファイル、workflow、設定、source codeなど上記以外はproxyが拒否します。1回の保存は最大100ファイル、追加データ合計25 MiBです。CMS管理下のテキストファイル1件あたり448 KiBを上限とし、追加・変更する内容と参照検証で読む現在の`main`の両方に適用します。GitHub GraphQLのBlob textを省略なしで同期検証するためです。

記事とキャンペーンはCMSから削除できます。著者、タグ、画像は、投影stateで参照整合性を同期検証したうえでも削除操作そのものを許可しません。参照検証と削除allowlistを独立させ、将来の設定変更や想定外requestでも保護が片方だけにならないようにします。

### 認証と権限

GitHub OAuthは編集者本人とrepositoryへのpush権限の確認にだけ使います。OAuth tokenをGitHub上の保存actorへ流用しません。

専用GitHub Appは次の最小権限にします。

- Owner: `acecore-systems`
- Repository access: Only select repositories / `acecore-net`
- Contents: Read and write
- Metadata: Read-only
- Webhook: 不要

Cloudflare Pagesのproduction環境だけに次をsecretまたはvariableとして設定します。

- `CMS_GITHUB_APP_CLIENT_ID`
- `CMS_GITHUB_APP_INSTALLATION_ID`
- `CMS_GITHUB_APP_PRIVATE_KEY`（GitHubからダウンロードしたRSA PEM。PKCS#1 / PKCS#8に対応）

preview環境にはこれらのwriter認証情報を設定しません。previewの`/admin/`はコードとCMS設定の表示確認用で、repository read/writeは503で停止します。コンテンツの保存と公開はproductionの`/admin/`からだけ行います。

AceServer、Cherry、Hatt、SystemsのAppやprivate keyは共用しません。

## 手順

### 保存経路

1. 編集者がAcecoreID経由でSveltia CMSへログインする。GitHub OAuthを二度実行しない。
2. Pages FunctionsがAccess署名とAcecoreID連携GitHub数値IDを確認し、専用Appで現在の`acecore-net`のcollaborator一覧を照会してpush権限を確認する。保存直前にも再確認する。
3. Pages Functionsが専用GitHub Appから`acecore-net`だけに使える短期installation tokenを発行する。
4. CMSのreadは、許可されたcontentとmediaのtree / blobだけを同一origin proxy経由で返す。
5. 保存時はrepository、branch `main`、変更path、ファイル数、合計サイズ、編集開始時のHEADに加え、JSON / Markdown schema、画像の実形式、危険なHTMLやURLを同期検証する。SVGとPDFはCMSから保存できない。
6. 新規記事ではCMSのhidden fieldがUUID `articleId`を付与し、`lastUpdated`には現在日時を初期入力して必須化する。既存記事のID変更と同一locale内の重複を拒否し、slug変更は旧pathの削除と同じ保存内でIDを引き継いだ場合だけrenameとして扱う。続けて`date`と`lastUpdated`が実在する暦日時で、指定された`lastUpdated`が`date`以降の場合だけ保存を続ける。既存の`lastUpdated`は削除・巻き戻しできず、本文、`lastUpdated`以外のfrontmatter、または同一保存内のslugが変わる場合は、以前より後の日時へ進める。削除と新規作成の対応関係が安全に判定できない同時保存は拒否する。API経由の新規記事だけは移行互換のため`lastUpdated`を省略できるが、既存記事の変更では必須とする。
7. expected HEADのtreeへ同一mutationの追加・変更・削除を投影する。日本語sourceと全翻訳記事の`author`、`tags`、ローカルの`image` / `uploadedImage` / gallery画像、および著者画像が、投影後の著者・タグ・画像に解決できる場合だけ保存を続ける。
8. 削除は記事とキャンペーンだけを許可する。著者、タグ、画像は投影stateの参照検証とは別の安全境界として、CMSから削除できない。
9. proxyが画像とコンテンツをexpected-HEAD付きの`cms: ...` 1 commitで`main`へ直接保存する。
10. 同時更新との競合は上書きせず409にする。GitHub応答が失われた場合も、request固有marker、親SHA、全変更path、各blob SHAが保存内容と完全一致した場合だけ成功として復旧する。
11. GitHubの`main` pushを受けてCloudflare Pagesがproduction deployする。
12. 日本語sourceが変わった場合は、mainへの同じpushから翻訳workflowが対象pathを検出する。

恒久的な`cms-content` branch、短命CMS branch、CMS PRは使いません。コード、CMS設定、schema、workflow、翻訳ファイルはproxyのallowlist外であり、従来どおりPRとCIを経由します。

### `main` protectionと導入順序

2026-07-28時点の`main`はclassic branch protectionで、strictな`Build and Format`、PR必須、admin enforcement、force push / deletion禁止です。repository rulesetは未作成です。

direct publishには、一般のコード変更に対する保護を維持しながら、専用GitHub AppだけがCMS proxy経由で`main`へcommitできるbypassが必要です。Appを作成・インストールし、Cloudflare Pagesのproduction環境だけへsecretを設定してから、現在のclassic protectionを同等ルールのrepository rulesetへ移し、このAppだけをbypass actorの`Always allow`にします。`For pull requests only`ではdirect commitできません。広いteamやuserへbypassを与えません。

外部設定が揃う前にdirect publish版を本番へ反映すると、CMS read/writeは503またはbranch protectionエラーになります。コードを先に本番へ出さないでください。

### 翻訳workflow

direct commitのsubjectは`cms: create|update|delete|upload ...`形式を維持します。通常PRとCMSの両方が自動翻訳の対象です。日本語ブログのMarkdownと、`src/i18n/source/ja/` の `common.json`・`blog.json`・`legacy-tags.json`・登録済みの `pages/*.json`・`campaigns/*.json` を検知します。画面実装に直書きした文言、新規ページの実装、`translation: false` の記事は別途対応します。`.github/workflows/submit-openai-translation-batch.yml`は日本語sourceの`main`更新を検出し、続けての修正をまとめるため15分待ってから、最新の`main`と一致する変更だけをMeta Model APIへ送信します。

専用GitHub App installation tokenによるpushはGitHub Actionsを起動します。`GITHUB_TOKEN`による保存へ置き換えると後続workflowが抑止されるため使用しません。

### 差分翻訳と失敗時の回収

ブログは記事ID・日付・更新日で対応する旧原稿を確認します。前回の翻訳が未統合なら同じパスの履歴を最大30件さかのぼります。タイトル、説明、空行で区切った段落や見出しの変更分を言語ごとにまとめて送信します。既訳の一致部分とコードフェンスはローカルで組み立てます。新規記事と既訳のない言語は全翻訳対象を送ります。旧原稿と既訳の段落構成が合わないときは自動更新を止め、対応関係を人手で確認します。

固定ページは日本語JSONの同一パスで値が変わった項目と訳がない項目を送信します。配列の順番が変わると移動した値も対象になります。削除や日付だけの変更など翻訳対象がない場合は、台帳の `batch_local_` から通常の回収・PR検証を通し、翻訳APIは呼びません。

新規翻訳は [Meta Responses API](https://dev.meta.ai/docs/api-reference/responses/schemas) で [Muse Ember 1.1](https://dev.meta.ai/docs/muse-ember) を使います。モデルは生成済み設定の `acecore-net.translation.background` を参照し、[推論量](https://dev.meta.ai/docs/reasoning)は `low`、`background` と `store` は有効です。言語・原稿ごとに個別のリクエストを出すため、OpenAI Batchの料金体系や処理時間は適用されません。`META_TRANSLATION_API_KEY` がない場合や受付状況が不明な場合は送信を止めます。OpenAIへの自動切替はありません。

回収時に原稿・既訳と送信時の版、応答ID、モデル、グループID、要求ハッシュを照合します。完了後の欠落・重複・保護値の不一致などは、成功項目を親の応答から保持して失敗項目だけを一度修復します。個別応答の失敗確定や解析不能時はその言語・原稿の変更項目が対象です。すべての検証が通るまで部分公開しません。修復応答は単独でPR化せず、親グループの処理完了時に修復グループも完了とし、処理済みの保存応答を削除します。

送信後に受付IDを記録できなかったときは、Actionsの `meta-translation-receipts.jsonl` と `translation/meta-journal` の記録を照合してください。`dispatching` は受付不明です。追加POSTや他社APIへの再送は行わず、確認済みの応答IDを使って復旧します。修復後にも不備がある場合は人手で確認します。既存OpenAI Batchの回収・修復と手動の合成プローブには従来のキーを使います。ワークフローのファイル名と翻訳ブランチ名は既存連携のため維持します。

翻訳記事は日本語sourceと同じslug・`articleId`を維持します。日本語sourceのslug変更はCMSで旧path削除と新path追加を1 commitで行い、翻訳結果を回収する際に全localeの旧path削除・新path追加・`articleId`維持を同じ翻訳PRへ反映します。source hashが現在の日本語sourceと異なる古い結果やPRは取り込みません。

翻訳回収時は変更・追加された翻訳ファイルだけをPrettierで整形してからcommitします。自動マージ対象は専用Translation Botが同一repositoryの`translation/openai/` branchと所定タイトルを使って作成し、1件以上の有効なsource markerを持つ翻訳PRだけです。変更pathも8ロケールの翻訳Markdownと翻訳JSONだけに限定します。`Translation PR Build`の成功とsource hashを再確認し、behindなら検証したHEAD SHAと専用GitHub App tokenを使ってupdate branch APIで`main`を取り込み、後続CIを起動します。追従後にDraftを解除します。検証済みのHEADがGitHubでマージ可能なら、そのSHAを指定してsquash mergeします。必須チェックの完了前はAuto-mergeを予約し、GitHubが `Build and Format` とbranch protectionに従って統合します。`main`更新時にも未完了の翻訳PRを再評価します。repository設定ではAuto-mergeとhead branchの自動削除を有効にしておきます。

## 検証

`npm run validate:content`は、`main`、same-origin proxy、OAuth editor検証、専用GitHub App、expected-HEAD direct commit、`cms: ...` subject、CMS公開path、管理画面案内に加え、記事`articleId`のUUID・locale内一意性・同一slugの日本語sourceが存在する場合のlocale間一致を確認します。CMS direct commit直後は後続翻訳PRが完了するまで旧slugの翻訳記事やsource削除後の翻訳記事が一時的に残るため、その中間stateは許容します。既存記事の更新日はCMS proxyが保存前に検証し、Pull Requestと`main` pushでは`npm run validate:blog-freshness`も`articleId`の不変性と変更記事の更新日漏れを補完検証します。

```powershell
npm run test:cms
npm run test:blog-freshness
npm run test:site-config
npm run typecheck:functions
npm run format:check
npm run validate:content
npm run build
git diff --check
```

本番完了前に、正当な記事更新の実CMS保存で`articleId`が維持され、`lastUpdated`未更新の変更が拒否されること、更新日を進めた保存では`main`へ1 commitだけ作成され、翻訳workflowとCloudflare Pagesの`github:push` production deployが成功することを確認します。

## 切り戻し

該当なし

## 参照

### 旧版の表紙

最終確認日: 2026-07-30
