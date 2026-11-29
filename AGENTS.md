# Repository Guidelines

このリポジトリは Acecore 公式サイトの Astro 静的サイトです。AI エージェントや自動化ツールは、変更前にこのファイルを確認してください。

## 基本方針

- UI・ロゴ・配色の変更前に [承認済みブランドカラー基準](docs/03_詳細設計/07_ブランドカラーと球状グラデーション.md) と同書の承認見本を確認する。旧色表・途中案よりこの基準を優先し、全ページ・共有UIへ一貫して適用する。
- ユーザー指示、issue/PR 本文、チェックリストを受け入れ条件として扱い、このファイルより具体的な現在の指示を優先する。
- GitHub 上のユーザー向け文章（issue、pull request、コメント、レビュー返信、作業報告）は、明示がない限り日本語で書く。
- 既存の Astro、TypeScript、UnoCSS、CMS、多言語の構成に合わせ、差分は目的に必要な範囲に絞る。
- 関連のない整形、リファクタリング、生成物更新を混ぜない。
- 既存の未コミット変更や別 branch の作業を戻さない。
- 失敗した検証、未実施の確認、外部要因による制約は隠さず報告する。

## Issue 対応

- Issue URL だけを渡された場合でも、issue 本文、コメント、チェックリストを確認して受け入れ条件として扱う。
- Issue template は `不具合` と `タスク` を基本にし、概要、完了条件、関連情報だけで着手判断できる簡潔な入力にする。
- 新しい issue template を追加する前に、既存の `タスク` で表現できないか確認する。
- 実装前に既存の構成、同種コンポーネント、翻訳データ、CMS 設定、関連コンテンツを確認し、既存パターンに合わせる。
- 要件が曖昧でも、リポジトリ内の文脈から安全に判断できる場合は作業を進める。判断が危険な場合だけ質問する。
- Issue 対応 PR では、PR 本文の「関連 Issue」に `Closes #番号` または該当 issue への参照を残す。

## 企業記事の執筆

`src/content/blog/` の新規記事・改訂では、[企業記事の執筆・参考リンク・公開方針](docs/04_運用設計/03_企業記事の執筆・参考リンク・公開方針.md)を読む。検索する人の目的が分かるタイトルと導入、目的別の案内、関連する参考URLをSEO改善の標準施策として扱う。企業のお知らせは事実と時点を保ち、技術解説やMinecraft記事の本文を複製しない。変更した本文とメタデータは8言語にも反映する。

## CMS と多言語

- 日本語の固定ページ文言は `src/i18n/source/ja/**/*.json` を正とする。
- 翻訳ファイルは `src/i18n/translations/{locale}.json` に集約されている。日本語 source のキー構造と翻訳側のキー構造を揃える。
- サイト文言を CMS から編集可能にする場合は `public/admin/config.yml` も更新し、対応する JSON key とフィールド名を揃える。
- CMS の日時、キャンペーン、告知、募集枠など期間制御が必要な情報は、表示開始と表示終了を CMS から扱える設計にする。
- CMSログインは社内Samba ADのユーザー名・パスワードとし、Pages Functionsがサービスバインディング `CMS_AUTH`（Worker `acecore-net-cms-ad-auth`、Workers VPC経由のLDAP）でADに認証する。編集できるのはADグループ `GP-ACO-ADMIN`（入れ子所属を含む）の所属者だけ。セッションはHMAC署名の `__Host-` cookie（8時間、`CMS_SESSION_SECRET`）とし、ブラウザのGitHub bearer tokenを受け付けない。GitHubアカウントやメール一致で代替しない。コミットのactorは専用GitHub Appのままで、本文に `CMS-Editor: <ADユーザー名>` を残す。Cloudflare Access / AcecoreIDは使わない。本番切替は[切替手順](docs/cms-ad-login.md)を満たすまで行わない。
- CMS のrepository read/write actorは `acecore-net` だけにインストールした専用GitHub Appとし、OAuth tokenを保存actorへ流用しない。App権限はContentsのRead and write、MetadataのRead-onlyだけにする。
- CMS のpublication branchは `main` にし、同一originのREST / GraphQL proxyが署名済みADセッションの編集者、書き込みpath、件数、容量、最新HEADを検証して、CMS管理対象だけをexpected-HEAD付きの1 commitで直接保存する。
- CMS保存前に、現在の`main` treeへ同一mutationの追加・変更・削除を投影し、全言語記事の著者、タグ、ローカル画像参照が投影後にも存在することを同期検証する。
- ブログ記事の`articleId`はCMSが新規作成時に付与する不変UUIDとし、CMS UIではhiddenにする。同一記事の全localeで同じ値を維持し、slug変更では旧pathの削除と同じ保存内で`articleId`を引き継ぐ。
- CMSでは`date`と`lastUpdated`の暦日時と前後関係を保存前に検証する。既存の`lastUpdated`は削除・巻き戻しできず、本文、`lastUpdated`以外のfrontmatter、または同一保存内のslugを変更する場合は以前より後へ進める。新規記事はCMSが`articleId`を自動付与し、`lastUpdated`は省略できる。
- CMS管理下のテキストファイルは1件448 KiB以下とし、追加・変更する内容と参照検証で読む現在の`main`の両方に同じ上限を適用する。
- CMSから削除できるのは日本語sourceの記事とキャンペーンだけとする。参照検証とは別の安全境界として、著者、タグ、画像はUIとproxyの両方で削除を禁止する。
- Sveltia CMSではEditorial Workflowが未実装のため、`publish_mode: editorial_workflow` の設定には依存しない。
- Cherry / HattとはGitHub App、private key、編集者認証を共用しない。サイトごとにactorとsecretを分離する。
- `cms-content` のような恒久的な CMS 投稿受け皿 branch は使わない。
- CMS direct commitは `cms: ...` subjectを維持し、`main` pushを受ける翻訳PR taskの検出対象にする。
- コード、CMS設定、schema、workflow、翻訳ファイルの変更はCMS経路へ通さず、branchとPRを作成してCIを通す。
- 翻訳作業だけを依頼された場合は、日本語 source を勝手に変更しない。placeholder、URL、コード風 token、製品名は壊さない。
- ブログやニュースを増やす場合は、タグ、関連記事、内部リンク、CTA、Pagefind への影響を確認する。

## 検証

- サイト出力に影響する変更では原則 `npm run build` を実行する。
- Markdown、JSON、YAML、Astro、TypeScript を変更した場合は、対象ファイルに対して Prettier check を行う。
- CMS/content/schema/route/link に関わる変更では `npm run validate:content` を実行する。
- コミット前に `git diff --check` を実行する。
- UI 変更では可能な限りブラウザでデスクトップとモバイルを確認する。ブラウザや Playwright が使えない場合は理由と代替確認を PR に記載する。
- ドキュメント、GitHub テンプレート、エージェント指示だけの変更では、`npm run build` は不要。対象ファイルの format check と `git diff --check` を行う。

## PR 作成

- PR タイトルと本文は日本語で書き、`.github/pull_request_template.md` に沿って関連 Issue、概要、確認、補足を簡潔に書く。
- PR は draft で作成してよい。ユーザーが ready を求めた場合、または自動化タスクが ready for review を明示している場合だけ ready にする。
- 実行したコマンドは省略せず書く。実行していない検証は「未実施」と明記する。

## 共通SEO・執筆ガイドの参照

新規記事・改訂の共通方針は、[共通執筆ガイド](https://github.com/acecore-systems/seo-content-ops/blob/main/docs/01-writing-guide.md) と [このサイトの補足](https://github.com/acecore-systems/seo-content-ops/blob/main/docs/sites/acecore-net.md) を確認する。

実装、コンテンツschema、翻訳、検証、CMS、公開手順は、このrepoの最新のguidanceとローカルガイドを正本とする。共通ガイドの参照だけで、変更・翻訳・公開の権限や経路を追加しない。

参照先は非公開repoのため、閲覧権限がない場合や取得できない場合は、読めなかった資料を明記し、このrepoの既存ガイドに従う。読者向けの公開参考資料を非公開のガイドリンクへ置き換えない。

## ロゴ・カラー先行導入

UI・ロゴの変更前に [ブランドカラーガイド](docs/brand-color-guidelines.md) を読む。ロゴ・カラーはmainに先行反映済み。全面刷新Draftではその変更を維持して最新mainと統合し、承認済みの刷新構成を保持する。

## 週次SEOの日本語限定化

2026年10月24日の利用者決定により、週次SEOは日本語正本の改訂・AI校閲・Draft PRまでとする。統合後の8言語反映は既存のmain更新検知とOpenAI Batchへ引き継ぐ。翻訳本文・翻訳済みhashを日本語改訂だけで変更しない。
