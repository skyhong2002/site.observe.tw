# 逐來源調速實驗

最新正式政策：只保留stage0/1/2，依序2/h/2000秒、3/h/1300秒、4/h/1000秒。
2→3/h與3→4/h仍各需4有效小時及6/8有效網域；stage2不再升速。
舊stage3只保留在歷史sends/事件。現存stage3即時受4/h/1000秒限制，
worker會保存cap事件並切換至stage2，開始新的觀察區段；原樣本及時鐘存於歷史。
拒絕後凍結的來源不解凍，Retry-After、退避、恢復5/24h、rolling用量與所有hold/affinity保留。
下文舊試行的stage3/5h敘述僅是歷史，不代表現行可用階段。

2026-11-18：已授權在 local、sky-mini、sky-mint 三個既有來源進行有限期調速。
這些數字是可觀察、可回退的實驗階段，不是已確認的 Similarweb 額度。
不增加來源、身分或出口；skyhong-blog 維持退出。

| 階段 | 滾動一小時上限 | 最短間隔 | 升下一階段最少時間 | 最少有效不同網域 |
| --- | ---: | ---: | ---: | ---: |
| 0：基準 | 2 | 2,000秒 | 4小時 | 6 |
| 1 | 3 | 1,300秒 | 4小時 | 8 |
| 2：最高 | 4 | 1,000秒 | 不再升速 | — |

所有階段均每來源最多一個在途請求。每階段只升一級，不因停機經過很久而一次跳數級。
每節點獨立達標；其他節點沒有產出不會阻擋已達標節點，也不自動借用其他來源的名額。
不同來源的派工仍經中央去重與一次性 start permit。

## 升速證據

同時滿足最少時間與有效不同網域數，實際有效產出／已完成請求至少80%，
錯誤比例不超過10%，無 pending、無未解除 hold、該來源退避已關閉，contributor 心跳在線。
舊全站 blog 退避列不參與健康來源的升速判斷。沒有實際請求的心跳不算樣本。

有效產出定義為 `outcome=ok` 且目標月份在保存前後**至少增加一個原本缺少的欄位**，
或從不完整變完整。另記錄首次補到 visits。HTTP 200、舊月份、缺旗標舊紀錄、
no-data、重複上傳或同一網域多次結果，都不能直接湊滿有效不同網域樣本。
同一網域在單一階段最多算一個有效樣本。

保存前後的 coverage 是本站資料的觀測差異；人工補登同時發生時不保證能精確因果歸屬。
80%、樣本門檻與各級速率是工程上的試行規則，不能把通過視為上游容量或獨立額度已獲統計證明。

## 停止升速及回到基準

- 任一拒絕，包括401/403/429與HTTP200 quota，該來源立刻回到基準並永久凍結本次試行的升速。
- 使用者明確要求對已發生的429降一級時，可用 `tools/reduce-rate-after-429.ts` 先預覽、再以 `--apply` 保存指定來源的降低上限。例如原stage3改為stage2（4/h、1000秒）。此為人工指定的固定上限，不會自動再升級；新拒絕仍回到基準並凍結。
- 降級不解除任何node/group/global hold、冷卻、Retry-After或恢復探查限制。backoff未關閉時仍以基準速率走既有恢復流程；只有恢復完成後才適用降低的上限。全站hold仍需另外檢視，因此保存降級設定不代表已送出測試。
- 降級保留原trialId、期限、全部sends與120筆預留上限；恢復請求也計入剩餘試行預算，不能重開預算或延長期限。操作要求精確的最新send游標、確認來源的429與目前凍結狀態，且不能有pending。
  原本的 provider backoff、Retry-After、恢復探查5/24h與網域 affinity 照常生效；不因降速而清除。
- 同來源最近三筆已完成請求都是 error，停止該來源升速。no-data 不當拒絕或網路錯誤。
- 升速後觀察滿該級時間且已有至少6筆已完成結果，若有效比例低於50%，或有效不同網域／小時
  低於上一階段的90%，退回基準並凍結。此為保守產出規則，隊列難度或心跳中斷也可能影響，
  reason 不直接解釋為上游限速。
- 明確共用限制與關聯拒絕仍由 group/global hold 優先處理，不以其他來源補送被拒網域。

每來源本次試行最多120筆預留請求，含pending、失敗及無資料，三來源合計最多360筆。
達上限後停止加速、回原速率；後續正常基準請求不再標記為這個試行的樣本。
這個上限限制試行，不代表正常收集服務一共只能抓120筆。

原輪試行最晚到 `collector_control.expires_at`：2026-11-20 15:15:07台北時間，從開始起最多48h。
試行到期退回基準；已明確授權 `continuous_at` 的正常基準派工繼續。
服務重啟不能重置期限、階段、請求數或凍結狀態；不得自動換trial ID重開。
使用者另外明確授權新輪時，依下述操作保留舊輪，再建立獨立的有界試行。

## 實作及觀測

Migration0021新增 `collector_rate_trials`、`collector_rate_nodes`、`collector_rate_events`。
啟用 `TRAFFIC_COLLECTOR_RATE_TRIAL=rate-20261118-v1`；初始本機政策仍須為2/h與2000秒。
只有worker的資料庫排程檢查可建立／推進試行，GET status與開始許可只讀狀態。
正常計時器決定何時抓取，不為部署、測試或達樣本門檻追加上游請求。

升級及降級沿用全部 sends；hourly、weekly、spacing、recovery 用量不重置。
有效政策同時在選題預留與 start permit 檢查，避免延遲領工或已降速工作沿用舊速率。
操作者設小時上限0仍可停抓，手動降低基準也不會被試行覆寫。

`status.distributed.rateExperiment` 提供期限、階段定義及最近決策事件；每個
`distributed.policies[].policy.rateExperiment` 提供目前級數、樣本進度、原因與剩餘實驗預算。
send metadata新增白名單 rateTrialId/rateStage/rateHourlyLimit/rateMinIntervalSeconds、
targetFieldsAdded/targetVisitsAdded/targetBecameComplete。

本次只需更新主站web與worker；contributor protocol2、開始許可與代理程式未改，既有節點映像可繼續使用。
每小時監看回報每來源實際速率、階段與決策，ETA仍用待完成數÷最近24h實際可用成功數，
不能拿最高理論速率取代實測ETA。

回退前先停新派工並等待已知任務；關掉此旗標只回基準，不得清除node/group/global hold。
需要回更早程式時，使用仍理解分散scope的版本，不能回到忽略節點退避的舊worker。

## Continuous dispatch authorization

Normal dispatch can continue beyond the original distributed canary expiry only
when an operator explicitly records `collector_control.continuous_at`:

```
node --env-file=.env tools/continue-collector-dispatch.ts --expected-expiry=2026-11-20T07:15:07.503Z
node --env-file=.env tools/continue-collector-dispatch.ts --expected-expiry=2026-11-20T07:15:07.503Z --apply
```

The first command previews the change under the allocator lock in a read-only
transaction; the second records the authorization. Repeated application retains
the first authorization timestamp. A changed mode or original expiry fails closed.
The additive migration defaults to no authorization, preserving the existing
expiry gate for installations that have not opted in.

`distributed.expiresAt` continues to report the original canary deadline.
`distributed.continuousAt` records this explicit authorization, while
`distributed.dispatchExpiresAt` and each node schedule's `expiresAt` are null for
ongoing dispatch. Node schedules still merge all applicable deadlines, including
provider Retry-After; uncleared shared holds still require review. A null dispatch
expiry does not grant a permit or override any other gate.

The bounded rate experiment keeps its ID, original deadline, sample history and
120-request budget per source. After its deadline, ordinary requests use the
existing baseline (currently 2/h and at least 2000 seconds), without trial tags.
No backoff, recovery counter, rolling usage, affinity, node configuration or hold
is reset by continuation. Retired contributors remain disabled. The normal worker
clocks resume only at legal times; this tool never fetches or reserves a domain.


## 2026-11-21 明確授權的新輪

使用者要求重新開啟 2→3→4→5/h 的有界試行。新輪保留每來源120筆、
共最多360筆及48小時上限，不延長原輪，不修改原 canary 或持續派工授權。
先以 root .env 的舊 trial 選擇執行預覽：

```
node --env-file=.env tools/start-collector-rate-trial.ts --trial=rate-20261121-v1 --previous-trial=rate-20261118-v1 --expected-last-send=ID --node=local --node=sky-mini --node=sky-mint
```

檢閱具體預覽後，同參數加 `--apply`，在 allocator lock 與 transaction 內新增 trial、
三個 stage0 node rows 與 start events；只會 INSERT 新輪資料。原輪、sends、
claims/affinity、control、backoff、hold/group、rolling usage、恢復探查均保留。
新輪只用自己開始後的新標記樣本，不能把舊成功拿來抵升速門檻。

啟用要求：原輪已過期，continuous distributed dispatch 已授權，精確既有
active sources、send cursor、沒有pending，worker與來源心跳健康，來源退避已關閉，
沒有適用且未解除的共享hold。不得納入已退出來源，也不能重用已存在的 trial ID。
新輪期限由 apply 時間起48小時計算。

隨後只將 `TRAFFIC_COLLECTOR_RATE_TRIAL` 切換至新 ID，重新載入 web/worker。
不更動其他設定；正式 worker 的正常計時器自行取得合法任務，操作工具不抓取、
不預留、不取得permit。新輪期限到後回基準且不標試行請求，正常派工與監看仍繼續。
`rateExperiment.phase` 依當次時間與新輪 expires_at 顯示 running 或 expired。

## 正式自動調速（2026-11-21）

使用者授權部署後，既有 `rate-20261121-v1` 可由有界試行轉成正式政策。
`collector_rate_trials.production_at` 保存明確採用時間。原 started_at/expires_at、
各來源 request_limit、階段、樣本游標與事件均保留，不另開試行、不重置任何使用量。
正式模式不再受48小時與120筆試行限制；status 的 mode=production，當前 expires_at /
expiresAt、requestLimitPerSource / requestLimit / remaining 為 null，原期限另以
originalTrialExpiresAt 提供。既有 rateExperiment、rateTrialId metadata 名稱為相容欄位，
正式請求仍保存政策ID與階段以延續有效樣本，不代表開啟新試行。

只有 worker 依原4/4/6小時、6/8/16個有效不同網域等門檻逐級升速。
每來源現行最高4/h、至少1000秒（2026-11-21刪除stage3）。拒絕、三筆連續error或有效產出下降仍回基準並凍結升速；
正常基準派工在合法時間繼續，恢復探查仍5/24h。來源隔離、group/global hold、
Retry-After、provider/node backoff、rolling使用量、claims/affinity及已退出blog全部保留。
凍結不會因舊期限經過或正式化自行解除；無資料產出不升速。

操作工具預設唯讀預覽，apply 僅在allocator lock內更新選定政策的production_at，
每來源追加adopt事件。要求continuous distributed、原基準、精確active來源與send cursor、
無pending、選定未到期政策尚未正式化。此工具不抓資料、不派工、不升速、不清退避。

```sh
node --env-file=.env tools/adopt-collector-rate-production.ts \
  --policy=rate-20261121-v1 --expected-last-send=<最新游標> \
  --node=local --node=sky-mini --node=sky-mint [--apply]
```

原每小時唯讀監看持續，報告正式模式、實際速率、有效樣本與新決策，不再以舊期限
發到期通知或把null預算當成零額度；相容歷史試行仍有原先截止與預算規則。

## 明確授權新增正式來源

新來源先以獨立ID與金鑰登記；不能借用、清除或重啟退出來源的身分。
`enroll-production-collector.ts` 只在既有正式政策加入一個明確指定的新來源，
新來源從stage0、2/h、2000秒與自己的空樣本起步，繼承相同升速門檻及4/h硬上限。
原來源的階段、樣本、觀察時鐘、backoff、holds/groups、rolling使用量與affinity均保留。
加入工具驗證原來源清單、新configured active清單、無歷史活動的新ID、精確send cursor及無pending，
預設唯讀預覽，apply只新增該來源state及enroll事件，不派工、不抓資料。
先完成節點主機存取與部署準備，再更新主站設定、加入政策並啟動原worker的正常排程。
正式status的maximumSources依已明確加入政策的來源數回報，舊有界試行仍維持三來源上限。

```sh
node --env-file=.env tools/enroll-production-collector.ts \
  --node=<新來源> --existing-node=local --existing-node=sky-mini --existing-node=sky-mint \
  --expected-last-send=<最新游標> [--apply]
```
