# poit アーキテクチャ概要

md/html/txt を共有するアプリ。`apps/`, `cli/`, `infra/` の3つが1つのサービスとして連携して動く、モノレポ構成。このファイルは、変更時にモノレポ横断のバグ(ある場所の変更が別の場所の前提を壊す)を見つけるための共有コンテキスト。

## コンポーネントと責務

- **apps/app** — Cloudflare Worker。`poit.rowicy.com` で以下を兼ねる:
  - 静的SPA配信 (`public/` 配下 = `frontend/`をVite buildした出力、Workers Assetsバインディング)
  - JSON API (`/api/v1/*`, `src/index.ts`)
  - 本文(content)はR2、メタデータ(visibility/persist/mime/owner/title/excerpt等)はWorkers KVに保存 (`src/store.ts`)
  - Cloudflare AccessのJWT検証は自前実装 (`src/access.ts`)
  - mime判定は `src/mime.ts` (後述、Go実装の手動TS移植)、title/excerpt抽出は `src/metadata.ts`
- **apps/app/frontend** — Solid.js + Vite製SPAのソース。`apps/app/public`(Terraformが参照する静的アセットdir)にビルドする。
- **apps/app/wasm/filekind** — mime判定ライブラリをブラウザ向けにGo-WASMビルドするためのGoソース(実行はしない、ビルド専用モジュール)。
- **cli/poit** — Go製CLI。同じ `/api/v1/artifact` APIを、ブラウザログイン(`cmd/auth.go`、cloudflaredと同じtransferフロー)で得た各ユーザーのAccess JWT(`Cf-Access-Jwt-Assertion` ヘッダ)で叩く。
- **infra** — Terraform。Worker本体(コード/静的アセット/バインディング/カスタムドメイン/cron)、R2、KV、Access Application/Policyをすべて管理(例外はログイン方法=GitHubのIdPで、これだけはZero Trustダッシュボード管理。OAuth appのclient_secretをtfvars・CI secrets・R2のstateファイルに置かないため。`main.tf` は `cloudflare_zero_trust_access_identity_providers` data sourceから `type == "github"` で解決している)。`wrangler deploy`は使わず、`terraform apply`が唯一のデプロイ手段(mainへのマージで `.github/workflows/infra.yml` が実行)。

## 三者間の契約(ここが壊れるとクロスカッティングなバグになる)

1. **APIコントラクト**: `apps/app/src/index.ts` の `ArtifactWriteBody`(content/filename/slug/visibility/persist)と、`cli/poit/cmd/client.go` の `artifactRequest` struct、`apps/app/frontend/src/lib/api.ts` の `createArtifact`/`updateArtifact` は同じJSON形状でなければならない。どれか1つだけ変更すると、他が動かなくなる。
2. **認証**: CLIは `Cf-Access-Jwt-Assertion` ヘッダ(`~/.poit/access_token.jwt` にキャッシュ)、SPAは `CF_Authorization` Cookie。どちらも `infra/main.tf` の `cloudflare_zero_trust_access_policy.members_or_cli_allow`(rowicy GitHub orgのメンバー)でしか通らない。CLIは `cmd/auth.go` の `accessAppAUD` に `shell` アプリのaudを埋め込んでいるので、`shell` を作り直したら更新が必要。Access Applicationを分割すると(過去に実際に起きた `Load failed` バグ)、SPAのfetch()が壊れる。アーティファクトの所有者判定は `apps/app/src/index.ts` での `identity.email` 完全一致なので、ログイン方法を差し替えてユーザーのemailが変わると、そのユーザーの既存アーティファクトが一覧から消える(KV上のownerは作成時のemailを焼き込んだまま)。IdPを変えるときは新旧でemailが一致することを先に確認すること。
3. **デフォルトTTL(90日)は2箇所で値を合わせる必要がある**:
   - `apps/app/src/store.ts` の `DEFAULT_TTL_SECONDS`
   - `infra/main.tf` の `cloudflare_r2_bucket_lifecycle` の `max_age`
   片方だけ変更すると、KV上のメタデータは消えたのにR2の本体だけ90日以上残る(またはその逆)という不整合が起きる。
4. **Worker本体のデプロイ経路は `infra/main.tf` の `cloudflare_workers_script.app` のみ**。`content_file`は `apps/app/dist/index.js`(`pnpm --filter poit-app build`、`esbuild.worker.mjs`)、`assets.directory`は `apps/app/public`(`pnpm --filter poit-app build:frontend` でVite buildした出力、gitignore対象・毎回再生成)。同じビルドが `dist/suzume.wasm` をコピーし、`main.tf` の `files["suzume.wasm"]` がそれを Worker モジュールとして上げる(`dist/index.js` の `import ... from "./suzume.wasm"` と名前が対応する)。この `files` は Cloudflare provider 5.25 以降(lock は 5.30.0)。5.24 には無い。`apps/app/wrangler.jsonc` は `wrangler dev` 専用で、本番デプロイには一切使われない。この2つ(wrangler.jsoncとmain.tf)のバインディング名・R2バケット名・KV namespace名がズレると、ローカル開発と本番で挙動が変わる。
5. **`_headers` はTerraform経由だと自動検出されない**。ソースは `apps/app/frontend/public/_headers`(Viteがそのまま `public/_headers` にコピーする)。`infra/main.tf` の `cloudflare_workers_script.app.assets.config.headers` に `file("...public/_headers")` として明示的に渡している。`_headers` ファイルを編集したら、`vite build` → `terraform apply` の順で反映すること(wranglerと違い、ファイルを置くだけでは効かない)。`/assets/*` は `Cache-Control: immutable`。存在しないハッシュ付きファイルを `index.html` として返すと、その HTML が CSS/JS の URL で永続キャッシュされる。`not_found_handling` は `"none"` を `wrangler.jsonc`・`wrangler.test.jsonc`・`cloudflare_workers_script.app.assets.config` に明示する（API の既定値は `"none"` だが、以前の `"single-page-application"` を消すため省略しない）。`run_worker_first` は置かない。実在するファイル（`/`、`/index.html`、`/assets/*`、`/favicon.ico`、`/wasm/*`）は Assets が Worker を呼ばずに返し、`_headers` もそのまま付く。無いパスはすべて Worker に落ちる。Worker は届いた `/assets/*` を `404` + `Cache-Control: no-store` で返し、`/api/v1/*` と `/artifact/<id>/json`・`/artifact/<id>/raw`・`/artifact/raw/<id>` を自分で処理し、それ以外の GET/HEAD（`/artifact/<id>` を含む）は `env.ASSETS.fetch` で `/index.html` を取る。`/` と `/index.html` の本番の門は Access の `shell`（destination は `poit.rowicy.com/`。`artifact_public` が bypass するのは `/artifact` と `/assets` だけ）で、存在する文書は Worker に届かない。Worker の `requireAuth` は、そのリクエストが Worker まで来たときの確認であり、`run_worker_first` は要らない。
6. **Access のパスマッチはプレフィックス一致のみ**(HTTPメソッド単位の制御は不可)。`/artifact/*` と `/assets/*` はAccess非保護(`artifact_public` app)、それ以外の `/` 配下(`/api/v1/*`, `/wasm/*` 含む)は保護(`shell` app)。新しいAPIルートや静的ファイルを追加するときは、このパス設計(保護されるべきか、外部の未ログインユーザーに見えて良いか)を必ず意識すること。
7. **カスタムスラグ**: フロントエンド (`pages/Home.tsx`)・API (`index.ts`)・CLI (`cmd/share.go`) の3箇所すべてで `[a-z0-9_-]{1,64}` のバリデーション正規表現を独立に持っている(小文字限定)。パターンを変えるなら3箇所とも直す。
7b. **一覧データはcreateResourceで1回だけ取得し、以降はsolid-js/storeで部分更新する**(`Home.tsx`)。作成/削除/編集/設定変更のたびに一覧を`refetch()`すると、`<For>`が新しい配列/オブジェクト参照を検知して対象行を丸ごとアンマウント→再マウントし、その行の`ArtifactRow`が持つ「⋯」メニューの開閉状態やカスケードの状態が消える(過去に実際に起きたバグ)。新しいコード(一覧・行コンポーネント)を書くときはこの前提を崩さないこと。
8. **mime判定アルゴリズムは3つの実装が独立に存在し、同じ結果を返す前提**:
   - `cli/poit` — [riiimparm/is-md-or-html-or-text](https://github.com/riiimparm/is-md-or-html-or-text) をGoネイティブにimport(権威)
   - `apps/app/frontend/src/lib/filekind.ts` — 同ライブラリを `apps/app/wasm/filekind` でGo-WASMビルドしたものをブラウザで実行(参考情報表示のみ、非権威)
   - `apps/app/src/mime.ts` — 同アルゴリズムをTypeScriptへ手動移植したもの(Worker内の権威判定。CloudflareがWASMのランタイムコンパイルを禁止しているためWASMを使えない)
   アルゴリズムを変更するときはこの3箇所すべてを直す。`apps/app/src/mime.ts` の冒頭コメントにこの制約を明記済み。
9. **title/excerpt抽出 (`apps/app/src/metadata.ts`)** はPOST/PUT時にmime判定結果を使って動く。mime判定を変えると抽出結果も変わりうる。見出しも `<title>` も無いときは `@libraz/suzume`(0.10.1、`patches/` の pnpm patch で事前コンパイル済み WASM を `instantiate` し、`nodejs_compat` 下でも `import.meta.url` が無い本番バンドルで Node 用初期化に入らない)が頻出名詞3語をタイトルにする(`src/keywords.ts`)。タイトル自動生成が失敗しても保存自体は続け、title は空のままにする。3語に満たなければ title は空のままで、表示は filename、filename も無ければ id(UUID かスラグ)に落ちる。タイトル文字列自体を UUID にはしない。
10. **バイナリ判定と文字コード変換は2実装**: `apps/app/src/binary.ts` と `cli/poit/cmd/share.go` に `isBinaryContent` / `decodeTextFile` が同名で存在する(前者はWorkerの権威判定とSPAのクライアント判定を兼ねる = SPAが同じファイルを直接importする。後者はGoの手動コピー)。閾値(`NON_TEXT_RATIO` / `nonTextRatio`)・NULの扱い・対応文字コード(UTF-8とShift_JISのみ、BOMは除去)を変えるなら両方直す。mime判定(契約8)とは別物で、Goライブラリ側には存在しないロジックなので `src/mime.ts` には置かないこと。
10b. **文字コード変換はアップロード地点でしかできない**。APIコントラクト(契約1)の `content` はJSON文字列、つまり**デコード済み**なので、Workerがリクエストを受け取った時点でShift_JISの情報は失われている(不正バイトはU+FFFDに潰れていて復元不能)。したがって変換はSPA(`Home.tsx` の `onFileChosen` が `file.text()` ではなく `file.arrayBuffer()` を読む)とCLI(`share.go`)の各入口に置き、Workerは `isBinaryContent` による最終防衛線だけを持つ。`content` をJSON文字列からbase64やバイナリボディに変えない限り、この非対称は解消できない。
11. **KVメタデータの1024バイト上限は「JSONエンコード後」で数える**。`metadata.ts` の `truncateForKvMetadata` がこの基準でtitle/excerpt/filenameを切り詰めている(制御文字は `\u00XX` で6バイト、`"` と `\` は2バイトに膨らむため、生のUTF-8バイト数で見積もると上限を超えて `kv.put()` が例外を投げ、APIは500を返す)。予算の単位を生バイトに戻さないこと。

## 既知の制約

- `solid-markdown-wasm` のWASM本体は大きい(gzip後 約10MB、mermaid/katex等を含む)。mdアーティファクト表示時のみ動的importで読み込むことで影響を局所化している(`Artifact.tsx`の`lazy()`)。
