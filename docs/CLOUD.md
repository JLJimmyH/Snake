# 雲端筆記本

同一份程式有兩種版本，筆記互不相通：

- **公開版**：推上 `main` 就自動更新到 GitHub Pages。沒有後端，筆記存在瀏覽器，可以存到使用者自己的 Google Drive。
- **雲端版**：手動部署到 Cloudflare。網頁、後端、筆記資料都在上面，前面有 Cloudflare Access 擋著，只有名單上的 email 進得來。

雲端功能由 `scripts/site.mjs` 打包時加的標記打開，公開版不會出現，也不會連到 Cloudflare。

| | 網址 | Worker | 部署 |
|---|---|---|---|
| 正式站 | https://note.g6n4f.com | `snake-note` | `npx wrangler deploy --env production` |
| 測試站 | https://snake-dev.g6n4f.com | `snake-dev` | `npx wrangler deploy` |

## 誰能做什麼

| | 自己人（`MEMBERS`） | 客人（分享給他的 email） | 其他人 |
|---|---|---|---|
| 看到哪些筆記本 | 全部 | 分享給他的 | 進不了網站 |
| 編輯 | 可以 | 看分享時給的權限 | |
| 新增、刪除、還原、分享 | 可以 | 不行 | |

客人在筆記本的「分享」視窗加入就好，可以設期限。Worker 會同時更新 Access 的客人名單（能不能登入）；移除或到期就兩邊一起拿掉，還連著的會馬上斷線。沒有設定下面的「分享自動更新登入名單」時，客人的 email 要自己加進 Access。

## 第一次設定

順序不能反：先有 Access 和 secrets，再部署。缺任何一個 secret，`/api/` 一律回 503，不會放行。

1. Cloudflare 後台 → Zero Trust → Integrations → Identity providers → 新增 **One-time PIN**。
2. Zero Trust → Access → Applications → 新增 **Self-hosted**，網址填 `note.g6n4f.com`（整個網域，不要填路徑）。
   - Policy：Action 選 Allow，Include 選 Emails，填可以進來的人。
   - 登入方式只留 One-time PIN；Session Duration 選 1 month。
   - 要用「依網址」的 Access。Worker 設定頁裡的 Access 目前不支援 WebSocket，會讓即時協作連不上。
3. 在應用程式的設定頁複製 **Application Audience (AUD) Tag**。
4. 在這個資料夾設定 secrets（貼上時不會顯示；repo 是公開的，不要寫進檔案）：

   ```
   npx wrangler secret put ACCESS_TEAM --env production   # https://<team>.cloudflareaccess.com
   npx wrangler secret put ACCESS_AUD --env production    # 第 3 步的 AUD Tag
   npx wrangler secret put MEMBERS --env production       # 自己人：a@example.com=名字,b@example.com=名字
   ```
5. `npx wrangler deploy --env production`。

測試站做同樣的事，去掉 `--env production`，網址換成 `snake-dev.g6n4f.com`。

舊版的 `GOOGLE_CLIENT_SECRET`、`SESSION_KEY` 已經不用，可以用 `npx wrangler secret delete` 刪掉。

## 分享自動更新登入名單

自己人和客人用兩份 Access policy。Worker 只改寫客人那份，出錯也不會影響自己人登入。

1. 新增一份 policy「Snake Note 客人（自動）」（Allow，先放 `nobody@example.com`），加進 `note.g6n4f.com` 的應用程式。這份由 Worker 整份改寫，不要手動加人。
2. 建立 account API token，權限「Access: Apps and Policies」Edit。用 `cf auth login` 拿到的授權不能建立 token，要在後台按：
   https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=%5B%7B%22key%22%3A%22access%22%2C%22type%22%3A%22edit%22%7D%5D&name=Snake%20Note
3. 設定 secrets：

   ```
   npx wrangler secret put GUEST_POLICY --env production   # <account id>/<policy id>
   npx wrangler secret put GUEST_TOKEN --env production    # 第 2 步的 token
   ```

更新失敗時「分享」視窗會顯示，每 5 分鐘自動重試。

## 每天備份到 Mac

由 Mac 主動去抓，不用對外開任何入口。每本筆記本一個資料夾，內容有變才多存一個 zip，留最近 30 份；zip 可以直接匯入。

1. Zero Trust → Access → Service credentials → 新增 service token，記下 Client ID 和 Client Secret。
2. 在 `note.g6n4f.com` 的 Access 應用程式加一條 policy：Action 選 **Service Auth**，Include 選這個 service token。
3. `npx wrangler secret put BACKUP_ID --env production`，填 Client ID。這個 token 只能讀備份，不能用其他 API。
4. 把 `CF_ACCESS_CLIENT_ID`、`CF_ACCESS_CLIENT_SECRET` 放進只有自己能讀的檔案，再執行 `node scripts/backup.mjs <資料夾>`。

## 怎麼運作

- `worker/access.js` 驗證 Access 的登入憑證；`worker/library.js` 存清單與分享；`worker/notebook.js` 一本筆記本一個，存內容與圖片並轉發即時更新。
- `js/cloud.js` 把整本筆記本同步到瀏覽器的 IndexedDB。離線時照常編輯，變更排隊，連上再送。
- 不同物件、不同欄位會各自合併。同一個文字框兩個人同時打字，只會留下其中一個人的版本。
- `cloud/sw.js` 是離線外殼：沒網路時也打得開。
- 額度（免費方案，全帳號共用）：游標、畫到一半的筆跡只在別人也開著同一頁時才送。一本的圖片上限 500 MB，一頁 20 MB。
- 從側欄「從雲端刪除」的筆記本在垃圾桶留 30 天。刪掉的單一頁面不進垃圾桶，要從備份找回。
- 舊版的共用頁（`PageRoom`）已經沒有入口，資料還留在 Cloudflare 上，見 `worker/main.js`。

## 測試

```
npm ci
npm test                                         # 單元測試
python tests/cloud_smoke.py                      # 真的 Worker＋假的 Access，三個使用者
SNAKE_BROWSER=webkit python tests/cloud_smoke.py # Safari 的引擎
python tests/cloud_stress.py 30                  # 三台裝置亂改、亂斷線，最後要一模一樣
```
