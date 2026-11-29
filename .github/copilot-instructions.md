このリポジトリは Acecore 公式サイトの Astro 静的サイトで、Cloudflare Pages にデプロイされています。

変更前に `AGENTS.md` を確認してください。要点は次の通りです。

- GitHub 上のユーザー向け文章は、明示がない限り日本語で書く。
- PR タイトルと本文は日本語にし、関連 Issue、概要、確認、補足を簡潔に書く。
- Issue URL が渡された場合は、本文とチェックリストを受け入れ条件として扱う。
- Issue template は `不具合` と `タスク` を基本にし、必要以上に入力項目を増やさない。
- 多言語対応では日本語ソースを正とし、CMS と翻訳構成を崩さない。
- CMSログインは社内Samba ADのユーザー名・パスワードとし、Pages Functionsがサービスバインディング `CMS_AUTH`（Worker `acecore-net-cms-ad-auth`）でADに認証する。編集できるのはADグループ `GP-ACO-ADMIN`（入れ子所属を含む）の所属者だけで、セッションはHMAC署名の `__Host-` cookieとする。read/writeはサイト専用GitHub Appだけを使用し、same-origin、path、件数、容量、expected HEAD、content-only制約を維持する。コード・設定・schema・workflow・翻訳ファイルはPRとCIを経由する。
- CMS保存前に、現在の`main` treeへ同一mutationを投影し、全言語記事の著者、タグ、ローカル画像参照が投影後にも存在することを同期検証する。著者、タグ、画像の削除禁止は、参照検証とは別の安全境界として維持する。
- ブログ記事の`articleId`はCMSが新規作成時に付与する不変UUIDとし、CMS UIではhiddenにする。同一記事の全localeで同じ値を維持し、slug変更では旧pathの削除と同じ保存内で`articleId`を引き継ぐ。
- CMSでは`date`と`lastUpdated`の暦日時と前後関係を保存前に検証する。既存の`lastUpdated`は削除・巻き戻しできず、本文、`lastUpdated`以外のfrontmatter、または同一保存内のslugを変更する場合は以前より後へ進める。新規記事はCMSが`articleId`を自動付与し、`lastUpdated`は省略できる。
- CMS管理下のテキストファイルは1件448 KiB以下とし、追加・変更する内容と参照検証で読む現在の`main`の両方に同じ上限を適用する。
- 差分は目的に必要な範囲に絞り、既存の Astro、TypeScript、UnoCSS 構成を尊重する。
- サイト出力に影響する変更では `npm run build` を実行する。docs/template のみなら対象ファイルの format check と `git diff --check` を行う。
