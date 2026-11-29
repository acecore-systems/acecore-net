# Acecore CMSのADログイン

状態: 実装済み、本番未切替。下記「本番切替手順」と「受け入れ確認」をすべて満たすまで、`/admin/` の認証は Cloudflare Access / AcecoreID のまま変えない。

## 方式

- 編集者は社内Samba ADのユーザー名とパスワードで `/admin/` にログインする。
- 経路: ブラウザ → Pages Functions（`/admin/api/login`、`/admin/api/logout`、セッション検証） → サービスバインディング `CMS_AUTH` → Worker `acecore-net-cms-ad-auth` → Workers VPC / Mesh → Samba AD。
- Worker は公開ルートを持たず、Pages のサービスバインディングからだけ呼ばれる。
- 編集できるのは AD グループ `GP-ACO-ADMIN` の所属者だけ（入れ子所属を含む）。
- GitHub への保存は従来どおり専用 GitHub App がサーバー側で行う。GitHub アカウントやメールの一致では代替しない。ブラウザの GitHub bearer token は受け付けない。
- Sveltia CMS の `auth_methods: [pat]` はサインイン画面を飛ばすための内部 bootstrap で、固定 sentinel（トークン `acecore-ad-session`）だけを渡す。サーバーは Authorization を認証根拠にしない。

## AD の判定手順

Worker `acecore-net-cms-ad-auth` が次の順で判定する。

1. ユーザー名（`^[A-Za-z0-9._-]{1,64}$`）とパスワード（1〜256 文字）を検査する。不正な値は AD に問い合わせない。
2. `LDAP_UPN_SUFFIX` を付けた UPN で simple bind する。
3. WhoAmI で bind の認証主体を確認し、その利用者を読む。
4. 無効アカウント（ACCOUNTDISABLE）は拒否する。
5. `GP-ACO-ADMIN` の DN を sAMAccountName から本人の bind で解決する。0 件・複数件は拒否する。
6. 入れ子所属を含めて所属を判定する（`1.2.840.113556.1.4.1941`）。所属しなければ拒否する。

## 応答とレート制限

- ログイン API の失敗応答: 400 `CMS_LOGIN_BAD_REQUEST`、401 `CMS_LOGIN_INVALID`（利用者名またはパスワード誤り）、403 `CMS_LOGIN_FORBIDDEN`（編集権限なし）、429 `CMS_LOGIN_RATE_LIMITED`（`Retry-After: 60`）、503 `CMS_LOGIN_UNAVAILABLE`（ディレクトリ接続不可）または `CMS_SESSION_NOT_CONFIGURED`。
- レート制限は Workers Rate Limiting で行う。利用者名は 5 回/分（binding `LOGIN_USER_LIMIT`、namespace_id 52101）、接続元 IP は 20 回/分（binding `LOGIN_IP_LIMIT`、namespace_id 52102）。制限器が応答しない場合はログインを通さない。

## セッション

- Cookie `__Host-acecore-cms-session` は HttpOnly・Secure・SameSite=Strict、有効 8 時間。JavaScript からは読めない。
- 値は HMAC 署名で、秘密は Pages の secret `CMS_SESSION_SECRET`（32 バイト以上）。未設定の場合は 503 `CMS_SESSION_NOT_CONFIGURED` を返す。
- 編集権限はログイン時に AD で判定する。以後の保存では Cookie の署名と期限だけを確認し、AD への再照会はしない。`GP-ACO-ADMIN` から外された利用者の既存セッションは、期限（最長 8 時間）まで有効のまま残る。
- 未ログイン・期限切れは `GET /admin/api/github/user` が 401 `CMS_AUTH_LOGIN_REQUIRED` を返す。
- ログアウトは `POST /admin/api/logout` で、Cookie を失効させて `/admin/` へ戻す。

## cms-ai 連携（AI パネル）

- `/admin/api/ai/*` は Pages Functions で CMS セッションを検証してから、サービスバインディング `CMS_AI` で cms-ai Worker へ転送する。
- 転送時は `Cookie` を削除し、代わりに署名ヘッダー `X-Acecore-Cms-Editor-Assertion` を付ける。クライアントが送った同名のヘッダーは置き換える。
- 署名は `functions/admin/api/_cms-ai-assertion.ts` が作る。ヘッダーの仕様（payload、TTL 60 秒、検証）は cms-ai の `docs/ad-editor-assertion.md` を正とする。
- 秘密は Pages の secret `CMS_AI_EDITOR_ASSERTION_SECRET` と、cms-ai の secret `CMS_AI_EDITOR_ASSERTION_SECRET_ACECORE_NET` で同じ値を使う（32 バイト以上）。どちらかが未設定の場合、Pages は 503 `CMS_AI_ASSERTION_NOT_CONFIGURED` を返し、cms-ai は 503 を返す。値は repository・ログ・チャットへ書かない。
- AD 編集者は一律に role `editor` として扱う。会話の所有者（`requested_by`）は `<ADユーザー名（小文字）>@<AD の UPN サフィックス>` になる。
- Access 時代の会話は所有者のメールが異なるため、この方式では引き継がれない。利用者へ案内する。
- 署名は要求ごとに作り、60 秒で失効する。

## 監査

- 保存は専用 GitHub App（`acecore-net` だけにインストール、Contents: Read and write、Metadata: Read-only）が行う。OAuth token は保存 actor に使わない。
- コミットの subject は従来どおり `cms: ...` を維持する。
- コミット本文に `CMS-Editor: <ADユーザー名>` の trailer を付け、操作した編集者を残す。

## AD の設定値

実際の値はリポジトリ外で管理する。リポジトリ・ログ・チャットには値を書かない。

| 名前                | 設定方法                | 内容                                                                            |
| ------------------- | ----------------------- | ------------------------------------------------------------------------------- |
| `LDAP_HOST`         | secret                  | Samba AD DC の接続先（ホスト）。                                                |
| `LDAP_BASE_DN`      | secret                  | 利用者とグループを検索する基底 DN。                                             |
| `LDAP_UPN_SUFFIX`   | secret                  | simple bind で使う UPN の接尾辞。利用者名（sAMAccountName）に付けて bind する。 |
| `LDAP_PORT`         | var（`wrangler.jsonc`） | 接続ポート。未設定時は 389。                                                    |
| `LDAP_EDITOR_GROUP` | var（`wrangler.jsonc`） | 編集権限を判定する AD グループ名。ログイン画面に表示するため var のままとする。 |

- secret は `npx wrangler secret put <NAME> --config workers/cms-ad-auth/wrangler.jsonc` で設定し、値は対話入力で渡す。
- `wrangler.jsonc` の `secrets.required` に 3 つの名前を宣言している。型（`npm run types:cms-ad-auth`）はこの宣言から生成する。
- secret が未設定または空の場合、Worker は AD に接続せず 503（`CMS_LOGIN_UNAVAILABLE`）を返す。
- simple bind は平文の LDAP だが、LDAP 区間は Mesh で暗号化される前提とする。

## 本番切替手順

本番切替は未実施。次の順序で行い、途中の確認が通らない場合は次へ進まない。

1. 配信前（または配信と同時）に、Worker `acecore-net-cms-ad-auth` の secret `LDAP_HOST`・`LDAP_BASE_DN`・`LDAP_UPN_SUFFIX` を `npx wrangler secret put <NAME> --config workers/cms-ad-auth/wrangler.jsonc` で設定する（値はリポジトリ外で管理する）。そのうえで Worker を配信する（`npm run deploy:cms-ad-auth`）。配信には Connectivity Directory Admin と Bind の両方の権限を持つ API トークンが必要（acecore-crm での実測）。配信前に、`ratelimits` の namespace_id（52101・52102）がアカウント内で衝突しないことを確認する。
2. Pages の production に secret `CMS_SESSION_SECRET`（32 バイト以上のランダム値）を設定する。
3. 「cms-ai 連携」の (a) を行う（cms-ai に secret を設定し、cms-ai を配信する）。続けて (b) を行う（Pages の production に secret `CMS_AI_EDITOR_ASSERTION_SECRET` を設定し、Pages を配信する）。(a) より前に Pages を配信しない。Pages 配信後、`CMS_AUTH` サービスバインディングが Worker `acecore-net-cms-ad-auth` を指していることを確認する。
4. `/admin/` で AD ログインと保存を確認する。編集権限のないユーザーと無効アカウントが拒否されること、保存したコミット本文に `CMS-Editor:` が入ることを確認する。
5. 「cms-ai 連携」の (c)〜(e) を次の順序で行う。途中の確認が通らない場合は次へ進まない。
   - (c) `/admin/` の AI パネルを、受け入れ確認の AI 項目で確認する。
   - (d) 上記 4 と (c) が通ってから Cloudflare Access アプリを外す。先に外すと `/admin/` の静的画面と API が一時的に保護されないため、順序は「配信 → 確認 → Access 解除」とする。
   - (e) cms-ai リポジトリの `wrangler.jsonc` にある `CMS_AI_SITE_AUDIENCES` から `acecore-net` の audience を外し、cms-ai を再配信する。この変更は cms-ai リポジトリの別 PR で行う。

## 受け入れ確認

- [ ] Worker に `LDAP_HOST`・`LDAP_BASE_DN`・`LDAP_UPN_SUFFIX` が secret として設定され（`npx wrangler secret list --config workers/cms-ad-auth/wrangler.jsonc` で名前を確認）、同名の平文 var が残っていない（ダッシュボードで型が Secret であることを確認）。
- [ ] Pages から `CMS_AUTH` 経由で Worker に到達し、ログイン画面からログインできる。
- [ ] `GP-ACO-ADMIN` に所属する（入れ子所属を含む）利用者がログインでき、`/admin/` で保存できる。
- [ ] 編集権限のない利用者は 403 `CMS_LOGIN_FORBIDDEN` で拒否される。
- [ ] 無効アカウントと誤ったパスワードは拒否される（誤りは 401 `CMS_LOGIN_INVALID`）。
- [ ] 利用者名 5 回/分、接続元 IP 20 回/分の超過で 429 と `Retry-After: 60` が返る。
- [ ] `CMS_SESSION_SECRET` 未設定時に 503 `CMS_SESSION_NOT_CONFIGURED` となる。
- [ ] ログアウト後は `GET /admin/api/github/user` が 401 を返す。8 時間経過後も再ログインが求められる。
- [ ] 保存したコミットの subject が `cms: ...`、actor が専用 GitHub App、本文に `CMS-Editor: <ADユーザー名>` がある。
- [ ] Access 解除後、Access なしで `/admin/` のログイン画面が表示され、`/admin/api/*` が保護されている。
- [ ] AD ログイン後に AI パネルを開くと、会話一覧が表示され、role が `editor` と表示される。
- [ ] AI パネルから送信した依頼が cms-ai の job として進み、結果（回答、または確認用 Pull Request）が AI パネルに表示される。自動マージされない。
- [ ] 保存された会話の所有者が `<ADユーザー名（小文字）>@<AD の UPN サフィックス>` になっている。
- [ ] CMS にログインしていない状態で AI パネルを開くと、CMS へのログインを促すメッセージと `/admin/` へのリンクが表示される。
- [ ] `CMS_AI_EDITOR_ASSERTION_SECRET` を外した状態（または cms-ai 側と値を違えた状態）で、AI パネルがログイン導線を出さずにエラーを表示する。確認後は元の値に戻す。
- [ ] (e) の後も AI パネルが動き、cms-ai の `CMS_AI_SITE_AUDIENCES` に `acecore-net` が残っていないことを確認する。

## 残件

- AI パネルの認証案内は CMS ログインの導線へ更新済み。本番での AI パネルの確認（受け入れ確認の AI 項目）は未実施。
- Access 時代の AI 会話は所有者のメールが変わるため引き継がれない。利用者への案内文を用意する。
- 権限取消の反映は既存セッションの期限（最長 8 時間）まで遅れる。切替前に、この遅れを許容するか、取消時にセッションを失効させる手順を用意するか決める。

ローカルテストの成功は本番移行の完了ではない。本番切替は未実施であり、本番切替手順と受け入れ確認が完了するまで切替済みとみなさない。
