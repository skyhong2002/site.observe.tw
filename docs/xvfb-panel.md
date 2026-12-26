# 使用 Xvfb 收集 Similarweb 面板概數

預設關閉。啟用後，分散排程的 local 節點讀取官方擴充功能顯示的 All Traffic 四項數值，並從同次官方回應取得同網域、同月份的前五名國家占比與全部十種導流占比。其他節點的傳輸方式不變。請先確認有權自動查詢、保存及使用這些資料，並了解外掛的瀏覽資料分享條款。

## 執行環境

- Linux、Node 24、systemd 使用者管理器、Xvfb、xauth、Chrome for Testing 完整版，執行檔位於 `/opt/google/chrome/chrome`。Chrome 必須能以服務帳號使用沙箱。
- 建立服務帳號專用的絕對路徑，權限 0700。`extension/` 放官方 Similarweb 6.12.27 的解壓檔，略過 Chrome 保留的 `_metadata/`。`profile/` 使用獨立且已由使用者同意條款的設定檔。不要複製日常瀏覽資料、重置識別碼或同時開啟這個設定檔。
- 保持 `SITE_DISTRIBUTED_COLLECTORS=1`、`SITE_COLLECTION_ENABLED=1`、`SITE_ADAPTIVE_BACKOFF=1`、`SITE_COMMUNITY_ENABLED=1`。確認分散模式已生效，保留原有信任名單並加入低於完整資料來源的 `xvfb-panel:1`。這是觀察來源，勿加入派工節點。設定 `SITE_XVFB_DIR` 後重啟 Worker。網站依自身載入的信任名單決定是否顯示新來源。
- Worker 使用獨立、最長 75 秒的暫時服務啟動瀏覽器，不把資料庫憑證帶入。使用已驗證的公開網域和本機空白文件，不連線至網站首頁，不載入網站腳本。取得五秒啟動許可後只觸發一次外掛，不會自動同意條款或切換到直接 API。

## 計帳與驗收

沿用原本的排序、鎖、送出預留、間隔和退避。限當期仍追蹤且缺少必要欄位的網域。預設每週本機上限取設定與 15 的較小值，auto 仍限制 15。按 UTC 週一重算，本週切換前的本機預留、失敗和逾時都計入。面板顯示的剩餘量會進一步限制本機後續預留。面板觀察不消耗完整資料的月份嘗試次數。舊版只有四欄且尚未補登的觀察可依原排程補抓，成功後當月跨節點去重。瀏覽器失敗後同一節點至少等一天。上游拒絕或 Retry-After 會進入既有退避。

優先使用通過網域、月份與欄位驗證的可見面板。整段等待期間面板空白，或可辨識的摘要中有明示的 N/A，才可使用官方外掛同次動作的唯一 HTTP 200 回應補值。網域與月份須符合任務，造訪量須和同月估算一致。出現同意條款、限額、錯誤、矛盾文字或 Retry-After 時不使用備援，不重送請求。可見面板能解析出正造訪量才更新輪替標記，未讀到額度時維持未知。

讀取 `sends` 的 `response_meta.httpClient`（xvfb）、`panelRemaining` 和 `outcome` 查核。概數寫入 `contributor_observations`，來源 `xvfb-panel`，版本 `xvfb-6.12.27`，相同觀察去重。保留原有完整流量、人工輸入和查詢摘要。只傳送指定欄位，不保存完整回應。panelFields 記錄實際欄位數（最多 15）。保留零值，缺少的資料維持未知，台灣未列入前五時不推算其實測占比。付費搜尋、付費社群、電子郵件與聯盟行銷也會保存，但缺少這些選填欄位不觸發重抓。

回滾時移除 Worker 的 `SITE_XVFB_DIR`，重啟同一服務即可恢復原傳輸。移除新來源的信任設定可停止採用其觀察。保留預留、退避及觀察紀錄。

## Docker 貢獻節點

在中央 Worker 設定 `SITE_XVFB_CONTRIBUTORS=1` 可讓所有現役貢獻節點也使用面板。保留本機設定及各節點原有的名稱、金鑰和信任分數。Worker 只向最近一分鐘內回報相符面板版本的節點派工。每個節點的預留、面板剩餘額度與退避獨立計算，既有群組限制與拒絕網域的原節點限制仍生效。已成功的面板在當月跨節點去重。

每個節點使用原本的 Compose 專案名稱和 contributor-state volume。準備官方解壓目錄、專用 panel-profile volume 與已取得同意的空白設定檔。容器的 UID 1000 需要能讀取外掛並寫入設定檔。不要複製其他節點的設定檔。從 deploy/contributor 執行下列指令，並保留節點原有的環境檔參數。

```sh
export PANEL_EXTENSION=/absolute/path/to/extension
export PANEL_SECCOMP=/absolute/path/to/browser.json
bash panel-seccomp.sh > "$PANEL_SECCOMP"
docker compose -f compose.yaml -f compose.xvfb.yaml up -d --build --wait
```

瀏覽器使用 Playwright 的 seccomp 清單，在 Chromium 自己建立的使用者命名空間內允許 chroot。容器移除所有 capabilities，保留 Chrome 沙箱。只有 agent 掛載節點金鑰，瀏覽器透過私有 Unix socket 等待一次性許可。先確認沒有在途任務並更新中央 Worker，再逐台切換，核對 agent 回報的 `xvfb-6.12.27+` 版本與兩個容器的健康狀態。網站仍使用 protocol 2，文字面板由 Worker 檢核及保存，來源為 `xvfb-panel`，實際節點記在 `sends.node_id`。網站的額度預估可能不含 Worker 專用設定，應以 Worker 和資料庫為準。

回復時先停用中央的 `SITE_XVFB_CONTRIBUTORS` 並重啟 Worker，再依原 Compose 設定重建 agent，停止 panel 容器，保留所有 volume。節點的 protocol、版本或瀏覽器不符時，請先修復節點，勿重送已預留的工作。

為了與舊版網站相容，protocol 2 的面板工作以 `xvfb:` 標記工作網域，舊版 agent 會在申請許可前拒絕。原始網域保留於 `sends.domain`。超過 248 字元的網域由本機處理。瀏覽器失敗後的 24 小時等待僅套用至出錯節點，上游拒絕仍保留原節點限制。

### 已取得許可但回傳遺失

即使工作逾時，排程仍保留該網域，讓延遲的拒絕回應能套用退避。先停止該節點的 agent，按 sends.id 核對原 volume 的工作檔、outbox、responses（含暫存檔）及備份。若仍有工作檔或 outbox，應保留紀錄並讓原 agent 回傳。

若只剩 `/state/responses/<id>.json`，重啟不會自動回傳。先核對原節點、工作編號、許可、原始 agent 版本及 MariaDB 尚未收件。確認回應的 requestId、含面板標記的 domain 與工作相符，fetchedAt 在建立至到期之間。用原 agent 映像、原 /state volume 及 UID 1000，在 /app 以 `node --input-type=module - "$id" "$domain" "$version"` 從標準輸入執行下列程式。依序傳入編號、工作網域及原完整版本（含 xvfb-6.12.27+ 前綴）。保留快取，不覆寫既有工作或 outbox。

```js
import { existsSync, linkSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { decodePanel } from './src/panel-wire.ts';
const [id, domain, sourceVersion] = process.argv.slice(2);
if (!/^[1-9]\d{0,15}$/.test(id) || existsSync('/state/' + id + '.job.json')) throw Error('Check job');
const reply = JSON.parse(readFileSync('/state/responses/' + id + '.json', 'utf8'));
if (reply.requestId !== id || reply.domain !== domain || !/^xv(?:fb|0[1-9]|[1-4][0-9]|5[0-6]):/.test(domain)) throw Error('Check reply');
if (!/^[a-zA-Z0-9._+-]{1,64}$/.test(sourceVersion) || !Number.isFinite(Date.parse(reply.fetchedAt)) ||
    typeof reply.fetchedAt !== 'string' || typeof reply.body !== 'string' ||
    !Number.isInteger(reply.status) || reply.status < 200 || reply.status > 599 ||
    !reply.headers || typeof reply.headers !== 'object' || Array.isArray(reply.headers) ||
    Object.keys(reply.headers).length > 20 || Object.entries(reply.headers).some(([k,v]) =>
      !/^[a-z0-9-]{1,64}$/.test(k) || typeof v !== 'string' || v.length > 256)) throw Error('Check protocol');
decodePanel(reply, sourceVersion);
const file = '/state/' + id + '.outbox.json';
writeFileSync(file + '.restore', JSON.stringify({ sourceVersion, reply }), { flag: 'wx', mode: 0o600 });
linkSync(file + '.restore', file);
unlinkSync(file + '.restore');
```

重新啟動原 agent 後確認該工作已收件及處理，全程不需重新取得許可。如驗證失敗，先保留檔案並查明原因。

僅在確認永久遺失且沒有在途回應時，才在 MariaDB 用戶端將 `@lost_node` 與 `@lost_send_id` 設為該節點名稱和送出編號，再從專案根目錄執行 `SOURCE tools/reconcile-lost-panel.sql`。此操作會終結該工作，之後送達的回應將被忽略。只應更新一筆逾 15 分鐘且已標為 error 的工作。若為零筆請重新核對。原預留、許可和退避均保留，恢復 agent 後交由排程選取下一筆工作。

## 每個節點輪流使用兩個專用設定檔

預設只使用原設定檔。需要輪替時，先在同一節點以相同瀏覽器建立另一個專用設定檔，經使用者同意條款後關閉瀏覽器。確認兩份設定檔各有自己的 Default/Preferences 並可由服務帳號寫入。不可共用、複製或重置設定檔。

- 中央 Worker 的本機節點在 SITE_XVFB_DIR 下保留 profile，另建 profile-b，設定 `SITE_XVFB_PAIRED=1` 並重啟 Worker。
- Docker 節點在自己的環境檔設定 `PANEL_SECOND_PROFILE` 為第二份設定檔的絕對路徑。保留原專案名稱與參數，在 compose.xvfb.yaml 後加上 `-f compose.paired.yaml`，確認沒有在途任務後再用 `up -d --build --no-deps --wait panel` 更新面板服務。

首次使用第二份設定檔。收到 HTTP 200、無 Retry-After 且面板網域、顯示月份格式與正造訪量通過解析後（其餘指標可為 N/A），瀏覽器將本次使用的名稱寫入 `profile/.last-panel-profile`。這份紀錄會跨重啟保留，供下一次排程選擇另一份設定檔。目標月份比對與入庫仍由 Worker 驗證。失敗或拒絕時不切換重試。兩份設定檔共用原節點的啟動許可、每週上限、間隔及退避，面板顯示的剩餘量只能收緊限制。停用時移除本機開關或 Docker 的額外 Compose 檔並重啟對應服務，保留設定檔與計帳紀錄。


## 已授權按設定檔分開計帳的節點

僅適用於供應商明確授權多份設定檔自動收集且各有獨立用量的部署。面板數字本身不能證明授權或上游限制範圍。預設關閉，不建立、複製、重置設定檔或自動接受條款。

- 先準備所有已同意條款的專用目錄。01 使用原 profile，02 使用 profile-b，03 至 56 依序使用 profiles/03 等目錄。Docker 在上述兩份覆寫檔之後加上 `-f compose.profiles.yaml`，以 `PANEL_PROFILES` 指向額外設定檔的父目錄。先更新 panel 和 contributor，再更新發許可的網站與 Worker。確認沒有在途任務並核對版本、心跳與目錄掛載。
- 在 Worker 和網站啟用相同的 Xvfb 設定及 `SITE_XVFB_PAIRED=1`，兩者與面板使用相同的 `SITE_XVFB_PROFILE_COUNT`（2 至 56）。每份每週至多 15 次，`SITE_WEEKLY_BUDGET` 仍可限制整台總量。auto 的節點上限為份數乘以 15。每週一台北時間 08:00 重算，跨週的啟動許可會被拒絕。
- 每小時 5 次的週容量需要 56 份。僅此規模且未啟用舊速率試驗時，可在網站與 Worker 設定 `SITE_HOURLY_BUDGET=5`、`SITE_MIN_INTERVAL_SECONDS=720`。滑動小時、間隔、群組限制、退避及一次性許可仍由整台共用。這是上限，排程延遲、候選不足或退避可能使實際量降低。
- 預留時就記錄 `response_meta.panelProfile`，派工標記為 xv01: 至 xv56:。成功後依序輪替，失敗仍扣額。面板餘額只收緊對應設定檔的預算。明確的額度限制畫面會暫停整台至週界，HTTP 拒絕及 Retry-After 仍按原退避處理，沒有切換重試。
- 用 `weekly.profiles` 核對各份使用量，`weekly.remaining` 為節點可預留量。無法歸屬的歷史預留對每份都扣額，經核實的 retired 紀錄只扣節點總量。不要依序號猜測歷史歸屬。回復共用上限時先停派、等在途任務完成，再把份數改為 0、還原限速並重啟。保留原設定檔、用量及退避。

## 低流量和缺值

自動收集接受正整數月造訪量，包含低於 1,000 的數值。四項指標中明示的 `N/A` 只允許用同次外掛動作中唯一、同站同月、通過月造訪量交叉驗證的官方回應補齊。保留已顯示的數字。回應明確提供的 0 秒和 0% 有效，缺值則省略。手動貼上仍需四項完整數值。

已入庫的部分資料會保留缺項，`panelSummarySource` 記錄 `display`、`response` 或 `mixed`。沒有正造訪量的明確空面板記為 `no-data`，不建立零流量觀測。相同網域、目標月的所有節點共用既有收集重試間隔。瀏覽器啟動失敗、拒絕和配額退避仍走原流程。歷史補登成功可在原任務的 `response_meta` 標記 `panelBackfilled: 1`，保留原始錯誤、預留、許可及扣額。

### 空面板及國際化網域

外掛的請求、回應站名及可見標題可使用同一網域的 Unicode 或 Punycode 寫法。若「No data available」後還有其他區段，只有同次動作唯一的官方 HTTP 200 回應符合站名和目標月份，且 Visits 和該月唯一估算均明示為 0，才能用來確認空面板。保留額度和拒絕檢查，不傳送後續關鍵字。

確認無估算時不建立零流量觀察。若面板仍無法解析，保留錯誤紀錄，以 panelNoEstimate 標記已驗證的無估算回應。這些錯誤與 no-data 按網域、月份共用收集重試間隔。單純的瀏覽器故障仍只影響原節點。無造訪量但有有效正占比時，導流欄位只留在任務的 response_meta.panelChannels，供核對使用。
