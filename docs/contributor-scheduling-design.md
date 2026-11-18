# Contributor 分散排程設計 v2

日期：2026-11-18。狀態：第一階段實作與部署規格。取代 v1「所有來源共用一份速率與退避」的架構。

## 決策與目標

每個節點有獨立的排程時鐘、請求預算、冷卻及恢復狀態；中央負責選題、跨來源去重、租約、結果驗證及彙整。
健康節點可同時抓取不同網域。一個節點等待或失敗，不再直接耗盡其他節點的本機預算。
需要共用的上游限制另以 rate group 表示，而不是預設所有節點共用一個計數器。

這是調整我們自己的排程模型，不代表已確認 Similarweb 提供每台獨立額度。
各節點仍使用既有環境；不新增替代身分或出口，也不因受阻而擴張節點數。
新架構能否接近節點數倍的速度，須以自然排程的實際產出驗證。

主要目標是全站「每一天淨增加多少完整的 distinct domain」，同時衡量每次請求的有效產出與重要資料覆蓋。
節點數、HTTP 200 次數、回應月份數及上傳次數本身不是完成數。

## 已完成與歷史基準

`skyhong-blog` 已停止容器，主站已撤銷派工登記與節點金鑰；歷史資料、trust 及 volume 保留。
它不再參與派工或失聯警報。主站既有來源在新設計中明確命名為 `local`，
另外兩個活躍 contributor 是 `sky-mini`、`sky-mint`（mint-mbp）。
不能把歷史來源不明的 sends 自動歸給 local。

以下是 11/18 13:04 台北時間的已存快照，並非此文件持續更新的即時狀態：

- release：`137726ebd8561e29990e67316dbf7415e9eda307`。
- 目標月 202610；總數 2,187，完整 351，待完成 1,836。
- eligible 1,829：missing 1,791、partial 首次嘗試 38；另有 7 個 retry-wait。
- 目前程式仍共用每小時 2 次、2,000 秒間隔，以及全站退避。
- 當時恢復成功 2/3，24 小時恢復探查 5/5，最早重試 11/19 05:13:20。
- 舊 `fair-20261118-deploy1` 已因拒絕回 baseline，不能以 flag=1 宣稱仍在試行。
- mini、mint 各只有 2 筆成功，不足以證明上游限制獨立或建立可靠的來源排名。

退出操作及安全欄位快照在本機 `data/contributor-retirement-2026-11-18T05-03-20-077Z/`。
其中私有環境備份不可提交或公開。本次重設計沒有重啟服務、改正式限速、改退避或發上游請求。

## 一、三層限制，移除隱含的全站單一名額

### 節點層：獨立且持久化

對 `(provider, nodeId)` 保存：

- enabled、heartbeat、policyVersion、generation。
- hourlyLimit、minIntervalSeconds、可選的 weeklyLimit，以及對應的滾動使用量。
- nextDispatchAt、lastStartAt、最多一筆 active job。
- backoff phase、consecutive refusals、providerRetryAt、nextRecoveryAt。
- recovery rolling-24h usage、requiredSuccesses、completedSuccesses。

初始正常模式提案為**每節點**每小時最多 2 次、至少間隔 2,000 秒；
恢復探查最多 5 次／24h 也各自計算，保持其他既有恢復間隔與成功門檻。
這些是我們的本機保守設定，不標成已確認的 provider quota。
新增節點必須明確登記與設定預算；heartbeat 不自動增加預算或建立另一個節點。

### Rate group 層：有共用限制才限制那一群

明確保存節點所屬的 account／project 或其他已知上游額度範圍，只存內部 scope ID，不存憑證。
相同共用額度的節點共用該 group 的預算與 Retry-After。
若額度範圍尚未知，標為 provisional 並在有限期實驗中觀察，不把它宣稱成獨立額度。
節點或帳號歸屬變更不能重置原 group 的限制或逃離其 cooldown。

### 全站層：協調、緊急煞車與資源上限

保留全站啟停、canary、並行資源上限、共用限制／故障的緊急 circuit breaker。
初期最大上游在途數為啟用來源數且最多 3，每節點最多 1；資料上傳可另外並行。
若有實驗總量上限，必須獨立命名、在 API 顯示，不能暗中重用舊全站 2/h 造成假擴容。
正常模式不再有固定的跨節點 2,000 秒間隔。

節點是否能派工取決於自身、所屬 group、全站三層 gate 的聯集；任何有效禁止均須遵守。
全站只有短交易負責配置，不持有鎖等待網路回應。

## 二、各節點獨立喚醒，中央工作池分配不同題目

中央維護每個節點的下一個合法時間，放入 min-heap：

```text
nextReady(node) = max(
  node spacing deadline,
  node rolling-hour / optional-week budget release,
  node cooldown / Retry-After / recovery release,
  applicable group holds,
  global hold
)
```

disabled、失聯或沒有可派題目的節點不忙輪詢，等待 heartbeat、資料更新或必要的定時重新評估。
如果 hold 沒有已知解除時間，維持暫停與待確認，不能把 null 當立即可用。

到期時可一次讓多個 ready 節點各取得一個不同網域，不等前一個節點回傳才處理下一個。
中央資料庫 lock 只保護選題、計帳與租約的短交易；網路 I/O 在 commit 後進行。
節點以 pull 方式領取自己的短期任務，不開放入站、不自行掃描，也不持有主站 DB 憑證。
既有每小時 worker heartbeat 保留，heartbeat 不算抓取成功。

正常工作分工示例：local 抓 A、mini 抓 B、mint 抓 C，各自到自己的下一個合法時段再領新題。
mini 冷卻時，local、mint 繼續原定且合法的其他題目；不接手 mini 剛被拒絕的 A／B。

## 三、錯誤範圍與退避

| 已存結果或訊號 | 暫停範圍 | 對其他工作及恢復的影響 |
| --- | --- | --- |
| 單次 network／timeout | 該節點的交付冷卻 | 保守保留已消耗名額，結果不明不得立即補送；其他節點照常處理不同題目 |
| no-data／old-month／缺欄位 | 該站該月的重試等待 | 不算來源拒絕，不讓整個節點或全站停工 |
| 401 | 該節點；若確認共用憑證則該 group | 憑證問題待修復，不自動用另一個身分重試 |
| 403，根因未知 | 該節點及該任務的保留等待 | 保留根因未知，其他節點可執行各自其他工作，受拒任務不立即轉派 |
| 429／200 quota-exceeded | 至少該節點；明確 account／project 範圍則該 group | Retry-After 優先，不推測額度刷新時間；未知 scope 記錄為待確認 |
| 明確全服務／共用範圍禁止 | 對應 group 或全站 | 停止受影響範圍的新 dispatch，遵守實際 Retry-After |
| 60 分鐘內至少兩個不同活躍節點有上游拒絕 | 暫停 provisional 實驗群組；若無法定位群組則全站 | 是「可能共用限制」的保守煞車，不是根因判定；不發額外探查確認 |
| 主站 DB／資料契約故障、去重失效 | 全站 | 停新 dispatch，保留結果上傳／安全保存；修復後才恢復 |

多節點關聯拒絕的 60 分鐘是初始實驗門檻，寫入 policyVersion；只用正常排程已收到的結果計算。
群組暫停至少遵守適用的有效 Retry-After 與既有保守冷卻；未知截止時間時保留 hold 待確認。
不因收到一次單節點 403 就停所有節點，也不因 403 就認定帳號額度獨立。

節點半開恢復採原有間隔、每日探查上限及成功門檻，成功計數與預算各自持久化。
群組／全站 hold 尚未解除時，不允許以節點半開突破它；群組半開只發一個正常許可任務，避免同時探查。
新拒絕會停止受影響範圍的新 permit；已經上游在途的請求不保證能撤回，須完整記錄其回應。

對受拒的 domain 保存 `blockedOrigin`、`refusalHoldUntil`、每站 nextAttemptAt 及來源 affinity。
它不能因另一台空閒就繞過原冷卻；預設由原來源按正常恢復處理。
人工退出來源時，未曾開始的工作可解除租約；已拒絕／不明結果的工作先進待確認，
不自動把它搬到別台，也不能把退出當成復原成功。

## 四、中央租約、計帳與結果狀態機

保留既有 sends 作為全站可追蹤序列，新增一級欄位 node_id，不再只從 response_meta 猜來源。
`local` 也走相同 job／reservation 協定，不另有能繞過計帳的直接抓取入口。

建議 migration 的資料契約：

- `collector_policies(provider,node_id,limits,enabled,policy_version,generation)`。
- `collector_runtime(provider,node_id,phase,next_dispatch_at,provider_retry_at,recovery_state,...)`。
- `collector_groups` 與 `collector_group_members`：scope、限制、hold 及證據；另有全站 emergency state。
- `collector_jobs(job_id,send_id,node_id,domain,target_month,state,lease_generation,not_before,start_by,...)`。
- `collector_active_claims(provider,domain PRIMARY KEY,job_id,lease_generation,hold_until)`：跨來源跨月份防重。
- sends 增加 node_id、job_id、policy_version、reserved_at、start_permit_at、actual_started_at 與 reservation 狀態索引。

這些名稱是待實作的契約，不是宣稱正式庫已有的表。不得儲存金鑰、Cookie、裝置識別或簽章 secret。

```text
queued -> reserved -> claimed -> start-permitted -> started -> result-received -> finalized
                              \-> cancelled-before-start
started / start-permitted -> outcome-unknown -> reconcile / delayed retry
```

job_id 與 send_id 一對一；結果依既有 observation 冪等鍵保存。
取消、重送 ack、重送上傳不能重複計帳，不能釋放已可能送出的名額。

短交易流程：按固定順序鎖 global/group gate、allocator、node runtime、domain claim；
重讀 coverage 與 limits，選一個候選，原子保留名額、建立 send 和唯一 active claim，再 commit。
MariaDB 版本支援時可使用 SKIP LOCKED；否則用短 row lock 配合唯一鍵重試。
不同 node/domain 的上游處理不持有這些鎖。

節點臨送前取得一次性 start permit，再持久化 started journal 後才送出。
permit 檢查 generation、node/group/global gate、start window 及 budget；過期或已用不能再拿來送。
預留先保守占額，permit 再按實際允許開始的時窗重驗，防止延遲領工壓縮請求間隔。
下一次許可時間以「前次 permit 最晚可開始時間／實際開始時間」的保守較晚值為基準；
節點也從持久化 journal 檢查自己的最短間隔，不依中央預留時間推算已經送出。

expiry／generation fencing 能禁止新的合法開始，但不能撤回已在途的 HTTP；
所以不能僅因 lease 超時就釋放同 domain 立即重派。
沒有結果的 start-permitted／started 視為 outcome-unknown，保守計帳並等待 reconcile 與正常重試時間。
晚到的有效結果仍可保存、補 coverage；舊 generation 不得取得新 permit 或覆寫新 job 狀態。
不能承諾網路端 exactly-once；保證的是冪等結果、單一有效派工及不在不明結果後立即補送。

## 五、共享隊列提高每個節點的有效產出

來源容量由各節點提供；中央以所有成功 reservation 的 durable ordinal 分配工作類型，
不替每台複製相同的 queue head。初始每十格 cycle 為：

```text
missing, partial, missing, partial, missing,
retry, missing, partial, missing, missing
```

即 missing 60%、partial 30%、retry 10%；空 lane 借給最久未服務的 eligible lane。
retry-wait 不借機提前進場。已完整站在 backlog 尚未清空前不例行 refresh，人工明確需求另列。
這些比例是初始假設，樣本足夠才依淨完整數／send 調整，不宣稱已是最佳比例。

coverage 採自動、人工、可信 canonical 的有效欄位聯集，保留來源；
一個來源補完後，未開始工作退出隊列，已在途結果照常接收，不憑空補零。
一次多月回應按各月實際缺口保存，當月完成 distinct domain 只算一次。

人工 priority 1 保留優先；其餘每 lane 先服務等待至少七天的最老者，再按 priority 與分數排序。
同齡仍按資料價值決勝。有限工作及持續合法名額下提供公平服務，不在冷卻或無限新增 priority 1 時承諾時間上界。
同 lane、同 priority、未觸發最老優先者使用：

```text
score = 0.50 × P(使站變完整)
      + 0.20 × P(首次取得目標月 visits)
      + 0.15 × E(新增必要欄位 / 必要欄位總數)
      + 0.10 × coverageValue
      + 0.05 × monthDeadlineUrgency
```

各項正規化至 0–1；coverageValue 納入台灣流量、CrUX、稀有分類缺口。
一個站只差常態不提供的欄位，不因此就估成很容易補完。
機率使用 pooled Beta(2,2) 先驗，相似缺口類別未滿 20 個已知結果前不個別擬合。
只用派工當下資訊；缺失舊 target flags 當 unknown，不能算失敗。
預測分數、樣本量、lane、ordinal、實際 coverage 前後差集都留存以便驗證。

每個節點依自己的容量消化隊列，不再競爭全站一個速率名額，初期不做依兩筆成功率分配來源的排名。
健康快速節點自然較早回到 ready；慢節點最多占自己的 lease，不阻塞其他來源。

## 六、容量與完成時間的計算

穩態、沒有冷卻或其他共用限制時，單節點本機理想容量：

```text
C_i = min(24 × hourlyLimit_i, 86400 / minIntervalSeconds_i)
C_total <= sum(C_i)
```

對有效 group cap 再取交集，不論節點多寡都不能突破該 group 的共用限制。
全站 2/h 不再自動出現在公式裡。三個來源若均能各自穩定工作，候選本機容量合計為
`3 × min(48, 43.2) = 129.6 次／天`；若每次都完成不同待辦，1,836 站約 14.2 天。
這是全健康、全部成功且確實可獨立使用容量的理想情境，不是承諾，也不是已量測的上游額度或 ETA。
部署初期、冷卻、共享限制、資料不足及部分欄位重試都會降低實際產出。

正式條件式 ETA 仍依使用者指定：
`(collection.total - collection.complete) / 最近24h真實可用成功數`，單位天。
只計實際成功，不以節點數乘上舊實績；同一來源／跨來源重抓仍不能假裝完成兩站。
另報固定 cohort 的淨新增完整站率，讓「每次成功完成一站」假設可被核對。
舊七日紀錄缺 target flags 時標記 instrumentation window 及 unknown，不能當七日零產出。

## 七、從單一全站模型遷移

1. 在包含 contributor 的正式 release 上實作，不以舊 main 部署覆蓋 contributor 功能。
2. 新 schema 及 shadow planner 先 additive 上線，dispatch 仍走 legacy mode。
   不發額外上游請求、不保留假的 send。舊報表保留，另顯示節點與 group gate。
3. 遷移前停止新 dispatch，等待已知工作收尾；結果接收保留。
   legacy gate 與 distributed gate 必須互斥，由持久化 scheduler mode／generation 控制，避免兩套同時送。
4. 既有未結束的全站冷卻、Retry-After、恢復探查債務先保留為 legacy hold。
   本次歷史事件不得因換模式就直接解讀為 node-only 或給每台一份全新恢復額度。
   先由既有正常恢復流程解除 legacy hold，再啟動 distributed canary。
5. 用可證明來源的 contributor_jobs／白名單 sourceNode 回填節點；已知 direct 紀錄才歸 local。
   unknown 留 legacy scope；所有仍有效的 rolling usage 都帶入，不從零開始。
6. 只開 local＋一個 contributor 的獨立容量 canary，確認另一個 contributor 在此階段沒有旁路 dispatch。
   正常節點時鐘錯開以降低同步尖峰；錯開不是重新建立全站 spacing。
   至少 24 小時且每個參與節點 20 個有明確結果後評估；24 小時不足時延長觀察，不假稱通過。
7. 通過後才納入另一個既有 contributor。任何擴容都顯式列出節點／group／總實驗預算與到期時間。
   不因單節點拒絕建立替代節點，不藉更換 canary ID 規避已存在的 hold。

舊公平排序 canary 已停止；新 distributed canary 是不同架構的有期限實驗，
只有完成上述遷移條件才開始，不能藉它重置舊拒絕狀態。

## 八、驗收、回滾與監看

驗收要同時確認「能擴容」及「產出真的增加」：

- 兩個 ready 節點可同時取得不同 domain；慢節點、node-only hold 不會阻塞另一台。
- 任一節點不超過自身 rolling-hour、spacing、recovery cap；group／全站 hold 仍能禁止所有受影響來源。
- 同 domain 跨月份不重複 active claim，兩個 dispatcher 競爭只能有一個有效 owner。
- restart、permit 延遲、過期、kill-after-start、晚到結果與反覆上傳不產生立即重抓或重複計帳。
- 403 只開對應 node circuit；明確 group quota 及多節點關聯拒絕會開較大範圍 circuit。
- 200 quota 不算成功，old-month／no-data 不變成節點拒絕，退出 blog 不能再領工。
- 相同 cohort 的淨完整站／天、首次 visits／天有實績改善；同時報 request yield、拒絕率、等待年齡與樣本數。
- 離線／shadow 可驗證併發安全與排程；不同來源的上游獨立性只能由已授權的正常實驗觀察，不能由模擬宣稱。

node-only 拒絕暫停該節點；shared 訊號暫停對應範圍；去重或模式互斥錯誤停止全站新派工。
回 legacy mode 前先停止／drain distributed 發送，保守彙總所有來源近窗使用量與未結束 hold，
取最晚有效限制；不能直接開舊 worker 讓它看不到其他節點的用量。
保留每節點政策與原始結果；不清空 sends、不重置 counter、不刪拒絕。

每小時監看維持啟用，新增各節點 nextReadyAt、budget used/remaining、recovery、hold scope／reason、
active job、actual valid successes／refusals、target complete delta，以及全站淨進度。
退出 blog 顯示 disabled 即可，不算失聯；讀取未知來源不猜節點。
部署前仍按 legacy 實際狀態回報，不能提前宣稱 v2 已生效或容量已倍增。

## 第一階段交付及操作

本次程式啟用 `TRAFFIC_DISTRIBUTED_COLLECTORS=1`，以 `collector_control.mode=legacy-drain` 起步。
舊恢復尚未真正完成前，worker 繼續沿用原配額與輪流來源；不把既有 5/5 恢復探查拆成多份。
自然恢復關閉且沒有 pending sends 時，切到 distributed，先開 `TRAFFIC_COLLECTOR_CANARY_NODES=local,sky-mini`。
兩邊都累積至少 20 個目標月實際保存的 distinct domain、沒有新拒絕，且至少觀察 24 小時後，
才自動納入另一個已登記來源。整個試行從切換日起最長 48 小時，到期停止新 dispatch 等待檢視，監看與結果接收持續。

每台初始使用相同的 2/h、2,000 秒設定，但計數器與退避獨立；後續可再增加 per-node 設定覆寫。
`collector_groups` 可登記確定共用的 scope 與 hourly_limit；沒有已知共用範圍時維持 provisional，
`distributed.upstreamQuotaScope=unconfirmed` 不會宣稱上游額度已分開。
群組／全站 hold 的截止時間是最低等待時間；本階段保守地要求人工檢視後清除，不自動同時放行所有節點。

第一階段 queue 採 60/30/10 lane、priority、最老等待及既有價值分數。
收益機率模型仍需足夠的 target outcome 樣本後再校準，不以未驗證的機率改動正式排序。
此限制會在試行驗收中另外列示；核心獨立容量不依賴該模型。

migration `0020_distributed_collectors.sql` 為 additive，將可確認來源寫入 sends.node_id；未知維持 NULL。
`collector_claims` 同時保存唯一 domain lease 與拒絕 affinity；`collector_backoff` 保存每節點恢復，
`collector_control` 保存模式及到期，`collector_holds` 保存跨來源限制。
節點必須使用 protocol 2，領工後仍須取得 `/api/v1/contributors/jobs/:id/permit` 才發上游請求；
permit 5 秒有效且只核發一次。既有 journal、原始回應、outbox 與 Docker volume 保留。

主站 web／worker 與兩台 contributor 應使用相同 commit；部署不建立額外 cron 或監看排程。
狀態 API 的 `distributed` 為新模式與各節點 policy 的正式依據；top-level policy 僅供舊客戶端相容，不能替代各 scope。
部署前須備份資料庫與環境。若尚未進入 distributed，可停止 worker、回復舊 release／環境，保留 additive schema。
一旦已擴容，回滾前須先停止新派工、drain 工作，將 node/group/global 有效 hold 保守合併到 legacy；
未知截止的 hold 以抓取預算 0 保持禁止，不能直接回舊 release 讓它忽略節點拒絕。

### 有來源證據的 legacy 分類修正

`legacy-drain` 的自動遷移預設仍保守等待；操作者可依使用者明確指示，使用
`tools/review-legacy-scope.ts` 檢視已退出來源造成的舊全站 403 狀態。預設只預覽，
只有 `--apply` 才在單一交易中套用。必須先暫停 worker，提供明確的最後 send 與拒絕 ID。

工具要求近期所有拒絕均由 sends.node_id 與 contributor_jobs 一致證實來自同一退出來源；
未知來源、401/429、quota、Retry-After、既有 group/hold、pending、未完成工作或既有 node backoff
都不能使用這條路徑。每個將啟用的來源還須有事件開始後實際保存的成功紀錄。

分類修正保留原 similarweb_backoff 與全部 sends；rolling usage 仍按原 node_id 計算。
退出來源寫入 open node backoff，successes=0，不能用其他來源的成功宣稱它已恢復；
拒絕網域保留在原來源 affinity，不立即轉交其他節點。其餘已驗證的兩到三個來源
可按明確 canary 設定進入 distributed，48h 從這次實際啟動開始計算。
此為經來源證據及使用者指示修正本機限制範圍，不是確認上游額度獨立。
